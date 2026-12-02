/**
 * dsh-fix-loop: Zero-dependency, zero-tool inter-step fix-loop plugin for DeepSeek Harness (DSH).
 *
 * Rides natively alongside the single Agent's own conversation and KV Cache with +0 static prefix
 * tax and zero subagent LLM calls:
 * - Idle during normal ReAct (Q&A, docs, feature development).
 * - On failing verification checks: 0-LLM localizes missing implicated files (skipping anything
 *   already current in the session), synchronizes DSH `fs/observed`, and pre-loads them before
 *   the next step so the Agent can batch native `edit` calls directly without redundant `read`s.
 * - After edits settle: automatically re-runs the failing check in `agent/pre-step` and returns
 *   a final PASS receipt (returning to idle) or a concise remaining-failure delta.
 *
 * @module dsh-fix-loop
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { ConfigSchema, resolveFixLoopConfig, type FixLoopPluginConfig } from './config.js'
import { registerInterStepFixLoop } from './dsh/inter-step-fix-loop.js'

export { ConfigSchema, resolveFixLoopConfig } from './config.js'
export type { FixLoopPluginConfig, ResolvedFixLoopConfig } from './config.js'
export { observeFilesInSession } from './dsh/fs-observe.js'
export { registerInterStepFixLoop } from './dsh/inter-step-fix-loop.js'
export { matchSessionKnownSources } from './dsh/session-sources.js'
export { extractCleanVerificationCommand } from './dsh/shell-command.js'
export { countFailuresInOutput, extractVerificationReceiptLines, runChecksSequentially } from './graphs/fix-loop/checks.js'
export {
  detectNonCodeEnvironmentFailure,
  discoverTargetScope,
  expandDeepContext,
  extractLocalCheckScripts,
  type EnvironmentFailureDiagnosis,
  type ExpandContextOutcome,
  type TargetDiscoveryOutcome,
} from './graphs/fix-loop/discover.js'
export { isTestFilePath, localizeFailures, type LocalizationResult } from './graphs/fix-loop/localize.js'
export type { CheckCommandResult, FailingAssertionItem, LocalizedSourceFile } from './graphs/fix-loop/types.js'
export { cleanBuildLog } from './graphs/triage/cleaner.js'
export { parseAndClusterErrors } from './graphs/triage/parsers.js'
export { costBreakdown, costCny, mergeUsage, OFFPEAK_RMB_PER_M, PEAK_MULTIPLIER, type CostBreakdown, type CostOptions, type TokenUsage } from './metrics/cost.js'

/** Cordis plugin identity. */
export const name = 'dsh-fix-loop'

/** Only `tools` is required; `fs` and `workingDirectory` are consumed opportunistically via `ctx.get()`. */
export const inject = ['tools']

/** Runtime configuration schema surfaced by Cordis / DSH. */
export const Config = ConfigSchema

/** Mount the zero-tool inter-step fix-loop state machine onto a DSH Context. */
export function apply(ctx: Context, rawConfig: FixLoopPluginConfig = {}): void {
  const config = resolveFixLoopConfig(rawConfig)
  if (config.enabled) {
    registerInterStepFixLoop(ctx, config)
  }
}
