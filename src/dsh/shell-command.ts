import { resolve } from 'node:path'
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult, ToolsService } from '@deepseek-ai/dsh-tools'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../graphs/fix-loop/checks.js'
import type { CheckCommandResult } from '../graphs/fix-loop/types.js'
import { pathKey } from '../graphs/scoped-files.js'

const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'sh', 'shell', 'exec', 'terminal', 'run_command'])
const NATIVE_SHELL_TOOLS = new Set(['pwsh', 'bash'])
const VERIFICATION_START_RE =
  /^(?:[a-z_]\w*=[^\s"';|&<>]+\s+)*(?:(?:(?:npx(?:\s+--no-install)?|python3?\s+-m|uv\s+run)\s+)?(?:vitest|jest|mocha|ava|tap|pytest|unittest|tsc|typecheck|eslint|oxlint|biome|flake8|mypy|ruff|pyright|pylint)\b|node\s+(?:--test(?=$|[\s;|&)<>])|['"]?[\w./\\-]*(?:check|verify|gate|test|lint|build)[\w./\\-]*\.[cm]?[jt]s\b)|(?:cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|mvn\s+(?:test|compile|verify|package)|(?:gradle|\.?\/?gradlew)\s+(?:test|check|build)|(?:pnpm|npm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|build|typecheck|check|lint|tsc|vitest|jest|eslint))\b)/i
const LOG_SLICE_RE =
  /\s+(?:2>&1\s*)?\|\s*(?:Select-Object\s+-(?:First|Last)\s+\d+|Out-String(?:\s+(?:-Width\s+\d+|-Stream))*|(?:head|tail)(?:\s+(?:-n\s+\d+|-\d+))?)\s*$/i
const EXIT_CODE_RE = /(?:^|\n)\s*\[exit code\s*:\s*(-?\d+)\]\s*$/i
const OUTPUT_TRUNCATED_RE = /^\[(?:output truncated|truncated)\b/im
const INTERRUPTED_RE = /^\[(?:timed out\b|stopped:|killed by signal:|sandbox:|still running\b)/im
const FAILURE_MARKER_RE =
  /(?:⎯+\s*Failed Tests\s+[1-9]\d*|Test Files\s+[1-9]\d*\s+failed\b|Test Suites:\s*[1-9]\d*\s+failed\b|Tests:\s*[1-9]\d*\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=[1-9]\d*|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b|^(?:#|ℹ)\s*fail\s+[1-9]\d*|^not ok\s+\d+)/m

/** Recover a single check from a bare invocation or a known output-only suffix. */
export function extractCleanVerificationCommand(rawCommand: string): string | undefined {
  const raw = rawCommand.trim()
  if (/[\r\n]/.test(raw)) return undefined
  const command = raw.replace(LOG_SLICE_RE, '').replace(/\s+2>&1$/, '').trimEnd()
  if (/[;|&<>()`]/.test(command) || command.endsWith('\\') || !VERIFICATION_START_RE.test(command)) return undefined
  return command
}

export interface VerificationTarget {
  readonly tool: string
  readonly command: string
  readonly cwd: string
  readonly options: Record<string, unknown>
  readonly sandboxMode: unknown
  readonly sandboxEnforcement: unknown
}

export interface ObservedVerification {
  readonly target: VerificationTarget
  readonly check: CheckCommandResult
  readonly needsFreshRun: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function isShellTool(name: string): boolean {
  return SHELL_TOOL_NAMES.has(name.toLowerCase())
}

export function sameVerificationTarget(a: VerificationTarget, b: VerificationTarget): boolean {
  return a.tool === b.tool && a.command === b.command && pathKey(a.cwd) === pathKey(b.cwd)
    && a.sandboxMode === b.sandboxMode && a.sandboxEnforcement === b.sandboxEnforcement
    && isDeepStrictEqual(a.options, b.options)
}

export function observeVerification(
  exec: Pick<ToolExecution, 'name' | 'arguments'>,
  result: Readonly<ToolExecutionResult>,
  sessionCwd: string,
  durationMs = 0,
): ObservedVerification | undefined {
  if (result.isError) return undefined
  const args = record(exec.arguments)
  if (!args || !NATIVE_SHELL_TOOLS.has(exec.name) || typeof args.command !== 'string'
      || args.cwd !== undefined || args.sandbox_permissions !== undefined) return undefined
  const raw = args.command
  if (!raw.trim()) return undefined
  const command = extractCleanVerificationCommand(raw)
  if (!command) return undefined
  const outputWrapped = raw.trim() !== command

  const value = record(result.value)
  const sandbox = record(value?.sandbox)
  const text = result.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n')
  if (
    args.run_in_background === true || value?.kind === 'background' || value?.kind === 'promoted'
    || value?.timedOut === true || value?.aborted === true || value?.stopped !== undefined || typeof value?.signal === 'string'
    || sandbox?.denied || sandbox?.runnerFailed || INTERRUPTED_RE.test(text)
  ) return undefined

  const stdout = record(value?.stdout)
  const stderr = record(value?.stderr)
  const rawOutput = [stdout?.text, stderr?.text]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n') || text
  const exitCode = typeof value?.exitCode === 'number' && Number.isInteger(value.exitCode) ? value.exitCode : null
  const reportedExit = EXIT_CODE_RE.exec(text)?.[1]
  const failed = (exitCode !== null && exitCode !== 0)
    || ((exitCode === null || outputWrapped) && reportedExit !== undefined && Number(reportedExit) !== 0)
    || FAILURE_MARKER_RE.test(stripVTControlCharacters(rawOutput))
  // A clipped pipeline can return the filter's exit code. Only a bare check can prove a pass.
  if (!failed && (exitCode !== 0 || outputWrapped)) return undefined

  const workdir = [value?.cwd, args.workdir]
    .find((dir): dir is string => typeof dir === 'string' && dir.length > 0)
  const cwd = resolve(sessionCwd, workdir ?? '.')

  const { command: _command, workdir: _workdir, timeoutMs: _timeout, description: _description,
    run_in_background: _background, ...options } = args
  const outputTruncated = Boolean(stdout?.truncated || stderr?.truncated || OUTPUT_TRUNCATED_RE.test(text))
  return {
    target: { tool: exec.name, command, cwd, options, sandboxMode: sandbox?.mode, sandboxEnforcement: sandbox?.enforcement },
    check: {
      command,
      passed: !failed,
      exitCode: exitCode ?? (reportedExit === undefined ? null : Number(reportedExit)),
      timedOut: false,
      signalName: null,
      durationMs,
      rawOutput,
      ...(outputTruncated ? { outputTruncated: true } : {}),
      failureScore: countFailuresInOutput(rawOutput, !failed),
      summaryLines: extractVerificationReceiptLines(rawOutput, !failed),
    },
    needsFreshRun: outputWrapped || outputTruncated,
  }
}

type VerificationReplay = {
  readonly contexts: readonly UserMessage[]
} & ({ readonly check: CheckCommandResult; readonly issue?: never } | { readonly check?: never; readonly issue: string })

export async function replayVerification(
  tools: ToolsService,
  agent: NonNullable<ToolExecution['agent']>,
  target: VerificationTarget,
  callId: ToolCallId,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VerificationReplay> {
  const started = performance.now()
  const args = {
    ...target.options,
    command: target.command,
    workdir: target.cwd,
    timeoutMs,
    description: 'Re-run the active verification check',
  }
  try {
    const deadline = AbortSignal.timeout(Math.trunc(timeoutMs))
    const batch = await tools.execute({
      agent,
      signal: AbortSignal.any([signal, deadline]),
      calls: [{ type: 'tool-call', id: callId, name: target.tool, arguments: JSON.stringify(args) }],
    })
    const result = batch.results.find((entry) => entry.callId === callId)?.result
    const contexts = batch.additionalContexts
    if (deadline.aborted) return { contexts, issue: 'the automatic verification timed out' }
    if (result?.isError) return { contexts, issue: result.error.info?.code ?? result.error.message }

    const value = record(result?.value)
    if (value?.kind === 'promoted' && typeof value.jobId === 'string') {
      return { contexts, issue: `inspect the result of the running DSH job ${value.jobId}` }
    }
    const observed = result && observeVerification(
      { name: target.tool, arguments: args }, result, target.cwd, Math.round(performance.now() - started),
    )
    if (value?.kind === 'foreground' && typeof value.cwd === 'string'
        && observed && sameVerificationTarget(target, observed.target)) {
      return { contexts, check: observed.check }
    }
    return { contexts, issue: 'DSH did not confirm a completed result in the original working directory and sandbox mode' }
  } catch {
    return { contexts: [], issue: 'the DSH tool executor could not run the check' }
  }
}
