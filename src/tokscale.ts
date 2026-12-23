import { execFile, spawn, type ChildProcess } from "child_process"
import type { GraphContributionJson, GraphReportJson, ModelReportJson, PeriodStats, PeriodStatsMap, TimePeriod } from "./types"
import { PERIOD_FLAGS, TIME_PERIODS } from "./types"

type SemVer = readonly [number, number, number]

export class TokscaleNotFoundError extends Error {
  constructor() {
    super("tokscale binary not found")
    this.name = "TokscaleNotFoundError"
  }
}

interface Runner {
  command: string
  prefixArgs: readonly string[]
  probeTimeout: number
}

// bunx/npx may download tokscale on first use, so their probes get more time.
// npx gets -y so it never waits for an install confirmation.
const RUNNERS: readonly Runner[] = [
  { command: "tokscale", prefixArgs: [], probeTimeout: 5000 },
  { command: "bunx", prefixArgs: ["tokscale@latest"], probeTimeout: 60000 },
  { command: "npx", prefixArgs: ["-y", "tokscale@latest"], probeTimeout: 60000 },
]

let cachedDetection: boolean | null = null
let cachedVersion: SemVer | null = null
let cachedRunner: Runner | null = null

export function resetDetectionCache(): void {
  cachedDetection = null
  cachedVersion = null
  cachedRunner = null
}

export function getVersion(): SemVer | null {
  return cachedVersion
}

export function parseVersion(versionOutput: string): SemVer | null {
  const match = versionOutput.trim().match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)]
}

export function versionAtLeast(version: SemVer, target: SemVer): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] > target[i]) return true
    if (version[i] < target[i]) return false
  }
  return true
}

function probeRunner(runner: Runner): Promise<{ version: SemVer | null } | null> {
  return new Promise((resolve) => {
    execFile("which", [runner.command], { timeout: 5000 }, (whichError) => {
      if (whichError) {
        resolve(null)
        return
      }
      execFile(
        runner.command,
        [...runner.prefixArgs, "--version"],
        { timeout: runner.probeTimeout },
        (versionError, stdout) => {
          if (versionError) {
            resolve(null)
            return
          }
          resolve({ version: parseVersion(String(stdout ?? "")) })
        },
      )
    })
  })
}

export async function detectTokscale(): Promise<boolean> {
  if (cachedDetection !== null) return cachedDetection

  for (const runner of RUNNERS) {
    const probe = await probeRunner(runner)
    if (probe) {
      cachedRunner = runner
      cachedVersion = probe.version
      cachedDetection = true
      return true
    }
  }
  cachedDetection = false
  return false
}

function clientArgs(openCodeOnly: boolean | undefined): string[] {
  if (openCodeOnly === false) return []
  const version = getVersion()
  return version && versionAtLeast(version, [4, 0, 0]) ? ["-c", "opencode"] : ["--opencode"]
}

const EXEC_TIMEOUT_MS = 45_000
const KILL_GRACE_MS = 5_000
const MAX_OUTPUT_CHARS = 1024 * 1024

const running = new Set<ChildProcess>()
let exitHookInstalled = false

// tokscale is usually a node shim that spawns the native scanner; signal the
// whole process group so the scanner is not orphaned.
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal)
    } catch {
      child.kill(signal)
    }
    return
  }
  child.kill(signal)
}

// Runs are detached from the terminal, so they no longer get its SIGHUP/SIGINT
// when opencode exits; kill them on plugin dispose and process exit instead.
export function killRunningTokscale(): void {
  for (const child of running) killProcessTree(child)
}

function runTokscale(args: readonly string[]): Promise<string> {
  const runner = cachedRunner ?? RUNNERS[0]
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once("exit", killRunningTokscale)
  }

  return new Promise((resolve, reject) => {
    const child = spawn(runner.command, [...runner.prefixArgs, ...args], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    })
    running.add(child)
    let stdout = ""
    let stderr = ""
    let failure: Error | null = null
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      killProcessTree(child)
      killTimer = setTimeout(() => {
        killProcessTree(child, "SIGKILL")
        running.delete(child)
        reject(error)
      }, KILL_GRACE_MS)
    }
    const timer = setTimeout(
      () => fail(new Error(`tokscale CLI failed: timed out after ${EXEC_TIMEOUT_MS / 1000}s`)),
      EXEC_TIMEOUT_MS,
    )

    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      if (failure) return
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_CHARS) fail(new Error("tokscale CLI failed: output exceeded 1MB"))
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString()
    })
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        clearTimeout(timer)
        running.delete(child)
        resetDetectionCache()
        reject(new TokscaleNotFoundError())
        return
      }
      fail(new Error(`tokscale CLI failed: ${error.message}`))
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      running.delete(child)
      if (failure) {
        reject(failure)
        return
      }
      if (code !== 0) {
        const detail = stderr.trim().slice(0, 200)
        reject(new Error(`tokscale CLI failed: exited with ${code ?? signal}${detail ? `: ${detail}` : ""}`))
        return
      }
      resolve(stdout)
    })
  })
}

export async function fetchPeriodStats(
  period: TimePeriod,
  options?: { openCodeOnly?: boolean },
): Promise<PeriodStats> {
  const stdout = await runTokscale([
    "models",
    "--json",
    PERIOD_FLAGS[period],
    "--no-spinner",
    ...clientArgs(options?.openCodeOnly),
  ])
  return reportToStats(parseModelReport(stdout))
}

// tokscale scans the whole database whatever the date filter, so v4+ uses one
// `graph` run for all periods; v3 falls back to `models`, one period at a time.
export async function fetchAllPeriodStats(
  options?: { openCodeOnly?: boolean },
  now: Date = new Date(),
): Promise<PeriodStatsMap> {
  const version = getVersion()
  if (!version || !versionAtLeast(version, [4, 0, 0])) {
    const stats = {} as PeriodStatsMap
    for (const period of TIME_PERIODS) stats[period] = await fetchPeriodStats(period, options)
    return stats
  }

  const ranges = periodRanges(now)
  const since = ranges.week.start < ranges.month.start ? ranges.week.start : ranges.month.start
  const stdout = await runTokscale(["graph", "--since", since, "--no-spinner", ...clientArgs(options?.openCodeOnly)])
  return graphToStats(parseGraphReport(stdout), now)
}

function toLocalDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Same windows as tokscale's --today, --week (last 7 days) and --month flags.
export function periodRanges(now: Date): Record<TimePeriod, { start: string; end: string }> {
  const end = toLocalDate(now)
  const y = now.getFullYear()
  const m = now.getMonth()
  return {
    today: { start: end, end },
    week: { start: toLocalDate(new Date(y, m, now.getDate() - 6)), end },
    month: { start: toLocalDate(new Date(y, m, 1)), end },
  }
}

export function parseGraphReport(stdout: string): GraphReportJson {
  if (!stdout) throw new Error("Empty output from tokscale CLI")

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`Invalid JSON from tokscale CLI: ${stdout.slice(0, 100)}`)
  }

  const contributions = (parsed as Record<string, unknown>)?.contributions
  if (!Array.isArray(contributions)) {
    throw new Error("Invalid tokscale graph: missing contributions")
  }
  if (!contributions.every(isContribution)) {
    throw new Error("Invalid tokscale graph: unexpected contribution fields")
  }
  return parsed as GraphReportJson
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isContribution(value: unknown): boolean {
  const day = value as Partial<GraphContributionJson> | null
  const b = day?.tokenBreakdown
  return (
    typeof day?.date === "string" &&
    isFiniteNumber(day.totals?.cost) &&
    isFiniteNumber(day.totals?.messages) &&
    [b?.input, b?.output, b?.cacheRead, b?.cacheWrite].every(isFiniteNumber)
  )
}

export function graphToStats(report: GraphReportJson, now: Date): PeriodStatsMap {
  const ranges = periodRanges(now)
  const fetchedAt = Date.now()
  const stats = {} as PeriodStatsMap
  for (const period of TIME_PERIODS) {
    const { start, end } = ranges[period]
    const totals: PeriodStats = { totalTokens: 0, totalCost: 0, totalMessages: 0, fetchedAt }
    for (const day of report.contributions) {
      if (day.date < start || day.date > end) continue
      const b = day.tokenBreakdown
      totals.totalTokens += b.input + b.output + b.cacheRead + b.cacheWrite
      totals.totalCost += day.totals.cost
      totals.totalMessages += day.totals.messages
    }
    stats[period] = totals
  }
  return stats
}

function isPeriodStats(value: unknown): value is PeriodStats {
  const stats = value as PeriodStats | null
  return (
    isFiniteNumber(stats?.fetchedAt) &&
    isFiniteNumber(stats.totalTokens) &&
    isFiniteNumber(stats.totalCost) &&
    isFiniteNumber(stats.totalMessages)
  )
}

export function isPeriodStatsMap(value: unknown): value is PeriodStatsMap {
  return (
    typeof value === "object" &&
    value !== null &&
    TIME_PERIODS.every((period) => isPeriodStats((value as Record<string, unknown>)[period]))
  )
}

export function parseModelReport(stdout: string): ModelReportJson {
  if (!stdout) throw new Error("Empty output from tokscale CLI")

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`Invalid JSON from tokscale CLI: ${stdout.slice(0, 100)}`)
  }

  const report = parsed as Record<string, unknown>
  if (
    typeof report.totalInput !== "number" ||
    typeof report.totalOutput !== "number" ||
    typeof report.totalCost !== "number"
  ) {
    throw new Error("Invalid tokscale report: missing required numeric fields")
  }

  return parsed as ModelReportJson
}

export function reportToStats(report: ModelReportJson): PeriodStats {
  return {
    totalTokens:
      report.totalInput + report.totalOutput + report.totalCacheRead + report.totalCacheWrite,
    totalCost: report.totalCost,
    totalMessages: report.totalMessages,
    fetchedAt: Date.now(),
  }
}
