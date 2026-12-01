import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import type { CheckCommandResult, FixLoopState, FixLoopStats } from './types.js'

export interface FixLoopReceiptOptions {
  readonly scope: readonly string[]
  readonly coverageIncomplete: boolean
}

function appendCheck(
  lines: string[], command: string, result?: CheckCommandResult, detail: 'none' | 'verify' | 'receipt' = 'none',
): void {
  if (!result || result.pending) {
    lines.push(`- PENDING \`${command}\``)
    return
  }
  const status = result.passed ? 'PASS' : result.timedOut ? 'TIMEOUT' : 'FAIL'
  const exit = result.exitCode ?? result.signalName ?? 'unavailable'
  lines.push(`- ${status} \`${command}\` (${result.observation ?? `exit=${exit}`}, ${(result.durationMs / 1000).toFixed(1)}s)`)
  const summaries = detail === 'receipt'
    ? result.summaryLines.filter(line => !/^(?:Duration(?:\b|_)|Time:|Done in\b|Built in\b)/i.test(line))
    : result.summaryLines
  for (const summary of summaries) lines.push(`    ${summary}`)
  if (detail === 'receipt' && !result.passed) {
    const { clusters, fallbackTail } = parseAndClusterErrors(cleanBuildLog(result.rawOutput).cleaned, 2)
    const evidence = clusters.length
      ? clusters.flatMap(cluster => (cluster.excerpt || cluster.message).split('\n'))
      : fallbackTail.split('\n').slice(-8)
    const diagnostics = new Set(evidence.map(line => line.trim().slice(0, 240)).filter(line => line && !result.summaryLines.includes(line)))
    for (const line of [...diagnostics].slice(0, 6)) lines.push(`    ${line}`)
  } else if (detail === 'verify' && !result.passed && result.summaryLines.length === 0) {
    const output = cleanBuildLog(result.rawOutput).cleaned.split('\n').filter(line => line.trim()).slice(-4)
    for (const line of output) lines.push(`    ${line.trim().slice(0, 240)}`)
  }
}

/**
 * Format a self-contained, DSH-native handoff report that the main agent can trust
 * and act on immediately as if it had performed the fixes itself:
 * - Lists every modified file with root-cause reason + `[observed: synced with session]`
 * - Includes the exact unified diff (eliminating `git diff` and `read` re-checks)
 * - Includes exact verification command receipts with real exit codes & summary lines
 *   (eliminating redundant test/tsc re-runs)
 */
export function formatFixLoopReport(
  state: Readonly<FixLoopState>,
  options: { readonly showStats: boolean; readonly title?: string; readonly receipt?: FixLoopReceiptOptions },
): { readonly report: string; readonly stats: FixLoopStats } {
  const title = options.title ?? 'Offload Fix Loop'
  const receipt = options.receipt
  const resolved = state.allPassed && !receipt?.coverageIncomplete
  const durationMs = Math.round(performance.now() - state.startedAtMs)
  const modified = [...state.modifiedFilesMap.values()]
  const observedSet = new Set(state.observedFiles)
  const totalChecks = state.input.commands.length
  const reusedCachedFailures = state.reusedCachedFailures ?? 0
  const focusedChecks = state.focusedCheckResults ?? []
  const passedChecks = focusedChecks.length ? 0 : state.checkResults.filter((r) => r.passed).length

  const lines: string[] = []

  if (state.allPassed && !resolved) {
    lines.push(`[${title}] CHECKS COMPLETE — ${passedChecks}/${totalChecks} defined checks passed. COVERAGE INCOMPLETE`)
  } else if (state.input.mode === 'verify') {
    const status = state.allPassed ? 'VERIFIED' : state.stopReason ? 'VERIFICATION INCOMPLETE' : 'VERIFICATION FAILED'
    lines.push(`[${title}] ${status} — ${passedChecks}/${totalChecks} checks passed (${(durationMs / 1000).toFixed(1)}s)`)
  } else if (state.allPassed && state.iteration === 0) {
    lines.push(`[${title}] ALREADY PASSING — All verification checks passed (${passedChecks}/${totalChecks} checks, 0 edits needed)`)
  } else if (state.allPassed) {
    lines.push(
      receipt ? `[${title}] RESOLVED — ${passedChecks}/${totalChecks} checks passed after applying the changes`
        : `[${title}] RESOLVED — All verification checks passed (${passedChecks}/${totalChecks} checks, ${state.iteration} iteration${state.iteration === 1 ? '' : 's'}, ${(durationMs / 1000).toFixed(1)}s)`,
    )
  } else {
    const status = state.input.mode === 'change'
      ? 'No proposed change passed full verification.'
      : focusedChecks.length
        ? `${focusedChecks.length} focused checks passed. Full verification pending.`
        : `${passedChecks}/${totalChecks} requested checks passed after ${state.iteration} iteration(s).`
    lines.push(`[${title}] PARTIAL / UNRESOLVED — ${status}`)
  }
  if (!state.allPassed && state.stopReason === 'budget') lines.push('Stopped at the work deadline to finish the handoff.')
  if (!state.allPassed && state.stopReason === 'incomplete-verification') lines.push('Stopped after verification was interrupted.')
  if (state.stopReason === 'no-editable-source') lines.push('No editable implementation file was found. Supply the relevant source paths in targetFiles.')
  if (state.stopReason === 'needs-handoff') {
    lines.push(`Stopped early for main-agent handoff: ${state.handoffNote ?? 'task requires investigation outside the bounded fix loop.'}`)
    if (state.discoveredTargets?.length) {
      lines.push(`Discovered candidate files: ${state.discoveredTargets.join(', ')}`)
    }
  }
  if (reusedCachedFailures > 0) {
    lines.push(`Initial diagnosis reused ${reusedCachedFailures} failed shell check result(s).`)
  }

  if (receipt) lines.push(`Working directory: \`${state.input.cwd}\``, ...receipt.scope)
  lines.push('')
  lines.push(state.allPassed ? (receipt ? 'Verification Receipt' : 'Verification Receipt (scope is the commands listed below)')
    : state.input.mode === 'change' ? 'Baseline Verification' : 'Requested Verification')
  const detail = receipt ? 'receipt' : (state.input.mode === 'verify' || state.stopReason === 'needs-handoff') ? 'verify' : 'none'
  for (const [index, command] of state.input.commands.entries()) {
    appendCheck(lines, command, focusedChecks.length ? undefined : state.checkResults[index], detail)
  }
  if (focusedChecks.length) {
    lines.push('', 'Focused verification when each retained patch was applied')
    for (const result of focusedChecks) appendCheck(lines, result.command, result)
  }
  if (state.incompleteChecks?.length) {
    lines.push('', 'Interrupted verification attempt')
    for (const result of state.incompleteChecks) appendCheck(lines, result.command, result, receipt ? 'receipt' : 'none')
  }
  if (!state.allPassed && state.rejectedChecks?.length) {
    lines.push('', 'Verification of rolled-back changes')
    for (const result of state.rejectedChecks) appendCheck(lines, result.command, result, receipt ? 'receipt' : 'none')
  }
  if (state.input.mode === 'verify' && state.allPassed && !resolved) {
    lines.push('Report the completed checks and the package manifest coverage gap for this Git selection.')
  }

  if (modified.length > 0) {
    lines.push('')
    lines.push('Root Causes & Fixes Applied:')
    const missingReasons = new Set<string>()
    let observedCount = 0
    for (const [idx, rec] of modified.entries()) {
      const observed = observedSet.has(rec.file) || observedSet.has(rec.resolvedPath)
      if (observed) observedCount += 1
      if (rec.reasons.length === 0) missingReasons.add(rec.file)
      const obsTag = observed
        ? receipt ? '' : rec.deleted ? ' [observed: absent]' : ' [observed: synced at latest version]'
        : ' [observation unavailable]'
      const reasonText = rec.reasons.length > 0 ? rec.reasons.join(' / ') : 'Root cause pending'
      lines.push(`${idx + 1}. \`${rec.file}\`${rec.deleted ? ' [deleted]' : ''}${obsTag} — ${reasonText}`)
    }
    for (const attempt of state.attempts) {
      if ((attempt.status === 'resolved' || attempt.status === 'progressed')
        && attempt.analysis.trim() && attempt.editedFiles.some((file) => missingReasons.has(file))) {
        lines.push(`Round ${attempt.iteration} analysis: ${attempt.analysis.trim()}`)
      }
    }
    lines.push(`DSH file observations: ${observedCount}/${modified.length} synchronized.`)
    if (state.input.allowEditTests !== true) {
      lines.push('Test file edits: 0 (allowEditTests=false).')
    }
  } else if (state.attempts.length > 0) {
    lines.push('')
    lines.push('No net file modifications remained (regressing/failed attempts were cleanly rolled back).')
  }

  if (state.diffError) {
    lines.push('', `Snapshot diff unavailable: ${state.diffError}`)
  } else if (state.unifiedDiff.length > 0) {
    lines.push('')
    lines.push(state.receiptDiff ? 'Applied Changes (snapshot unified diff with reduced context):' : 'Applied Changes (complete snapshot unified diff):')
    lines.push('```diff')
    lines.push(state.receiptDiff ?? state.unifiedDiff)
    lines.push('```')
  }

  if (!state.allPassed) {
    const diagnostics = focusedChecks.length ? [] : state.failingAssertions.slice(0, 8).flatMap(assertion => {
      const message = assertion.message.slice(0, 220)
      const file = assertion.file
      if (receipt && lines.some(line => line.includes(message) && (!file || line.includes(file)))) return []
      const loc = file ? `${file}${assertion.line ? `:${assertion.line}` : ''} — ` : ''
      return [loc + message]
    })
    if (diagnostics.length) {
      lines.push('', 'Diagnostics from the last localization:')
      for (const [index, diagnostic] of diagnostics.entries()) lines.push(`${index + 1}. ${diagnostic}`)
    }
    if (state.attempts.length > 0) {
      lines.push('', 'Attempt Trace:')
      const shown = new Set<string>()
      for (const att of state.attempts) {
        const detail = `[${att.status}]: score ${att.errorsBefore} -> ${att.errorsAfter}${att.note ? ` (${att.note})` : ''}`
        if (receipt && shown.has(detail)) continue
        shown.add(detail)
        lines.push(`- Iter ${att.iteration} ${detail}`)
      }
    }
  }

  if (options.showStats && (!receipt || state.llmCalls > 0)) {
    const u = state.subagentUsage
    const subTotal = u.inputTokens + u.cacheReadTokens + u.outputTokens
    const tokenPart = subTotal > 0
      ? ` | subagentTokens=${subTotal} (in=${u.inputTokens}, cache=${u.cacheReadTokens}, out=${u.outputTokens}, reason=${u.reasoningTokens})`
      : ''
    lines.push('')
    lines.push(
      receipt ? `Repair stats: llmCalls=${state.llmCalls}${tokenPart}`
        : `${title} Stats: resolved=${resolved} | iterations=${state.iteration} | llmCalls=${state.llmCalls} | filesModified=${modified.length} | failures ${state.initialFailureScore}->${state.currentFailureScore} | ${durationMs}ms${tokenPart}`,
    )
  }

  const report = lines.join('\n')
  const stats: FixLoopStats = {
    resolved,
    iterations: state.iteration,
    llmCalls: state.llmCalls,
    reusedCachedFailures,
    modifiedFiles: modified.length,
    initialFailureScore: state.initialFailureScore,
    finalFailureScore: state.currentFailureScore,
    durationMs,
    subagentUsage: state.subagentUsage,
  }
  return { report, stats }
}
