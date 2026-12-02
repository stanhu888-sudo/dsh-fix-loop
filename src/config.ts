import z from '@deepseek-ai/schemastery'
import { isVerificationCommand, shellWords } from './dsh/shell-command.js'

export interface WorkflowRule {
  readonly id: string
  readonly enabled?: boolean
  readonly priority?: number
  readonly trigger: { readonly prefix: string; readonly exit: 'non-zero' | 'zero' }
  readonly preload?: { readonly files?: readonly string[]; readonly autoLocate?: 'errors' }
  readonly afterEdit?: 'replay-trigger'
  readonly then?: readonly string[]
  readonly maxCycles?: number
}

export interface FixLoopPluginConfig {
  enabled?: boolean
  checkTimeoutMs?: number
  autoVerifyBudgetMs?: number
  maxAutoVerifyCycles?: number
}

/** Compatibility shape for the verify-only registration API. */
export type ResolvedFixLoopConfig = Readonly<Required<Omit<FixLoopPluginConfig, 'autoVerifyBudgetMs'>>
  & Pick<FixLoopPluginConfig, 'autoVerifyBudgetMs'>>

export interface InterstepPluginConfig extends FixLoopPluginConfig {
  allowWorkspaceReplay?: boolean
  workflows?: readonly WorkflowRule[]
}

export interface ResolvedWorkflowRule extends WorkflowRule {
  readonly enabled: boolean
  readonly priority: number
  readonly maxCycles: number
}

export interface ResolvedInterstepConfig extends Required<ResolvedFixLoopConfig> {
  readonly allowWorkspaceReplay: boolean
  readonly workflows: readonly ResolvedWorkflowRule[]
}

const MAX_RULES = 32
const BUILTIN_IDS = new Set(['verify-loop'])
export const DEFAULT_AUTO_VERIFY_BUDGET_MS = 20_000

export function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** Both origins share one validator. A malformed source is rejected as a unit. */
export function validateWorkflowRules(input: unknown): ResolvedWorkflowRule[] {
  if (!Array.isArray(input) || input.length > MAX_RULES) throw new Error('Expected up to 32 workflow rules')
  const ids = new Set<string>()
  return Array.from(input, (value, index) => {
    const invalid = () => new Error(`Invalid workflow rule ${index + 1}`)
    const rule = objectRecord(value)
    if (!rule || !onlyKeys(rule, ['id', 'enabled', 'priority', 'trigger', 'preload', 'afterEdit', 'then', 'maxCycles'])) throw invalid()
    const { id, enabled = true, priority = 200, maxCycles = 2, afterEdit } = rule
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || ids.has(id) || BUILTIN_IDS.has(id)
      || typeof enabled !== 'boolean' || !integerIn(priority, 0, 1000) || !integerIn(maxCycles, 1, 10)
      || (afterEdit !== undefined && afterEdit !== 'replay-trigger')) throw invalid()

    let then: readonly string[] | undefined
    if (rule.then !== undefined) {
      if (afterEdit !== 'replay-trigger' || !Array.isArray(rule.then) || rule.then.length > 3) throw invalid()
      const cleaned: string[] = []
      for (const item of rule.then) {
        if (typeof item !== 'string' || item.length > 512) throw invalid()
        const trimmed = item.trim()
        if (!trimmed || !isVerificationCommand(trimmed, true)) throw invalid()
        cleaned.push(trimmed)
      }
      then = cleaned
    }

    const trigger = objectRecord(rule.trigger)
    if (!trigger || !onlyKeys(trigger, ['prefix', 'exit'])) throw invalid()
    const { prefix, exit } = trigger
    if (typeof prefix !== 'string' || prefix.length > 512 || !shellWords(prefix.trim())
      || (exit !== 'zero' && exit !== 'non-zero')) throw invalid()

    let preload: WorkflowRule['preload']
    if (rule.preload !== undefined) {
      const spec = objectRecord(rule.preload)
      if (!spec || !onlyKeys(spec, ['files', 'autoLocate'])) throw invalid()
      const { files, autoLocate } = spec
      if (autoLocate !== undefined && autoLocate !== 'errors') throw invalid()
      if (files !== undefined && (!Array.isArray(files) || files.length > 8
        || Array.from(files).some((file) => typeof file !== 'string' || !file.trim() || file.length > 512))) throw invalid()
      preload = { files, autoLocate }
    }
    ids.add(id)
    return { id, enabled, priority, maxCycles, trigger: { prefix: prefix.trim(), exit }, preload, afterEdit, ...(then?.length ? { then } : {}) }
  })
}

export function resolveFixLoopConfig(input: FixLoopPluginConfig = {}): Required<ResolvedFixLoopConfig> {
  const timeout = Number.isFinite(input.checkTimeoutMs) ? Math.trunc(input.checkTimeoutMs!) : 60_000
  const budget = Number.isFinite(input.autoVerifyBudgetMs) ? Math.trunc(input.autoVerifyBudgetMs!) : DEFAULT_AUTO_VERIFY_BUDGET_MS
  const cycles = Number.isFinite(input.maxAutoVerifyCycles) ? Math.trunc(input.maxAutoVerifyCycles!) : 5
  return {
    enabled: input.enabled ?? true,
    checkTimeoutMs: Math.min(2_147_483_647, Math.max(5000, timeout)),
    autoVerifyBudgetMs: Math.min(2_147_483_647, Math.max(1, budget)),
    maxAutoVerifyCycles: Math.max(1, Math.min(10, cycles)),
  }
}

export function resolveInterstepConfig(input: InterstepPluginConfig = {}): ResolvedInterstepConfig {
  return {
    ...resolveFixLoopConfig(input),
    allowWorkspaceReplay: input.allowWorkspaceReplay === true,
    workflows: validateWorkflowRules(input.workflows ?? []),
  }
}

export const ConfigSchema = z.object({
  enabled: z.boolean().default(true).description('Enable in-session workflows.'),
  checkTimeoutMs: z.number().default(60_000).description('Timeout in ms per automatic verification.'),
  autoVerifyBudgetMs: z.number().default(DEFAULT_AUTO_VERIFY_BUDGET_MS).description('Shared shell time budget in ms per automatic verification batch.'),
  maxAutoVerifyCycles: z.number().default(5).description('Maximum automatic post-edit checks per turn (1..10).'),
  allowWorkspaceReplay: z.boolean().default(false).description('Allow workspace rules to replay completed shell checks.'),
  workflows: z.transform(z.array(z.any()), validateWorkflowRules, true).default([])
    .description('Workflow rules declared by the DSH profile.'),
})
