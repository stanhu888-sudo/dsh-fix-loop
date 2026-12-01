import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline, toolErrorMessage } from '@deepseek-ai/dsh-tools/pipeline'
import { isPhysicalPath, relativeFile } from '../graphs/scoped-files.js'
import { resolveOffloadToolCwd } from '../tools/context.js'
import type { RecentFailedCheckCache } from './failure-router.js'

interface PendingRepair {
  readonly command: string
  readonly cwd: string
  readonly noticeId: UserMessage['id']
}

interface RepairTurn {
  readonly number: number
  readonly goal: string
  pending?: PendingRepair
  attempted?: boolean
}

export function registerAutomaticRepair(ctx: Context, cache: RecentFailedCheckCache) {
  const repairs = new WeakMap<object, RepairTurn>()
  const pipeline = new ToolExecutionPipeline(ctx)

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end' && repairs.get(session)?.number === event.data.turn) repairs.delete(session)
  })

  ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    const { session } = agent
    const repair = repairs.get(session)
    const request = decision.messages.findLast(message => message.source.kind === 'user')
    if (request || repair?.number !== turn) {
      const text = request?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
      const [directive, ...body] = text.split(/\r?\n/)
      const goal = body.join('\n').trim()
      if (directive?.trim() === '[offload-repair]' && goal) repairs.set(session, { number: turn, goal })
      else repairs.delete(session)
      return decision
    }

    const pending = repair.pending
    repair.pending = undefined
    if (!pending || repair.attempted || !decision.messages.some(message => message.id === pending.noticeId)) return decision

    // This hook runs after the whole tool batch. A later tool may have invalidated the failure.
    const workspace = resolve(resolveOffloadToolCwd(ctx, { agent }))
    const path = relativeFile(workspace, pending.cwd)
    if (path === '..' || path.startsWith('../') || isAbsolute(path)) return decision
    if (path) {
      const inside = await realpath(workspace).then(root => isPhysicalPath(workspace, root, pending.cwd)).catch(() => false)
      if (!inside) return decision
    }
    if (signal.aborted || !cache.getFreshMap(session.id, pending.cwd, [pending.command]).has(pending.command)) return decision

    repair.attempted = true
    let report: UserMessage
    let contexts: readonly UserMessage[] = []
    const heading = '[dsh-fix-loop] Automatic repair for ' + JSON.stringify(pending.command)
    try {
      const outcome = await executeToolBatch({
        agent, signal,
        calls: [{
          type: 'tool-call',
          id: `${pending.noticeId}-repair` as ToolCallId,
          name: 'offload_fix_loop',
          arguments: JSON.stringify({
            commands: [pending.command], cwd: pending.cwd, mode: 'repair',
            goal: repair.goal, allowEditTests: false,
          }),
        }],
      }, pipeline, () => 1)
      const result = outcome.results[0]?.result
      report = createUserMessage({
        source: { kind: 'dsh-fix-loop-router', form: 'notice', summary: !result || result.isError ? 'Automatic repair did not complete' : 'Automatic repair receipt' },
        content: [{ type: 'text', text: heading }, ...(result?.content ?? [])],
      })
      contexts = outcome.additionalContexts
    } catch (error) {
      report = createUserMessage({
        source: { kind: 'dsh-fix-loop-router', form: 'notice', summary: 'Automatic repair did not complete' },
        content: [{ type: 'text', text: heading + '\n' + toolErrorMessage(error) }],
      })
    }
    return {
      ...decision,
      messages: [...decision.messages.filter(message => message.id !== pending.noticeId), report, ...contexts],
    }
  })

  return (agent: ToolExecution['agent'], pending: PendingRepair): boolean => {
    if (!agent) return false
    const repair = repairs.get(agent.session)
    if (!repair || repair.attempted || !cache.getFreshMap(agent.session.id, pending.cwd, [pending.command]).has(pending.command)) return false
    repair.pending = pending
    return true
  }
}
