import { costCny } from '../../lib/metrics/cost.js'

/**
 * Adapt bench `{ input, cache, output, reasoning }` totals to the shared cost formula.
 *
 * @param {{ input?: number, cache?: number, output?: number, reasoning?: number }} totals
 * @returns {number} RMB, rounded to 5 decimals
 */
export function costFromTotals(totals) {
  return costCny({
    inputTokens: totals.input ?? 0,
    cacheReadTokens: totals.cache ?? 0,
    outputTokens: totals.output ?? 0,
    reasoningTokens: totals.reasoning ?? 0,
  })
}
