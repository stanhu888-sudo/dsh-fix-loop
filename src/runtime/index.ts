import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { DEFAULT_AUTO_VERIFY_BUDGET_MS, type ResolvedFixLoopConfig } from '../config.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { matchSessionKnownSources } from '../dsh/session-sources.js'
import {
  allowsCustomReplay, canonicalCheckKey, commandDirectory, isShellTool, isVerificationCommand,
  localCheckScript, observeShell, replayVerification, sameShellContext, shellWords, verificationOutcome,
  type ShellObservation, type ShellTarget, type VerificationReplay,
} from '../dsh/shell-command.js'
import { openWorkspace, pathKey, resolveScopedPath, sourceFingerprint, type WorkspaceFiles } from '../graphs/scoped-files.js'
import type { LocalizedSourceFile } from '../graphs/verify-loop/types.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-interstep': {
      readonly kind: 'dsh-interstep'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const MUTATIONS = new Set(['edit', 'write', 'patch', 'apply_patch'])
const MAX_SESSION_CHECKS = 32
const READ_ONLY = /(?:\bread[- ]only\b|\bno\s+(?:code|file)\s+changes\b|\b(?:do\s+not|don't|never)\s+(?:edit|modify|change|write|fix)\s+(?:any\s+|the\s+)?(?:files|code|workspace|repo(?:sitory)?)\b|只读|只(?:做)?(?:审阅|分析|汇报|报告)|(?:不(?:要|得)|禁止)(?:修复|修改(?:任何|仓库|工作区)?(?:代码|文件)))/i
const REVIEW = /(?:\b(?:review|audit|inspect|analy[sz]e|summari[sz]e)\b|审阅|审查|分析|评审)/i
const EDIT = /(?:\b(?:fix|repair|implement|edit|rewrite|update|modify)\b|\bapply\s+(?:the\s+|this\s+)?patch\b|修复|修好|实现|改代码|修改|更新)/i
const EDIT_WITH_REVIEW = /(?:(?:^|[.!?]\s*|\b(?:please|and|then|also)\s+)(?:fix|repair|implement|patch|edit|rewrite|update|modify)\b|(?:并|再|然后|顺便)(?:修复|修好|实现|修改|更新))/i

type Intent = 'read-only' | 'edit' | 'unspecified'

function intentOf(text: string): Intent {
  const prose = text.replace(/`[^`]*`/g, '')
  if (READ_ONLY.test(prose)) return 'read-only'
  const actions = prose.replace(/\b(?:do\s+not|don't|never|without)\s+(?:\w+ing\s+)?(?:edit|modify|change|write|fix|repair)\w*/gi, '')
    .replace(/(?:不(?:要|得)?|禁止)(?:修改|修复|更新)/g, '')
  if (REVIEW.test(prose)) return EDIT_WITH_REVIEW.test(actions) ? 'edit' : 'read-only'
  return EDIT.test(actions) ? 'edit' : 'unspecified'
}

type Agent = NonNullable<ToolExecution['agent']>
type Order = { start?: number; finish?: number }

export type ShellCall = ShellObservation & {
  readonly exec: Readonly<ToolExecution>
  readonly order: Order
}

type VerificationGate = Pick<ShellObservation, 'target' | 'words'>

interface RememberedCheck extends VerificationGate {
  readonly durationMs?: number
  readonly reusable: boolean
}

export interface StepContext {
  readonly files: WorkspaceFiles
  readonly shells: readonly ShellCall[]
  readonly edits: readonly Order[]
  readonly signal: AbortSignal
  readonly prompt: string
  readonly edited: boolean
  readonly readOnly: boolean
  readonly editing: boolean
  readonly turnChecks: readonly ShellCall[]
  readonly sessionChecks: readonly VerificationGate[]
  known(): ReturnType<typeof matchSessionKnownSources>
  inScope(shell: ShellCall): Promise<boolean>
  hasPassedAfterEdits(command: string, cwd: string, base?: ShellTarget): boolean
  replayDeferral(base: ShellTarget, command: string): string | undefined
  observe(exec: ToolExecution, sources: readonly LocalizedSourceFile[]): Promise<ReadonlySet<string>>
  replay(call: ShellCall, custom?: boolean): Promise<VerificationReplay>
  replayCommand(base: ShellCall, command: string, custom?: boolean): Promise<VerificationReplay>
  takeCycle(workflowId: string, maxCycles?: number): boolean
}

interface Notice {
  readonly summary: string
  readonly text: string
}

export interface WorkflowOutcome {
  readonly notice?: Notice
  readonly contexts?: readonly UserMessage[]
  readonly exit: boolean
}

export interface WorkflowRun {
  collect(step: StepContext): Promise<WorkflowOutcome>
  afterEdit?(step: StepContext): Promise<WorkflowOutcome>
}

export interface InSessionWorkflow {
  readonly id: string
  readonly priority: number
  trigger(step: StepContext): WorkflowRun | undefined
}

export const KEEP_WORKFLOW = { exit: false } as const
export const EXIT_WORKFLOW = { exit: true } as const

interface TurnState {
  turn?: number
  readonly root: string
  readonly prompt: string
  readonly intent: Intent
  readonly observed: WeakSet<ShellCall>
  readonly order: Map<ToolCallId, Order>
  readonly cycles: Map<string, number>
  readonly shells: ShellCall[]
  readonly edits: Order[]
  readonly turnChecks: ShellCall[]
  readonly sessionChecks: RememberedCheck[]
  readonly passedChecks: VerificationGate[]
  readonly budgetTimeouts: VerificationGate[]
  totalCycles: number
  edited: boolean
  active?: WorkflowRun
  custom?: readonly InSessionWorkflow[]
}

export function sameGate(a: VerificationGate, b: VerificationGate): boolean {
  return sameShellContext(a.target, b.target) && canonicalCheckKey(a.words) === canonicalCheckKey(b.words)
}

function removeGate<T extends VerificationGate>(checks: T[], gate: VerificationGate): T | undefined {
  const index = checks.findIndex((check) => sameGate(check, gate))
  return index < 0 ? undefined : checks.splice(index, 1)[0]
}

function rememberCheck(
  checks: RememberedCheck[], { target, words }: VerificationGate, durationMs: number | undefined, reusable: boolean, passed = false,
) {
  const previous = removeGate(checks, { target, words })
  let estimate = durationMs ?? previous?.durationMs
  // A failing suite can stop well before a successful full run would finish.
  if (!passed && previous?.durationMs !== undefined) estimate = Math.max(estimate ?? 0, previous.durationMs)
  checks.unshift({ target, words, durationMs: estimate, reusable: reusable || previous?.reusable === true })
  if (checks.length > MAX_SESSION_CHECKS) checks.pop()
}

function sessionCwd(ctx: Context, agent: Agent): string {
  const wd = (ctx as unknown as {
    get(name: string): { get?(session: unknown): string | undefined } | undefined
  }).get('workingDirectory')
  return resolve(wd?.get?.(agent.session) || process.cwd())
}

/** A sibling check and edit can overlap even when their results commit in order. */
export function afterAllEdits(shell: ShellCall, edits: readonly Order[]): boolean {
  return edits.every(({ finish }) => finish !== undefined && shell.order.start !== undefined && finish < shell.order.start)
}

export function registerWorkflows(
  ctx: Context,
  config: ResolvedFixLoopConfig,
  workflows: readonly InSessionWorkflow[],
  loadCustom?: (workspace: WorkspaceFiles, signal: AbortSignal) => Promise<readonly InSessionWorkflow[]>,
): void {
  if (!config.enabled) return
  const turns = new WeakMap<object, TurnState>()
  const histories = new WeakMap<object, { root: string; checks: RememberedCheck[] }>()
  const replays = new Set<ToolCallId>()
  const durations = new WeakMap<object, number>()
  const autoVerifyBudgetMs = config.autoVerifyBudgetMs ?? DEFAULT_AUTO_VERIFY_BUDGET_MS
  const maxCheckMs = Math.min(autoVerifyBudgetMs, config.checkTimeoutMs)

  function newTurn(agent: Agent, prompt = '', turn?: number): TurnState {
    const root = sessionCwd(ctx, agent)
    let history = histories.get(agent.session)
    if (!history || pathKey(history.root) !== pathKey(root)) {
      history = { root, checks: [] }
      histories.set(agent.session, history)
    }
    return {
      turn, root, prompt, intent: intentOf(prompt), observed: new WeakSet(), order: new Map(), cycles: new Map(),
      shells: [], edits: [], turnChecks: [], sessionChecks: history.checks, passedChecks: [], budgetTimeouts: [],
      totalCycles: 0, edited: false,
    }
  }

  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent || !isShellTool(exec.name) || replays.has(exec.rootCallId)) return next()
    const started = performance.now()
    try {
      return await next()
    } finally {
      durations.set(exec, Math.ceil(performance.now() - started))
    }
  })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      turns.delete(session)
      return
    }
    const state = turns.get(session)
    if (!state) return
    if (event.type === 'tool/call' && (isShellTool(event.data.name) || MUTATIONS.has(event.data.name))) {
      state.order.set(event.data.callId, { start: event.seq })
    } else if (event.type === 'tool/result') {
      const order = state.order.get(event.data.message.toolCallId)
      if (order) order.finish = event.seq
    }
  })

  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent
    if (!agent || exec.signal.aborted || replays.has(exec.callId) || replays.has(exec.rootCallId)) return
    const mutation = MUTATIONS.has(exec.name) && !result.isError
    if (!mutation && !isShellTool(exec.name)) return
    const state = turns.get(agent.session) ?? newTurn(agent)
    const order = state.order.get(exec.callId) ?? {}
    if (mutation) {
      state.edited = true
      state.passedChecks.length = 0
      state.edits.push(order)
    } else {
      const shell = observeShell(exec, result, sessionCwd(ctx, agent))
      if (!shell || !resolveScopedPath(state.root, shell.target.cwd)
        || !resolveScopedPath(state.root, commandDirectory(shell.words, shell.target.cwd))) return
      const call: ShellCall = { ...shell, exec, order, durationMs: durations.get(exec) }
      state.observed.add(call)
      state.shells.push(call)
    }
    turns.set(agent.session, state)
  })

  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    const { session } = agent
    const request = decision.messages.findLast((message) => message.source.kind === 'user')
    const state = turns.get(session)
    if (request || !state || state.turn !== undefined && state.turn !== turn) {
      const text = request?.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
      turns.set(session, newTurn(agent, text, turn))
      return decision
    }
    state.turn = turn

    const shells = state.shells.splice(0).sort((a, b) => (a.order.start ?? Infinity) - (b.order.start ?? Infinity))
    const edits = state.edits.splice(0)
    state.order.clear()
    if (!shells.length && !(state.active && edits.length)) return decision
    const files = await openWorkspace(state.root).catch(() => undefined)
    if (!files || signal.aborted) return decision

    const currentState = state
    const workspace = files
    const readOnly = currentState.intent === 'read-only'
    let known: ReturnType<typeof matchSessionKnownSources> | undefined
    const inScope = async (shell: ShellCall) =>
      await workspace.directory(shell.target.cwd) && await workspace.directory(commandDirectory(shell.words, shell.target.cwd))

    for (const shell of shells) {
      const completed = shell.foreground && !shell.issue && shell.exitCode !== null
      const outcome = verificationOutcome(shell)
      if (outcome && completed) {
        removeGate(state.turnChecks, shell)
        state.turnChecks.push(shell)
        if (afterAllEdits(shell, edits)) {
          removeGate(state.passedChecks, shell)
          if (outcome.check.passed) state.passedChecks.push(shell)
        }
      }
      const slow = shell.durationMs !== undefined && shell.durationMs >= maxCheckMs
      if ((completed || slow) && isVerificationCommand(shell.target.command, true) && await inScope(shell)) {
        if (completed) removeGate(state.budgetTimeouts, shell)
        const clean = completed && !shell.clipped
        const passed = clean && (outcome?.check.passed ?? shell.exitCode === 0)
        rememberCheck(state.sessionChecks, shell, shell.durationMs, clean && Boolean(outcome), passed)
      }
    }

    let remainingMs = autoVerifyBudgetMs
    const replayDeferral = (gate: VerificationGate): string | undefined => {
      if (state.budgetTimeouts.some((entry) => sameGate(entry, gate))) {
        return 'an earlier attempt reached the automatic time budget'
      }
      const duration = state.sessionChecks.find((entry) => sameGate(entry, gate))?.durationMs
      if (duration !== undefined && duration >= maxCheckMs) {
        return `measured ${(duration / 1000).toFixed(1)}s against a ${(maxCheckMs / 1000).toFixed(1)}s budget`
      }
      if (remainingMs <= 0 || (duration !== undefined && duration >= remainingMs)) {
        return 'the check does not fit in the remaining automatic time budget'
      }
    }

    const executeTarget = async (
      base: ShellCall,
      target: ShellTarget,
      words: readonly string[],
      custom: boolean,
    ): Promise<VerificationReplay> => {
      if (readOnly || signal.aborted || !currentState.observed.has(base)) {
        return { contexts: [], issue: 'the original check is unavailable for automatic replay' }
      }
      const cmdDir = commandDirectory(words, target.cwd)
      const script = localCheckScript(words)
      if (!resolveScopedPath(currentState.root, target.cwd) || !resolveScopedPath(currentState.root, cmdDir)
        || !await workspace.directory(target.cwd) || !await workspace.directory(cmdDir)
        || (script && !await workspace.file(resolve(cmdDir, script)))) {
        return { contexts: [], issue: 'the check or its working directory is outside the physical workspace' }
      }
      if (signal.aborted || turns.get(session) !== state) return { contexts: [], issue: 'the verification step ended' }
      const gate = { target, words }
      const reason = replayDeferral(gate)
      if (reason) return { contexts: [], deferred: true, issue: reason }
      const timeoutMs = Math.min(maxCheckMs, remainingMs)
      const budgetLimited = timeoutMs === remainingMs
      const started = performance.now()
      const id = `dsh-interstep-${randomUUID()}` as ToolCallId
      replays.add(id)
      try {
        const res = await replayVerification(ctx.tools, agent, target, id, timeoutMs, signal, custom)
        const elapsedMs = Math.ceil(performance.now() - started)
        remainingMs -= elapsedMs
        if (signal.aborted || turns.get(session) !== state) return res
        if (res.check) {
          removeGate(state.passedChecks, gate)
          if (res.check.passed) state.passedChecks.push(gate)
          rememberCheck(state.sessionChecks, gate, res.check.durationMs, isVerificationCommand(target.command), res.check.passed)
        } else if (res.timedOut && budgetLimited) {
          if (timeoutMs === maxCheckMs) state.budgetTimeouts.push(gate)
          if (elapsedMs >= maxCheckMs) rememberCheck(state.sessionChecks, gate, elapsedMs, false)
          return { contexts: res.contexts, deferred: true, issue: 'the check reached the automatic time budget' }
        }
        return res
      } finally {
        replays.delete(id)
      }
    }

    const step: StepContext = {
      files, shells, edits, readOnly, signal,
      prompt: state.prompt,
      edited: state.edited,
      editing: !readOnly && (state.intent === 'edit' || state.edited),
      turnChecks: state.turnChecks,
      sessionChecks: state.sessionChecks.filter((check) => check.reusable),
      known: () => known ??= matchSessionKnownSources(
        [...(session.deriveMessages?.() ?? []), ...decision.messages], state.root,
      ),
      inScope,
      hasPassedAfterEdits(command, cwd, base) {
        const words = shellWords(command)
        return Boolean(words && state.passedChecks.some((gate) => pathKey(gate.target.cwd) === pathKey(cwd)
          && (!base || sameShellContext(gate.target, base)) && canonicalCheckKey(gate.words) === canonicalCheckKey(words)))
      },
      replayDeferral(base, command) {
        const words = shellWords(command)
        return words && replayDeferral({ target: { ...base, command }, words })
      },
      async observe(exec, sources) {
        if (readOnly || signal.aborted || !sources.length) return new Set()
        const expected = new Map(sources.filter((source) => !source.isTestFile).map((source) =>
          [source.resolvedPath, source.sourceDigest ?? sourceFingerprint(source.content)]))
        return observeFilesInSession(ctx, exec, [...expected.keys()], state.root, [], async (path) => {
          const current = await files.read(path, signal)
          return current !== undefined && expected.get(path) === sourceFingerprint(current)
        })
      },
      async replay(call, custom = false) {
        if (custom && !allowsCustomReplay(call)) {
          return { contexts: [], issue: 'the original check is unavailable for automatic replay' }
        }
        return executeTarget(call, call.target, call.words, custom)
      },
      async replayCommand(base, command, custom = false) {
        const words = shellWords(command)
        if (!words || !isVerificationCommand(command, custom)) {
          return { contexts: [], issue: 'the companion check is not a safe verification command' }
        }
        return executeTarget(base, { ...base.target, command }, words, custom)
      },
      takeCycle(id, maxCycles = config.maxAutoVerifyCycles) {
        const used = state.cycles.get(id) ?? 0
        if (readOnly || state.totalCycles >= config.maxAutoVerifyCycles || used >= maxCycles) return false
        state.cycles.set(id, used + 1)
        state.totalCycles++
        return true
      },
    }

    const active = state.active
    let run = active
    if (!run) {
      state.custom ??= await loadCustom?.(files, signal) ?? []
      if (signal.aborted) return decision
      const candidates = [...workflows, ...state.custom].sort(
        (a, b) => b.priority - a.priority || (a.id < b.id ? -1 : Number(a.id > b.id)),
      )
      for (const workflow of candidates) {
        run = workflow.trigger(step)
        if (run) break
      }
    }
    if (!run) return decision

    const outcome = active && edits.length && run.afterEdit ? await run.afterEdit(step) : await run.collect(step)
    if (signal.aborted || turns.get(session) !== state) return decision
    state.active = outcome.exit ? undefined : run
    if (!outcome.notice && !outcome.contexts?.length) return decision
    const messages = [...decision.messages, ...(outcome.contexts ?? [])]
    if (outcome.notice) {
      messages.push(createUserMessage({
        source: { kind: 'dsh-interstep', form: 'notice', summary: outcome.notice.summary },
        content: [{ type: 'text', text: `[dsh-interstep] ${outcome.notice.text}` }],
      }))
    }
    return { ...decision, messages }
  })
}
