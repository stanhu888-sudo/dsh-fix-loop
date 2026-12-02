import { resolve } from 'node:path'
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult, ToolsService } from '@deepseek-ai/dsh-tools'
import { pathKey } from '../graphs/scoped-files.js'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../graphs/verify-loop/checks.js'
import type { CheckCommandResult } from '../graphs/verify-loop/types.js'

const NATIVE_SHELL_TOOLS = new Set(['pwsh', 'bash'])
const LOG_SLICE_RE =
  /\s+(?:2>&1\s*)?\|\s*(?:Select-Object\s+-(?:First|Last)\s+\d+|Out-String(?:\s+(?:-Width\s+\d+|-Stream))*|(?:head|tail)(?:\s+(?:-n\s+\d+|-\d+|--lines=\d+))?)\s*$/i
const EXIT_CODE_RE = /(?:^|\n)\s*\[exit code\s*:\s*(-?\d+)\]\s*$/i
const OUTPUT_TRUNCATED_RE = /^\[(?:output truncated|truncated)\b/im
const INTERRUPTED_RE = /^\[(?:timed out\b|stopped:|killed by signal:|sandbox:|still running\b)/im
const FAILURE_MARKER_RE =
  /(?:⎯+\s*Failed Tests\s+[1-9]\d*|Test Files\s+[1-9]\d*\s+failed\b|Test Suites:\s*[1-9]\d*\s+failed\b|Tests:\s*[1-9]\d*\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=[1-9]\d*|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b|^(?:#|ℹ)\s*fail\s+[1-9]\d*|^not ok\s+\d+|^Found [1-9]\d* errors?\b|[1-9]\d* files? would be reformatted|\bError: (?:Invalid|Unsupported|Missing)|^Dockerfile:\d+\s*$)/m

export interface ShellTarget {
  readonly tool: string
  readonly command: string
  readonly cwd: string
  readonly options: Record<string, unknown>
  readonly sandboxMode: unknown
  readonly sandboxEnforcement: unknown
}

export interface ShellObservation {
  readonly target: ShellTarget
  readonly words: readonly string[]
  readonly output: string
  readonly exitCode: number | null
  readonly reportedExit: number | null
  readonly clipped: boolean
  readonly truncated: boolean
  readonly foreground: boolean
  readonly durationMs?: number
  readonly timedOut?: true
  readonly issue?: string
}

export interface ObservedVerification {
  readonly check: CheckCommandResult
  readonly needsFreshRun: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** A deliberately small static subset of Shell syntax, shared by every matcher and replay. */
export function shellWords(command: string): string[] | undefined {
  if (command.length > 4096 || /[\x00-\x08\x0a-\x1f\x7f;|&<>()`$]/.test(command) || command.endsWith('\\')) return undefined
  const words: string[] = []
  const token = /(?:[^ \t"']+|"[^"]*"|'[^']*')+/y
  for (let offset = 0; offset < command.length;) {
    if (command[offset] === ' ' || command[offset] === '\t') {
      offset++
      continue
    }
    token.lastIndex = offset
    const word = token.exec(command)?.[0]
    if (!word) return undefined
    words.push(word.replace(/["']/g, ''))
    offset = token.lastIndex
  }
  return words.length ? words : undefined
}

const ENV_ASSIGNMENT = /^[a-z_]\w*=[^\s]+$/i

function commandShape(words: readonly string[]) {
  let offset = 0
  while (ENV_ASSIGNMENT.test(words[offset] ?? '')) offset++
  let executable = (words[offset] ?? '').toLowerCase().replace(/\.(?:cmd|exe)$/, '')
  let args = words.slice(offset + 1)
  let directory: string | undefined
  if (/^(?:pnpm|npm|yarn|bun)$/.test(executable)) {
    if (/^(?:-C|--dir|--prefix)$/.test(args[0] ?? '')) {
      directory = args[1]
      args = args.slice(2)
    }
    if (args[0] !== 'exec' && args[0] !== 'x') return { executable, args, directory, packageManager: true }
    executable = (args[1] ?? '').toLowerCase()
    args = args.slice(2)
  } else if (executable === 'npx') {
    if (args[0] === '--no-install') args = args.slice(1)
    executable = (args[0] ?? '').toLowerCase()
    args = args.slice(1)
  } else if (executable === 'uv' && args[0] === 'run') {
    executable = (args[1] ?? '').toLowerCase()
    args = args.slice(2)
  }
  if (/^python3?$/.test(executable) && args[0] === '-m') {
    executable = (args[1] ?? '').toLowerCase()
    args = args.slice(2)
  }
  if (executable === 'terraform' && args[0]?.startsWith('-chdir=')) {
    directory = args[0].slice('-chdir='.length)
    args = args.slice(1)
  }
  return { executable, args, directory, packageManager: false }
}

export function commandDirectory(words: readonly string[], cwd: string): string {
  const { directory } = commandShape(words)
  return resolve(cwd, directory ?? '.')
}

const MUTATING_OPTIONS = /^(?:--(?:fix|write|watch|push|upload|output-dir|autofix)(?:=|$)|-w$|-(?:out|generate-config-out)(?:=|$))/i
const CHECK_SCRIPT = /^(?:[\w./\\ -]+[\\/])?[\w.-]*(?:check|verify|validate|gate|test|lint|build|schema|openapi)[\w.-]*\.(?:[cm]?[jt]s|py)$/i
const LOCAL_SCRIPT = /^[\w./\\ -]+\.(?:[cm]?[jt]s|py)$/i
const CHECK_TOOL = /^(?:vitest|jest|mocha|ava|tap|pytest|unittest|playwright|tsc|typecheck|eslint|oxlint|biome|flake8|mypy|ruff|pyright|pylint|golangci-lint|vite|webpack|tsup|rollup|esbuild|semgrep|terraform|helm|docker|ajv|spectral|redocly|swagger-cli)$/

function verificationWords(words: readonly string[], custom = false): boolean {
  const { executable, args, packageManager } = commandShape(words)
  const verb = (args[0] ?? '').toLowerCase()
  if (args.some((arg) => MUTATING_OPTIONS.test(arg))) return false
  if (packageManager) {
    const script = (verb === 'run' ? args[1] : verb) ?? ''
    if (custom && verb === 'run') {
      return /^[\w][\w:.-]*$/.test(script)
        && !/(?:^|[:._-])(?:apply|deploy|destroy|exec|install|migrate|publish|push|release|remove|uninstall)(?:$|[:._-])/i.test(script)
    }
    return /^(?:test|build|typecheck|check|lint|tsc|vitest|jest|eslint|validate)(?::[\w.-]+)?$/.test(script)
      || CHECK_TOOL.test(script) && verificationWords([script, ...args.slice(verb === 'run' ? 2 : 1)])
  }
  if (executable === 'node' && verb === '--test') return true
  if (/^(?:node|python3?|py|tsx|bun)$/.test(executable)) return (custom ? LOCAL_SCRIPT : CHECK_SCRIPT).test(args[0] ?? '')
  if (executable === 'cargo') return /^(?:test|check|build|clippy)$/.test(verb)
  if (executable === 'go') return /^(?:test|build|vet)$/.test(verb)
  if (executable === 'mvn') return /^(?:test|compile|verify|package)$/.test(verb)
  if (/^(?:gradle|\.?\/?gradlew)$/.test(executable)) return /^(?:test|check|build)$/.test(verb)
  if (executable === 'ruff') return verb === 'check' || (verb === 'format' && args.includes('--check'))
  if (executable === 'biome') return /^(?:check|ci|lint)$/.test(verb) || verb === 'format'
  if (executable === 'golangci-lint') return verb === 'run'
  if (executable === 'vite') return verb === 'build'
  if (executable === 'webpack') return !/^(?:serve|watch)$/.test(verb)
  if (executable === 'semgrep') return !verb || verb.startsWith('-') || /^(?:scan|test)$/.test(verb)
  if (executable === 'terraform') return /^(?:validate|plan)$/.test(verb)
  if (executable === 'helm') return /^(?:template|lint)$/.test(verb)
  if (executable === 'docker') return verb === 'build' && !args.some((arg) => /^(?:--output|-o)(?:=|$)/.test(arg))
  if (/^(?:ajv|spectral|redocly|swagger-cli)$/.test(executable)) return /^(?:validate|lint|test)$/.test(verb)
  return CHECK_TOOL.test(executable)
}

function cleanCommand(raw: string) {
  if (/[\r\n]/.test(raw)) return undefined
  const original = raw.trim()
  const command = original.replace(LOG_SLICE_RE, '').replace(/\s+2>&1$/, '').trimEnd()
  const words = shellWords(command)
  return words && { command, words, clipped: original !== command }
}

export function extractCleanVerificationCommand(rawCommand: string): string | undefined {
  const clean = cleanCommand(rawCommand)
  return clean && verificationWords(clean.words) ? clean.command : undefined
}

export function isVerificationCommand(rawCommand: string, custom = false): boolean {
  const clean = cleanCommand(rawCommand)
  return Boolean(clean && !clean.clipped && verificationWords(clean.words, custom))
}

export function canonicalCheckKey(words: readonly string[]): string {
  const { executable, args, directory, packageManager } = commandShape(words)
  if (packageManager) {
    const env = words.slice(0, words.findIndex((word) => !ENV_ASSIGNMENT.test(word)))
    const normalized = args[0]?.toLowerCase() === 'run' && args.length >= 2 ? args.slice(1) : args
    return [...env, executable, directory ?? '', ...normalized].join('\0')
  }
  return words.join('\0')
}

export function isFastStaticCheck(words: readonly string[]): boolean {
  const { executable, args, packageManager } = commandShape(words)
  const verb = (args[0] ?? '').toLowerCase()
  if (packageManager) {
    const script = (verb === 'run' ? args[1] : verb) ?? ''
    return /^(?:typecheck|lint|tsc|eslint|check|build|validate)(?::[\w.-]+)?$/i.test(script)
  }
  if (executable === 'cargo') return /^(?:check|clippy|build)$/.test(verb)
  if (executable === 'go') return /^(?:vet|build)$/.test(verb)
  return /^(?:tsc|typecheck|eslint|oxlint|biome|flake8|mypy|ruff|pyright|pylint|golangci-lint|vite|webpack|tsup|rollup|esbuild|semgrep|terraform|helm|ajv|spectral|redocly|swagger-cli)$/.test(executable)
}

/** Package.json script name that must exist when the command invokes a script rather than a known CLI binary. */
export function requiredPackageScript(words: readonly string[]): string | undefined {
  const { args, packageManager } = commandShape(words)
  if (!packageManager) return undefined
  const verb = (args[0] ?? '').toLowerCase()
  if (verb === 'run') return args[1] || undefined
  return verb && !CHECK_TOOL.test(verb) ? verb : undefined
}

/** True when `sub` is a narrower target of `sup` (e.g. `node --test a.test.js` vs `node --test`). */
export function isSubsetCheckCommand(sub: readonly string[], sup: readonly string[]): boolean {
  if (!sup.length || sub.length <= sup.length) return false
  if (!sup.every((word, index) => word === sub[index])) return false
  return sub.slice(sup.length).some((arg) => !arg.startsWith('-'))
}

const PROMPT_NEGATION = /(?:\b(?:do not|don't|never|without|skip|avoid|except|no)\b|不要|不用|别跑|不要跑|禁止|无需|不要运行)/i

/** Respect requests that expressly narrow which checks should run. */
export function restrictsInferredChecks(prompt: string): boolean {
  if (/\b(?:do not|don't|never|without|only)\s+(?:run(?:ning)?|test|check|lint|verify|type[- ]?check|build)\b/i.test(prompt)
    || /\b(?:skip|only)\s+(?:the\s+)?(?:tests?|checks?|lint(?:ing)?|type[- ]?check(?:ing)?|build)\b|\b(?:tests?|checks?|lint|type[- ]?check|build)\s+only\b/i.test(prompt)
    || /(?:只|仅)(?:跑|执行|运行|验证)|(?:别|不用|不要|无需|不必|禁止)(?:再)?(?:跑|执行|运行|测试|检查)|跳过(?:测试|检查|构建|验证|类型检查)/.test(prompt)) {
    return true
  }
  const tickRestriction = /(?:\b(?:skip|only)\s+(?:the\s+)?|跳过\s*)`([^`\r\n]{2,200})`/gi
  for (let match = tickRestriction.exec(prompt); match; match = tickRestriction.exec(prompt)) {
    if (extractCleanVerificationCommand(match[1] ?? '')) return true
  }
  return false
}

/** Extract clean, non-negated verification commands explicitly named in backticks in the user prompt. */
export function extractPromptVerificationCommands(prompt: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const tick = /`([^`\r\n]{2,200})`/g
  for (let match = tick.exec(prompt); match; match = tick.exec(prompt)) {
    const raw = match[1]?.trim() ?? ''
    const clean = extractCleanVerificationCommand(raw)
    if (!clean || clean !== raw) continue
    const before = prompt.slice(Math.max(0, match.index - 56), match.index)
    const clause = before.split(/[.!?;。\n]/).at(-1) ?? before
    if (PROMPT_NEGATION.test(clause)) continue
    const words = shellWords(clean)
    if (!words) continue
    const key = canonicalCheckKey(words)
    if (seen.has(key)) continue
    seen.add(key)
    found.push(clean)
    if (found.length >= 4) break
  }
  return found
}

export function isShellTool(name: string): boolean {
  return NATIVE_SHELL_TOOLS.has(name)
}

export function sameShellContext(a: ShellTarget, b: ShellTarget): boolean {
  return a.tool === b.tool && pathKey(a.cwd) === pathKey(b.cwd)
    && a.sandboxMode === b.sandboxMode && a.sandboxEnforcement === b.sandboxEnforcement
    && isDeepStrictEqual(a.options, b.options)
}

export function sameShellTarget(a: ShellTarget, b: ShellTarget): boolean {
  return a.command === b.command && sameShellContext(a, b)
}

export function observeShell(
  exec: Pick<ToolExecution, 'name' | 'arguments'>,
  result: Readonly<ToolExecutionResult>,
  sessionCwd: string,
): ShellObservation | undefined {
  const args = record(exec.arguments)
  if (!args || !isShellTool(exec.name) || typeof args.command !== 'string'
      || args.cwd !== undefined || args.sandbox_permissions !== undefined) return undefined
  const clean = cleanCommand(args.command)
  if (!clean) return undefined

  const value = record(result.value)
  const sandbox = record(value?.sandbox)
  const text = result.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n')
  const stdout = record(value?.stdout)
  const stderr = record(value?.stderr)
  const output = [stdout?.text, stderr?.text]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n') || text
  const exitCode = Number.isInteger(value?.exitCode) ? value?.exitCode as number : null
  const reportedExit = EXIT_CODE_RE.exec(text)?.[1]
  const workdir = [value?.cwd, args.workdir]
    .find((dir): dir is string => typeof dir === 'string' && dir.length > 0)
  const cwd = resolve(sessionCwd, workdir ?? '.')
  const { command: _command, workdir: _workdir, timeoutMs: _timeout, description: _description,
    run_in_background: _background, ...options } = args
  const foreground = value?.kind === 'foreground' && typeof value.cwd === 'string'
  let issue: string | undefined
  if (result.isError) issue = result.error?.info?.code ?? result.error?.message ?? 'the DSH shell reported an error'
  else if (value?.timedOut === true) issue = 'the check timed out'
  else if (args.run_in_background === true || value?.kind === 'background' || value?.kind === 'promoted') {
    issue = typeof value?.jobId === 'string' ? `inspect the result of the running DSH job ${value.jobId}` : 'the check is running in the background'
  } else if (value?.aborted === true || value?.stopped !== undefined || typeof value?.signal === 'string'
    || sandbox?.denied || sandbox?.runnerFailed || INTERRUPTED_RE.test(text)) {
    issue = 'the DSH shell did not finish the check'
  }
  return {
    target: { tool: exec.name, command: clean.command, cwd, options, sandboxMode: sandbox?.mode, sandboxEnforcement: sandbox?.enforcement },
    words: clean.words,
    output,
    exitCode,
    reportedExit: reportedExit === undefined ? null : Number(reportedExit),
    clipped: clean.clipped,
    truncated: Boolean(stdout?.truncated || stderr?.truncated || OUTPUT_TRUNCATED_RE.test(text)),
    foreground,
    ...(value?.timedOut === true ? { timedOut: true } : {}),
    issue,
  }
}

export function verificationOutcome(shell: ShellObservation, durationMs = shell.durationMs ?? 0, custom = false): ObservedVerification | undefined {
  if (shell.issue || !verificationWords(shell.words, custom)) return undefined
  const { executable, args } = commandShape(shell.words)
  const planWithChanges = executable === 'terraform' && args[0] === 'plan' && args.includes('-detailed-exitcode')
    && shell.exitCode === 2 && !shell.clipped
  const failed = !planWithChanges && ((shell.exitCode !== null && shell.exitCode !== 0)
    || ((shell.exitCode === null || shell.clipped) && shell.reportedExit !== null && shell.reportedExit !== 0)
    || FAILURE_MARKER_RE.test(stripVTControlCharacters(shell.output)))
  if (!failed && (!planWithChanges && shell.exitCode !== 0 || shell.clipped)) return undefined
  return {
    check: {
      command: shell.target.command,
      passed: !failed,
      exitCode: shell.exitCode ?? shell.reportedExit,
      timedOut: false,
      signalName: null,
      durationMs,
      rawOutput: shell.output,
      ...(shell.truncated ? { outputTruncated: true } : {}),
      failureScore: countFailuresInOutput(shell.output, !failed),
      summaryLines: extractVerificationReceiptLines(shell.output, !failed),
    },
    needsFreshRun: shell.clipped || shell.truncated,
  }
}

export function allowsCustomReplay(shell: ShellObservation): boolean {
  return shell.foreground && !shell.clipped && !shell.issue && shell.exitCode !== null && verificationWords(shell.words, true)
}

/** Path operand of a direct script invocation. Package scripts use DSH's regular sandbox. */
export function localCheckScript(words: readonly string[]): string | undefined {
  const { executable, args, packageManager } = commandShape(words)
  return !packageManager && /^(?:node|python3?|py|tsx|bun)$/.test(executable)
    && LOCAL_SCRIPT.test(args[0] ?? '') ? args[0] : undefined
}

export type VerificationReplay = {
  readonly contexts: readonly UserMessage[]
} & (
  | { readonly check: CheckCommandResult; readonly issue?: never; readonly timedOut?: never; readonly deferred?: never }
  | { readonly check?: never; readonly issue: string; readonly timedOut?: true; readonly deferred?: true }
)

export async function replayVerification(
  tools: ToolsService,
  agent: NonNullable<ToolExecution['agent']>,
  target: ShellTarget,
  callId: ToolCallId,
  timeoutMs: number,
  signal: AbortSignal,
  custom: boolean,
): Promise<VerificationReplay> {
  const started = performance.now()
  const args = {
    ...target.options,
    command: target.command,
    workdir: target.cwd,
    timeoutMs,
    description: 'Re-run the active verification check',
  }
  const deadline = AbortSignal.timeout(timeoutMs)
  const timedOut = { issue: 'the automatic verification timed out', timedOut: true } as const
  try {
    const batch = await tools.execute({
      agent,
      signal: AbortSignal.any([signal, deadline]),
      calls: [{ type: 'tool-call', id: callId, name: target.tool, arguments: JSON.stringify(args) }],
    })
    const result = batch.results.find((entry) => entry.callId === callId)?.result
    const contexts = batch.additionalContexts
    if (deadline.aborted) return { contexts, ...timedOut }

    const shell = result && observeShell({ name: target.tool, arguments: args }, result, target.cwd)
    if (shell?.timedOut) return { contexts, ...timedOut }
    if (shell?.issue) return { contexts, issue: shell.issue }
    const observed = shell && verificationOutcome(shell, Math.round(performance.now() - started), custom)
    if (shell?.foreground && observed && sameShellTarget(target, shell.target)) return { contexts, check: observed.check }
    return { contexts, issue: 'DSH did not confirm a completed result in the original working directory and sandbox mode' }
  } catch {
    return deadline.aborted ? { contexts: [], ...timedOut } : { contexts: [], issue: 'the DSH tool executor could not run the check' }
  }
}
