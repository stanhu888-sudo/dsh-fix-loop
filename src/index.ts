/**
 * dsh-fix-loop: Zero-dependency self-healing fix-loop StateGraph plugin for DeepSeek Harness (DSH).
 *
 * Replaces multi-turn exploratory repair loops in the main session with a deterministic,
 * context-isolated, transactional sequential StateGraph (`offload_fix_loop`) powered by
 * DeepSeek-V4.1-Flash (`low`), with precondition-driven context discovery, read-only reference
 * protection, on-demand file loading, automatic rollback on regressions, DSH `fs/observed`
 * synchronization, and verified passing command receipts.
 *
 * @module dsh-fix-loop
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { ConfigSchema, resolveOffloadConfig, type OffloadPluginConfig } from './config.js'
import { CheckHistory } from './dsh/check-history.js'
import { RecentFailedCheckCache, registerFailingCheckRouter } from './dsh/failure-router.js'
import { createOffloadFixLoopTool } from './tools/offload-fix-loop.js'

export {
  ConfigSchema,
  DEFAULT_OFFLOAD_MODEL,
  DEFAULT_REASONING_EFFORT,
  resolveFixLoopConfig,
  resolveOffloadConfig,
} from './config.js'
export type {
  FixLoopPluginConfig,
  OffloadFixLoopConfig,
  OffloadLlmConfig,
  OffloadPluginConfig,
  OpenAICompatibleLlmConfig,
  ResolvedFixLoopConfig,
  ResolvedOffloadConfig,
} from './config.js'
export { observeFilesInSession } from './dsh/fs-observe.js'
export { captureParentPrefix, type DshParentPrefix } from './dsh/parent-context.js'
export * from './engine/index.js'
export * from './graphs/fix-loop/index.js'
export { cleanBuildLog } from './graphs/triage/cleaner.js'
export { parseAndClusterErrors } from './graphs/triage/parsers.js'
export {
  createDshLlmClient,
  createOpenAICompatibleClient,
  resolveOffloadLlmClient,
} from './llm/client.js'
export type {
  DshLlmRoute,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmTokenUsage,
  OffloadLlmClient,
  OffloadLlmPurpose,
} from './llm/client.js'

/** Cordis plugin identity. */
export const name = 'dsh-fix-loop'

/** Only `tools` is strictly required; `llm`, `fs`, and `workingDirectory` are consumed opportunistically via `ctx.get()`. */
export const inject = ['tools']

/** Runtime configuration schema surfaced by Cordis / DSH. */
export const Config = ConfigSchema

/** Mount `offload_fix_loop` and its failing-check router onto a DSH Context. */
export function apply(ctx: Context, rawConfig: OffloadPluginConfig = {}): void {
  const config = resolveOffloadConfig(rawConfig)

  if (config.registerTools) {
    const failedCheckCache = new RecentFailedCheckCache()
    const checkHistory = config.checkHistory ? new CheckHistory() : undefined
    ctx.tools.register(createOffloadFixLoopTool(ctx, config, failedCheckCache, checkHistory))
    registerFailingCheckRouter(ctx, failedCheckCache, checkHistory)

    // Register static boot-time tool guidance sections (same official pattern as dsh-tool-fs / dsh-tool-jobs).
    // Never mutated mid-session, preserving DeepSeek Prefix KV Cache 100%.
    const systemPrompt = (ctx as unknown as {
      get(name: string): {
        section?(entry: {
          readonly name: string
          readonly order: number
          readonly text: string | ((context: { scope?: unknown }) => string)
          readonly interpolate?: boolean
        }): () => void
      } | undefined
    }).get('systemPrompt')

    if (systemPrompt && typeof systemPrompt.section === 'function') {
      // Built-in delegation rule. Same effect as the repository convention users would otherwise
      // have to write into AGENTS.md by hand: say it once, at boot, in the static prefix.
      ctx.effect(() => systemPrompt.section!({
        name: 'tool:offload_delegation',
        order: 2340,
        interpolate: false,
        text: ({ scope }) => config.delegateOnFailingCheck
          && ctx.tools.get('offload_fix_loop', scope as never) !== undefined
          ? [
              'When the user asks to repair a failing project check—or to run a project check, test suite, or verification script (e.g. node --test, pnpm test, pytest, node check.js) and fix failures until it passes—make offload_fix_loop your first tool call, before listing directories, reading files, or running shell checks. Pass mode "repair" and the exact failing command or verification script in commands (or the requested preset); omit targetFiles when the script itself loads the modules, as offload_fix_loop discovers and reads the implicated source files automatically (making 0 edits if checks already pass).',
              'When you discover a check failure during a repair, call offload_fix_loop next, before reading or editing implementation files. Handle an obvious one-line fix directly if the failing code is already in context.',
              'Use mode "verify" for verification-only requests. Once an offload receipt reports PASS for the requested checks, do not re-run those checks or re-read edited files—finish directly from the receipt and perform only any remaining requested post-check step (such as writing an output file from the receipt stdout).',
            ].join(' ')
          : '',
      }))
      ctx.effect(() =>
        systemPrompt.section!({
          name: 'tool:offload_fix_loop',
          order: 2350,
          interpolate: false,
          text: ({ scope }) =>
            ctx.tools.get('offload_fix_loop', scope as never) === undefined
              ? ''
              : 'Use offload_fix_loop with a verification preset or exact commands. For verifying current Git changes and their consumers in a pnpm workspace, call it with affected: true and mode: verify without preselecting packages or commands. Use repair when fixes are requested. Choose change on a passing baseline for bounded work with a checkable goal, especially transactional file operations. Supply goal and targetFiles, and list authorized creations, deletions, or renames in fileOperations. Prefer direct edits for open-ended requests. When asked to add tests, set allowEditTests and prefer existing test files. Finish from a receipt that covers the requested scope.',
        }),
      )
    }
  }
}
