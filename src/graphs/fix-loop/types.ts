import type { LlmTokenUsage } from '../../llm/client.js'

export interface FixLoopInput {
  /** Base workspace directory. */
  readonly cwd: string
  /** Verification commands to run sequentially (e.g. `["pnpm exec tsc --noEmit", "pnpm exec vitest run ..."]`). */
  readonly commands: readonly string[]
  /** Run checks, repair failures, or apply a requested change even when checks already pass. */
  readonly mode?: 'verify' | 'repair' | 'change'
  /** High-level description of what needs to be fixed and any constraints. */
  readonly goal?: string
  /** Optional explicit files to prioritize as implementation context. */
  readonly targetFiles?: readonly string[]
  /** Exact fast check commands keyed by relative failing test path. Final checks still run in full. */
  readonly focusedCommands?: Readonly<Record<string, string>>
  /** Exact set of structural operations authorized and required for this run. */
  readonly fileOperations?: readonly FileOperation[]
  /** Allow editing test files (default: false — implementation fixes only). */
  readonly allowEditTests?: boolean
  /** Maximum sequential diagnose-patch-verify iterations (default: 4). */
  readonly maxIterations?: number
  /** Optional DSH hook emitting `fs/observed` for every modified file after edits settle. */
  readonly observeFiles?: (resolvedPaths: readonly string[], deletedPaths?: readonly string[]) => Promise<ReadonlySet<string>>
  /** Optional fresh failing check results captured seconds earlier in the parent session (avoids redundant initial run). */
  readonly initialCachedChecks?: ReadonlyMap<string, CheckCommandResult>
}

export interface CheckCommandResult {
  readonly command: string
  /** Protocol result or provenance label for an earlier check. */
  readonly observation?: string
  readonly pending?: boolean
  readonly passed: boolean
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly signalName: string | null
  readonly durationMs: number
  readonly rawOutput: string
  readonly outputTruncated?: boolean
  readonly failureScore: number
  readonly summaryLines: readonly string[]
}

export interface FailingAssertionItem {
  readonly file?: string
  readonly line?: number
  readonly toolchain: string
  readonly category: string
  readonly code?: string
  readonly testName?: string
  readonly message: string
  readonly excerpt: string
}

export interface LocalizedSourceFile {
  readonly file: string
  readonly resolvedPath: string
  readonly isTestFile: boolean
  readonly totalLines: number
  readonly isComplete: boolean
  readonly content: string
  readonly reason: string
}

export interface ProposedEdit {
  readonly file: string
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
  readonly reason?: string
}

export type FileOperation = { readonly op: 'create' | 'delete'; readonly file: string }
  | { readonly op: 'rename'; readonly file: string; readonly to: string }

export type ProposedFileChange = { readonly op: 'create'; readonly file: string; readonly content: string; readonly reason?: string }
  | { readonly op: 'delete'; readonly file: string; readonly reason?: string }
  | { readonly op: 'rename'; readonly file: string; readonly to: string; readonly content?: string; readonly reason?: string }

/** Null records a path that was absent before a structural edit. */
export type FileSnapshot = string | { readonly text: string; readonly mode: number } | null

export interface LlmPatchProposal {
  readonly analysis: string
  readonly edits: readonly ProposedEdit[]
  readonly fileChanges?: readonly ProposedFileChange[]
  /** Optional on-demand read-only/source workspace paths requested when required context is genuinely missing. */
  readonly needFiles?: readonly string[]
  /** Optional voluntary early handoff when the failure cannot be fixed within allowed implementation files. */
  readonly handoffReason?: string
  readonly modelLabel: string
  readonly usage?: LlmTokenUsage
}

export interface AppliedFileRecord {
  readonly file: string
  readonly resolvedPath: string
  readonly editsApplied: number
  readonly reasons: readonly string[]
  readonly deleted?: boolean
  readonly mode?: number
}

export interface FixLoopAttempt {
  readonly iteration: number
  readonly status: 'resolved' | 'progressed' | 'rolled-back' | 'patch-error' | 'llm-error'
  readonly analysis: string
  readonly editedFiles: readonly string[]
  readonly errorsBefore: number
  readonly errorsAfter: number
  readonly note?: string
}

export interface FixLoopStats {
  readonly resolved: boolean
  readonly iterations: number
  readonly llmCalls: number
  readonly reusedCachedFailures: number
  readonly modifiedFiles: number
  readonly initialFailureScore: number
  readonly finalFailureScore: number
  readonly durationMs: number
  readonly subagentUsage: LlmTokenUsage
}

export interface FocusedModuleTask {
  readonly id: string
  readonly testFile?: string
  readonly fastCheckCommand?: string
  readonly failingAssertions: readonly FailingAssertionItem[]
  readonly implFiles: readonly LocalizedSourceFile[]
  readonly testContextFiles: readonly LocalizedSourceFile[]
  /** Loaded read-only verification/spec reference files rendered alongside failing assertions. */
  readonly loadedReferenceFiles?: readonly LocalizedSourceFile[]
  readonly failureScore: number
  readonly attempts: number
}

export interface CollectedPreconditions {
  /** Whether the `discover_targets` precondition collector has already run. */
  readonly targets?: boolean
  /** Whether the `expand_context` precondition collector has already run. */
  readonly expandedContext?: boolean
}

export interface FixLoopState extends Record<string, unknown> {
  readonly input: FixLoopInput
  readonly startedAtMs: number
  readonly iteration: number
  readonly maxIterations: number
  readonly fullCycles: number
  readonly llmCalls: number
  readonly reusedCachedFailures?: number
  readonly subagentUsage: LlmTokenUsage
  readonly checkResults: readonly CheckCommandResult[]
  /** Local custom check scripts extracted from `commands` (used as read-only discovery clues). */
  readonly checkScripts?: readonly string[]
  /** Failing workspace files observed on the first localization (used to detect fail-fast cascades). */
  readonly initialFailingFiles?: readonly string[]
  /** Failing workspace files observed on the latest localization. */
  readonly failingFiles?: readonly string[]
  /** Target files collected by `discover_targets` (share the explicit target slot budget). */
  readonly discoveredTargets?: readonly string[]
  /** Read-only verification/spec/fixture reference paths collected by `discover_targets` or `fetch_requested_files`. */
  readonly referenceFiles?: readonly string[]
  /** Deep implementation context files collected by `expand_context` or `fetch_requested_files`. */
  readonly expandedContextFiles?: readonly string[]
  /** Transient workspace paths requested by `generate_patch` via `needFiles`, consumed by `fetch_requested_files`. */
  readonly pendingNeedFiles?: readonly string[]
  /** Number of on-demand `fetch_requested_files` hops used in this run (bounded). */
  readonly contextRequests?: number
  /** One-shot guard preventing any precondition collector node from running more than once. */
  readonly collected?: CollectedPreconditions
  /** Diagnostic explanation when a precondition collector hands off early instead of guessing. */
  readonly handoffNote?: string
  /** Full-suite receipts observed while verifying a round that could not complete. */
  readonly incompleteChecks?: readonly CheckCommandResult[]
  /** Complete checks that led to rolling back a requested change. */
  readonly rejectedChecks?: readonly CheckCommandResult[]
  /** Single-file checks of retained edits, pending a full-suite check of their combined state. */
  readonly focusedCheckResults?: readonly CheckCommandResult[]
  readonly stopReason?: 'budget' | 'incomplete-verification' | 'no-editable-source' | 'needs-handoff'
  readonly allPassed: boolean
  readonly currentFailureScore: number
  readonly initialFailureScore: number
  readonly failingAssertions: readonly FailingAssertionItem[]
  readonly implFiles: readonly LocalizedSourceFile[]
  readonly testContextFiles: readonly LocalizedSourceFile[]
  /** Loaded read-only verification/spec reference files rendered alongside failing assertions. */
  readonly loadedReferenceFiles?: readonly LocalizedSourceFile[]
  readonly focusedQueue: readonly FocusedModuleTask[]
  readonly activeModule?: FocusedModuleTask
  readonly proposal?: LlmPatchProposal
  readonly initialSnapshots: ReadonlyMap<string, FileSnapshot>
  readonly modifiedFilesMap: ReadonlyMap<string, AppliedFileRecord>
  readonly attempts: readonly FixLoopAttempt[]
  readonly observedFiles: readonly string[]
  readonly unifiedDiff: string
  /** A shorter diff of the same snapshots with fewer unchanged context lines. */
  readonly receiptDiff?: string
  readonly diffError?: string
  readonly report: string
  readonly stats?: FixLoopStats
}
