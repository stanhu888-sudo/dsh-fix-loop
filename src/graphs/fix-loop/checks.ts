import { spawn, type ChildProcess } from 'node:child_process'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import type { CheckCommandResult } from './types.js'

const MAX_CAPTURE_BYTES = 1024 * 1024
const POWERSHELL_SYNTAX_RE = /(?:\$env:|\$LASTEXITCODE|\b(?:Remove-Item|Get-ChildItem|Select-Object|Out-String|Write-Output|Set-Location|Get-Content|ForEach-Object|Where-Object)\b)/i
const EXPLICIT_FAILURE_RE = /(?:⎯+\s*Failed Tests\s+\d+|Test Files\s+\d+\s+failed\b|Test Suites:\s*\d+\s+failed\b|Tests:\s*\d+\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=\d+|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b)/m

/** A fail-fast check reports its first failing stage as one complete diagnostic line. */
export function parseOrderedStageFailure(cleanedOutput: string) {
  const message = cleanedOutput.trim()
  const match = /^stage (\d+) \(([^()\r\n]+)\) expected [^\r\n]+ got [^\r\n]+$/.exec(message)
  const index = Number(match?.[1])
  if (!match || !Number.isSafeInteger(index)) return undefined
  return { index, file: match[2]!, message }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', () => child.kill())
      killer.on('exit', (code) => {
        if (code !== 0) child.kill()
      })
      killer.unref()
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    // Already exited
  }
}

/** Extract concise verification summary lines (e.g. Test Files / Tests / Duration / 0 errors) for the receipt. */
export function extractVerificationReceiptLines(rawOutput: string, passed = false): string[] {
  const cleaned = cleanBuildLog(rawOutput).cleaned
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  // Scan the last 120 lines so trailing coverage tables (e.g. Vitest v8 coverage) never hide Test Files / Tests totals
  const tail = lines.slice(-120)
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of tail) {
    if (
      /^(?:Test Files|Tests|Test Suites|Snapshots|Duration\b|Time:|Ran \d+ tests?|ok\s+(?!\d+(?:\s|$))\S+|test result:\s*ok|Found 0 errors|Done in|Built in|\d+\s+passed|(?:#|ℹ)\s*(?:pass|fail|tests|cancelled)\s+\d+)/i.test(
        line,
      )
    ) {
      const clipped = line.slice(0, 140)
      if (!seen.has(clipped)) {
        seen.add(clipped)
        out.push(clipped)
      }
      if (out.length >= 5) break
    }
  }
  if (passed && lines.length === 1 && /^-?\d{1,20}$/.test(lines[0]!)) return lines
  return out
}

/** Compute an objective numeric failure count for monotonic progress & rollback decisions. */
export function countFailuresInOutput(rawOutput: string, passed: boolean): number {
  if (passed) return 0
  const cleaned = cleanBuildLog(rawOutput).cleaned

  // 0. Node's own test runner, TAP (`# fail 3`) or spec (`ℹ fail 3`) summary.
  const nodeTestFailures = /^(?:#|ℹ)\s*fail\s+(\d+)\s*$/im.exec(cleaned)
  if (nodeTestFailures?.[1] && Number(nodeTestFailures[1]) > 0) return Number(nodeTestFailures[1])

  // 1. Vitest / Jest summary line: `Tests  14 failed | 246 passed (260)`
  const vitestTests = /Tests\s+(\d+)\s+failed\b/i.exec(cleaned)
  if (vitestTests?.[1]) return Number(vitestTests[1])

  // 2. Pytest summary line (`5 failed, 20 passed`) or Python unittest (`FAILED (failures=2, errors=1)`)
  const pytestFailed = /(\d+)\s+failed\b/i.exec(cleaned)
  if (pytestFailed?.[1]) return Number(pytestFailed[1])

  const unittestMatch = /FAILED\s*\(([^)]+)\)/.exec(cleaned)
  if (unittestMatch?.[1]) {
    let sum = 0
    for (const m of unittestMatch[1].matchAll(/(?:failures|errors)=(\d+)/gi)) {
      sum += Number(m[1] ?? 0)
    }
    if (sum > 0) return sum
  }

  // 3. TypeScript / Rust / ESLint / generic parsed error count
  const parsed = parseAndClusterErrors(cleaned, 30)
  if (parsed.parsedErrorCount > 0) return parsed.parsedErrorCount

  return 1
}

function runSingleCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<CheckCommandResult> {
  const startedAt = performance.now()

  return new Promise<CheckCommandResult>((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({
        command,
        passed: false,
        exitCode: null,
        timedOut: false,
        signalName: 'ABORTED',
        durationMs: 0,
        rawOutput: 'Aborted before start.',
        failureScore: 1,
        summaryLines: [],
      })
      return
    }

    const usePowerShellOnWin = process.platform === 'win32' && POWERSHELL_SYNTAX_RE.test(command)
    const spawnEnv = {
      ...process.env,
      CI: process.env['CI'] ?? 'true',
      ...env,
    }

    const child = usePowerShellOnWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
          cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv,
        })
      : spawn(command, {
          cwd,
          shell: true,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv,
        })

    const chunks: Buffer[] = []
    let capturedBytes = 0
    let outputTruncated = false
    let timedOut = false
    let settled = false

    const append = (data: Buffer): void => {
      const rem = MAX_CAPTURE_BYTES - capturedBytes
      if (data.byteLength > rem) outputTruncated = true
      if (rem === 0) return
      if (data.byteLength <= rem) {
        chunks.push(data)
        capturedBytes += data.byteLength
      } else {
        chunks.push(data.subarray(0, rem))
        capturedBytes += rem
      }
    }

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)

    const onAbort = (): void => killProcessTree(child)
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()

    const finish = (exitCode: number | null, sig: NodeJS.Signals | null, err?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)

      let rawOutput = Buffer.concat(chunks).toString('utf8')
      if (err) {
        rawOutput = `${rawOutput}${rawOutput ? '\n' : ''}Spawn error: ${err.message}`
      }
      const swallowed = exitCode === 0 && EXPLICIT_FAILURE_RE.test(rawOutput)
      const passed = exitCode === 0 && !timedOut && !signal?.aborted && sig === null && !err && !swallowed

      resolvePromise({
        command,
        passed,
        exitCode,
        timedOut,
        signalName: signal?.aborted ? 'ABORTED' : sig,
        durationMs: Math.round(performance.now() - startedAt),
        rawOutput,
        ...(outputTruncated ? { outputTruncated } : {}),
        failureScore: countFailuresInOutput(rawOutput, passed),
        summaryLines: extractVerificationReceiptLines(rawOutput, passed),
      })
    }

    child.on('error', (err) => finish(null, null, err))
    child.on('close', (code, sig) => finish(code, sig))
  })
}

/**
 * Strictly sequential check runner (ZERO concurrency).
 * Executes every verification command in order and returns full results + aggregate failure score.
 */
export async function runChecksSequentially(
  commands: readonly string[],
  cwd: string,
  checkTimeoutMs: number,
  signal?: AbortSignal,
  options: {
    readonly deadlineAtMs?: number
    readonly cachedFailures?: ReadonlyMap<string, CheckCommandResult>
    readonly env?: NodeJS.ProcessEnv
  } = {},
): Promise<{
  readonly results: readonly CheckCommandResult[]
  readonly complete: boolean
  readonly allPassed: boolean
  readonly totalFailureScore: number
  readonly reusedCachedFailures: number
}> {
  const results: CheckCommandResult[] = []
  const cachedFailures = options.cachedFailures && new Map(options.cachedFailures)
  let reusedCachedFailures = 0
  for (const cmd of commands) {
    const remainingMs = (options.deadlineAtMs ?? Infinity) - performance.now()
    if (signal?.aborted || remainingMs < 1) break
    const hit = cachedFailures?.get(cmd)
    if (hit && !hit.passed) {
      results.push(hit)
      cachedFailures?.delete(cmd)
      reusedCachedFailures += 1
    } else {
      results.push(await runSingleCommand(cmd, cwd, Math.min(checkTimeoutMs, Math.floor(remainingMs)), signal, options.env))
    }
  }

  const complete = !signal?.aborted && results.length === commands.length
    && results.every((r) => !r.timedOut && r.signalName === null && r.exitCode !== null)
  const allPassed = complete && results.every((r) => r.passed)
  const totalFailureScore = results.reduce((sum, r) => sum + (r.passed ? 0 : Math.max(1, r.failureScore)), 0)
  return { results, complete, allPassed, totalFailureScore, reusedCachedFailures }
}
