import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Message, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, matchSessionKnownSources, runChecksSequentially } from '../src/index.js'

const tempDirs: string[] = []

async function makeTempWorkspace(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fix-loop-e2e-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return dir
}

function makeNativeReadToolOutput(absPath: string, content: string): string {
  const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  const numbered = lines.map((line, i) => `${i + 1}: ${line}`).join('\n')
  return `<path>${absPath}</path>\n<type>file</type>\n<content>\n${numbered}\n\n(End of file - total ${lines.length} lines)\n</content>`
}

function makeToolExchange(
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
  readonly config?: { enabled?: boolean; checkTimeoutMs?: number; maxAutoVerifyCycles?: number }
  readonly initialMessages?: Message[]
}

function createHarness(options: HarnessOptions) {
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

  function postExecute(
    name: string,
    args: Record<string, unknown>,
    contentText: string,
    extra: { isError?: boolean; value?: Record<string, unknown> } = {},
  ) {
    const exec = {
      name,
      arguments: args,
      agent,
      callId: 'manual-check',
      signal: new AbortController().signal,
    }
    const result = {
      isError: extra.isError ?? false,
      value: extra.value,
      content: [{ type: 'text', text: contentText }],
    }
    ctx.emit('tools/result', exec as never, result as never)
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

  return { ctx, registerTool, execute, observedEvents, sessionMessages, postExecute, preStep, emitTurnEnd }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('plugin registration surface', () => {
  it('registers zero tools when enabled and zero hooks when disabled', async () => {
    const cwd = await makeTempWorkspace({ 'package.json': '{"name":"empty","type":"module"}' })

    const enabledHarness = createHarness({ cwd })
    expect(enabledHarness.registerTool).not.toHaveBeenCalled()

    const disabledHarness = createHarness({ cwd, config: { enabled: false } })
    expect(disabledHarness.registerTool).not.toHaveBeenCalled()
    await disabledHarness.preStep(1, 'Fix tests')
    await disabledHarness.postExecute('pwsh', { command: 'node --test' }, 'not ok 1 - boom\n# fail 1', { value: { exitCode: 1 } })
    const next = await disabledHarness.preStep(1)
    expect(next.kind === 'enter' && next.messages.length).toBe(0)
  })
})

describe('matchSessionKnownSources', () => {
  it('tracks read, write, edit (with trailing newline tolerance), and pre-loaded tags, and fails closed on drift', () => {
    const cwd = resolve('/tmp/demo-project')
    const calcPath = resolve(cwd, 'src/calc.js')
    const newTestPath = resolve(cwd, 'test/new.test.js')
    const refPath = resolve(cwd, 'check.js')

    const initialCalc = 'export function add(a, b) {\n  return a - b\n}\n'
    const editedCalc = 'export function add(a, b) {\n  return a + b\n}\n'
    const testBody = "import test from 'node:test'\ntest('ok', () => {})\n"

    const messages: Message[] = [
      ...makeToolExchange('c1', 'read', { file_path: calcPath }, makeNativeReadToolOutput(calcPath, initialCalc)),
      ...makeToolExchange('c2', 'edit', {
        file_path: 'src/calc.js',
        old_string: '  return a - b\n',
        new_string: '  return a + b\n',
      }, 'ok'),
      ...makeToolExchange('c3', 'write', {
        file_path: 'test/new.test.js',
        content: testBody,
      }, 'ok'),
      createUserMessage({
        source: { kind: 'dsh-fix-loop-router', form: 'notice', summary: 'preloaded' },
        content: [{
          type: 'text',
          text: `<reference_file path="check.js" totalLines="1" complete="true" reason="script">\nconsole.log(1)\n</reference_file>`,
        }],
      }),
    ]

    const known = matchSessionKnownSources(messages, cwd)
    expect(known.matchesSource(calcPath, editedCalc)).toBe(true)
    expect(known.matchesSource(calcPath, initialCalc)).toBe(false)
    expect(known.matchesSource(refPath, 'console.log(1)\n')).toBe(true)
    expect(known.hasCompleteTestFile(newTestPath)).toBe(true)
  })
})

describe('inter-step fix-loop state machine', () => {
  it.each([
    { name: 'another command', tool: 'pwsh', args: { command: 'node check-format.mjs' }, exitCode: 0 },
    { name: 'another failing check', tool: 'pwsh', args: { command: 'node check-format.mjs' }, exitCode: 1 },
    { name: 'another working directory', tool: 'pwsh', args: { command: 'node check.mjs', workdir: 'sub' }, exitCode: 0 },
    { name: 'another shell', tool: 'bash', args: { command: 'node check.mjs' }, exitCode: 0 },
    { name: 'different environment options', tool: 'pwsh', args: { command: 'node check.mjs', env: { CHECK_MODE: 'quick' } }, exitCode: 0 },
    { name: 'a zero exit from a log filter', tool: 'pwsh', args: { command: 'node check.mjs 2>&1 | Select-Object -Last 2' }, exitCode: 0 },
    { name: 'no exit status', tool: 'pwsh', args: { command: 'node check.mjs' }, exitCode: undefined },
  ])('keeps the failed check active after $name', async ({ tool, args, exitCode }) => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 1\n', 'sub/check.mjs': '' })
    const h = createHarness({ cwd })

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('pwsh', { command: 'node check.mjs' }, 'check failed', { value: { exitCode: 1 } })
    await h.preStep(1)
    await h.postExecute(tool, args, '', { value: { exitCode } })
    await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')

    const verify = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(1)
    const [call] = h.execute.mock.calls[0]![0].calls
    expect(call?.name).toBe('pwsh')
    expect(JSON.parse(call!.arguments)).toMatchObject({ command: 'node check.mjs', workdir: cwd })
    expect(verify.kind === 'enter' && verify.messages.map((message) => message.source)).toContainEqual(
      { kind: 'dsh-fix-loop-router', form: 'notice', summary: 'Auto-verification failed with remaining errors' },
    )
  })

  it('leaves a failed compound command untouched for the owning Agent without extra notice', async () => {
    const cwd = await makeTempWorkspace({ 'check-format.mjs': '', 'check.mjs': 'process.exitCode = 1\n' })
    const h = createHarness({ cwd })
    const command = 'node check-format.mjs && node check.mjs'

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('pwsh', { command }, '[exit code: 1]', { value: { exitCode: 1 } })

    const verify = await h.preStep(1)
    expect(h.execute).not.toHaveBeenCalled()
    expect(verify.kind === 'enter' && verify.messages.length).toBe(0)

    await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')
    const afterEdit = await h.preStep(1)
    expect(h.execute).not.toHaveBeenCalled()
    expect(afterEdit.kind === 'enter' && afterEdit.messages.length).toBe(0)
  })

  it('activates cleanly on Out-String piped verification and replays bare command via DSH shell', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'outstring-demo', type: 'module' }),
      'src/math.js': 'export function sum(a, b) {\n  return a - b\n}\n',
      'test/math.test.js': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { sum } from '../src/math.js'",
        "test('sum adds', () => assert.equal(sum(2, 3), 5))",
        '',
      ].join('\n'),
    })
    const h = createHarness({ cwd })

    await h.preStep(1, 'Fix failing tests')
    await h.postExecute('pwsh', { command: 'node --test 2>&1 | Out-String' }, 'not ok 1 - sum adds\n# fail 1', { value: { exitCode: 1, cwd } })

    const preload = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h.execute.mock.calls[0]![0].calls[0]!.arguments)).toMatchObject({ command: 'node --test', workdir: cwd })
    expect(preload.kind === 'enter' && preload.messages[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('<file path="src/math.js"'),
    })
  })

  it('replays the original shell and environment options from the original workdir', async () => {
    const cwd = await makeTempWorkspace({ 'sub/check.mjs': 'process.exitCode = 1\n' })
    const h = createHarness({ cwd, config: { checkTimeoutMs: 5000 } })
    const args = { command: 'node check.mjs', workdir: 'sub', env: { CHECK_MODE: 'strict' } }

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('bash', args, '[exit code: 1]', { value: { exitCode: 1 } })
    await h.preStep(1)
    await writeFile(join(cwd, 'sub/check.mjs'), "process.exitCode = process.env.CHECK_MODE === 'strict' ? 0 : 1\n", 'utf8')
    await h.postExecute('edit', { file_path: 'sub/check.mjs' }, 'edited')

    const verify = await h.preStep(1)
    const [call] = h.execute.mock.calls[0]![0].calls
    expect(call?.name).toBe('bash')
    expect(JSON.parse(call!.arguments)).toMatchObject({ ...args, workdir: join(cwd, 'sub'), timeoutMs: 5000 })
    expect(verify.kind === 'enter' && verify.messages[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Auto-verified `node check.mjs`: PASS'),
    })
  })

  it.each([false, true])('consumes a matching manual PASS at the end of the batch (edited later: %s)', async (editedLater) => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 1\n' })
    const h = createHarness({ cwd })
    const args = { command: 'node check.mjs' }

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('pwsh', args, '[exit code: 1]', { value: { exitCode: 1 } })
    await h.preStep(1)
    await writeFile(join(cwd, 'check.mjs'), 'process.exitCode = 0\n', 'utf8')
    await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')
    await h.postExecute('pwsh', { ...args, description: 'Verify the edit', timeoutMs: 20000 }, '', { value: { exitCode: 0, cwd } })
    if (editedLater) {
      await writeFile(join(cwd, 'check.mjs'), 'process.exitCode = 1\n', 'utf8')
      await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited again')
    }
    const verify = await h.preStep(1)

    expect(h.execute).toHaveBeenCalledTimes(editedLater ? 1 : 0)
    expect(verify.kind === 'enter' && verify.messages.length).toBe(editedLater ? 1 : 0)
  })

  it('reports a rejected DSH replay as incomplete', async () => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 1\n' })
    const h = createHarness({ cwd })
    h.execute.mockRejectedValueOnce(new Error('Tool executor unavailable'))

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('pwsh', { command: 'node check.mjs' }, '[exit code: 1]', { value: { exitCode: 1 } })
    await h.preStep(1)
    await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')

    const verify = await h.preStep(1)
    expect(verify.kind === 'enter' && verify.messages[0]?.source).toMatchObject({
      summary: 'Automatic verification incomplete',
    })
  })

  it('reports a zero exit from a replay in a different workdir as incomplete', async () => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 1\n', 'sub/check.mjs': '' })
    const h = createHarness({ cwd })
    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{
        callId: call!.id,
        result: {
          isError: false,
          value: { kind: 'foreground', cwd: join(cwd, 'sub'), exitCode: 0 },
          content: [],
        },
      }],
      additionalContexts: [],
      concluded: false,
    }))

    await h.preStep(1, 'Fix the failing check')
    await h.postExecute('pwsh', { command: 'node check.mjs' }, '[exit code: 1]', { value: { exitCode: 1 } })
    await h.preStep(1)
    await h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')

    const verify = await h.preStep(1)
    expect(verify.kind === 'enter' && verify.messages[0]?.source).toMatchObject({
      summary: 'Automatic verification incomplete',
    })
  })

  it('pre-loads missing files with fs/observed sync, then auto-verifies PASS with final receipt and returns to idle', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'math-demo', type: 'module' }),
      'src/math.js': 'export function sum(a, b) {\n  return a - b\n}\n',
      'test/math.test.js': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { sum } from '../src/math.js'",
        '',
        "test('sum adds', () => {",
        '  assert.equal(sum(2, 3), 5)',
        '})',
        '',
      ].join('\n'),
    })

    const h = createHarness({ cwd })
    await h.preStep(1, '请修复 `node --test` 中的失败')

    const initialFail = await runChecksSequentially(['node --test'], cwd, 20_000)
    expect(initialFail.allPassed).toBe(false)
    await h.postExecute(
      'pwsh',
      { command: 'node --test' },
      initialFail.results[0]!.rawOutput,
      { value: { exitCode: initialFail.results[0]!.exitCode ?? 1, cwd } },
    )

    // Transition A: pre-loads src/math.js + test/math.test.js and emits fs/observed
    const preload = await h.preStep(1)
    expect(preload.kind).toBe('enter')
    if (preload.kind !== 'enter') return
    expect(preload.messages).toHaveLength(1)
    const preloadText = preload.messages[0]!.content[0]!.type === 'text' ? preload.messages[0]!.content[0]!.text : ''
    expect(preloadText).toContain('fs/observed synced: 1/1')
    expect(preloadText).toContain('<file path="src/math.js"')
    expect(preloadText).toContain('<test_file path="test/math.test.js"')
    expect(h.observedEvents.length).toBe(1)

    // Agent applies edit directly to disk and tools/post-execute records it
    await writeFile(join(cwd, 'src/math.js'), 'export function sum(a, b) {\n  return a + b\n}\n', 'utf8')
    await h.postExecute('edit', { file_path: 'src/math.js' }, 'edited')

    // Transition B: auto-verifies `node --test` -> PASS receipt with no-rerun hint -> idle
    const verify = await h.preStep(1)
    expect(verify.kind).toBe('enter')
    if (verify.kind !== 'enter') return
    expect(verify.messages).toHaveLength(1)
    const passText = verify.messages[0]!.content[0]!.type === 'text' ? verify.messages[0]!.content[0]!.text : ''
    expect(passText).toContain('Auto-verified `node --test`: PASS')
    expect(passText).toContain('Verification is final for the current workspace files—do not re-run `node --test` unless you make further edits.')

    // Subsequent write while idle must not trigger another auto-verify
    await h.postExecute('write', { file_path: 'answer.txt' }, 'written')
    const afterIdle = await h.preStep(1)
    expect(afterIdle.kind === 'enter' && afterIdle.messages.length).toBe(0)
  })

  it('deduplicates already-read files and re-runs cleanly when shell output was piped/sliced', async () => {
    const mathSrc = 'export function sum(a, b) {\n  return a - b\n}\n'
    const testSrc = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { sum } from '../src/math.js'",
      '',
      "test('sum adds', () => {",
      '  assert.equal(sum(2, 3), 5)',
      '})',
      '',
    ].join('\n')
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'slice-demo', type: 'module' }),
      'src/math.js': mathSrc,
      'test/math.test.js': testSrc,
    })

    const initialMessages = [
      ...makeToolExchange('r1', 'read', { file_path: join(cwd, 'src/math.js') }, makeNativeReadToolOutput(join(cwd, 'src/math.js'), mathSrc)),
      ...makeToolExchange('r2', 'read', { file_path: join(cwd, 'test/math.test.js') }, makeNativeReadToolOutput(join(cwd, 'test/math.test.js'), testSrc)),
    ]
    const h = createHarness({ cwd, initialMessages })
    await h.preStep(1, 'Fix tests')

    // Piped/sliced command hides the top assertion lines -> must trigger clean fresh run and emit Failing Assertions
    await h.postExecute(
      'pwsh',
      { command: 'node --test 2>&1 | Select-Object -Last 3' },
      '# tests 1\n# pass 0\n# fail 1',
      { value: { exitCode: 1, cwd } },
    )

    const preload = await h.preStep(1)
    expect(preload.kind).toBe('enter')
    if (preload.kind !== 'enter') return
    expect(preload.messages).toHaveLength(1)
    const text = preload.messages[0]!.content[0]!.text
    expect(text).toContain('## Failing Assertions (from clean full run)')
    expect(text).not.toContain('<file path="src/math.js"')
    expect(text).not.toContain('<test_file path="test/math.test.js"')
  })

  it('skips re-injecting already-read large files even when localization returns windowed excerpts', async () => {
    const bigSrc = [
      ...Array.from({ length: 720 }, (_, i) => `const filler_${i} = ${i}`),
      'export function sum(a, b) {',
      '  return a - b',
      '}',
      '',
    ].join('\n')
    const testSrc = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { sum } from '../src/big.js'",
      "test('sum adds', () => assert.equal(sum(2, 3), 5))",
      '',
    ].join('\n')
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'win-dedup', type: 'module' }),
      'src/big.js': bigSrc,
      'test/big.test.js': testSrc,
    })

    const initialMessages = [
      ...makeToolExchange('r1', 'read', { file_path: join(cwd, 'src/big.js') }, makeNativeReadToolOutput(join(cwd, 'src/big.js'), bigSrc)),
      ...makeToolExchange('r2', 'read', { file_path: join(cwd, 'test/big.test.js') }, makeNativeReadToolOutput(join(cwd, 'test/big.test.js'), testSrc)),
    ]
    const h = createHarness({ cwd, initialMessages })
    await h.preStep(1, 'Fix failing test')

    const initialFail = await runChecksSequentially(['node --test'], cwd, 20_000)
    expect(initialFail.allPassed).toBe(false)
    await h.postExecute(
      'pwsh',
      { command: 'node --test' },
      initialFail.results[0]!.rawOutput,
      { value: { exitCode: initialFail.results[0]!.exitCode ?? 1, cwd } },
    )

    // Both big.js (localized as windowed due to >700 lines) and big.test.js are already in session -> 0 injected messages!
    const preload = await h.preStep(1)
    expect(preload.kind).toBe('enter')
    if (preload.kind !== 'enter') return
    expect(preload.messages).toHaveLength(0)
  })

  it('expands 2-hop deep context when an edit cycle makes no failure progress and enforces maxAutoVerifyCycles', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'deep-cycle', type: 'module' }),
      'src/entry.js': "import { helper } from './helper.js'\nexport function compute(x) { return helper(x) }\n",
      'src/helper.js': "import { leaf } from './leaf.js'\nexport function helper(x) { return leaf(x) }\n",
      'src/leaf.js': 'export function leaf(x) { return x - 1 }\n',
      'test/entry.test.js': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { compute } from '../src/entry.js'",
        "test('computes x+1', () => assert.equal(compute(4), 5))",
        '',
      ].join('\n'),
    })

    const h = createHarness({ cwd, config: { maxAutoVerifyCycles: 1 } })
    await h.preStep(1, 'Repair src/')
    await h.postExecute('pwsh', { command: 'node --test' }, 'not ok 1 - computes x+1\n# fail 1', { value: { exitCode: 1, cwd } })
    await h.preStep(1)

    // Edit src/entry.js without fixing src/leaf.js (failure count stays 1 -> 1)
    await h.postExecute('edit', { file_path: 'src/entry.js' }, 'edited')
    const failDelta = await h.preStep(1)
    expect(failDelta.kind).toBe('enter')
    if (failDelta.kind !== 'enter') return
    expect(failDelta.messages).toHaveLength(1)
    const text = failDelta.messages[0]!.content[0]!.text
    expect(text).toContain('Auto-verified `node --test`: FAIL')
    expect(text).toContain('<file path="src/leaf.js"')

    // Second edit exceeds maxAutoVerifyCycles: 1 -> returns to idle without running again
    await h.postExecute('edit', { file_path: 'src/leaf.js' }, 'edited')
    const capped = await h.preStep(1)
    expect(capped.kind === 'enter' && capped.messages.length).toBe(0)
  })

  it('respects read-only prompts, notifies on environment failures, and resets on turn/end', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({ name: 'guards', type: 'module' }),
      'src/a.js': 'export const a = 1\n',
    })

    const h = createHarness({ cwd })

    // Read-only turn suppresses loop activation completely
    await h.preStep(1, 'Do not edit any files; only run tests and report status.')
    await h.postExecute('pwsh', { command: 'node --test' }, 'not ok 1\n# fail 1', { value: { exitCode: 1, cwd } })
    const ro = await h.preStep(1)
    expect(ro.kind === 'enter' && ro.messages.length).toBe(0)

    // New turn with repair intent + environment failure fast-fails cleanly
    h.emitTurnEnd()
    await h.preStep(2, 'Fix the build')
    await h.postExecute(
      'pwsh',
      { command: 'vitest' },
      "'vitest' is not recognized as an internal or external command",
      { value: { exitCode: 1, cwd } },
    )
    const envMsg = await h.preStep(2)
    expect(envMsg.kind).toBe('enter')
    if (envMsg.kind !== 'enter') return
    expect(envMsg.messages).toHaveLength(1)
    expect(envMsg.messages[0]!.content[0]!.text).toContain('Environment issue detected (missing-command)')
  })
})
