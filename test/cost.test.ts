import { describe, expect, it } from 'vitest'
import type { LlmTokenUsage } from '../src/llm/client.js'
import { OFFPEAK_RMB_PER_M, costBreakdown, costCny, mergeUsage } from '../src/metrics/cost.js'

function usage(inputTokens: number, cacheReadTokens: number, outputTokens: number, reasoningTokens = 0): LlmTokenUsage {
  return { inputTokens, cacheReadTokens, outputTokens, reasoningTokens }
}

/**
 * Rows copied verbatim from `bench/dsh-cli/*-results.jsonl`. Each pair is
 * `tokens.{input,cache,output}` as recorded, and the `costCny` the original script produced.
 * Pinning real rows keeps this formula tied to the published tables in HANDOFF §4.
 */
const RECORDED: ReadonlyArray<{ readonly row: string; readonly usage: LlmTokenUsage; readonly costCny: number }> = [
  {
    row: 'live-server S1 offload',
    usage: usage(11390, 19328, 1870, 337),
    costCny: 0.01926,
  },
  {
    row: 'live-server S1 bare',
    usage: usage(6933, 199936, 5925, 1776),
    costCny: 0.03463,
  },
  {
    row: 'migrate M1 bare',
    usage: usage(21176, 297472, 5359, 1196),
    costCny: 0.04856,
  },
  {
    row: 'migrate M3 offload',
    usage: usage(4373, 41088, 864, 161),
    costCny: 0.00865,
  },
]

describe('costCny', () => {
  it.each(RECORDED)('reproduces the recorded cost of $row', ({ usage: recorded, costCny: expected }) => {
    expect(costCny(recorded)).toBe(expected)
  })

  it('prices the three buckets on their own rates', () => {
    const breakdown = costBreakdown(usage(1_000_000, 1_000_000, 1_000_000))
    expect(breakdown.uncachedInput).toBeCloseTo(1, 10)
    expect(breakdown.cacheHit).toBeCloseTo(0.02, 10)
    expect(breakdown.output).toBeCloseTo(4, 10)
    expect(breakdown.total).toBeCloseTo(5.02, 10)
  })

  it('never bills reasoning twice: it is already inside output', () => {
    const withoutReasoning = usage(500, 10_000, 2_000, 0)
    const withReasoning = usage(500, 10_000, 2_000, 1_500)
    expect(costCny(withReasoning)).toBe(costCny(withoutReasoning))
    expect(costBreakdown(withReasoning).total).toBeCloseTo(costBreakdown(withoutReasoning).total, 12)
  })

  it('doubles every rate at peak hours', () => {
    const sample = usage(4_000, 60_000, 3_000, 700)
    expect(costCny(sample, { peak: true })).toBeCloseTo(costCny(sample) * 2, 6)
  })

  it('charges cache far below output, so a huge child run can cost little', () => {
    const cacheHeavy = usage(0, 1_000_000, 10_000)
    const outputHeavy = usage(0, 0, 260_000)
    expect(costCny(cacheHeavy)).toBeLessThan(costCny(outputHeavy))
  })

  it('still charges a run that produced nothing, which is what a rollback costs', () => {
    const rolledBack = usage(900, 10_496, 222, 0)
    expect(costCny(rolledBack)).toBeGreaterThan(0)
  })

  it('returns 0 for an empty usage record', () => {
    expect(costCny(usage(0, 0, 0))).toBe(0)
  })

  it('keeps a merged main + child total equal to the sum of its halves', () => {
    const main = usage(8_813, 0, 422, 1)
    const child = usage(1_694, 8_704, 528, 84)
    const merged = mergeUsage(main, child)
    expect(costBreakdown(merged).total).toBeCloseTo(
      costBreakdown(main).total + costBreakdown(child).total,
      12,
    )
  })
})

describe('mergeUsage', () => {
  it('adds every bucket instead of taking the larger side', () => {
    const merged = mergeUsage(usage(1, 2, 3, 4), usage(10, 20, 30, 40))
    expect(merged).toEqual({ inputTokens: 11, cacheReadTokens: 22, outputTokens: 33, reasoningTokens: 44 })
  })
})

describe('OFFPEAK_RMB_PER_M', () => {
  it('keeps the 200× gap between cache hit and output that the accounting depends on', () => {
    expect(OFFPEAK_RMB_PER_M.output / OFFPEAK_RMB_PER_M.cacheHit).toBe(200)
  })
})
