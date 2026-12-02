/**
 * RMB cost of one model call, or of a whole run, at DeepSeek-V4.1-Flash rates.
 *
 * Two invariants this module encodes:
 * - The four usage buckets are priced on three different rates that differ by 200× (cache hit
 *   0.02 vs output 4.00). They can never be collapsed into a single "total tokens" number.
 * - `reasoningTokens` is a subset of `outputTokens` and is intentionally not billed twice.
 */

export interface TokenUsage {
  /** Uncached prompt tokens (disjoint from `cacheReadTokens`). */
  readonly inputTokens: number
  readonly cacheReadTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
}

/** Off-peak RMB per million tokens, DeepSeek-V4.1-Flash. Peak hours double every rate. */
export const OFFPEAK_RMB_PER_M = {
  /** Cached input (50× cheaper than uncached input, 200× cheaper than output). */
  cacheHit: 0.02,
  /** Uncached input. */
  uncachedInput: 1.0,
  /** Output, thinking included. */
  output: 4.0,
} as const

/** Peak-hour multiplier (×2). */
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

/** Per-bucket RMB cost, unrounded. */
export function costBreakdown(usage: TokenUsage, options: CostOptions = {}): CostBreakdown {
  const k = multiplier(options)
  const uncachedInput = (usage.inputTokens * OFFPEAK_RMB_PER_M.uncachedInput * k) / 1e6
  const cacheHit = (usage.cacheReadTokens * OFFPEAK_RMB_PER_M.cacheHit * k) / 1e6
  const output = (usage.outputTokens * OFFPEAK_RMB_PER_M.output * k) / 1e6
  return { uncachedInput, cacheHit, output, total: uncachedInput + cacheHit + output }
}

/** Cost in RMB, rounded to 5 decimals to match recorded bench results. */
export function costCny(usage: TokenUsage, options: CostOptions = {}): number {
  return Number(costBreakdown(usage, options).total.toFixed(5))
}

/** Sum two usage records. */
export function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
  }
}
