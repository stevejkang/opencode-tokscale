import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile, access } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"

// fs/promises is an ESM namespace, so vi.spyOn cannot patch it; a hoisted flag
// toggled per test (and reset in afterEach) injects link()/open() failures.
const fsState = vi.hoisted(() => ({
  linkError: null as NodeJS.ErrnoException | null,
  openError: null as NodeJS.ErrnoException | null,
  beforeRename: null as ((from: string) => Promise<void>) | null,
}))
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>()
  return {
    ...actual,
    link: (...args: Parameters<typeof actual.link>) =>
      fsState.linkError ? Promise.reject(fsState.linkError) : actual.link(...args),
    open: (...args: Parameters<typeof actual.open>) =>
      fsState.openError ? Promise.reject(fsState.openError) : actual.open(...args),
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await fsState.beforeRename?.(String(args[0]))
      return actual.rename(...args)
    },
  }
})

import { getSharedStats, resolveCacheDir } from "../shared-cache"
import type { PeriodStats } from "../types"

function makeStats(fetchedAt = Date.now()): PeriodStats {
  return { totalTokens: 100, totalCost: 1.5, totalMessages: 3, fetchedAt }
}

function validate(value: unknown): value is PeriodStats {
  const stats = value as PeriodStats | null
  return typeof stats?.totalTokens === "number" && typeof stats.totalCost === "number"
}

function cacheEntry(stats: unknown, fetchedAt = Date.now()): string {
  return JSON.stringify({ fetchedAt, stats })
}

describe("resolveCacheDir", () => {
  it("prefers an absolute XDG_CACHE_HOME on every platform", () => {
    expect(resolveCacheDir({ XDG_CACHE_HOME: "/xdg" }, "linux", "/home/u")).toBe(
      join("/xdg", "opencode-tokscale"),
    )
    expect(resolveCacheDir({ XDG_CACHE_HOME: "/xdg" }, "darwin", "/Users/u")).toBe(
      join("/xdg", "opencode-tokscale"),
    )
  })

  it("ignores a relative XDG_CACHE_HOME", () => {
    expect(resolveCacheDir({ XDG_CACHE_HOME: "rel" }, "linux", "/home/u")).toBe(
      join("/home/u", ".cache", "opencode-tokscale"),
    )
  })

  it("falls back to ~/.cache on linux and macOS", () => {
    expect(resolveCacheDir({}, "linux", "/home/u")).toBe(join("/home/u", ".cache", "opencode-tokscale"))
    expect(resolveCacheDir({}, "darwin", "/Users/u")).toBe(join("/Users/u", ".cache", "opencode-tokscale"))
  })

  it("uses LOCALAPPDATA on Windows, else AppData/Local under home", () => {
    const local = join("/", "Users", "u", "AppData", "Local")
    expect(resolveCacheDir({ LOCALAPPDATA: local }, "win32", "/Users/u")).toBe(join(local, "opencode-tokscale"))
    expect(resolveCacheDir({}, "win32", "/Users/u")).toBe(join(local, "opencode-tokscale"))
  })
})

describe("getSharedStats", () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tokscale-cache-"))
  })

  afterEach(async () => {
    fsState.linkError = null
    fsState.openError = null
    fsState.beforeRename = null
    await rm(dir, { recursive: true, force: true })
  })

  it("fetches, publishes to the cache file, and releases the lock", async () => {
    const stats = makeStats()
    const fetcher = vi.fn().mockResolvedValue(stats)

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toEqual(stats)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await readFile(join(dir, "today.json"), "utf8"))).toEqual({ fetchedAt: expect.any(Number), stats })
    await expect(access(join(dir, "tokscale.lock"))).rejects.toThrow()
  })

  it("returns a fresh cached entry without fetching", async () => {
    const stats = makeStats()
    await writeFile(join(dir, "today.json"), cacheEntry(stats))
    const fetcher = vi.fn()

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toEqual(stats)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("refetches when the cached entry is older than maxAgeMs", async () => {
    await writeFile(join(dir, "today.json"), cacheEntry(makeStats(), Date.now() - 120_000))
    const fresh = makeStats()
    const fetcher = vi.fn().mockResolvedValue(fresh)

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toEqual(fresh)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("runs the fetcher once for concurrent callers sharing a key", async () => {
    const stats = makeStats()
    const fetcher = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 300))
      return stats
    })

    const results = await Promise.all(
      Array.from({ length: 5 }, () => getSharedStats({ key: "week", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)),
    )

    expect(fetcher).toHaveBeenCalledTimes(1)
    for (const r of results) expect(r).toEqual(stats)
  })

  it("never runs fetchers for different keys at the same time", async () => {
    let active = 0
    let peak = 0
    const fetcher = async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 100))
      active--
      return makeStats()
    }

    await Promise.all(
      ["today", "week", "month"].map((key) => getSharedStats({ key, maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)),
    )

    expect(peak).toBe(1)
  })

  it("takes over a lock left by a dead process", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, acquiredAt: Date.now() }))
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("refetches when the cached entry is dated in the future", async () => {
    await writeFile(join(dir, "today.json"), cacheEntry(makeStats(), Date.now() + 3_600_000))
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("takes over a live holder's lock dated in the future", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() + 3_600_000 }))
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("keeps a live holder's lock through a slow multi-run fetch", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 150_000 }))
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await expect(
      getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate, maxWaitMs: 300 }, fetcher),
    ).rejects.toThrow("Timed out waiting")
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("takes over a lock older than the stale threshold even if the pid is alive", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() - 300_000 }))
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("waits for a live holder and uses its published result", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }))
    const published = makeStats()
    setTimeout(async () => {
      await writeFile(join(dir, "today.json"), cacheEntry(published))
      await rm(join(dir, "tokscale.lock"))
    }, 300)
    const fetcher = vi.fn()

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toEqual(
      published,
    )
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("fails waiters with the holder's error instead of re-running the fetcher", async () => {
    const fetcher = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 300))
      throw new Error("tokscale CLI failed: timeout")
    })

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)),
    )

    expect(fetcher).toHaveBeenCalledTimes(1)
    for (const r of results) {
      expect(r.status).toBe("rejected")
      expect((r as PromiseRejectedResult).reason.message).toBe("tokscale CLI failed: timeout")
    }
  })

  it("retries on a later call after an earlier failure", async () => {
    const fail = vi.fn().mockRejectedValue(new Error("boom"))
    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fail)).rejects.toThrow("boom")
    await new Promise((r) => setTimeout(r, 5))

    const stats = makeStats()
    const ok = vi.fn().mockResolvedValue(stats)
    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, ok)).resolves.toEqual(stats)
    expect(ok).toHaveBeenCalledTimes(1)
  })

  it("lets exactly one of several waiters take over a dead holder's lock", async () => {
    await writeFile(
      join(dir, "tokscale.lock"),
      JSON.stringify({ pid: 2 ** 22 + 12345, acquiredAt: Date.now(), token: "dead" }),
    )
    let active = 0
    let peak = 0
    const fetcher = vi.fn(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 200))
      active--
      return makeStats()
    })

    await Promise.all(
      Array.from({ length: 6 }, () => getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)),
    )

    expect(peak).toBe(1)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("does not delete a lock that was taken over while it was fetching", async () => {
    const successor = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "successor" })
    const fetcher = vi.fn(async () => {
      await writeFile(join(dir, "tokscale.lock"), successor)
      return makeStats()
    })

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)

    expect(await readFile(join(dir, "tokscale.lock"), "utf8")).toBe(successor)
  })

  it("leaves no temporary files behind", async () => {
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, vi.fn().mockResolvedValue(makeStats()))
    await getSharedStats({ key: "week", maxAgeMs: 60_000, cacheDir: dir, validate }, vi.fn().mockRejectedValue(new Error("x"))).catch(
      () => undefined,
    )

    expect((await readdir(dir)).sort()).toEqual(["today.json", "week.failure.json"])
  })

  it("removes the failure marker after a later success", async () => {
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, vi.fn().mockRejectedValue(new Error("x"))).catch(
      () => undefined,
    )
    await new Promise((r) => setTimeout(r, 5))
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, vi.fn().mockResolvedValue(makeStats()))

    expect(await readdir(dir)).toEqual(["today.json"])
  })

  it("stays coordinated through O_EXCL locking when hard links are unavailable", async () => {
    fsState.linkError = Object.assign(new Error("operation not permitted"), { code: "EPERM" })
    let active = 0
    let peak = 0
    const fetcher = vi.fn(async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 200))
      active--
      return makeStats()
    })

    await Promise.all(
      ["today", "today", "week", "month"].map((key) => getSharedStats({ key, maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)),
    )

    expect(peak).toBe(1)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect((await readdir(dir)).sort()).toEqual(["month.json", "today.json", "week.json"])
  })

  it("puts back a live lock that replaced the stale one before the takeover", async () => {
    const lock = join(dir, "tokscale.lock")
    await writeFile(lock, JSON.stringify({ pid: 2 ** 22 + 12345, acquiredAt: Date.now(), token: "dead" }))
    const live = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "live" })
    fsState.beforeRename = async (from) => {
      if (from !== lock) return
      fsState.beforeRename = null
      await writeFile(lock, live)
    }
    const fetcher = vi.fn()

    await expect(
      getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate, maxWaitMs: 300 }, fetcher),
    ).rejects.toThrow("Timed out waiting for the shared tokscale lock")

    expect(fetcher).not.toHaveBeenCalled()
    expect(await readFile(lock, "utf8")).toBe(live)
    expect(await readdir(dir)).toEqual(["tokscale.lock"])
  })

  it("does not share failures the caller marks as environment-specific", async () => {
    const fetcher = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 200))
      throw new Error("not installed here")
    })
    const options = { key: "today", maxAgeMs: 60_000, cacheDir: dir, validate, shareFailure: () => false }

    const results = await Promise.allSettled([getSharedStats(options, fetcher), getSharedStats(options, fetcher)])

    expect(results.every((r) => r.status === "rejected")).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(await readdir(dir)).toEqual([])
  })

  it("surfaces the error when neither link() nor O_EXCL creation works", async () => {
    fsState.linkError = Object.assign(new Error("link: i/o error"), { code: "EIO" })
    fsState.openError = Object.assign(new Error("open: i/o error"), { code: "EIO" })
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).rejects.toThrow(
      "link: i/o error",
    )
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("ignores a failure marker that is too old or dated in the future", async () => {
    const waitStartFloor = Date.now()
    for (const failedAt of [waitStartFloor + 3_600_000, waitStartFloor - 3_600_000]) {
      await writeFile(join(dir, "today.failure.json"), JSON.stringify({ failedAt, name: "Error", message: "old" }))
      const fetcher = vi.fn().mockResolvedValue(makeStats())
      await rm(join(dir, "today.json"), { force: true })

      await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toBeDefined()
      expect(fetcher).toHaveBeenCalledTimes(1)
    }
  })

  it("gives up with an error after maxWaitMs behind a live lock that never releases", async () => {
    await writeFile(join(dir, "tokscale.lock"), JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), token: "x" }))
    const fetcher = vi.fn()

    await expect(
      getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate, maxWaitMs: 300 }, fetcher),
    ).rejects.toThrow("Timed out waiting for the shared tokscale lock")
    expect(fetcher).not.toHaveBeenCalled()
  })

  it("treats a cache entry with missing fields as absent", async () => {
    await writeFile(join(dir, "today.json"), cacheEntry({ fetchedAt: Date.now() }))
    const stats = makeStats()
    const fetcher = vi.fn().mockResolvedValue(stats)

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).resolves.toEqual(stats)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform === "win32")("creates the cache directory and files private to the user", async () => {
    const cacheDir = join(dir, "nested")
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir, validate }, vi.fn().mockResolvedValue(makeStats()))

    expect((await stat(cacheDir)).mode & 0o777).toBe(0o700)
    expect((await stat(join(cacheDir, "today.json"))).mode & 0o777).toBe(0o600)
  })

  it.skipIf(process.platform === "win32")("tightens permissions of an existing cache directory", async () => {
    const cacheDir = join(dir, "existing")
    await mkdir(cacheDir, { mode: 0o755 })
    await chmod(cacheDir, 0o755)

    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir, validate }, vi.fn().mockResolvedValue(makeStats()))

    expect((await stat(cacheDir)).mode & 0o777).toBe(0o700)
  })

  it("does not take over an unparsable lock until its mtime is stale", async () => {
    await writeFile(join(dir, "tokscale.lock"), "not json")
    const fetcher = vi.fn().mockResolvedValue(makeStats())
    setTimeout(() => rm(join(dir, "tokscale.lock")), 300)

    const started = Date.now()
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)

    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(fetcher).toHaveBeenCalledTimes(1)
    await expect(readFile(join(dir, "tokscale.lock"), "utf8")).rejects.toThrow()
  })

  it("takes over an unparsable lock whose mtime is stale", async () => {
    const lock = join(dir, "tokscale.lock")
    await writeFile(lock, "not json")
    const old = new Date(Date.now() - 300_000)
    await utimes(lock, old, old)
    const fetcher = vi.fn().mockResolvedValue(makeStats())

    const started = Date.now()
    await getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(Date.now() - started).toBeLessThan(150)
  })

  it("falls back to a direct fetch when the cache directory cannot be created", async () => {
    const blocker = join(dir, "file")
    await writeFile(blocker, "")
    const stats = makeStats()
    const fetcher = vi.fn().mockResolvedValue(stats)

    await expect(
      getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: join(blocker, "sub"), validate }, fetcher),
    ).resolves.toEqual(stats)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("releases the lock and rethrows when the fetcher fails", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("boom"))

    await expect(getSharedStats({ key: "today", maxAgeMs: 60_000, cacheDir: dir, validate }, fetcher)).rejects.toThrow("boom")
    await expect(access(join(dir, "tokscale.lock"))).rejects.toThrow()
  })
})
