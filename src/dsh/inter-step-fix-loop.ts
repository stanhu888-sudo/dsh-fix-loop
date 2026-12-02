import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ResolvedFixLoopConfig } from '../config.js'
import {
  detectNonCodeEnvironmentFailure,
  discoverTargetScope,
  expandDeepContext,
  extractLocalCheckScripts,
} from '../graphs/fix-loop/discover.js'
import { localizeFailures } from '../graphs/fix-loop/localize.js'
import type { CheckCommandResult } from '../graphs/fix-loop/types.js'
import { relativeFile, isPhysicalPath } from '../graphs/scoped-files.js'
import { cleanBuildLog } from '../graphs/triage/cleaner.js'
import { observeFilesInSession } from './fs-observe.js'
import { matchSessionKnownSources } from './session-sources.js'
import { isShellTool, observeVerification, replayVerification, sameVerificationTarget, type VerificationTarget } from './shell-command.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-fix-loop-router': {
      readonly kind: 'dsh-fix-loop-router'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const MUTATING_TOOL_NAMES = new Set(['edit', 'write', 'patch', 'apply_patch'])
const READ_ONLY_PROMPT_RE =
  /(?:(?:do\s+not|don't|never)\s+(?:edit|modify|change)\s+(?:any\s+)?(?:files|code)\b|只(?:运行|报告|检查)[^，。\n]{0,12}(?:不(?:要)?(?:修改|改动|修复)))/i
const REPAIR_INTENT_RE = /(?:修复|修好|fix\b|repair\b|解决|通过)/i

interface TurnState {
  turn: number
  readonly readOnlyTurn: boolean
  autoVerifyCount: number
  active?: ActiveVerification
}

interface ActiveVerification {
  readonly target: VerificationTarget
  pending?: { readonly check: CheckCommandResult; readonly needsFreshRun: boolean }
  editedSinceCheck: boolean
  failureScore: number
  discoveredOnce: boolean
  expandedOnce: boolean
  discoveredTargets: readonly string[]
  referenceFiles: readonly string[]
  expandedContextFiles: readonly string[]
  lastExec: ToolExecution
}

function notice(summary: string, text: string): UserMessage {
  return createUserMessage({
    source: { kind: 'dsh-fix-loop-router', form: 'notice', summary },
    content: [{ type: 'text', text }],
  })
}

function passNotice(check: CheckCommandResult, target: VerificationTarget): UserMessage {
  const lines = [
    `[dsh-fix-loop] Auto-verified \`${check.command}\`: PASS (exit=${check.exitCode}, ${(check.durationMs / 1000).toFixed(1)}s) via \`${target.tool}\` in \`${target.cwd}\`.`,
  ]
  if (check.summaryLines.length) {
    for (const line of check.summaryLines.slice(0, 4)) lines.push(`  ${line}`)
  } else if (check.rawOutput) {
    const tail = cleanBuildLog(check.rawOutput).cleaned.trim().split('\n').filter(Boolean).slice(-2)
    for (const line of tail) lines.push(`  ${line.slice(0, 200)}`)
  }
  lines.push(`Verification is final for the current workspace files—do not re-run \`${check.command}\` unless you make further edits.`)
  return notice('Auto-verification passed', lines.join('\n'))
}

async function filterUnseenFiles<T extends { readonly resolvedPath: string; readonly isComplete: boolean; readonly content: string }>(
  files: readonly T[],
  known: ReturnType<typeof matchSessionKnownSources>,
  signal: AbortSignal,
): Promise<T[]> {
  const unseen: T[] = []
  for (const file of files) {
    if (!known.hasKnownPath(file.resolvedPath)) {
      unseen.push(file)
      continue
    }
    if (file.isComplete) {
      if (!known.matchesSource(file.resolvedPath, file.content)) unseen.push(file)
      continue
    }
    const disk = await readFile(file.resolvedPath, { encoding: 'utf8', signal }).catch(() => undefined)
    if (disk === undefined || !known.matchesSource(file.resolvedPath, disk)) unseen.push(file)
  }
  return unseen
}

function isReadOnlyPrompt(text: string): boolean {
  return READ_ONLY_PROMPT_RE.test(text) && !REPAIR_INTENT_RE.test(text)
}

async function isInsideWorkspace(workspace: string, targetCwd: string): Promise<boolean> {
  const rel = relativeFile(workspace, targetCwd)
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return false
  if (!rel) return true
  return realpath(workspace)
    .then((root) => isPhysicalPath(workspace, root, targetCwd))
    .catch(() => false)
}

function resolveSessionCwd(ctx: Context, agent?: { readonly session?: unknown }): string {
  const wd = (ctx as unknown as {
    get?(name: string): { get?(session: unknown): string | undefined } | undefined
  }).get?.('workingDirectory')
  const fromSession = agent?.session !== undefined ? wd?.get?.(agent.session) : undefined
  return typeof fromSession === 'string' && fromSession.trim().length > 0 ? fromSession : process.cwd()
}

/**
 * Single-agent inter-step Fix-Loop state machine (zero extra tools, zero subagents, +0 static prefix tax).
 *
 * Rides natively alongside the single Agent's own conversation and KV Cache via official
 * `tools/result`, `agent/pre-step`, and `session/event` hooks:
 * - Idle during normal ReAct (Q&A, docs, feature writing) — completely invisible.
 * - Activates when a verification command fails in shell: 0-LLM localizes missing implicated files
 *   (skipping anything already current in the conversation), syncs DSH `fs/observed`, and admits
 *   only the missing files right before the next step so the Agent can batch native `edit` calls.
 * - After edits settle in a step, automatically re-runs the active verification command in
 *   `agent/pre-step` and admits either a compact PASS receipt (returning to idle) or the concise
 *   remaining failure delta.
 */
export function registerInterStepFixLoop(ctx: Context, config: ResolvedFixLoopConfig): void {
  const loops = new WeakMap<object, TurnState>()
  const replayCalls = new Set<ToolCallId>()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') loops.delete(session)
  })

  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || result.isError || exec.signal.aborted || replayCalls.has(exec.callId)) return
    const { session } = exec.agent
    const current = loops.get(session)
    if (current?.readOnlyTurn) return
    const active = current?.active

    if (MUTATING_TOOL_NAMES.has(exec.name.toLowerCase())) {
      if (active) {
        active.editedSinceCheck = true
        active.pending = undefined
        active.lastExec = exec
      }
      return
    }

    if (!isShellTool(exec.name)) return
    const observed = observeVerification(exec, result, resolveSessionCwd(ctx, exec.agent))
    if (!observed) return
    const loop = current ?? { turn: 0, readOnlyTurn: false, autoVerifyCount: 0 }

    if (active) {
      if (!sameVerificationTarget(active.target, observed.target)) return
      // A later edit in this batch invalidates even a passing result.
      active.pending = observed
      active.editedSinceCheck = false
      active.failureScore = observed.check.failureScore
      active.lastExec = exec
    } else {
      if (observed.check.passed) return
      loop.active = {
        target: observed.target,
        pending: observed,
        editedSinceCheck: false,
        failureScore: observed.check.failureScore,
        discoveredOnce: false,
        expandedOnce: false,
        discoveredTargets: [],
        referenceFiles: [],
        expandedContextFiles: [],
        lastExec: exec,
      }
    }
    loops.set(session, loop)
  })

  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision

    const { session } = agent
    const request = decision.messages.findLast((m) => m.source.kind === 'user')
    const loop = loops.get(session)
    if (request || (loop && loop.turn !== 0 && loop.turn !== turn)) {
      const text = request?.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n') ?? ''
      loops.set(session, { turn, readOnlyTurn: isReadOnlyPrompt(text), autoVerifyCount: 0 })
      return decision
    }

    if (!loop || loop.readOnlyTurn) return decision
    if (loop.turn === 0) loop.turn = turn
    const state = loop.active
    if (!state) return decision

    const { cwd, command, tool } = state.target
    const workspace = resolve(resolveSessionCwd(ctx, agent))
    if (!await isInsideWorkspace(workspace, cwd)) {
      loop.active = undefined
      return decision
    }
    if (signal.aborted) return decision

    const replay = async () => {
      const callId = `dsh-fix-loop-${randomUUID()}` as ToolCallId
      replayCalls.add(callId)
      try {
        return await replayVerification(ctx.tools, agent, state.target, callId, config.checkTimeoutMs, signal)
      } finally {
        replayCalls.delete(callId)
      }
    }

    const incomplete = (issue: string, contexts: readonly UserMessage[]) => {
      loop.active = undefined
      const message = notice(
        'Automatic verification incomplete',
        `[dsh-fix-loop] Automatic verification of \`${command}\` via \`${tool}\` in \`${cwd}\` is incomplete (${issue}). Confirm the check result in DSH before reporting success.`,
      )
      return { ...decision, messages: [...decision.messages, ...contexts, message] }
    }

    // ── Transition A: Agent just ran a failing check in shell -> 0-LLM localize missing files ──
    if (state.pending) {
      let { check: failedCheck, needsFreshRun: needsFresh } = state.pending
      state.pending = undefined
      if (failedCheck.passed) {
        loop.active = undefined
        return decision
      }

      let messages = decision.messages
      if (needsFresh) {
        const fresh = await replay()
        if (signal.aborted) return decision
        if (!fresh.check) return incomplete(fresh.issue, fresh.contexts)
        messages = [...messages, ...fresh.contexts]
        if (fresh.check.passed) {
          loop.active = undefined
          return { ...decision, messages: [...messages, passNotice(fresh.check, state.target)] }
        }
        failedCheck = fresh.check
        state.failureScore = failedCheck.failureScore
      }

      const envFailure = await detectNonCodeEnvironmentFailure([failedCheck], cwd, signal).catch(() => undefined)
      if (signal.aborted) return decision
      if (envFailure) {
        loop.active = undefined
        const note = notice('Environment check failure detected', `[dsh-fix-loop] Environment issue detected (${envFailure.category}): ${envFailure.reason}`)
        return { ...decision, messages: [...messages, note] }
      }

      const checkScripts = await extractLocalCheckScripts([command], cwd, signal).catch(() => [])
      let localized = await localizeFailures({
        cwd,
        checkResults: [failedCheck],
        discoveredTargets: state.discoveredTargets,
        referenceFiles: state.referenceFiles,
        expandedContextFiles: state.expandedContextFiles,
        allowEditTests: false,
        signal,
      })

      if (!state.discoveredOnce && (localized.implFiles.length === 0 || checkScripts.length > 0)) {
        state.discoveredOnce = true
        const discovered = await discoverTargetScope({
          cwd,
          checkScripts,
          currentImplFiles: localized.implFiles,
          existingTargets: state.discoveredTargets,
          allowEditTests: false,
          signal,
        }).catch(() => undefined)
        if (signal.aborted) return decision
        if (discovered && (discovered.targets.length > 0 || discovered.referenceFiles.length > 0)) {
          state.discoveredTargets = [...new Set([...state.discoveredTargets, ...discovered.targets])]
          state.referenceFiles = [...new Set([...state.referenceFiles, ...discovered.referenceFiles])]
          localized = await localizeFailures({
            cwd,
            checkResults: [failedCheck],
            discoveredTargets: state.discoveredTargets,
            referenceFiles: state.referenceFiles,
            expandedContextFiles: state.expandedContextFiles,
            allowEditTests: false,
            signal,
          })
        }
      }

      if (signal.aborted) return decision
      const sessionMessages = session.deriveMessages?.() ?? []
      const known = matchSessionKnownSources(sessionMessages, workspace)

      const unseenImpls = await filterUnseenFiles(localized.implFiles, known, signal)
      const unseenRefs = await filterUnseenFiles(localized.referenceFiles.slice(0, 4), known, signal)
      const unseenTests = localized.testContextFiles.slice(0, 4).filter((tf) => !known.hasCompleteTestFile(tf.resolvedPath))
      const includeAssertions = Boolean(needsFresh && localized.failingAssertions.length > 0)

      if (unseenImpls.length === 0 && unseenRefs.length === 0 && unseenTests.length === 0 && !includeAssertions) {
        return { ...decision, messages }
      }

      // Sync DSH fs/observed for newly pre-loaded editable files so the Agent can edit immediately without re-reading!
      const observedSet = await observeFilesInSession(
        ctx,
        state.lastExec,
        unseenImpls.map((f) => f.resolvedPath),
        workspace,
      )
      const observedCount = unseenImpls.filter((f) => observedSet.has(f.resolvedPath)).length

      const lines: string[] = [
        unseenImpls.length > 0
          ? `[dsh-fix-loop] Pre-loaded implicated files for failing check \`${command}\` (fs/observed synced: ${observedCount}/${unseenImpls.length}; you can call \`edit\` directly in parallel without re-reading, and verification will run automatically after your edits).`
          : `[dsh-fix-loop] Additional failing check context for \`${command}\` (implicated implementation files are already in context; verification will run automatically after your edits).`,
      ]

      if (includeAssertions) {
        lines.push('', '## Failing Assertions (from clean full run)')
        for (const [idx, a] of localized.failingAssertions.slice(0, 12).entries()) {
          const loc = a.file ? `${a.file}${a.line ? `:${a.line}` : ''}` : ''
          lines.push(`${idx + 1}. [${a.category}${a.code ? ` ${a.code}` : ''}]${loc ? ` ${loc}` : ''}${a.testName ? ` <${a.testName}>` : ''}: ${a.message}`)
          if (a.excerpt && a.excerpt !== a.message) lines.push(a.excerpt.slice(0, 400))
        }
      }

      if (unseenImpls.length > 0) {
        lines.push('', '## Editable Implementation Files')
        for (const f of unseenImpls) {
          lines.push(
            `<file path="${relativeFile(workspace, f.resolvedPath)}" totalLines="${f.totalLines}" complete="${f.isComplete}" reason="${f.reason}">`,
            f.content,
            '</file>',
          )
        }
      }
      if (unseenRefs.length > 0) {
        lines.push('', '## Read-Only Reference Files (do NOT edit)')
        for (const rf of unseenRefs) {
          lines.push(
            `<reference_file path="${relativeFile(workspace, rf.resolvedPath)}" totalLines="${rf.totalLines}" complete="${rf.isComplete}" reason="${rf.reason}">`,
            rf.content,
            '</reference_file>',
          )
        }
      }
      if (unseenTests.length > 0) {
        lines.push('', '## Failing Test Files (read-only, > marks failing lines)')
        for (const tf of unseenTests) {
          lines.push(
            `<test_file path="${relativeFile(workspace, tf.resolvedPath)}" complete="${tf.isComplete}" reason="${tf.reason}">`,
            tf.content,
            '</test_file>',
          )
        }
      }

      return { ...decision, messages: [...messages, notice('Pre-loaded failing check context', lines.join('\n'))] }
    }

    // ── Transition B: Agent edited files while a failing check is active -> 0-LLM auto-verify ──
    if (state.editedSinceCheck) {
      state.editedSinceCheck = false
      if (loop.autoVerifyCount >= config.maxAutoVerifyCycles) {
        loop.active = undefined
        return decision
      }
      loop.autoVerifyCount += 1

      const run = await replay()
      if (signal.aborted) return decision
      if (!run.check) return incomplete(run.issue, run.contexts)

      const { check } = run
      const messages = [...decision.messages, ...run.contexts]
      if (check.passed) {
        loop.active = undefined
        return { ...decision, messages: [...messages, passNotice(check, state.target)] }
      }

      const prevScore = state.failureScore
      const newScore = check.failureScore
      state.failureScore = newScore

      let localized = await localizeFailures({
        cwd,
        checkResults: [check],
        discoveredTargets: state.discoveredTargets,
        referenceFiles: state.referenceFiles,
        expandedContextFiles: state.expandedContextFiles,
        allowEditTests: false,
        signal,
      })

      if (newScore >= prevScore && !state.expandedOnce && localized.implFiles.length > 0) {
        state.expandedOnce = true
        const expanded = await expandDeepContext({
          cwd,
          implFiles: localized.implFiles,
          failingAssertions: localized.failingAssertions,
          testContextFiles: localized.testContextFiles,
          existingExpanded: state.expandedContextFiles,
          allowEditTests: false,
          signal,
        }).catch(() => undefined)
        if (signal.aborted) return decision
        if (expanded?.expandedFiles.length) {
          state.expandedContextFiles = [...new Set([...state.expandedContextFiles, ...expanded.expandedFiles])]
          localized = await localizeFailures({
            cwd,
            checkResults: [check],
            discoveredTargets: state.discoveredTargets,
            referenceFiles: state.referenceFiles,
            expandedContextFiles: state.expandedContextFiles,
            allowEditTests: false,
            signal,
          })
        }
      }

      if (signal.aborted) return decision
      const sessionMessages = session.deriveMessages?.() ?? []
      const known = matchSessionKnownSources(sessionMessages, workspace)
      const unseenImpls = await filterUnseenFiles(localized.implFiles, known, signal)
      const unseenRefs = await filterUnseenFiles(localized.referenceFiles.slice(0, 4), known, signal)
      const unseenTests = localized.testContextFiles.slice(0, 4).filter((tf) => !known.hasCompleteTestFile(tf.resolvedPath))

      if (unseenImpls.length > 0) {
        await observeFilesInSession(ctx, state.lastExec, unseenImpls.map((f) => f.resolvedPath), workspace)
      }

      const deltaLabel = prevScore > 0 ? `failures ${prevScore} → ${newScore}` : `failures=${newScore}`
      const lines: string[] = [
        `[dsh-fix-loop] Auto-verified \`${command}\`: FAIL (${deltaLabel}, exit=${check.exitCode ?? 'unknown'}, ${(check.durationMs / 1000).toFixed(1)}s).`,
      ]
      if (localized.failingAssertions.length > 0) {
        lines.push('', '## Remaining Failing Assertions')
        for (const [idx, a] of localized.failingAssertions.slice(0, 10).entries()) {
          const loc = a.file ? `${a.file}${a.line ? `:${a.line}` : ''}` : ''
          lines.push(`${idx + 1}. [${a.category}${a.code ? ` ${a.code}` : ''}]${loc ? ` ${loc}` : ''}${a.testName ? ` <${a.testName}>` : ''}: ${a.message}`)
          if (a.excerpt && a.excerpt !== a.message) lines.push(a.excerpt.slice(0, 450))
        }
      } else if (check.rawOutput) {
        const tail = cleanBuildLog(check.rawOutput).cleaned.trim().split('\n').slice(-12)
        if (tail.length) lines.push('', ...tail)
      }

      if (unseenImpls.length > 0) {
        lines.push('', '## Additional Implicated Files')
        for (const f of unseenImpls) {
          lines.push(
            `<file path="${relativeFile(workspace, f.resolvedPath)}" totalLines="${f.totalLines}" complete="${f.isComplete}" reason="${f.reason}">`,
            f.content,
            '</file>',
          )
        }
      }
      if (unseenRefs.length > 0) {
        lines.push('', '## Additional Read-Only Reference Files (do NOT edit)')
        for (const rf of unseenRefs) {
          lines.push(
            `<reference_file path="${relativeFile(workspace, rf.resolvedPath)}" totalLines="${rf.totalLines}" complete="${rf.isComplete}" reason="${rf.reason}">`,
            rf.content,
            '</reference_file>',
          )
        }
      }
      if (unseenTests.length > 0) {
        lines.push('', '## Additional Failing Test Files (read-only)')
        for (const tf of unseenTests) {
          lines.push(
            `<test_file path="${relativeFile(workspace, tf.resolvedPath)}" complete="${tf.isComplete}" reason="${tf.reason}">`,
            tf.content,
            '</test_file>',
          )
        }
      }

      return { ...decision, messages: [...messages, notice('Auto-verification failed with remaining errors', lines.join('\n'))] }
    }

    return decision
  })
}
