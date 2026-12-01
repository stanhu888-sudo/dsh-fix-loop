import { resolve } from 'node:path'
import type { ResolvedOffloadConfig } from '../../config.js'
import { END, StateGraph, type CompiledGraph } from '../../engine/index.js'
import type { OffloadLlmClient } from '../../llm/client.js'
import { pathKey } from '../scoped-files.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import { buildUnifiedDiffsForFiles, runChecksSequentially, verificationImproved } from './checks.js'
import { collectRequestedFiles, detectNonCodeEnvironmentFailure, discoverTargetScope, expandDeepContext, extractLocalCheckScripts, type TargetDiscoveryTrigger } from './discover.js'
import { formatFixLoopReport, type FixLoopReceiptOptions } from './formatter.js'
import { localizeFailures } from './localize.js'
import { applyProposedEdits, generateFixPatch, readSnapshotText, restoreSnapshots, type ApplyEditsOutcome } from './patch.js'
import type { AppliedFileRecord, CheckCommandResult, FileSnapshot, FixLoopAttempt, FixLoopState } from './types.js'

const MAX_FOCUSED_MODULE_ATTEMPTS = 2
const MAX_FOCUSED_QUEUE_LLM_CALLS = 14
const MAX_CONTEXT_REQUESTS = 2
const FINALIZATION_RESERVE_MS = 15_000
const DEFAULT_CHECK_ESTIMATE_MS = 5_000
const FULL_RECEIPT_DIFF_CHARS = 4_096

type VerificationRun = Awaited<ReturnType<typeof runChecksSequentially>> & { readonly repairableFailure?: boolean }

export interface FixLoopGraphDeps {
  readonly config: ResolvedOffloadConfig
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly llmClient?: OffloadLlmClient | (() => Promise<OffloadLlmClient>)
  readonly receipt?: FixLoopReceiptOptions
  readonly verification?: {
    readonly title: string
    readonly run: (signal: AbortSignal, deadlineAtMs: number) => Promise<VerificationRun>
    readonly resolveAllowedFile: (path: string) => Promise<string | undefined>
    readonly recordOriginal: (path: string, original: FileSnapshot) => void
  }
}

function keepEdits(state: Readonly<FixLoopState>, applied: ApplyEditsOutcome) {
  const initialSnapshots = new Map(state.initialSnapshots)
  const modifiedFilesMap = new Map<string, AppliedFileRecord>(state.modifiedFilesMap)
  for (const file of applied.touchedFiles) {
    const previous = modifiedFilesMap.get(file.resolvedPath)
    if (!initialSnapshots.has(file.resolvedPath)) {
      initialSnapshots.set(file.resolvedPath, applied.roundSnapshots.get(file.resolvedPath)!)
    }
    modifiedFilesMap.set(file.resolvedPath, {
      ...file,
      editsApplied: (previous?.editsApplied ?? 0) + file.editsApplied,
      reasons: [...new Set([...(previous?.reasons ?? []), ...file.reasons])],
    })
  }
  return { initialSnapshots, modifiedFilesMap }
}

function finishAttempt(
  state: Readonly<FixLoopState>,
  attempt: FixLoopAttempt,
  additional: Partial<FixLoopState> = {},
): Partial<FixLoopState> {
  let focusedQueue = state.focusedQueue
  if (state.activeModule) {
    const attempts = state.activeModule.attempts + 1
    const rest = state.focusedQueue.slice(1)
    focusedQueue = attempt.status === 'progressed' || attempts >= MAX_FOCUSED_MODULE_ATTEMPTS
      ? rest
      : [{ ...state.activeModule, attempts }, ...rest]
  }
  const focusedChecks = additional.focusedCheckResults ?? state.focusedCheckResults
  const closedCycle = !state.activeModule || (focusedQueue.length === 0 && !focusedChecks?.length)
  return {
    proposal: undefined,
    focusedQueue,
    activeModule: undefined,
    fullCycles: state.fullCycles + (closedCycle ? 1 : 0),
    attempts: [...state.attempts, attempt],
    ...additional,
  }
}

/** Run diagnosis, edits, and verification in order, keeping only verified transactions. */
export function createFixLoopGraph(deps: FixLoopGraphDeps): CompiledGraph<FixLoopState> {
  const config = deps.config.fixLoop
  const resolveAllowedFile = deps.verification?.resolveAllowedFile ?? deps.resolveAllowedFile
  const finalizeReserveMs = Math.min(FINALIZATION_RESERVE_MS, Math.floor(config.timeoutMs / 4))
  const workDeadline = (state: Readonly<FixLoopState>) => state.startedAtMs + config.timeoutMs - finalizeReserveMs
  const workRemaining = (state: Readonly<FixLoopState>) => Math.floor(workDeadline(state) - performance.now())
  const runChecks = (
    state: Readonly<FixLoopState>,
    signal: AbortSignal,
    commands = state.input.commands,
    cachedFailures?: ReadonlyMap<string, CheckCommandResult>,
  ): Promise<VerificationRun> => deps.verification?.run(signal, workDeadline(state)) ?? runChecksSequentially(commands, state.input.cwd, config.checkTimeoutMs, signal, {
    deadlineAtMs: workDeadline(state),
    cachedFailures,
  })
  const incompleteReason = (state: Readonly<FixLoopState>) =>
    workRemaining(state) < 1 ? 'budget' as const : 'incomplete-verification' as const

  const canCollectTargets = (state: Readonly<FixLoopState>): boolean =>
    !state.collected?.targets
    && !deps.verification
    && state.input.mode !== 'change'
    && !state.input.fileOperations?.length

  const missingTargetTrigger = (state: Readonly<FixLoopState>): TargetDiscoveryTrigger | undefined => {
    if (!canCollectTargets(state)) return undefined
    if (state.implFiles.length === 0) return 'no-editable-source'
    if (state.input.focusedCommands || state.activeModule || state.focusedQueue.length) {
      return undefined
    }
    if ((state.checkScripts?.length ?? 0) > 0 && state.attempts.length === 0) {
      return 'check-script'
    }
    if (state.attempts.at(-1)?.status === 'progressed' && state.initialFailingFiles?.length) {
      const known = new Set([
        ...state.initialFailingFiles.map(pathKey),
        ...(state.input.targetFiles ?? []).map((file) => pathKey(file.replace(/\\/g, '/').replace(/^\.\//, ''))),
      ])
      if ((state.failingFiles ?? []).some((file) => !known.has(pathKey(file)))) {
        return 'fail-fast-cascade'
      }
    }
    return undefined
  }

  /** Pure 0-LLM readiness router: jumps to a bounded precondition collector only when a required input is missing. */
  const evaluateReadiness = (state: Readonly<FixLoopState>) => {
    if (state.stopReason || workRemaining(state) < 1) return 'finalize'
    if (missingTargetTrigger(state)) return 'discover_targets'
    if (!state.implFiles.length && !deps.verification && state.input.mode !== 'change' && !state.input.fileOperations?.length) {
      return 'finalize'
    }
    return 'generate_patch'
  }

  const afterAttempt = (state: Readonly<FixLoopState>) => {
    if (state.allPassed || state.stopReason || workRemaining(state) < 1) return 'finalize'
    if (!state.focusedQueue.length && state.focusedCheckResults?.length) return 'verify_focused'
    if (state.llmCalls >= Math.max(state.maxIterations, MAX_FOCUSED_QUEUE_LLM_CALLS)
      || (!state.focusedQueue.length && state.fullCycles >= state.maxIterations)) return 'finalize'

    const last = state.attempts.at(-1)
    const previous = state.attempts.at(-2)
    if (last && last.status === previous?.status
      && (last.status === 'llm-error'
        || (!state.focusedQueue.length && (last.status === 'patch-error' || last.status === 'rolled-back')))) {
      return 'finalize'
    }
    if (last?.status === 'rolled-back'
      && !state.collected?.expandedContext
      && !state.activeModule
      && !state.focusedQueue.length
      && !deps.verification
      && state.input.mode !== 'change'
      && state.implFiles.length > 0) {
      return 'expand_context'
    }
    return 'localize'
  }

  return new StateGraph<FixLoopState>()
    .addNode('run_initial_checks', async (state, ctx) => {
      const cachedFailures = state.input.mode === undefined || state.input.mode === 'repair' ? state.input.initialCachedChecks : undefined
      const run = await runChecks(state, ctx.signal, state.input.commands, cachedFailures)
      const isRepairFailure = !deps.verification && state.input.mode !== 'verify' && state.input.mode !== 'change' && !run.allPassed
      const envFailure = isRepairFailure && (run.complete || run.repairableFailure)
        ? await detectNonCodeEnvironmentFailure(run.results, state.input.cwd, ctx.signal).catch(() => undefined)
        : undefined
      const checkScripts = !deps.verification && state.input.mode !== 'verify' && !run.allPassed && !envFailure
        ? await extractLocalCheckScripts(state.input.commands, state.input.cwd, ctx.signal).catch(() => [])
        : []
      ctx.record({
        allPassed: run.allPassed && state.input.mode !== 'change',
        failureScore: run.totalFailureScore,
        reusedCachedFailures: run.reusedCachedFailures,
        ...(checkScripts.length ? { checkScripts } : {}),
        ...(envFailure ? { envFastFail: envFailure.category } : {}),
      })
      return {
        checkResults: run.results,
        checkScripts,
        reusedCachedFailures: run.reusedCachedFailures,
        allPassed: run.allPassed && state.input.mode !== 'change',
        initialFailureScore: run.totalFailureScore,
        currentFailureScore: run.totalFailureScore,
        ...(envFailure
          ? { stopReason: 'needs-handoff' as const, handoffNote: envFailure.reason }
          : (run.complete || run.repairableFailure ? {} : { stopReason: incompleteReason(state) })),
      }
    })
    .addNode('localize', async (state, ctx) => {
      let focusedQueue = state.focusedQueue
      let localized: Awaited<ReturnType<typeof localizeFailures>> | undefined
      const nextModule = focusedQueue[0]
      const lastAttempt = state.attempts.at(-1)
      const canExpand = (!nextModule || nextModule.attempts > 0)
        && (lastAttempt?.status === 'rolled-back' || lastAttempt?.status === 'patch-error')
      const expandFiles = canExpand
        ? lastAttempt.editedFiles.length ? lastAttempt.editedFiles : state.implFiles.slice(0, 1).map((file) => file.file)
        : undefined
      if (!nextModule || expandFiles?.length) {
        const remainingMs = workRemaining(state)
        if (remainingMs < 1) return { stopReason: 'budget' }
        localized = await localizeFailures({
          cwd: state.input.cwd,
          checkResults: state.checkResults,
          targetFiles: [...(state.input.targetFiles ?? []), ...(state.input.fileOperations ?? []).filter((op) => op.op !== 'create').map((op) => op.file)],
          discoveredTargets: state.discoveredTargets,
          referenceFiles: state.referenceFiles,
          expandedContextFiles: state.expandedContextFiles,
          allowEditTests: state.input.allowEditTests,
          focusedCommands: state.input.focusedCommands,
          expandFiles,
          resolveAllowedFile,
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(remainingMs)]),
        })
        if (!deps.verification && state.input.mode !== 'change' && !state.input.fileOperations?.length && state.attempts.length === 0) focusedQueue = localized.focusedModules
        if (nextModule) {
          const refreshed = localized.focusedModules.find((module) => module.id === nextModule.id)
          if (refreshed) focusedQueue = [{ ...refreshed, attempts: nextModule.attempts }, ...focusedQueue.slice(1)]
        }
      }

      const active = focusedQueue[0]
      const implFiles = active?.implFiles ?? localized?.implFiles ?? []
      const failingFiles = localized?.failingFiles ?? state.failingFiles ?? []
      const initialFailingFiles = state.initialFailingFiles ?? failingFiles
      const noEditableSource = !implFiles.length && Boolean(state.collected?.targets) && !deps.verification
        && state.input.mode !== 'change' && !state.input.fileOperations?.length
      ctx.record({
        mode: active ? 'focused' : 'classic',
        ...(active ? { module: active.id, queueRemaining: focusedQueue.length } : {}),
        implFiles: implFiles.map((file) => file.file),
        implChars: implFiles.reduce((size, file) => size + file.content.length, 0),
      })
      return {
        focusedQueue,
        activeModule: active,
        failingAssertions: active?.failingAssertions ?? localized?.failingAssertions ?? [],
        failingFiles,
        initialFailingFiles,
        implFiles,
        testContextFiles: active?.testContextFiles ?? localized?.testContextFiles ?? [],
        loadedReferenceFiles: localized?.referenceFiles ?? state.loadedReferenceFiles ?? [],
        ...(noEditableSource ? { stopReason: 'no-editable-source' } : {}),
      }
    })
    .addNode('discover_targets', async (state, ctx) => {
      const remainingMs = workRemaining(state)
      if (remainingMs < 1) return { stopReason: 'budget', collected: { ...state.collected, targets: true } }
      const trigger = missingTargetTrigger(state) ?? 'no-editable-source'
      const outcome = await discoverTargetScope({
        cwd: state.input.cwd,
        commands: state.input.commands,
        checkResults: state.checkResults,
        checkScripts: state.checkScripts ?? [],
        currentImplFiles: state.implFiles,
        existingTargets: [...(state.input.targetFiles ?? []), ...(state.discoveredTargets ?? [])],
        goal: state.input.goal,
        trigger,
        allowEditTests: state.input.allowEditTests ?? false,
        resolveAllowedFile,
        llmClient: deps.llmClient,
        timeoutMs: Math.min(config.llmTimeoutMs, remainingMs),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(remainingMs)]),
      })
      const usage = outcome.usage
      const subagentUsage = usage
        ? {
            inputTokens: state.subagentUsage.inputTokens + usage.inputTokens,
            cacheReadTokens: state.subagentUsage.cacheReadTokens + usage.cacheReadTokens,
            outputTokens: state.subagentUsage.outputTokens + usage.outputTokens,
            reasoningTokens: state.subagentUsage.reasoningTokens + usage.reasoningTokens,
          }
        : state.subagentUsage
      const discoveredTargets = [...new Set([...(state.discoveredTargets ?? []), ...outcome.targets])]
      const referenceFiles = [...new Set([...(state.referenceFiles ?? []), ...outcome.referenceFiles])]
      const stopReason = !outcome.canFixInLoop
        ? 'needs-handoff' as const
        : state.implFiles.length === 0 && discoveredTargets.length === 0
          ? 'no-editable-source' as const
          : undefined
      ctx.record({
        trigger,
        source: outcome.source,
        usedLlm: outcome.usedLlm,
        discovered: outcome.targets.length,
        newTargets: outcome.newTargets.length,
        referenceFiles: outcome.referenceFiles.length,
        canFixInLoop: outcome.canFixInLoop,
      })
      return {
        collected: { ...state.collected, targets: true },
        discoveredTargets,
        referenceFiles,
        llmCalls: state.llmCalls + (outcome.usedLlm ? 1 : 0),
        subagentUsage,
        ...(!outcome.canFixInLoop && outcome.reason ? { handoffNote: outcome.reason } : {}),
        ...(stopReason ? { stopReason } : {}),
      }
    })
    .addNode('expand_context', async (state, ctx) => {
      const remainingMs = workRemaining(state)
      if (remainingMs < 1) return { stopReason: 'budget', collected: { ...state.collected, expandedContext: true } }
      const outcome = await expandDeepContext({
        cwd: state.input.cwd,
        implFiles: state.implFiles,
        failingAssertions: state.failingAssertions,
        testContextFiles: state.testContextFiles,
        existingExpanded: state.expandedContextFiles ?? [],
        allowEditTests: state.input.allowEditTests ?? false,
        resolveAllowedFile,
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(remainingMs)]),
      })
      const expandedContextFiles = [...new Set([...(state.expandedContextFiles ?? []), ...outcome.expandedFiles])]
      ctx.record({ source: outcome.source, added: outcome.expandedFiles })
      return {
        collected: { ...state.collected, expandedContext: true },
        expandedContextFiles,
      }
    })
    .addNode('fetch_requested_files', async (state, ctx) => {
      const remainingMs = workRemaining(state)
      const requested = state.pendingNeedFiles ?? []
      const nextCount = (state.contextRequests ?? 0) + 1
      if (remainingMs < 1) return { stopReason: 'budget', pendingNeedFiles: [], contextRequests: nextCount }
      const alreadyLoaded = [
        ...state.implFiles.map((file) => file.file),
        ...state.testContextFiles.map((file) => file.file),
        ...(state.loadedReferenceFiles ?? []).map((file) => file.file),
      ]
      const outcome = await collectRequestedFiles({
        cwd: state.input.cwd,
        requestedFiles: requested,
        alreadyLoaded,
        checkScripts: state.checkScripts ?? [],
        allowEditTests: state.input.allowEditTests ?? false,
        resolveAllowedFile,
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(remainingMs)]),
      })
      const addedTotal = outcome.addedEditable.length + outcome.addedReference.length
      ctx.record({
        requested,
        addedEditable: outcome.addedEditable,
        addedReference: outcome.addedReference,
        requestNumber: nextCount,
      })
      if (addedTotal === 0) {
        return finishAttempt(state, {
          iteration: state.iteration,
          status: 'patch-error',
          analysis: 'Requested additional files could not be loaded.',
          editedFiles: [],
          errorsBefore: state.currentFailureScore,
          errorsAfter: state.currentFailureScore,
          note: `No new workspace files found for needFiles: ${requested.join(', ')}`,
        }, {
          pendingNeedFiles: [],
          contextRequests: nextCount,
        })
      }
      return {
        pendingNeedFiles: [],
        contextRequests: nextCount,
        expandedContextFiles: [...new Set([...(state.expandedContextFiles ?? []), ...outcome.addedEditable])],
        referenceFiles: [...new Set([...(state.referenceFiles ?? []), ...outcome.addedReference])],
      }
    })
    .addNode('generate_patch', async (state, ctx) => {
      const active = state.activeModule
      const estimate = (result?: CheckCommandResult) =>
        Math.min(config.checkTimeoutMs, result?.durationMs || DEFAULT_CHECK_ESTIMATE_MS)
      const verifyReserveMs = active
        ? estimate(state.focusedCheckResults?.at(-1))
        : state.checkResults.reduce((sum, result) => sum + estimate(result), 0)
      const capMs = active ? Math.min(config.focusedLlmTimeoutMs, config.llmTimeoutMs) : config.llmTimeoutMs
      let timeoutMs = Math.min(capMs, workRemaining(state) - verifyReserveMs)
      if (timeoutMs < 1) return { stopReason: 'budget', proposal: undefined }

      const iteration = state.iteration + 1
      let llmCalls = state.llmCalls
      try {
        const llmClient = typeof deps.llmClient === 'function' ? await deps.llmClient() : deps.llmClient
        ctx.signal.throwIfAborted()
        if (!llmClient) throw new Error('Repair requires an LLM client.')
        timeoutMs = Math.min(capMs, workRemaining(state) - verifyReserveMs)
        if (timeoutMs < 1) return { stopReason: 'budget', proposal: undefined }
        llmCalls += 1
        const proposal = await generateFixPatch(
          { ...state, iteration },
          llmClient,
          { timeoutMs, signal: ctx.signal },
        )
        const usage = proposal.usage
        const subagentUsage = usage
          ? {
              inputTokens: state.subagentUsage.inputTokens + usage.inputTokens,
              cacheReadTokens: state.subagentUsage.cacheReadTokens + usage.cacheReadTokens,
              outputTokens: state.subagentUsage.outputTokens + usage.outputTokens,
              reasoningTokens: state.subagentUsage.reasoningTokens + usage.reasoningTokens,
            }
          : state.subagentUsage
        const canRequestContext = proposal.edits.length === 0
          && !proposal.fileChanges?.length
          && Boolean(proposal.needFiles?.length)
          && (state.contextRequests ?? 0) < MAX_CONTEXT_REQUESTS
          && !active
          && !state.focusedQueue.length
          && !deps.verification
          && state.input.mode !== 'change'
        if (canRequestContext) {
          ctx.record({ iteration, needFiles: proposal.needFiles, model: proposal.modelLabel, timeoutMs })
          return { iteration, llmCalls, subagentUsage, proposal: undefined, pendingNeedFiles: proposal.needFiles }
        }
        const canVoluntaryHandoff = proposal.edits.length === 0
          && !proposal.fileChanges?.length
          && Boolean(proposal.handoffReason)
          && !active
          && !state.focusedQueue.length
          && state.input.mode !== 'change'
        if (canVoluntaryHandoff) {
          ctx.record({ iteration, handoffReason: proposal.handoffReason, model: proposal.modelLabel, timeoutMs })
          return {
            iteration,
            llmCalls,
            subagentUsage,
            proposal: undefined,
            pendingNeedFiles: [],
            stopReason: 'needs-handoff' as const,
            handoffNote: proposal.handoffReason,
          }
        }
        ctx.record({ iteration, editsProposed: proposal.edits.length, model: proposal.modelLabel, timeoutMs })
        return { iteration, llmCalls, subagentUsage, proposal, pendingNeedFiles: [] }
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        const score = active?.failureScore ?? state.currentFailureScore
        ctx.record({ iteration, error: reason, timeoutMs })
        return finishAttempt(state, {
          iteration,
          status: 'llm-error',
          analysis: 'Patch generation call failed.',
          editedFiles: [],
          errorsBefore: score,
          errorsAfter: score,
          note: active ? `[${active.id}] ${reason}` : reason,
        }, { iteration, llmCalls })
      }
    })
    .addNode('apply_and_verify', async (state, ctx) => {
      const proposal = state.proposal
      if (!proposal) return {}
      if (workRemaining(state) < 1) return { stopReason: 'budget', proposal: undefined }

      const active = state.activeModule
      const scoreBefore = active?.failureScore ?? state.currentFailureScore
      const readOnlyReferenceKeys = !state.input.allowEditTests && state.input.mode !== 'change' && !deps.verification
        ? (() => {
            const explicitEditable = new Set([
              ...(state.input.targetFiles ?? []),
              ...(state.discoveredTargets ?? []),
            ].map((file) => pathKey(resolve(state.input.cwd, file))))
            return new Set(
              (state.referenceFiles ?? [])
                .map((file) => pathKey(resolve(state.input.cwd, file)))
                .filter((key) => !explicitEditable.has(key)),
            )
          })()
        : undefined
      const effectiveResolveAllowed = readOnlyReferenceKeys?.size
        ? async (path: string) => {
            const allowed = resolveAllowedFile ? await resolveAllowedFile(path) : path
            return allowed && !readOnlyReferenceKeys.has(pathKey(allowed)) ? allowed : undefined
          }
        : resolveAllowedFile
      const applied = await applyProposedEdits({
        cwd: state.input.cwd,
        edits: proposal.edits,
        allowEditTests: state.input.allowEditTests ?? false,
        atomic: state.input.mode === 'change',
        signal: ctx.signal,
        resolveAllowedFile: effectiveResolveAllowed,
        recordOriginal: deps.verification?.recordOriginal,
        fileOperations: state.input.fileOperations,
        fileChanges: proposal.fileChanges,
      })
      const editedFiles = applied.touchedFiles.map((file) => file.file)
      const attempt = (
        status: FixLoopAttempt['status'],
        errorsAfter: number,
        note?: string,
      ): FixLoopAttempt => ({
        iteration: state.iteration,
        status,
        analysis: proposal.analysis,
        editedFiles,
        errorsBefore: scoreBefore,
        errorsAfter,
        note: active && note ? `[${active.id}] ${note}` : note,
      })
      if (applied.appliedCount === 0) {
        const note = applied.rejections.slice(0, 3).join(' / ') || 'LLM proposed no applicable edits.'
        ctx.record({ status: 'patch-error', note })
        return finishAttempt(state, attempt('patch-error', scoreBefore, note))
      }

      let keep = false
      try {
        const fastCommand = active?.fastCheckCommand
        const run = await runChecks(state, ctx.signal, fastCommand ? [fastCommand] : state.input.commands)
        ctx.signal.throwIfAborted()
        if (!run.complete) {
          ctx.record({ status: 'verification-incomplete', touchedFiles: editedFiles })
          if (run.repairableFailure) {
            const failed = run.results.find((result) => !result.pending && !result.passed)
            return finishAttempt(state, attempt('rolled-back', scoreBefore, failed?.rawOutput.slice(-500) || 'Service exited during verification.'))
          }
          return finishAttempt(state, attempt('rolled-back', scoreBefore, 'Verification was interrupted.'), {
            stopReason: incompleteReason(state),
            incompleteChecks: run.results,
          })
        }

        // The initial focused score is a count of parsed excerpts, so only a live pass verifies a focused edit.
        const change = state.input.mode === 'change' || Boolean(proposal.fileChanges?.length)
        const verified = fastCommand || change ? run.allPassed : verificationImproved(run, state)
        const status = verified ? (!fastCommand && run.allPassed ? 'resolved' : 'progressed') : 'rolled-back'
        ctx.record({ status, checks: run.results.map((r) => r.durationMs), touchedFiles: editedFiles })
        if (!verified) {
          const note = run.results.filter((r) => !r.passed).slice(0, 2)
            .map((result) => {
              const parsed = parseAndClusterErrors(cleanBuildLog(result.rawOutput).cleaned, 1)
              return parsed.clusters[0]?.message.slice(0, 280) ?? result.summaryLines[0] ?? `exit=${result.exitCode}`
            }).join(' / ')
          return finishAttempt(state, attempt(status, run.totalFailureScore, note), change ? { rejectedChecks: run.results } : {})
        }

        const accepted = finishAttempt(state, attempt(status, run.totalFailureScore), {
          ...keepEdits(state, applied),
          ...(fastCommand
            ? { focusedCheckResults: [...(state.focusedCheckResults ?? []), ...run.results] }
            : { checkResults: run.results, allPassed: run.allPassed, currentFailureScore: run.totalFailureScore }),
        })
        keep = true
        return accepted
      } finally {
        if (!keep) await restoreSnapshots(applied.roundSnapshots, applied.createdDirectories)
      }
    })
    .addNode('verify_focused', async (state, ctx) => {
      const run = await runChecks(state, ctx.signal)
      ctx.signal.throwIfAborted()
      ctx.record({ allPassed: run.allPassed, complete: run.complete, checks: run.results.map((r) => r.durationMs) })
      const fullCycles = state.fullCycles + 1
      if (!run.complete) {
        return { fullCycles, stopReason: incompleteReason(state), incompleteChecks: run.results }
      }
      if (!verificationImproved(run, state)) {
        await restoreSnapshots(state.initialSnapshots)
        return {
          fullCycles,
          focusedCheckResults: [],
          initialSnapshots: new Map(),
          modifiedFilesMap: new Map(),
        }
      }

      const attempts = [...state.attempts]
      const last = attempts.at(-1)
      if (run.allPassed && last?.status === 'progressed') {
        attempts[attempts.length - 1] = { ...last, status: 'resolved' }
      }
      return {
        fullCycles,
        checkResults: run.results,
        allPassed: run.allPassed,
        currentFailureScore: run.totalFailureScore,
        focusedCheckResults: [],
        attempts,
      }
    })
    .addNode('finalize', async (state, ctx) => {
      const stopReason = state.stopReason ?? (!state.allPassed && workRemaining(state) < 1 ? 'budget' : undefined)
      const modifiedList = [...state.modifiedFilesMap.values()]
      let unifiedDiff = ''
      let receiptDiff: string | undefined
      let diffError: string | undefined
      try {
        const snapshots = new Map<string, string | null>()
        const buildDiff = (context: number) => buildUnifiedDiffsForFiles(
          state.input.cwd,
          modifiedList,
          state.initialSnapshots,
          async (absPath) => {
            const snapshot = snapshots.get(absPath)
            if (snapshot !== undefined) return snapshot
            const text = await readSnapshotText(absPath, ctx.signal)
            if (deps.receipt) snapshots.set(absPath, text)
            return text
          },
          ctx.signal,
          context,
        )
        unifiedDiff = await buildDiff(2)
        if (deps.receipt && unifiedDiff.length > FULL_RECEIPT_DIFF_CHARS) {
          const shorter = await buildDiff(1)
          if (shorter.length < unifiedDiff.length) receiptDiff = shorter
        }
      } catch (error: unknown) {
        ctx.signal.throwIfAborted()
        diffError = error instanceof Error ? error.message : String(error)
      }

      const observedSet = state.input.observeFiles && modifiedList.length > 0
        ? await state.input.observeFiles(
            modifiedList.map((file) => file.resolvedPath),
            modifiedList.filter((file) => file.deleted).map((file) => file.resolvedPath),
          )
        : new Set<string>()
      const observedFiles = modifiedList
        .filter((file) => observedSet.has(file.file) || observedSet.has(file.resolvedPath))
        .map((file) => file.file)

      const handoff = { observedFiles, unifiedDiff, receiptDiff, diffError, stopReason }
      const { report, stats } = formatFixLoopReport({ ...state, ...handoff }, {
        showStats: deps.config.showStats, title: deps.verification?.title, receipt: deps.receipt,
      })
      ctx.record({ resolved: stats.resolved, modifiedFiles: stats.modifiedFiles, observedFiles: observedFiles.length, stopReason })
      return { ...handoff, report, stats }
    })
    .setEntryPoint('run_initial_checks')
    .addConditionalEdge('run_initial_checks', (state) =>
      state.allPassed || state.stopReason || state.input.mode === 'verify' || state.maxIterations === 0 ? 'finalize' : 'localize')
    .addConditionalEdge('localize', evaluateReadiness)
    .addConditionalEdge('discover_targets', (state) => {
      if (state.stopReason || workRemaining(state) < 1) return 'finalize'
      const loadedImpl = new Set(state.implFiles.map((file) => pathKey(file.file)))
      const loadedRefs = new Set([
        ...(state.loadedReferenceFiles ?? []).map((file) => pathKey(file.file)),
        ...state.testContextFiles.map((file) => pathKey(file.file)),
        ...loadedImpl,
      ])
      if ((state.discoveredTargets ?? []).some((file) => !loadedImpl.has(pathKey(file)))
        || (state.referenceFiles ?? []).some((file) => !loadedRefs.has(pathKey(file)))) {
        return 'localize'
      }
      return state.implFiles.length > 0 ? 'generate_patch' : 'finalize'
    })
    .addEdge('expand_context', 'localize')
    .addConditionalEdge('fetch_requested_files', (state) => {
      if (state.stopReason || workRemaining(state) < 1) return 'finalize'
      const last = state.attempts.at(-1)
      if (last?.status === 'patch-error' && last.iteration === state.iteration) return afterAttempt(state)
      return 'localize'
    })
    .addConditionalEdge('generate_patch', (state) =>
      state.stopReason
        ? 'finalize'
        : state.pendingNeedFiles?.length
          ? 'fetch_requested_files'
          : state.proposal
            ? 'apply_and_verify'
            : afterAttempt(state))
    .addConditionalEdge('apply_and_verify', afterAttempt)
    .addConditionalEdge('verify_focused', afterAttempt)
    .addEdge('finalize', END)
    .compile()
}
