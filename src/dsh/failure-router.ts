import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../graphs/fix-loop/checks.js'
import type { CheckCommandResult } from '../graphs/fix-loop/types.js'
import { cleanBuildLog } from '../graphs/triage/cleaner.js'
import { parseAndClusterErrors } from '../graphs/triage/parsers.js'
import { loadCheckPreset } from '../tools/check-presets.js'
import { resolveOffloadToolCwd } from '../tools/context.js'
import { registerAutomaticRepair } from './automatic-repair.js'
import type { CheckHistory } from './check-history.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-fix-loop-router': {
      readonly kind: 'dsh-fix-loop-router'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'sh', 'shell', 'exec', 'terminal', 'run_command'])
const OFFLOAD_TOOL_NAMES = new Set(['offload_fix_loop'])
const MUTATING_TOOL_NAMES = new Set(['edit', 'write', 'patch', 'apply_patch', ...OFFLOAD_TOOL_NAMES])
const FRESH_CHECK_TTL_MS = 60_000

const VERIFICATION_CMD_RE =
  /\b(?:vitest|jest|mocha|ava|tap|pytest|unittest|tsc|typecheck|eslint|oxlint|biome|flake8|mypy|ruff|pyright|pylint)\b|\bnode\s+(?:--test\b|[\w./\\-]*?(?:check|verify|gate|test|lint|build)[\w./\\-]*\.[cm]?[jt]s\b)|\b(?:cargo\s+(?:test|check|build|clippy)|go\s+(?:test|build|vet)|mvn\s+(?:test|compile|verify|package)|(?:gradle|\.?\/?gradlew)\s+(?:test|check|build)|(?:pnpm|npm|yarn|bun)\s+(?:run\s+|exec\s+)?(?:test|build|typecheck|check|lint|tsc|vitest|jest|eslint))\b/i

const DIRECT_VERIFICATION_RE = new RegExp(
  '^(?:(?:python(?:3)?|py)\\s+-m\\s+(?=pytest\\b|unittest\\b))?(?:' + VERIFICATION_CMD_RE.source + ')(?=\\s|$)',
  'i',
)

/**
 * Exit status as it actually reaches the router: DSH's shell tools report `EXIT_CODE=1` in the
 * result text, test fixtures use `[exit code: 1]`, and PowerShell wrappers commonly print
 * `[exit: 1]`, `EXIT=1`, `EXIT: 1`, `ExitCode: 1`, or `[check exit: 1]` via `$LASTEXITCODE`.
 * Anchoring to line start prevents mid-line test descriptions from false-matching.
 */
const EXIT_CODE_RE = /(?:^|\r?\n)\s*(?:\[[\w -]{0,16})?\bexit(?:[ _]?code)?\s*[:=]\s*(-?\d+)\b/i
const OUTPUT_TRUNCATED_RE = /^\[(?:output truncated|truncated)\b/im
const INTERRUPTED_RE = /^\[(?:timed out\b|stopped:|killed by signal:|sandbox:)/im
const FAILURE_MARKER_RE =
  /(?:⎯+\s*Failed Tests\s+\d+|Test Files\s+\d+\s+failed\b|Test Suites:\s*\d+\s+failed\b|Tests:\s*\d+\s+failed\b|error TS\d{4}:|error\[E\d{4}\]:|^=+\s*FAILURES\s*=+|^FAILED\s+\S+\.py\b|^FAILED\s+\((?:failures|errors)=\d+|^---\s+FAIL:\s+\S+|\[ERROR\]\s+COMPILATION ERROR|\bBUILD FAILED\b|^#\s*fail\s+[1-9]\d*|^ℹ\s*fail\s+[1-9]\d*|^not ok\s+\d+)/m

/** Strip trailing log-slicing pipes/wrappers (e.g. `2>&1 | Select-Object -Last 150`) to recover a clean check command. */
export function extractCleanVerificationCommand(rawCommand: string): string | undefined {
  const singleLine = rawCommand.replace(/\r?\n/g, ' ').trim()
  if (!singleLine || !VERIFICATION_CMD_RE.test(singleLine)) return undefined

  // Inspect each chained statement (`;`, `&&`) so leading read-only listings like
  // `Get-ChildItem; node check.js` do not hide the verification command.
  for (const stmt of singleLine.split(/\s*(?:;|&&)\s*/)) {
    const withoutPipe = stmt
      .replace(/\s*2>&1\s*\|\s*.*$/i, '')
      .replace(/\s*\|\s*(?:Select-Object|Select-String|Out-String|Tee-Object|head|tail|grep|rg|less|more|cat)\b.*$/i, '')
      .replace(/\s*2>&1\s*$/i, '')
      .replace(/\s*>\s*\S+\s*$/i, '')
      .trim()
    if (withoutPipe && VERIFICATION_CMD_RE.test(withoutPipe)) return withoutPipe
  }
  return undefined
}

function commandKey(cwd: string, command: string): string {
  return JSON.stringify([cwd, command.trim()])
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function extractTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

function extractShellCommand(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const rec = args as Record<string, unknown>
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof rec[key] === 'string' && rec[key].trim().length > 0) {
      return rec[key]
    }
  }
  return undefined
}

function changedPaths(tool: string, value: Record<string, unknown> | undefined, args: Record<string, unknown> | undefined): string[] | undefined {
  const paths = OFFLOAD_TOOL_NAMES.has(tool) ? value?.modifiedFiles : value?.affectedPaths
  if (Array.isArray(paths)) return paths.filter((path): path is string => typeof path === 'string')
  const path = value?.path ?? args?.file_path ?? args?.path
  if (typeof path !== 'string') return
  return typeof value?.after === 'string' && value.before === value.after ? [] : [path]
}

function withCheckNotice(decision: PostToolDecision, text: string | undefined): PostToolDecision {
  if (!text) return decision
  const notice = createUserMessage({
    source: { kind: 'dsh-fix-loop-router', form: 'notice', summary: 'Earlier project check results' },
    content: [{ type: 'text', text }],
  })
  return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), notice] }
}

interface CachedFailedCheckEntry {
  readonly capturedAt: number
  readonly result: CheckCommandResult
}

/**
 * Short-lived shell failures keyed by session, working directory and exact command.
 * Only the initial repair diagnosis consumes this evidence.
 */
export class RecentFailedCheckCache {
  private readonly bySession = new Map<string, Map<string, CachedFailedCheckEntry>>()

  recordFailure(sessionKey: string, cwd: string, command: string, rawOutput: string, exitCode: number): void {
    // Only preserve failures with diagnostic evidence the repair graph can use.
    const cleaned = cleanBuildLog(rawOutput).cleaned
    const parsed = parseAndClusterErrors(cleaned, 30)
    if (parsed.parsedErrorCount === 0 && !FAILURE_MARKER_RE.test(cleaned)) {
      return
    }

    const failureScore = Math.max(1, countFailuresInOutput(rawOutput, false))
    const entry: CachedFailedCheckEntry = {
      capturedAt: Date.now(),
      result: {
        command,
        passed: false,
        exitCode,
        observation: `exit=${exitCode} in earlier shell run`,
        timedOut: false,
        signalName: null,
        durationMs: 0,
        rawOutput,
        failureScore,
        summaryLines: extractVerificationReceiptLines(rawOutput),
      },
    }

    let sessMap = this.bySession.get(sessionKey)
    if (!sessMap) {
      sessMap = new Map()
      this.bySession.set(sessionKey, sessMap)
    }
    sessMap.set(commandKey(cwd, command), entry)
  }

  forgetFailure(sessionKey: string, cwd: string, command: string): void {
    this.bySession.get(sessionKey)?.delete(commandKey(cwd, command))
  }

  getFreshMap(sessionKey: string, cwd: string, commands: readonly string[]): ReadonlyMap<string, CheckCommandResult> {
    const sessMap = this.bySession.get(sessionKey)
    if (!sessMap || sessMap.size === 0) return new Map()
    const now = Date.now()
    const matched = new Map<string, CheckCommandResult>()
    for (const cmd of commands) {
      const key = commandKey(cwd, cmd)
      const hit = sessMap.get(key)
      if (hit && now - hit.capturedAt <= FRESH_CHECK_TTL_MS) {
        matched.set(cmd, { ...hit.result, command: cmd })
      } else if (hit) {
        sessMap.delete(key)
      }
    }
    return matched
  }

  invalidate(sessionKey: string): void {
    this.bySession.delete(sessionKey)
  }
}

/**
 * Lightweight, zero-compression DSH `tools/post-execute` router:
 * - Never alters shell stdout/stderr and never mutates the system prompt (Prefix KV Cache 100% intact).
 * - Caches freshly observed failing verification outputs (invalidated on any edit/write) so
 *   `offload_fix_loop` does not waste 5-10s re-running commands that just failed.
 * - Attaches one official DSH `additionalContexts` notice immediately after a failing check so the
 *   main agent delegates directly to `offload_fix_loop`.
 */
export function registerFailingCheckRouter(ctx: Context, cache?: RecentFailedCheckCache, history?: CheckHistory): void {
  const lastHintBySession = new Map<string, { key: string; at: number }>()
  const recentReadsBySession = new Map<string, Map<string, number>>()
  const scheduleRepair = cache && registerAutomaticRepair(ctx, cache)

  const recordRead = (sessionKey: string, filePath: string): void => {
    const norm = filePath.replace(/\\/g, '/').toLowerCase()
    let map = recentReadsBySession.get(sessionKey)
    if (!map) {
      map = new Map()
      recentReadsBySession.set(sessionKey, map)
    }
    map.set(norm, Date.now())
  }

  const wasSingleFileRecentlyRead = (sessionKey: string, text: string): boolean => {
    const map = recentReadsBySession.get(sessionKey)
    if (!map || map.size === 0) return false
    const parsed = parseAndClusterErrors(cleanBuildLog(text).cleaned, 5)
    const files = new Set<string>()
    for (const c of parsed.clusters) {
      for (const loc of c.locations) {
        if (loc.file) files.add(loc.file.replace(/\\/g, '/').toLowerCase())
      }
    }
    if (files.size !== 1) return false
    const onlyFile = [...files][0]!
    const siblingImpl = onlyFile.replace(/[._-](?:test|spec)(\.[^/]+)$/i, '$1')
    const now = Date.now()
    for (const [readPath, ts] of map) {
      if (now - ts > 30_000) continue
      if (readPath.endsWith(onlyFile) || readPath.endsWith(siblingImpl)) {
        return true
      }
    }
    return false
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    let decision = await next()
    const sessionKey = exec.agent?.session?.id ?? '__default__'

    if (exec.name === 'read' && exec.arguments && typeof exec.arguments === 'object') {
      const fp = (exec.arguments as Record<string, unknown>)['file_path'] ?? (exec.arguments as Record<string, unknown>)['path']
      if (typeof fp === 'string' && fp.trim().length > 0) {
        recordRead(sessionKey, fp.trim())
      }
      return decision
    }

    // Any file-mutating tool immediately invalidates cached check failures for this session
    if (MUTATING_TOOL_NAMES.has(exec.name)) {
      cache?.invalidate(sessionKey)
      const run = history?.take(exec)
      if (history && decision.kind === 'accept' && !exec.signal.aborted) {
        const value = record(decision.value ?? result.value)
        const args = record(exec.arguments)
        const workspace = resolve(resolveOffloadToolCwd(ctx, exec))
        const offload = OFFLOAD_TOOL_NAMES.has(exec.name)
        const cwd = run?.cwd ?? resolve(workspace, offload && typeof args?.cwd === 'string' ? args.cwd : '.')
        const paths = result.isError ? undefined : changedPaths(exec.name, value, args)?.map(file => resolve(cwd, file))
        const evidence = result.isError ? undefined : run
        decision = withCheckNotice(decision, history.afterChange(sessionKey, workspace, paths, evidence))
        if (evidence) history.remember(sessionKey, evidence.cwd, evidence.runs)
      }
      if (OFFLOAD_TOOL_NAMES.has(exec.name) && decision.kind === 'accept' && !result.isError) {
        const value = decision.value ?? result.value
        if (value && typeof value === 'object' && !Array.isArray(value) && value['resolved'] === true) {
          const text =
            'The offload receipt is final verification for its listed commands. Do not re-run commands already marked PASS in the receipt or re-read modified files just to double-check them. When the receipt covers the user’s request, perform only any remaining requested post-check action (such as writing an output file from the receipt stdout) and give the final answer from the reported fixes, test counts, and snapshot diff. Run a check only for a scope still required by the request.'
          const notice = createUserMessage({
            source: {
              kind: 'dsh-fix-loop-router',
              form: 'notice',
              summary: 'Offload verification completed',
            },
            content: [{ type: 'text', text }],
          })
          return {
            ...decision,
            additionalContexts: [...(decision.additionalContexts ?? []), notice],
          }
        }
      }
      return decision
    }

    if (!SHELL_TOOL_NAMES.has(exec.name)) return decision
    if (decision.kind !== 'accept') return decision
    if (!ctx.tools.get('offload_fix_loop', exec.agent)) return decision

    const rawCmd = extractShellCommand(exec.arguments)
    const cleanCmd = rawCmd && extractCleanVerificationCommand(rawCmd)
    // Sliced or compound calls can change the workspace or report a different exit status.
    const plain = cleanCmd && rawCmd?.trim() === cleanCmd && !/[\r\n;|&<>]/.test(cleanCmd)
    if (!plain) cache?.invalidate(sessionKey)
    if (!cleanCmd && !history) return decision
    const value = record(decision.value ?? result.value)
    const args = record(exec.arguments)
    const workdir = [value?.cwd, args?.workdir, args?.cwd].find((path): path is string => typeof path === 'string' && path.length > 0)
    const sessionCwd = resolve(resolveOffloadToolCwd(ctx, exec))
    const cwd = resolve(sessionCwd, workdir ?? '.')
    if (plain && cleanCmd) cache?.forgetFailure(sessionKey, cwd, cleanCmd)
    const text = extractTextFromBlocks(result.content)
    const sandbox = record(value?.sandbox)
    if (result.isError || exec.signal.aborted || value?.kind === 'background' || value?.kind === 'promoted'
      || value?.timedOut === true || value?.aborted === true || value?.stopped !== undefined || typeof value?.signal === 'string'
      || sandbox?.denied || sandbox?.runnerFailed || INTERRUPTED_RE.test(text)) {
      return withCheckNotice(decision, history?.afterChange(sessionKey, sessionCwd, undefined))
    }

    const direct = plain && cleanCmd && !/[\x60$]/.test(cleanCmd) && DIRECT_VERIFICATION_RE.test(cleanCmd)
    if (history) {
      // A wrapper can hide a failing subprocess. Remember only direct checks with a structured exit status.
      if (direct && typeof value?.exitCode === 'number' && Number.isInteger(value.exitCode)) {
        history.remember(sessionKey, cwd, [{
          command: cleanCmd, exitCode: value.exitCode, passed: value.exitCode === 0 && !FAILURE_MARKER_RE.test(text),
        }])
      } else if (!/^git (?:status(?: --short)?|diff(?: --stat)?)$/i.test(rawCmd?.trim() ?? '')) {
        decision = withCheckNotice(decision, history.afterChange(sessionKey, sessionCwd, undefined))
      }
    }
    if (!cleanCmd) return decision

    const exitMatch = EXIT_CODE_RE.exec(text)
    const reportedExit = exitMatch?.[1] !== undefined ? Number(exitMatch[1]) : undefined
    const structuredExit = typeof value?.exitCode === 'number' && Number.isInteger(value.exitCode) ? value.exitCode : undefined
    // Compound shell wrappers like `node check.js; Write-Output "[exit: $LASTEXITCODE]"` return structuredExit=0
    // because the trailing print succeeded, while surfacing the check's non-zero exit code in stdout.
    const exitCode = !plain && structuredExit === 0 && reportedExit !== undefined && Number.isInteger(reportedExit) && reportedExit !== 0
      ? reportedExit
      : (structuredExit ?? reportedExit)
    const failedExit = exitCode !== undefined && Number.isInteger(exitCode) && exitCode !== 0
    const key = commandKey(cwd, cleanCmd)
    if (!failedExit && !FAILURE_MARKER_RE.test(text)) {
      if (plain && exitCode === 0 && lastHintBySession.get(sessionKey)?.key === key) {
        lastHintBySession.delete(sessionKey)
      }
      return decision
    }

    const truncated = record(value?.stdout)?.truncated || record(value?.stderr)?.truncated || OUTPUT_TRUNCATED_RE.test(text)
    if (plain && failedExit && !truncated) {
      cache?.recordFailure(sessionKey, cwd, cleanCmd, text, exitCode)
    }

    const failureCount = countFailuresInOutput(text, false)
    // Skip offloading when there is only 1 failure and the main agent JUST read that exact file (1-step direct edit is faster!)
    if (failureCount <= 1 && wasSingleFileRecentlyRead(sessionKey, text)) {
      return decision
    }
    const preset = plain ? await loadCheckPreset(cwd, 'check', exec.signal).catch(() => undefined) : undefined
    if (exec.signal.aborted) return decision

    const matchesPreset = preset?.includes(cleanCmd) === true
    const repairArgs = {
      ...(matchesPreset ? { preset: 'check' } : { commands: [cleanCmd] }),
      mode: 'repair',
      ...(cwd === sessionCwd ? {} : { cwd }),
      goal: 'Diagnose and fix the requested implementation failures without modifying test files',
    }
    const noticeText = [
      `[dsh-fix-loop] Failing verification check detected (\`${cleanCmd}\`, ~${failureCount} failure${failureCount === 1 ? '' : 's'}).`,
      'When the user requests a repair and this result still applies to the current files, call `offload_fix_loop` next, before further reads or edits.',
      `\`${JSON.stringify(repairArgs)}\``,
      matchesPreset
        ? 'Use the matching preset above for a requested project check suite. Pass the exact failing command in commands for a narrower repair.'
        : 'Include any other checks the user requires in commands.',
      'For verification-only requests, report this failure and use verify mode for remaining checks. If a later run passed, use that result. Finish when current results or the repair receipt cover the requested checks.',
    ].join('\n')

    const notice: UserMessage = createUserMessage({
      source: {
        kind: 'dsh-fix-loop-router',
        form: 'notice',
        summary: boundContextSummary(`Verification failed (~${failureCount}); offload_fix_loop available`),
      },
      content: [{ type: 'text', text: noticeText }],
    })

    const scheduled = direct && failedExit && !truncated && typeof value?.exitCode === 'number'
      && scheduleRepair?.(exec.agent, { command: cleanCmd, cwd, noticeId: notice.id })
    const now = Date.now()
    const prev = lastHintBySession.get(sessionKey)
    if (!scheduled && prev?.key === key && now - prev.at < 20_000) return decision
    lastHintBySession.set(sessionKey, { key, at: now })

    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), notice],
    }
  })
}
