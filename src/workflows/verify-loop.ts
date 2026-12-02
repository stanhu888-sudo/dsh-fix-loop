import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ResolvedFixLoopConfig } from '../config.js'
import {
  canonicalCheckKey, commandDirectory, extractPromptVerificationCommands, isFastStaticCheck,
  isSubsetCheckCommand, localCheckScript, requiredPackageScript, sameShellTarget, shellWords,
  verificationOutcome,
} from '../dsh/shell-command.js'
import { resolveScopedPath } from '../graphs/scoped-files.js'
import {
  detectNonCodeEnvironmentFailure, discoverTargetScope, expandDeepContext, extractLocalCheckScripts,
} from '../graphs/verify-loop/discover.js'
import { localizeFailures, type LocalizationResult } from '../graphs/verify-loop/localize.js'
import type { CheckCommandResult } from '../graphs/verify-loop/types.js'
import { cleanBuildLog } from '../graphs/triage/cleaner.js'
import { parseAndClusterErrors } from '../graphs/triage/parsers.js'
import { renderSourceFile, unseenFiles } from '../runtime/context.js'
import {
  afterAllEdits, EXIT_WORKFLOW, KEEP_WORKFLOW, registerWorkflows,
  type InSessionWorkflow, type ShellCall, type StepContext, type WorkflowOutcome, type WorkflowRun,
} from '../runtime/index.js'

const ID = 'verify-loop'
const MAX_COMPANIONS = 3

type PassedGate = { readonly command: string; readonly check: CheckCommandResult }

/** Line-located static diagnostics (lint/type) already pinpoint exact file:line — never dump full files. */
function hasOnlyLocatedStaticDiagnostics(check: CheckCommandResult): boolean {
  const { clusters } = parseAndClusterErrors(cleanBuildLog(check.rawOutput).cleaned, 30)
  return clusters.length > 0 && clusters.every((cluster) =>
    (cluster.category === 'lint' || cluster.category === 'type') && cluster.locations.length > 0)
}

function compactLocatedSummary(check: CheckCommandResult): string[] {
  const { clusters } = parseAndClusterErrors(cleanBuildLog(check.rawOutput).cleaned, 20)
  if (!clusters.length) {
    return cleanBuildLog(check.rawOutput).cleaned.trim().split('\n').slice(-10)
  }
  const lines: string[] = []
  for (const [index, cluster] of clusters.slice(0, 12).entries()) {
    const firstLoc = cluster.locations[0]
    const loc = firstLoc ? ` ${firstLoc.file}${firstLoc.line ? ':' + firstLoc.line : ''}` : ''
    const code = cluster.code ? ` ${cluster.code}` : ''
    const more = cluster.locations.length > 1 ? ` (+${cluster.locations.length - 1} more)` : ''
    lines.push(`${index + 1}. [${cluster.category}${code}]${loc}${more}: ${cluster.message.slice(0, 320)}`)
  }
  return lines
}

async function readPackageScripts(dir: string, step: StepContext): Promise<Record<string, string>> {
  const pkgPath = resolveScopedPath(step.files.root, resolve(dir, 'package.json'))
  if (!pkgPath) return {}
  const raw = await step.files.read(pkgPath, step.signal, 128 * 1024)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as { scripts?: unknown }
    if (!parsed?.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.scripts as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

async function resolveCompanionCommands(
  base: ShellCall,
  activeCommand: string,
  step: StepContext,
): Promise<string[]> {
  const { cwd, tool, options, sandboxMode, sandboxEnforcement } = base.target
  const activeWords = shellWords(activeCommand) ?? base.words
  const activeKey = canonicalCheckKey(activeWords)
  const seen = new Set<string>([activeKey])
  const candidates: Array<{ command: string; words: readonly string[] }> = []

  const scriptCache = new Map<string, Record<string, string>>()
  const getScripts = async (dir: string) => {
    let scripts = scriptCache.get(dir)
    if (!scripts) {
      scripts = await readPackageScripts(dir, step)
      scriptCache.set(dir, scripts)
    }
    return scripts
  }

  const tryAdd = async (command: string, verifyWorkspace: boolean): Promise<void> => {
    if (candidates.length >= MAX_COMPANIONS) return
    const words = shellWords(command)
    if (!words) return
    const key = canonicalCheckKey(words)
    if (seen.has(key) || step.hasPassedAfterEdits(command, cwd)) return
    // Never chain a narrower subset (e.g. single test file) after its full suite already ran.
    if (isSubsetCheckCommand(words, activeWords)) return
    const cmdDir = commandDirectory(words, cwd)
    if (!resolveScopedPath(step.files.root, cmdDir) || !await step.files.directory(cmdDir)) return
    if (verifyWorkspace) {
      const reqScript = requiredPackageScript(words)
      if (reqScript) {
        const scripts = await getScripts(cmdDir)
        if (!scripts[reqScript]) return
      }
      const localScript = localCheckScript(words)
      if (localScript && !await step.files.file(resolve(cmdDir, localScript))) return
    }
    seen.add(key)
    candidates.push({ command, words })
  }

  // 1. Other verification commands already executed in this turn under the exact same shell target shape.
  for (const prev of step.turnChecks) {
    if (prev.target.tool !== tool || prev.target.cwd !== cwd
      || prev.target.sandboxMode !== sandboxMode || prev.target.sandboxEnforcement !== sandboxEnforcement
      || JSON.stringify(prev.target.options) !== JSON.stringify(options)) continue
    await tryAdd(prev.target.command, true)
  }

  // 2. Non-negated verification commands explicitly named in backticks in the current user prompt.
  for (const cmd of extractPromptVerificationCommands(step.prompt)) {
    await tryAdd(cmd, true)
  }

  // Drop narrower subset companions when their full superset is also in the chain.
  const filtered = candidates.filter((entry) =>
    !candidates.some((other) => other !== entry && isSubsetCheckCommand(entry.words, other.words)))

  // Run fast static checks (typecheck/lint/build) ahead of slower test suites.
  filtered.sort((a, b) => Number(isFastStaticCheck(b.words)) - Number(isFastStaticCheck(a.words)))
  return filtered.slice(0, MAX_COMPANIONS).map((entry) => entry.command)
}

function verifyRun(
  initial: ShellCall,
  first: CheckCommandResult,
  needsFreshRun: boolean,
  followThroughOnly = false,
): WorkflowRun {
  const { cwd, tool } = initial.target
  let activeCommand = initial.target.command
  let pending = true
  let failureScore = first.failureScore
  let discoveredOnce = false
  let expandedOnce = false
  let discoveredTargets: readonly string[] = []
  let referenceFiles: readonly string[] = []
  let expandedContextFiles: readonly string[] = []

  const activeTarget = () => ({ ...initial.target, command: activeCommand })

  const switchActive = (command: string, check: CheckCommandResult) => {
    activeCommand = command
    failureScore = check.failureScore
    discoveredOnce = false
    expandedOnce = false
    discoveredTargets = []
    referenceFiles = []
    expandedContextFiles = []
  }

  const localize = (check: CheckCommandResult, signal: AbortSignal) => localizeFailures({
    cwd, checkResults: [check], discoveredTargets, referenceFiles, expandedContextFiles,
    allowEditTests: false, signal,
  })

  const matching = (step: StepContext, fresh: boolean) => step.shells.findLast((shell) =>
    sameShellTarget(activeTarget(), shell.target) && (!fresh || afterAllEdits(shell, step.edits))
    && (shell.issue || verificationOutcome(shell)))

  const replayActive = (step: StepContext) =>
    activeCommand === initial.target.command
      ? step.replay(initial)
      : step.replayCommand(initial, activeCommand)

  const formatPass = (gates: readonly PassedGate[], contexts: readonly UserMessage[]): WorkflowOutcome => {
    if (gates.length === 1) {
      const { command, check } = gates[0]!
      const lines = [
        `Auto-verified \`${command}\`: PASS (exit=${check.exitCode}, ${(check.durationMs / 1000).toFixed(1)}s) via \`${tool}\` in \`${cwd}\`.`,
      ]
      for (const line of check.summaryLines.slice(0, 4)) lines.push('  ' + line)
      lines.push(`Verification is final for the current workspace files—do not re-run \`${command}\` unless you make further edits.`)
      return { exit: true, contexts, notice: { summary: 'Auto-verification passed', text: lines.join('\n') } }
    }
    const lines = [`Auto-verified verification chain (${gates.length}/${gates.length} PASS) via \`${tool}\` in \`${cwd}\`:`]
    for (const { command, check } of gates) {
      lines.push(`- \`${command}\`: PASS (exit=${check.exitCode}, ${(check.durationMs / 1000).toFixed(1)}s)`)
      for (const line of check.summaryLines.slice(0, 2)) lines.push('    ' + line)
    }
    const list = gates.map((g) => `\`${g.command}\``).join(', ')
    lines.push(`Verification is final for the current workspace files—do not re-run ${list} unless you make further edits.`)
    return { exit: true, contexts, notice: { summary: 'Auto-verification passed', text: lines.join('\n') } }
  }

  const incomplete = (command: string, issue: string, contexts: readonly UserMessage[] = [], priorPassed: readonly PassedGate[] = []): WorkflowOutcome => {
    const prefix = priorPassed.length
      ? `Earlier gate(s) passed (${priorPassed.map((g) => `\`${g.command}\``).join(', ')}). `
      : ''
    return {
      exit: true,
      contexts,
      notice: {
        summary: 'Automatic verification incomplete',
        text: `${prefix}Automatic verification of \`${command}\` via \`${tool}\` is incomplete (${issue}). Confirm the check result in DSH before reporting success.`,
      },
    }
  }

  async function environmentFailure(check: CheckCommandResult, step: StepContext, contexts: readonly UserMessage[]) {
    const failure = await detectNonCodeEnvironmentFailure([check], cwd, step.signal).catch(() => undefined)
    if (!failure) return undefined
    return {
      exit: true, contexts,
      notice: {
        summary: 'Environment check failure detected',
        text: `Environment issue detected (${failure.category}): ${failure.reason}`,
      },
    }
  }

  async function report(
    step: StepContext,
    call: ShellCall,
    check: CheckCommandResult,
    localized: LocalizationResult,
    contexts: readonly UserMessage[],
    fresh: boolean,
    previousScore?: number,
    priorPassed: readonly PassedGate[] = [],
  ): Promise<WorkflowOutcome> {
    const [impls, refs, tests] = await Promise.all([
      unseenFiles(localized.implFiles, step),
      unseenFiles(localized.referenceFiles.slice(0, 4), step),
      unseenFiles(localized.testContextFiles.slice(0, 4), step),
    ])
    const afterEdit = previousScore !== undefined || priorPassed.length > 0
    const assertions = fresh || afterEdit ? localized.failingAssertions : []
    if (!afterEdit && !impls.length && !refs.length && !tests.length && !assertions.length) {
      return { exit: false, contexts }
    }

    const observed = await step.observe(call.exec, impls)
    const observedCount = impls.filter((source) => observed.has(source.resolvedPath)).length
    const lines: string[] = []
    if (priorPassed.length) {
      lines.push(`Passed earlier gate(s): ${priorPassed.map((g) => `\`${g.command}\` (${(g.check.durationMs / 1000).toFixed(1)}s)`).join(', ')}.`)
    }
    if (previousScore !== undefined) {
      const score = previousScore > 0 ? `failures ${previousScore} → ${check.failureScore}` : `failures=${check.failureScore}`
      lines.push(`Auto-verified \`${activeCommand}\`: FAIL (${score}, exit=${check.exitCode ?? 'unknown'}, ${(check.durationMs / 1000).toFixed(1)}s).`)
    } else if (priorPassed.length) {
      const ready = impls.length && observedCount === impls.length ? ' (fs/observed synced; you can call `edit` directly in parallel)' : ''
      lines.push(`Auto-verified companion gate \`${activeCommand}\`: FAIL (failures=${check.failureScore}, exit=${check.exitCode ?? 'unknown'}, ${(check.durationMs / 1000).toFixed(1)}s)${ready}. Verification will run automatically after your edits.`)
    } else if (impls.length) {
      const ready = observedCount === impls.length ? 'you can call `edit` directly in parallel without re-reading, and ' : ''
      lines.push(`Pre-loaded implicated files for failing check \`${activeCommand}\` (fs/observed synced: ${observedCount}/${impls.length}; ${ready}verification will run automatically after your edits).`)
    } else {
      lines.push(`Additional failing check context for \`${activeCommand}\`. Verification will run automatically after your edits.`)
    }

    if (assertions.length) {
      const findingTitle = check.outputTruncated ? '## Failing Assertions (from clean run)' : '## Failing Assertions (from clean full run)'
      lines.push('', afterEdit ? '## Remaining Failing Assertions' : findingTitle)
      for (const [index, assertion] of assertions.slice(0, afterEdit ? 10 : 12).entries()) {
        const loc = assertion.file ? ` ${assertion.file}${assertion.line ? ':' + assertion.line : ''}` : ''
        const code = assertion.code ? ' ' + assertion.code : ''
        const name = assertion.testName ? ` <${assertion.testName.slice(0, 160)}>` : ''
        lines.push(`${index + 1}. [${assertion.category}${code}]${loc}${name}: ${assertion.message.slice(0, 450)}`)
        if (assertion.excerpt && assertion.excerpt !== assertion.message) lines.push(assertion.excerpt.slice(0, 400))
      }
    } else if (afterEdit && check.rawOutput) {
      lines.push('', cleanBuildLog(check.rawOutput).cleaned.trim().split('\n').slice(-8).join('\n').slice(-1400))
    }
    const root = step.files.root
    if (impls.length) lines.push('', '## Implementation Files', ...impls.map((source) => renderSourceFile(root, source, 'file')))
    if (refs.length) lines.push('', '## Read-Only Reference Files', ...refs.map((source) => renderSourceFile(root, source, 'reference_file')))
    if (tests.length) lines.push('', '## Failing Test Files (read-only)', ...tests.map((source) => renderSourceFile(root, source, 'test_file')))
    return {
      exit: false, contexts,
      notice: {
        summary: afterEdit ? 'Auto-verification failed with remaining errors' : 'Pre-loaded failing check context',
        text: lines.join('\n'),
      },
    }
  }

  function compactStaticFailure(
    command: string,
    check: CheckCommandResult,
    contexts: readonly UserMessage[],
    previousScore?: number,
    priorPassed: readonly PassedGate[] = [],
  ): WorkflowOutcome {
    const lines: string[] = []
    if (priorPassed.length) {
      lines.push(`Passed earlier gate(s): ${priorPassed.map((g) => `\`${g.command}\` (${(g.check.durationMs / 1000).toFixed(1)}s)`).join(', ')}.`)
    }
    const score = previousScore !== undefined && previousScore > 0
      ? `failures ${previousScore} → ${check.failureScore}`
      : `failures=${check.failureScore}`
    lines.push(
      `Auto-verified \`${command}\`: FAIL (${score}, exit=${check.exitCode ?? 'unknown'}, ${(check.durationMs / 1000).toFixed(1)}s).`,
      '',
      '## Remaining Diagnostics',
      ...compactLocatedSummary(check),
    )
    return {
      exit: false,
      contexts,
      notice: { summary: 'Auto-verification failed with remaining errors', text: lines.join('\n') },
    }
  }

  /** Run remaining unverified companion gates after the active gate passes. */
  async function chainCompanions(
    step: StepContext,
    initialPassed: readonly PassedGate[],
    initialContexts: readonly UserMessage[],
  ): Promise<WorkflowOutcome> {
    const passed: PassedGate[] = [...initialPassed]
    const contexts: UserMessage[] = [...initialContexts]
    const companions = await resolveCompanionCommands(initial, activeCommand, step)
    if (!companions.length) {
      return passed.length ? formatPass(passed, contexts) : EXIT_WORKFLOW
    }

    for (const cmd of companions) {
      if (step.signal.aborted) break
      const run = await step.replayCommand(initial, cmd)
      contexts.push(...run.contexts)
      if (!run.check) return incomplete(cmd, run.issue, contexts, passed)
      const check = run.check
      if (check.passed) {
        passed.push({ command: cmd, check })
        continue
      }
      // Companion gate failed: fail-fast and hand off this loop to the failing companion gate.
      switchActive(cmd, check)
      const environment = await environmentFailure(check, step, contexts)
      if (environment) return environment
      if (hasOnlyLocatedStaticDiagnostics(check)) {
        return compactStaticFailure(cmd, check, contexts, undefined, passed)
      }
      let localized = await localize(check, step.signal)
      if (!discoveredOnce && !step.signal.aborted) {
        const checkScripts = await extractLocalCheckScripts([activeCommand], cwd, step.signal).catch(() => [])
        if (localized.implFiles.length === 0 || checkScripts.length) {
          discoveredOnce = true
          const discovered = await discoverTargetScope({
            cwd, checkScripts, currentImplFiles: localized.implFiles, existingTargets: discoveredTargets,
            allowEditTests: false, signal: step.signal,
          }).catch(() => undefined)
          if (discovered && (discovered.targets.length || discovered.referenceFiles.length)) {
            discoveredTargets = discovered.targets
            referenceFiles = discovered.referenceFiles
            localized = await localize(check, step.signal)
          }
        }
      }
      return report(step, initial, check, localized, contexts, false, undefined, passed)
    }
    return passed.length ? formatPass(passed, contexts) : EXIT_WORKFLOW
  }

  async function collect(step: StepContext): Promise<WorkflowOutcome> {
    if (followThroughOnly && pending) {
      pending = false
      if (!await step.inScope(initial)) return EXIT_WORKFLOW
      const companions = await resolveCompanionCommands(initial, activeCommand, step)
      if (!companions.length || !step.takeCycle(ID)) return EXIT_WORKFLOW
      return chainCompanions(step, [], [])
    }

    const call = pending ? initial : matching(step, false)
    const observed = pending ? { check: first, needsFreshRun } : call && verificationOutcome(call)
    pending = false
    if (!call) return KEEP_WORKFLOW
    if (call.issue) return incomplete(activeCommand, call.issue)
    if (!observed) return KEEP_WORKFLOW
    if (observed.check.passed) {
      if (!await step.inScope(call)) return EXIT_WORKFLOW
      const companions = await resolveCompanionCommands(initial, activeCommand, step)
      if (!companions.length) return EXIT_WORKFLOW
      if (!step.takeCycle(ID)) return EXIT_WORKFLOW
      return chainCompanions(step, [], [])
    }
    if (!await step.inScope(call)) return EXIT_WORKFLOW

    let check = observed.check
    let contexts: readonly UserMessage[] = []
    const fresh = observed.needsFreshRun || !afterAllEdits(call, step.edits)
    if (fresh) {
      const result = await replayActive(step)
      if (!result.check) return incomplete(activeCommand, result.issue, result.contexts)
      check = result.check
      contexts = result.contexts
      if (check.passed) return chainCompanions(step, [{ command: activeCommand, check }], contexts)
    }
    failureScore = check.failureScore

    const environment = await environmentFailure(check, step, contexts)
    if (environment) return environment
    // Line-located static diagnostics (lint/type) already tell the agent exact file:line — keep the
    // loop armed for auto-replay + companion chaining without dumping full files into uncached input.
    if (hasOnlyLocatedStaticDiagnostics(check)) {
      return fresh ? compactStaticFailure(activeCommand, check, contexts) : KEEP_WORKFLOW
    }
    let localized = await localize(check, step.signal)
    if (!discoveredOnce && !step.signal.aborted) {
      const checkScripts = await extractLocalCheckScripts([activeCommand], cwd, step.signal).catch(() => [])
      if (localized.implFiles.length === 0 || checkScripts.length) {
        discoveredOnce = true
        const discovered = await discoverTargetScope({
          cwd, checkScripts, currentImplFiles: localized.implFiles, existingTargets: discoveredTargets,
          allowEditTests: false, signal: step.signal,
        }).catch(() => undefined)
        if (discovered && (discovered.targets.length || discovered.referenceFiles.length)) {
          discoveredTargets = discovered.targets
          referenceFiles = discovered.referenceFiles
          localized = await localize(check, step.signal)
        }
      }
    }
    return report(step, call, check, localized, contexts, fresh)
  }

  return {
    collect,
    async afterEdit(step: StepContext): Promise<WorkflowOutcome> {
      // A proven current manual check serves as the receipt for this batch.
      const manual = matching(step, true)
      if (manual) return collect({ ...step, shells: [manual] })
      const interrupted = matching(step, false)
      if (interrupted?.issue) return incomplete(activeCommand, interrupted.issue)
      if (!step.takeCycle(ID)) return EXIT_WORKFLOW
      const run = await replayActive(step)
      if (!run.check) return incomplete(activeCommand, run.issue, run.contexts)
      const check = run.check
      if (check.passed) return chainCompanions(step, [{ command: activeCommand, check }], run.contexts)
      const environment = await environmentFailure(check, step, run.contexts)
      if (environment) return environment

      const previousScore = failureScore
      failureScore = check.failureScore
      if (hasOnlyLocatedStaticDiagnostics(check)) {
        return compactStaticFailure(activeCommand, check, run.contexts, previousScore)
      }
      let localized = await localize(check, step.signal)
      if (failureScore >= previousScore && !expandedOnce && localized.implFiles.length && !step.signal.aborted) {
        expandedOnce = true
        const expanded = await expandDeepContext({
          cwd, implFiles: localized.implFiles, failingAssertions: localized.failingAssertions,
          testContextFiles: localized.testContextFiles, existingExpanded: expandedContextFiles,
          allowEditTests: false, signal: step.signal,
        }).catch(() => undefined)
        if (expanded?.expandedFiles.length) {
          expandedContextFiles = expanded.expandedFiles
          localized = await localize(check, step.signal)
        }
      }
      return report(step, initial, check, localized, run.contexts, false, previousScore)
    },
  }
}

export const verifyLoop: InSessionWorkflow = {
  id: ID,
  priority: 100,
  trigger(step) {
    if (step.readOnly) return undefined
    const failed: Array<{ call: ShellCall; check: CheckCommandResult; needsFreshRun: boolean }> = []
    let passedAfterEdits: { call: ShellCall; check: CheckCommandResult } | undefined
    for (const call of step.shells) {
      const observed = verificationOutcome(call)
      if (!observed) continue
      const latest = step.shells.findLast((candidate) => sameShellTarget(call.target, candidate.target)
        && afterAllEdits(candidate, step.edits) && (candidate.issue || verificationOutcome(candidate)))
      const current = latest && verificationOutcome(latest)
      if (latest?.issue) continue
      if (current?.check.passed) {
        if (step.edited && afterAllEdits(latest!, step.edits)) {
          passedAfterEdits = { call: latest!, check: current.check }
        }
        continue
      }
      if (!observed.check.passed) {
        failed.push({
          call: latest ?? call,
          check: current?.check ?? observed.check,
          needsFreshRun: current?.needsFreshRun ?? observed.needsFreshRun,
        })
      }
    }
    if (failed.length) {
      // If multiple checks failed in one batch, prioritize fast static checks (typecheck/lint) ahead of tests.
      failed.sort((a, b) => Number(isFastStaticCheck(b.call.words)) - Number(isFastStaticCheck(a.call.words)))
      const primary = failed[0]!
      return verifyRun(primary.call, primary.check, primary.needsFreshRun, false)
    }
    // Clean post-edit pass: if edits already occurred in this turn and companion gates remain unverified,
    // follow through immediately in the inter-step pause (zero trigger when no companion exists).
    if (passedAfterEdits && (extractPromptVerificationCommands(step.prompt).length > 0 || step.turnChecks.length > 1)) {
      return verifyRun(passedAfterEdits.call, passedAfterEdits.check, false, true)
    }
    return undefined
  },
}

/** Compatibility entry point for callers mounting just verification. */
export function registerInterStepFixLoop(ctx: Context, config: ResolvedFixLoopConfig): void {
  registerWorkflows(ctx, config, [verifyLoop])
}
