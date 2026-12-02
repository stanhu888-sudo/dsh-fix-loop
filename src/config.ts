import z from '@deepseek-ai/schemastery'

/** Top-level Cordis plugin configuration for `dsh-fix-loop`. */
export interface FixLoopPluginConfig {
  /** Enable the inter-step fix-loop state machine (default: true). */
  enabled?: boolean
  /** Per-verification-command timeout in ms (default: 60000, min: 5000). */
  checkTimeoutMs?: number
  /** Maximum consecutive auto-verification cycles per user turn (default: 5, range: 1..10). */
  maxAutoVerifyCycles?: number
}

/** Fully resolved runtime configuration with validated defaults. */
export interface ResolvedFixLoopConfig {
  readonly enabled: boolean
  readonly checkTimeoutMs: number
  readonly maxAutoVerifyCycles: number
}

/** Resolve partial user configuration into validated defaults. */
export function resolveFixLoopConfig(input: FixLoopPluginConfig = {}): ResolvedFixLoopConfig {
  return {
    enabled: input.enabled ?? true,
    checkTimeoutMs: Math.max(5_000, input.checkTimeoutMs ?? 60_000),
    maxAutoVerifyCycles: Math.max(1, Math.min(10, input.maxAutoVerifyCycles ?? 5)),
  }
}

/** Runtime configuration schema exported for Cordis / DSH settings validation. */
export const ConfigSchema: z<FixLoopPluginConfig> = z.object({
  enabled: z.boolean().default(true).description('Enable the inter-step fix-loop state machine.'),
  checkTimeoutMs: z.number().default(60_000).description('Timeout per automatic verification command (ms, min 5000).'),
  maxAutoVerifyCycles: z.number().default(5).description('Maximum consecutive auto-verification cycles per turn (1..10).'),
})
