import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { ConfigSchema, resolveInterstepConfig, type InterstepPluginConfig } from './config.js'
import { registerWorkflows } from './runtime/index.js'
import { projectWorkflows } from './workflows/custom.js'
import { diffReview } from './workflows/diff-review.js'
import { verifyLoop } from './workflows/verify-loop.js'

export { ConfigSchema, resolveFixLoopConfig, resolveInterstepConfig } from './config.js'
export type { FixLoopPluginConfig, ResolvedFixLoopConfig, InterstepPluginConfig, ResolvedInterstepConfig, WorkflowRule } from './config.js'
export type { InSessionWorkflow, StepContext, WorkflowOutcome, WorkflowRun } from './runtime/index.js'
export { observeFilesInSession } from './dsh/fs-observe.js'
export { registerInterStepFixLoop } from './workflows/verify-loop.js'
export { matchSessionKnownSources } from './dsh/session-sources.js'
export { extractCleanVerificationCommand } from './dsh/shell-command.js'
export { countFailuresInOutput, extractVerificationReceiptLines, runChecksSequentially } from './graphs/verify-loop/checks.js'
export {
  detectNonCodeEnvironmentFailure,
  discoverTargetScope,
  expandDeepContext,
  extractLocalCheckScripts,
  type EnvironmentFailureDiagnosis,
  type ExpandContextOutcome,
  type TargetDiscoveryOutcome,
} from './graphs/verify-loop/discover.js'
export { isTestFilePath, localizeFailures, type LocalizationResult } from './graphs/verify-loop/localize.js'
export type { CheckCommandResult, FailingAssertionItem, LocalizedSourceFile } from './graphs/verify-loop/types.js'
export { cleanBuildLog } from './graphs/triage/cleaner.js'
export { parseAndClusterErrors } from './graphs/triage/parsers.js'
export { costBreakdown, costCny, mergeUsage, OFFPEAK_RMB_PER_M, PEAK_MULTIPLIER, type CostBreakdown, type CostOptions, type TokenUsage } from './metrics/cost.js'

/** Cordis plugin identity. */
export const name = 'dsh-interstep'

/** Only `tools` is required; `fs` and `workingDirectory` are consumed opportunistically via `ctx.get()`. */
export const inject = ['tools']

/** Runtime configuration schema surfaced by Cordis / DSH. */
export const Config = ConfigSchema

/** Mount the in-session workflows onto a DSH Context. */
export function apply(ctx: Context, rawConfig: InterstepPluginConfig = {}): void {
  const config = resolveInterstepConfig(rawConfig)
  registerWorkflows(ctx, config, [verifyLoop, diffReview], (files, signal) => projectWorkflows(config, files, signal))
}
