import z from '@deepseek-ai/schemastery'

/**
 * Official DeepSeek API & DSH model ID for DeepSeek-V4.1-Flash
 * (DSH catalog entry: `{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }`).
 */
export const DEFAULT_OFFLOAD_MODEL = 'deepseek-flash' as const

/** Default reasoning effort for DeepSeek-V4.1-Flash fix-loop runs. */
export const DEFAULT_REASONING_EFFORT = 'low' as const

/** Optional standalone OpenAI-compatible endpoint (defaults to `deepseek-flash` / DeepSeek-V4.1-Flash). */
export interface OpenAICompatibleLlmConfig {
  /** Base URL such as `https://api.deepseek.com/v1` or a compatible gateway. */
  baseUrl?: string
  /** Optional API key / bearer token for the endpoint. */
  apiKey?: string
  /** Optional model alias override for third-party gateways (defaults to `deepseek-flash`). */
  model?: string
}

/** LLM configuration for `dsh-fix-loop` (unified on DeepSeek-V4.1-Flash). */
export interface OffloadLlmConfig {
  /** Optional DSH provider route override (defaults to active session's provider or registered DeepSeek provider). */
  provider?: string
  /** Reasoning effort id for DeepSeek-V4.1-Flash (default: `'low'`). */
  reasoningEffort?: string
  /** Optional standalone OpenAI-compatible HTTP endpoint (takes precedence over `ctx.llm` when `baseUrl` is set). */
  endpoint?: OpenAICompatibleLlmConfig
}

/** Settings for the sequential cyclic `offload_fix_loop` StateGraph. */
export interface OffloadFixLoopConfig {
  /** Maximum sequential diagnose-patch-verify iterations per call (default: 5). */
  maxIterations?: number
  /** Per-verification-command timeout in ms (default: 120000). */
  checkTimeoutMs?: number
  /** Per-iteration Flash patch-generation timeout in ms (default: 65000). */
  llmTimeoutMs?: number
  /** Per-module Flash timeout while Focused Sequential Mode pins one failing module (default: 40000). */
  focusedLlmTimeoutMs?: number
  /** Overall deadline for an `offload_fix_loop` run in ms (default: 240000). */
  timeoutMs?: number
  /** Inherit parent DSH session prefix (read-only) for full context + Prefix KV Cache hits (default: true). */
  inheritParentContext?: boolean
}

/** Top-level Cordis plugin configuration for `dsh-fix-loop`. */
export interface OffloadPluginConfig {
  /** Register `offload_fix_loop` onto DSH `ctx.tools` (default: true). */
  registerTools?: boolean
  /**
   * In the static boot-time prompt, encourage handing off a known failing project check
   * to `offload_fix_loop` at the start of a requested repair (default: true).
   */
  delegateOnFailingCheck?: boolean
  /** Opt in to experimental session check-history notices (default: false). */
  checkHistory?: boolean
  /** Append concise execution stats footer to fix-loop reports (default: true). */
  showStats?: boolean
  /** LLM settings (unified on DeepSeek-V4.1-Flash / `deepseek-flash`, `reasoningEffort: low`, no `max_tokens`). */
  llm?: OffloadLlmConfig
  /** Settings for `offload_fix_loop`. */
  fixLoop?: OffloadFixLoopConfig
}

/** Alias for `OffloadPluginConfig`. */
export type FixLoopPluginConfig = OffloadPluginConfig

/** Fully resolved runtime configuration with validated defaults. */
export interface ResolvedOffloadConfig {
  readonly registerTools: boolean
  readonly delegateOnFailingCheck: boolean
  readonly checkHistory: boolean
  readonly showStats: boolean
  readonly llm: {
    readonly provider?: string
    readonly model: typeof DEFAULT_OFFLOAD_MODEL
    readonly reasoningEffort: string
    readonly endpoint?: {
      readonly baseUrl: string
      readonly apiKey?: string
      readonly model: string
    }
  }
  readonly fixLoop: {
    readonly maxIterations: number
    readonly checkTimeoutMs: number
    readonly llmTimeoutMs: number
    readonly focusedLlmTimeoutMs: number
    readonly timeoutMs: number
    readonly inheritParentContext: boolean
  }
}

/** Alias for `ResolvedOffloadConfig`. */
export type ResolvedFixLoopConfig = ResolvedOffloadConfig

/** Resolve partial user configuration into validated defaults. */
export function resolveOffloadConfig(input: OffloadPluginConfig = {}): ResolvedOffloadConfig {
  const endpointBase = input.llm?.endpoint?.baseUrl?.trim()
  const endpointModel = input.llm?.endpoint?.model?.trim() || DEFAULT_OFFLOAD_MODEL
  const endpoint = endpointBase
    ? {
        baseUrl: endpointBase.replace(/\/+$/, ''),
        ...(input.llm?.endpoint?.apiKey ? { apiKey: input.llm.endpoint.apiKey } : {}),
        model: endpointModel,
      }
    : undefined

  return {
    registerTools: input.registerTools ?? true,
    delegateOnFailingCheck: input.delegateOnFailingCheck ?? true,
    checkHistory: input.checkHistory ?? false,
    showStats: input.showStats ?? true,
    llm: {
      ...(input.llm?.provider ? { provider: input.llm.provider } : {}),
      model: DEFAULT_OFFLOAD_MODEL,
      reasoningEffort: input.llm?.reasoningEffort?.trim() || DEFAULT_REASONING_EFFORT,
      ...(endpoint ? { endpoint } : {}),
    },
    fixLoop: {
      maxIterations: Math.max(1, Math.min(8, input.fixLoop?.maxIterations ?? 5)),
      checkTimeoutMs: Math.max(5000, input.fixLoop?.checkTimeoutMs ?? 120_000),
      llmTimeoutMs: Math.max(5000, input.fixLoop?.llmTimeoutMs ?? 65_000),
      focusedLlmTimeoutMs: Math.max(5000, input.fixLoop?.focusedLlmTimeoutMs ?? 40_000),
      timeoutMs: Math.max(15_000, input.fixLoop?.timeoutMs ?? 240_000),
      inheritParentContext: input.fixLoop?.inheritParentContext ?? true,
    },
  }
}

/** Alias for `resolveOffloadConfig`. */
export const resolveFixLoopConfig = resolveOffloadConfig

/** Runtime configuration schema exported for Cordis / DSH settings validation. */
export const ConfigSchema: z<OffloadPluginConfig> = z.object({
  registerTools: z.boolean().default(true).description('Register the offload_fix_loop tool.'),
  delegateOnFailingCheck: z.boolean().default(true).description('Tell the model to hand off a known failing project check at the start of a requested repair.'),
  checkHistory: z.boolean().default(false).description('Enable experimental session check-history notices.'),
  showStats: z.boolean().default(true).description('Append compact execution telemetry to fix-loop reports.'),
  llm: z.object({
    provider: z.string().description('Optional DSH provider route override for DeepSeek-V4.1-Flash.'),
    reasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT).description('Reasoning effort id for DeepSeek-V4.1-Flash (default: low).'),
    endpoint: z.object({
      baseUrl: z.string().description('Optional OpenAI-compatible base URL serving DeepSeek-V4.1-Flash.'),
      apiKey: z.string().description('Optional bearer token for the endpoint.'),
      model: z.string().description('Optional gateway model alias override (defaults to deepseek-flash).'),
    }).description('Optional standalone OpenAI-compatible endpoint serving DeepSeek-V4.1-Flash.'),
  }).description('LLM settings (unified on DeepSeek-V4.1-Flash / deepseek-flash, no max_tokens cap).'),
  fixLoop: z.object({
    maxIterations: z.number().default(5).description('Maximum sequential diagnose-patch-verify iterations.'),
    checkTimeoutMs: z.number().default(120_000).description('Timeout per verification command (ms).'),
    llmTimeoutMs: z.number().default(65_000).description('Timeout per Flash patch-generation call (ms).'),
    focusedLlmTimeoutMs: z.number().default(40_000).description('Timeout per Flash call while Focused Sequential Mode pins one failing module (ms).'),
    timeoutMs: z.number().default(240_000).description('Overall timeout for one offload_fix_loop run (ms).'),
    inheritParentContext: z.boolean().default(true).description('Inherit read-only parent DSH session prefix for full context and Prefix KV Cache hits.'),
  }).description('Settings for the sequential transactional offload_fix_loop StateGraph.'),
})
