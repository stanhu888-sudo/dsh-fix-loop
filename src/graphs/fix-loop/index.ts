import { resolve } from 'node:path'
import type { ResolvedOffloadConfig } from '../../config.js'
import type { GraphRunResult } from '../../engine/index.js'
import { pathKey } from '../scoped-files.js'
import { createFixLoopGraph, type FixLoopGraphDeps } from './graph.js'
import type { FixLoopInput, FixLoopState } from './types.js'

const DIRECT_NODE_SCRIPT_RE = /^node(?:\.exe)?[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|<>]+))(?=[ \t]|$)/i
const CHECK_SCRIPT_RE = /(?:^|[/\\])(?:check|verify|gate)(?:[-_.][^/\\]+)?\.[cm]?[jt]s$/i

export { buildUnifiedDiffsForFiles, countFailuresInOutput, extractVerificationReceiptLines, runChecksSequentially } from './checks.js'
export {
  collectRequestedFiles,
  detectNonCodeEnvironmentFailure,
  discoverTargetScope,
  expandDeepContext,
  extractLocalCheckScripts,
  type EnvironmentFailureDiagnosis,
  type ExpandContextOutcome,
  type RequestedFilesOutcome,
  type TargetDiscoveryOutcome,
  type TargetDiscoveryTrigger,
} from './discover.js'
export { formatFixLoopReport } from './formatter.js'
export { createFixLoopGraph } from './graph.js'
export type { FixLoopGraphDeps } from './graph.js'
export { isTestFilePath, localizeFailures, synthesizeFastTestCommand } from './localize.js'
export type { LocalizationResult } from './localize.js'
export { applyProposedEdits, buildFixPatchPrompt, generateFixPatch, restoreSnapshots } from './patch.js'
export type { ApplyEditsOutcome } from './patch.js'
export type {
  AppliedFileRecord,
  CheckCommandResult,
  CollectedPreconditions,
  FailingAssertionItem,
  FileOperation,
  FileSnapshot,
  FixLoopAttempt,
  FixLoopInput,
  FixLoopState,
  FixLoopStats,
  FocusedModuleTask,
  LlmPatchProposal,
  LocalizedSourceFile,
  ProposedEdit,
  ProposedFileChange,
} from './types.js'

export interface RunFixLoopOptions {
  readonly input: FixLoopInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient?: FixLoopGraphDeps['llmClient']
  readonly signal?: AbortSignal
  readonly startedAtMs?: number
  readonly verification?: FixLoopGraphDeps['verification']
  readonly resolveAllowedFile?: FixLoopGraphDeps['resolveAllowedFile']
  readonly receipt?: FixLoopGraphDeps['receipt']
}

/** Run the sequential, cyclic, transactional `offload_fix_loop` StateGraph end-to-end. */
export async function runFixLoop(options: RunFixLoopOptions): Promise<GraphRunResult<FixLoopState>> {
  if (options.input.mode === 'change' && (!options.input.goal?.trim() || !options.input.commands.some((cmd) => cmd.trim()))) {
    throw new Error('Change mode requires a goal and verification commands.')
  }
  const startedAtMs = options.startedAtMs ?? performance.now()
  const maxIterations = options.input.mode === 'verify' ? 0 : Math.max(
    options.verification ? 0 : 1,
    Math.min(8, options.input.maxIterations ?? options.config.fixLoop.maxIterations),
  )

  const readOnlyScripts = new Set<string>()
  if (!options.verification && options.input.mode !== 'change' && !options.input.allowEditTests) {
    for (const command of options.input.commands) {
      const match = DIRECT_NODE_SCRIPT_RE.exec(command.trim())
      const file = match?.[1] ?? match?.[2] ?? match?.[3]
      if (file && CHECK_SCRIPT_RE.test(file)) readOnlyScripts.add(pathKey(resolve(options.input.cwd, file)))
    }
  }
  const resolveAllowedFile = readOnlyScripts.size === 0 ? options.resolveAllowedFile : async (path: string) => {
    const allowed = options.resolveAllowedFile ? await options.resolveAllowedFile(path) : path
    return allowed && !readOnlyScripts.has(pathKey(allowed)) ? allowed : undefined
  }
  const graph = createFixLoopGraph({
    config: options.config,
    llmClient: options.llmClient,
    verification: options.verification,
    resolveAllowedFile,
    receipt: options.receipt,
  })

  const initialState: FixLoopState = {
    input: options.input,
    startedAtMs,
    iteration: 0,
    maxIterations,
    fullCycles: 0,
    llmCalls: 0,
    subagentUsage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    checkResults: [],
    collected: {},
    allPassed: false,
    currentFailureScore: 0,
    initialFailureScore: 0,
    failingAssertions: [],
    implFiles: [],
    testContextFiles: [],
    focusedQueue: [],
    initialSnapshots: new Map(),
    modifiedFilesMap: new Map(),
    attempts: [],
    observedFiles: [],
    unifiedDiff: '',
    report: '',
  }

  return graph.run(initialState, {
    maxSteps: Math.max(maxIterations * 4 + 4, 64),
    timeoutMs: Math.max(1, Math.ceil(startedAtMs + options.config.fixLoop.timeoutMs - performance.now())),
    ...(options.signal ? { signal: options.signal } : {}),
  })
}
