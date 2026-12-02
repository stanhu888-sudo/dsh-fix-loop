import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, vi } from 'vitest'
import { apply, runChecksSequentially, type InterstepPluginConfig } from '../../src/index.js'

const tempDirs: string[] = []

export async function makeTempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-interstep-e2e-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return dir
}

export function makeNativeReadToolOutput(absPath: string, content: string): string {
  const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const numbered = lines.map((line, i) => `${i + 1}: ${line}`).join('\n')
  return `<path>${absPath}</path>\n<type>file</type>\n<content>\n${numbered}\n\n(End of file - total ${lines.length} lines)\n</content>`
}

export function makeToolExchange(
  id: string,
  name: string,
  args: Record<string, unknown>,
  resultText: string,
  isError = false,
): Message[] {
  const callId = id as ToolCallId
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    } as unknown as Message,
    {
      role: 'tool',
      toolCallId: callId,
      isError,
      content: [{ type: 'text', text: resultText }],
    } as unknown as Message,
  ]
}

interface HarnessOptions {
  readonly cwd: string
  readonly config?: InterstepPluginConfig
  readonly initialMessages?: Message[]
}

interface ToolResultOptions {
  isError?: boolean
  value?: Record<string, unknown>
  durationMs?: number
}

export function createHarness(options: HarnessOptions) {
  const ctx = new Context()
  const registerTool = vi.fn()
  const observedEvents: Array<{ target: unknown; observation: unknown; actor: unknown }> = []

  const sessionMessages: Message[] = [...(options.initialMessages ?? [])]
  const session = {
    deriveMessages: () => [...sessionMessages],
  }
  const agent = { session }
  const execute = vi.fn(async ({ calls, signal }: ToolBatchInput): Promise<ToolBatchResult> => {
    const [call] = calls
    if (!call) throw new Error('Expected one verification call')
    const args = JSON.parse(call.arguments) as {
      command: string
      workdir: string
      timeoutMs: number
      env?: NodeJS.ProcessEnv
    }
    const { results: [check] } = await runChecksSequentially(
      [args.command], args.workdir, args.timeoutMs, signal, { env: args.env },
    )
    const result: ToolExecutionResult = {
      isError: false,
      value: { kind: 'foreground', cwd: args.workdir, exitCode: check?.exitCode ?? null },
      content: [{ type: 'text', text: check?.rawOutput ?? '' }],
    }
    ctx.emit('tools/result', { name: call.name, callId: call.id, arguments: args, agent, signal } as never, result)
    return { results: [{ callId: call.id, result }], additionalContexts: [], concluded: false }
  })

  ctx.provide('tools')
  ctx.set('tools', { register: registerTool, execute })
  ctx.provide('workingDirectory')
  ctx.set('workingDirectory', { get: () => options.cwd })
  ctx.provide('fs')
  ctx.set('fs', {
    resolve: async (requestedPath: string) => ({
      targetKey: resolve(options.cwd, requestedPath),
      displayPath: requestedPath,
    }),
    stat: async () => ({ type: 'file', version: { etag: 'v1' } }),
  })
  ctx.on('fs/observed', (target, observation, actor) => {
    observedEvents.push({ target, observation, actor })
  })

  apply(ctx, options.config)

  let seq = 0
  function startExecute(name: string, args: Record<string, unknown>) {
    const callId = ('manual-' + ++seq) as ToolCallId
    const exec = { name, arguments: args, agent, callId, signal: new AbortController().signal }
    ctx.emit('session/event', session as never, { type: 'tool/call', seq, data: { name, callId } } as never)
    return (contentText: string, extra: ToolResultOptions = {}) => {
      const shell = name === 'pwsh' || name === 'bash'
      const defaults = shell ? { kind: 'foreground', cwd: resolve(options.cwd, String(args.workdir ?? '.')) } : {}
      const result = {
        isError: extra.isError ?? false,
        value: { ...defaults, ...extra.value },
        content: [{ type: 'text', text: contentText }],
      }
      const publish = (result: ToolExecutionResult) => {
        ctx.emit('tools/result', exec as never, result)
        ctx.emit('session/event', session as never, { type: 'tool/result', seq: ++seq, data: { message: { toolCallId: callId } } } as never)
      }
      const duration = extra.durationMs
      if (duration === undefined) return publish(result as ToolExecutionResult)
      return ctx.waterfall('tools/execute', exec as never, async () => {
        vi.advanceTimersByTime(duration)
        return result as ToolExecutionResult
      }).then(publish)
    }
  }

  function postExecute(name: string, args: Record<string, unknown>, contentText: string, extra: ToolResultOptions = {}) {
    return startExecute(name, args)(contentText, extra)
  }

  async function preStep(turn: number, userText?: string) {
    const incoming: UserMessage[] = userText
      ? [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: userText }] })]
      : []
    const decision = await ctx.waterfall(
      'agent/pre-step',
      { agent, turn, signal: new AbortController().signal } as never,
      async () => ({ kind: 'enter' as const, messages: incoming }),
    )
    if (decision.kind === 'enter') {
      for (const m of decision.messages) sessionMessages.push(m)
    }
    return decision
  }

  function emitTurnEnd() {
    ctx.emit('session/event', session as never, { type: 'turn/end' } as never)
  }

  return { ctx, registerTool, execute, observedEvents, sessionMessages, postExecute, startExecute, preStep, emitTurnEnd }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

