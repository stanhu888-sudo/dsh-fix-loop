/**
 * RMB cost of one model call, or of a whole run, at DeepSeek-V4.1-Flash rates.
 *
 * Before this module the same expression was copy-pasted into eight `bench/dsh-cli/` scripts and
 * nowhere in `src/`, so every number in HANDOFF §4 rested on an untested formula. One wrong copy
 * (a missing factor, `reasoning` added twice, cache billed as input) would invalidate every table
 * while `pnpm test` stayed green.
 *
 * Two invariants this module encodes, both easy to get wrong:
 *
 * - The four usage buckets are priced on three different rates that differ by 200× (cache hit
 *   0.02 vs output 4.00). They can never be collapsed into a single "total tokens" number.
 * - `reasoningTokens` is a **subset** of `outputTokens` (`normalizeOpenAiUsage` copies
 *   `completion_tokens` into `outputTokens` and reads the reasoning count separately). Billing it
 *   again would double-charge the most expensive bucket, so it is deliberately not read here.
 *
 * @module dsh-fix-loop/metrics/cost
 */

import type { LlmTokenUsage } from '../llm/client.js'

/** Off-peak RMB per million tokens, DeepSeek-V4.1-Flash. Peak hours double every rate. */
export const OFFPEAK_RMB_PER_M = {
  /** Cached input. 200× cheaper than output — the reason a child run can look huge and cost little. */
  cacheHit: 0.02,
  /** Uncached input. */
  uncachedInput: 1.0,
  /** Output, thinking included. */
  output: 4.0,
} as const

/** Peak-hour multiplier (HANDOFF §1: 高峰时段 ×2). */
export const PEAK_MULTIPLIER = 2

export interface CostOptions {
  /** Bill at peak rates (×2). Defaults to off-peak. */
  readonly peak?: boolean
}

export interface CostBreakdown {
  readonly uncachedInput: number
  readonly cacheHit: number
  readonly output: number
  readonly total: number
}

function multiplier({ peak = false }: CostOptions): number {
  return peak ? PEAK_MULTIPLIER : 1
}

/**
 * Per-bucket RMB cost, unrounded. Useful when comparing a merged run against its two halves:
 * rounding each side first can hide a real discrepancy.
 */
export function costBreakdown(usage: LlmTokenUsage, options: CostOptions = {}): CostBreakdown {
  const k = multiplier(options)
  const uncachedInput = (usage.inputTokens * OFFPEAK_RMB_PER_M.uncachedInput * k) / 1e6
  const cacheHit = (usage.cacheReadTokens * OFFPEAK_RMB_PER_M.cacheHit * k) / 1e6
  // `usage.reasoningTokens` is intentionally absent: it is already inside `outputTokens`.
  const output = (usage.outputTokens * OFFPEAK_RMB_PER_M.output * k) / 1e6
  return { uncachedInput, cacheHit, output, total: uncachedInput + cacheHit + output }
}

/** Cost in RMB, rounded to 5 decimals to match the recorded `costCny` field in bench results. */
export function costCny(usage: LlmTokenUsage, options: CostOptions = {}): number {
  return Number(costBreakdown(usage, options).total.toFixed(5))
}

/** Sum two usage records. Main + child accounting adds, it never takes the larger side. */
export function mergeUsage(a: LlmTokenUsage, b: LlmTokenUsage): LlmTokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  }
}
