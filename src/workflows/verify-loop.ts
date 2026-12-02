import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ResolvedFixLoopConfig } from '../config.js'
import { sameShellTarget, verificationOutcome } from '../dsh/shell-command.js'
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
  type InSessionWorkflow, type ShellCall, type StepContext, type WorkflowOutcome,
} from '../runtime/index.js'

const ID = 'verify-loop'

/** These Ruff diagnostics already identify the file, line and missing name. */
function hasOnlyLocatedUndefinedNames(check: CheckCommandResult): boolean {
  if (!/\bF821\b/.test(check.rawOutput)) return false
  const { clusters } = parseAndClusterErrors(cleanBuildLog(check.rawOutput).cleaned, 30)
  return clusters.length > 0 && clusters.every((cluster) =>
    cluster.toolchain === 'ruff' && cluster.code === 'F821' && cluster.locations.length > 0)
}

function verifyRun(initial: ShellCall, first: CheckCommandResult, needsFreshRun: boolean) {
  const { command, cwd, tool } = initial.target
  let pending = true
  let failureScore = first.failureScore
  let discoveredOnce = false
  let expandedOnce = false
  let discoveredTargets: readonly string[] = []
  let referenceFiles: readonly string[] = []
  let expandedContextFiles: readonly string[] = []

  const localize = (check: CheckCommandResult, signal: AbortSignal) => localizeFailures({
    cwd, checkResults: [check], discoveredTargets, referenceFiles, expandedContextFiles,
    allowEditTests: false, signal,
  })

  const matching = (step: StepContext, fresh: boolean) => step.shells.findLast((shell) =>
    sameShellTarget(initial.target, shell.target) && (!fresh || afterAllEdits(shell, step.edits))
    && (shell.issue || verificationOutcome(shell)))

  const pass = (check: CheckCommandResult, contexts: readonly UserMessage[]): WorkflowOutcome => {
    const lines = [
      `Auto-verified \`${command}\`: PASS (exit=${check.exitCode}, ${(check.durationMs / 1000).toFixed(1)}s) via \`${tool}\` in \`${cwd}\`.`,
    ]
    for (const line of check.summaryLines.slice(0, 4)) lines.push('  ' + line)
    lines.push(`Verification is final for the current workspace files—do not re-run \`${command}\` unless you make further edits.`)
    return { exit: true, contexts, notice: { summary: 'Auto-verification passed', text: lines.join('\n') } }
  }

  const incomplete = (issue: string, contexts: readonly UserMessage[] = []): WorkflowOutcome => ({
    exit: true,
    contexts,
    notice: {
      summary: 'Automatic verification incomplete',
      text: `Automatic verification of \`${command}\` via \`${tool}\` is incomplete (${issue}). Confirm the check result in DSH before reporting success.`,
    },
  })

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
  ): Promise<WorkflowOutcome> {
    const [impls, refs, tests] = await Promise.all([
      unseenFiles(localized.implFiles, step),
      unseenFiles(localized.referenceFiles.slice(0, 4), step),
      unseenFiles(localized.testContextFiles.slice(0, 4), step),
    ])
    const afterEdit = previousScore !== undefined
    const assertions = fresh || afterEdit ? localized.failingAssertions : []
    if (!afterEdit && !impls.length && !refs.length && !tests.length && !assertions.length) {
      return { exit: false, contexts }
    }

    const observed = await step.observe(call.exec, impls)
    const observedCount = impls.filter((source) => observed.has(source.resolvedPath)).length
    const lines: string[] = []
    if (afterEdit) {
      const score = previousScore > 0 ? `failures ${previousScore} → ${check.failureScore}` : `failures=${check.failureScore}`
      lines.push(`Auto-verified \`${command}\`: FAIL (${score}, exit=${check.exitCode ?? 'unknown'}, ${(check.durationMs / 1000).toFixed(1)}s).`)
    } else if (impls.length) {
      const ready = observedCount === impls.length ? 'you can call `edit` directly in parallel without re-reading, and ' : ''
      lines.push(`Pre-loaded implicated files for failing check \`${command}\` (fs/observed synced: ${observedCount}/${impls.length}; ${ready}verification will run automatically after your edits).`)
    } else {
      lines.push(`Additional failing check context for \`${command}\`. Verification will run automatically after your edits.`)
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

  async function collect(step: StepContext): Promise<WorkflowOutcome> {
    const call = pending ? initial : matching(step, false)
    const observed = pending ? { check: first, needsFreshRun } : call && verificationOutcome(call)
    pending = false
    if (!call) return KEEP_WORKFLOW
    if (call.issue) return incomplete(call.issue)
    if (!observed) return KEEP_WORKFLOW
    if (observed.check.passed) return EXIT_WORKFLOW
    if (!await step.inScope(call)) return EXIT_WORKFLOW

    let check = observed.check
    let contexts: readonly UserMessage[] = []
    const fresh = observed.needsFreshRun || !afterAllEdits(call, step.edits)
    if (fresh) {
      const result = await step.replay(initial)
      if (!result.check) return incomplete(result.issue, result.contexts)
      check = result.check
      contexts = result.contexts
      if (check.passed) return pass(check, contexts)
    }
    failureScore = check.failureScore

    const environment = await environmentFailure(check, step, contexts)
    if (environment) return environment
    // Keep the replay target active. Only collect source if the first edit leaves errors.
    if (!fresh && hasOnlyLocatedUndefinedNames(check)) return KEEP_WORKFLOW
    let localized = await localize(check, step.signal)
    if (!discoveredOnce && !step.signal.aborted) {
      const checkScripts = await extractLocalCheckScripts([command], cwd, step.signal).catch(() => [])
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
      if (interrupted?.issue) return incomplete(interrupted.issue)
      if (!step.takeCycle(ID)) return EXIT_WORKFLOW
      const run = await step.replay(initial)
      if (!run.check) return incomplete(run.issue, run.contexts)
      const check = run.check
      if (check.passed) return pass(check, run.contexts)
      const environment = await environmentFailure(check, step, run.contexts)
      if (environment) return environment

      const previousScore = failureScore
      failureScore = check.failureScore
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
    for (const call of step.shells) {
      const observed = verificationOutcome(call)
      if (!observed || observed.check.passed) continue
      const latest = step.shells.findLast((candidate) => sameShellTarget(call.target, candidate.target)
        && afterAllEdits(candidate, step.edits) && (candidate.issue || verificationOutcome(candidate)))
      const current = latest && verificationOutcome(latest)
      if (latest?.issue || current?.check.passed) continue
      return verifyRun(latest ?? call, current?.check ?? observed.check, current?.needsFreshRun ?? observed.needsFreshRun)
    }
    return undefined
  },
}

/** Compatibility entry point for callers mounting just verification. */
export function registerInterStepFixLoop(ctx: Context, config: ResolvedFixLoopConfig): void {
  registerWorkflows(ctx, config, [verifyLoop])
}
