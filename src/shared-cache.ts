import { randomUUID } from "crypto"
import { chmod, link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "fs/promises"
import { homedir } from "os"
import { isAbsolute, join } from "path"
import type { PeriodStats } from "./types"

// Every opencode instance refreshes on its own timer. Results are shared through
// a cache file, and a lock file keeps one tokscale scan running across instances.

const APP_DIR = "opencode-tokscale"
// One lock for all periods on purpose: the goal is a single tokscale scan of
// opencode.db at a time, so an instance's three periods also run one by one.
const LOCK_FILE = "tokscale.lock"
// Must exceed the tokscale exec timeout so a live holder is never considered stale.
const STALE_LOCK_MS = 60_000
const POLL_MS = 200
// Any lock is stale after STALE_LOCK_MS, but a waiter may legitimately sit
// behind a slow holder plus the other periods' runs, so allow twice that before
// giving up. Giving up throws rather than fetching, to avoid a stampede.
const MAX_WAIT_MS = STALE_LOCK_MS * 2

interface CacheEntry {
  stats: PeriodStats
}

interface FailureEntry {
  failedAt: number
  name: string
  message: string
}

interface LockInfo {
  pid: number
  acquiredAt: number
  token: string
}

// An absolute XDG_CACHE_HOME wins on every platform (relative values are ignored
// per the XDG spec); otherwise LOCALAPPDATA on Windows and ~/.cache elsewhere.
export function resolveCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CACHE_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, APP_DIR)
  if (platform === "win32") {
    const local = env.LOCALAPPDATA
    return join(local && isAbsolute(local) ? local : join(home, "AppData", "Local"), APP_DIR)
  }
  return join(home, ".cache", APP_DIR)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return null
  }
}

async function readCache(file: string): Promise<CacheEntry | null> {
  const stats = (await readJson<CacheEntry>(file))?.stats
  const valid =
    typeof stats?.fetchedAt === "number" &&
    typeof stats.totalTokens === "number" &&
    typeof stats.totalCost === "number" &&
    typeof stats.totalMessages === "number"
  return valid ? { stats } : null
}

// Write-then-rename so readers never observe a partially written file.
async function writeAtomic(file: string, data: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 })
    await rename(tmp, file)
  } catch (e) {
    await unlink(tmp).catch(() => undefined)
    throw e
  }
}

function isExists(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "EEXIST"
}

// The lock body is written to a private file first and then hard-linked into
// place: link() fails with EEXIST like O_EXCL, but the lock is never visible
// empty or half-written. Where link() fails for any other reason (no hard
// links on FAT/exFAT or some network mounts, hardlink-restricting security
// policies), fall back to O_EXCL creation: still exclusive, and the brief
// empty window is covered by the mtime check for unparsable locks.
async function createLock(lockPath: string): Promise<LockInfo | null> {
  const info: LockInfo = { pid: process.pid, acquiredAt: Date.now(), token: randomUUID() }
  const body = JSON.stringify(info)
  const tmp = `${lockPath}.${info.token}.tmp`
  let linkError: unknown
  try {
    await writeFile(tmp, body, { mode: 0o600 })
    await link(tmp, lockPath)
    return info
  } catch (e) {
    if (isExists(e)) return null
    linkError = e
  } finally {
    await unlink(tmp).catch(() => undefined)
  }

  try {
    const handle = await open(lockPath, "wx", 0o600)
    try {
      await handle.writeFile(body)
    } finally {
      await handle.close()
    }
    return info
  } catch (e) {
    if (isExists(e)) return null
    throw linkError ?? e
  }
}

// PID reuse can make a dead holder look alive; the acquiredAt age check still
// frees such a lock after STALE_LOCK_MS. A lock we cannot parse (foreign or
// legacy file) is only reclaimed once its mtime is older than STALE_LOCK_MS.
async function isLockStale(lockPath: string, info: LockInfo | null): Promise<boolean> {
  if (info && typeof info.acquiredAt === "number") {
    if (typeof info.pid === "number" && !isProcessAlive(info.pid)) return true
    const age = Date.now() - info.acquiredAt
    return age < 0 || age > STALE_LOCK_MS
  }
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs > STALE_LOCK_MS
  } catch {
    return true
  }
}

async function tryAcquireLock(lockPath: string): Promise<LockInfo | null> {
  const acquired = await createLock(lockPath)
  if (acquired) return acquired

  const raw = await readFile(lockPath, "utf8").catch(() => null)
  if (raw === null) return createLock(lockPath)
  if (!(await isLockStale(lockPath, parseLock(raw)))) return null

  // Claim the stale lock by renaming it to a private name: rename is atomic, so
  // of several waiters only one moves any given file. If what we moved is not
  // the lock we judged stale, another waiter already replaced it; put it back.
  const claim = `${lockPath}.${randomUUID()}.stale`
  try {
    await rename(lockPath, claim)
  } catch {
    return null
  }
  const claimed = await readFile(claim, "utf8").catch(() => null)
  if (claimed !== raw) {
    await restoreLock(lockPath, claim, claimed)
    return null
  }
  await unlink(claim).catch(() => undefined)
  return createLock(lockPath)
}

// Put back a live lock taken by mistake without overwriting any newer lock.
async function restoreLock(lockPath: string, claim: string, body: string | null): Promise<void> {
  try {
    await link(claim, lockPath)
  } catch (e) {
    if (!isExists(e) && body !== null) {
      const handle = await open(lockPath, "wx", 0o600).catch(() => null)
      if (handle) {
        await handle.writeFile(body).finally(() => handle.close())
      }
    }
  } finally {
    await unlink(claim).catch(() => undefined)
  }
}

function parseLock(raw: string): LockInfo | null {
  try {
    return JSON.parse(raw) as LockInfo
  } catch {
    return null
  }
}

// A holder whose lock was taken over as stale must not delete its successor's lock.
async function releaseLock(lockPath: string, owned: LockInfo): Promise<void> {
  const current = await readJson<LockInfo>(lockPath)
  if (current?.token === owned.token) await unlink(lockPath).catch(() => undefined)
}

function isFresh(entry: CacheEntry | null, maxAgeMs: number): entry is CacheEntry {
  if (entry === null) return false
  const age = Date.now() - entry.stats.fetchedAt
  return age >= 0 && age < maxAgeMs
}

export interface SharedStatsOptions {
  key: string
  maxAgeMs: number
  cacheDir?: string
  maxWaitMs?: number
  // Return false for errors specific to this instance (e.g. tokscale missing
  // from its PATH) so they are not handed to waiters in other instances.
  shareFailure?: (error: unknown) => boolean
}

// A marker is honored only by waiters that started before it and only while it
// is recent, so a wall-clock jump cannot keep an old failure alive.
function isRelevantFailure(failure: FailureEntry | null, waitStart: number): failure is FailureEntry {
  if (!failure || typeof failure.failedAt !== "number") return false
  const age = Date.now() - failure.failedAt
  return failure.failedAt >= waitStart && age >= 0 && age < STALE_LOCK_MS
}

/**
 * Return the cached stats for `key` when younger than `maxAgeMs`; otherwise run
 * `fetcher` under the cross-process lock and publish the result. Waiters reuse
 * the holder's result, or fail with its error.
 */
export async function getSharedStats(
  options: SharedStatsOptions,
  fetcher: () => Promise<PeriodStats>,
): Promise<PeriodStats> {
  const dir = options.cacheDir ?? resolveCacheDir()
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    // mode only applies on creation; tighten a directory left by an older version.
    await chmod(dir, 0o700).catch(() => undefined)
  } catch {
    // Cache location unusable (read-only home, etc.): degrade to a direct fetch.
    return fetcher()
  }

  const cacheFile = join(dir, `${options.key}.json`)
  const failureFile = join(dir, `${options.key}.failure.json`)
  const lockPath = join(dir, LOCK_FILE)
  const waitStart = Date.now()
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS

  for (;;) {
    const cached = await readCache(cacheFile)
    if (isFresh(cached, options.maxAgeMs)) return cached.stats

    const failure = await readJson<FailureEntry>(failureFile)
    if (isRelevantFailure(failure, waitStart)) {
      throw Object.assign(new Error(failure.message), { name: failure.name })
    }

    const lock = await tryAcquireLock(lockPath)
    if (lock) {
      try {
        // Another instance may have published while we were acquiring.
        const recheck = await readCache(cacheFile)
        if (isFresh(recheck, options.maxAgeMs)) return recheck.stats

        let stats: PeriodStats
        try {
          stats = await fetcher()
        } catch (e) {
          if (options.shareFailure?.(e) ?? true) {
            const err = e instanceof Error ? e : new Error(String(e))
            const entry: FailureEntry = { failedAt: Date.now(), name: err.name, message: err.message }
            await writeAtomic(failureFile, entry).catch(() => undefined)
          }
          throw e
        }
        await writeAtomic(cacheFile, { stats }).catch(() => undefined)
        await unlink(failureFile).catch(() => undefined)
        return stats
      } finally {
        await releaseLock(lockPath, lock)
      }
    }

    if (Date.now() - waitStart > maxWaitMs) {
      throw new Error("Timed out waiting for the shared tokscale lock")
    }
    await sleep(POLL_MS)
  }
}
