import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Message } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { matchSessionKnownSources, runChecksSequentially } from '../src/index.js'
import { createHarness, makeNativeReadToolOutput, makeToolExchange, makeTempWorkspace } from './support/harness.js'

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

describe('session check reuse and automatic verification budget', () => {
  const typecheck = 'pnpm run typecheck'
  const test = 'pnpm test'
  const lint = 'pnpm run lint'
  const failure = 'src/feature.ts(1,1): error TS2322: incompatible type'
  const project = {
    'package.json': JSON.stringify({ scripts: { typecheck: 'node -e ""', test: 'node -e ""', lint: 'node -e ""' } }),
    'src/feature.ts': 'export const feature = true\n',
  }

  function replayedCommands(h: ReturnType<typeof createHarness>) {
    return h.execute.mock.calls.map(([batch]) => JSON.parse(batch.calls[0]!.arguments).command)
  }

  async function nextNotice(h: ReturnType<typeof createHarness>, turn: number) {
    const step = await h.preStep(turn)
    return step.kind === 'enter' ? step.messages.flatMap((message) =>
      message.content.flatMap((block) => block.type === 'text' ? [block.text] : [])).join('\n') : ''
  }

  it.each([false, true])('reuses checks across natural-language turns (current initial failure: %s)', async (failed) => {
    const cwd = await makeTempWorkspace({ ...project, 'sub/package.json': project['package.json'] })
    const h = createHarness({ cwd })
    await h.preStep(1, '先看一下这个项目的检查结果。')
    h.postExecute('pwsh', { command: test }, '', { value: { exitCode: 0 } })
    h.postExecute('pwsh', { command: 'pnpm run test' }, '', { value: { exitCode: 0 } })
    h.postExecute('pwsh', { command: lint, workdir: 'sub' }, '', { value: { exitCode: 0 } })
    h.postExecute('pwsh', { command: lint, env: { MODE: 'ci' } }, '', { value: { exitCode: 0 } })
    h.postExecute('pwsh', { command: lint }, '', { value: { exitCode: 0, sandbox: { mode: 'other' } } })
    expect(await nextNotice(h, 1)).toBe('')

    h.emitTurnEnd()
    await h.preStep(2, '这个 bug 修一下，跑下测试。')
    if (failed) {
      h.postExecute('pwsh', { command: typecheck }, failure, { value: { exitCode: 1 } })
      await h.preStep(2)
    }
    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited')
    if (!failed) h.postExecute('pwsh', { command: typecheck }, '', { value: { exitCode: 0 } })
    expect(await nextNotice(h, 2)).toContain('`pnpm run test`: PASS')
    expect(replayedCommands(h)).toEqual(failed ? [typecheck, 'pnpm run test'] : ['pnpm run test'])

    h.emitTurnEnd()
    await h.preStep(3, '顺便改一下这个文件，只跑类型检查。')
    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited')
    h.postExecute('pwsh', { command: typecheck }, '', { value: { exitCode: 0 } })
    expect(await nextNotice(h, 3)).toBe('')
    expect(h.execute).toHaveBeenCalledTimes(failed ? 2 : 1)
  })

  it.each([false, true])('defers a measured slow gate across separate edits (slow primary: %s)', async (slowPrimary) => {
    vi.useFakeTimers({ toFake: ['performance'] })
    onTestFinished(() => vi.useRealTimers())
    const cwd = await makeTempWorkspace(project)
    const h = createHarness({ cwd })
    await h.preStep(1, '看看 CI 检查情况。')
    await h.postExecute('pwsh', { command: 'pnpm run test' }, '', { value: { exitCode: 0 }, durationMs: 45_000 })
    await h.postExecute('pwsh', { command: typecheck }, '', { value: { exitCode: 0 }, durationMs: 1_000 })
    await h.preStep(1)
    h.emitTurnEnd()

    await h.preStep(2, 'CI 挂了帮我修。')
    await h.postExecute('pwsh', { command: slowPrimary ? test : typecheck }, failure, { value: { exitCode: 1 }, durationMs: 500 })
    await h.preStep(2)
    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited')
    const receipt = await nextNotice(h, 2)
    expect(replayedCommands(h)).toEqual([typecheck])
    expect(receipt).toContain('chain (1/2 PASS)')
    expect(receipt).toContain('measured 45.0s against a 20.0s budget')
    expect(receipt).toContain('After your edits are complete')
    expect(receipt).not.toMatch(/`pnpm (?:run )?test`: PASS/)

    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited again')
    expect(await nextNotice(h, 2)).toBe('')
    expect(h.execute).toHaveBeenCalledTimes(1)

    await h.postExecute('pwsh', { command: test }, '', { value: { exitCode: 0 }, durationMs: 46_000 })
    expect(await nextNotice(h, 2)).toContain('`pnpm run typecheck`: PASS')
    expect(replayedCommands(h)).toEqual([typecheck, typecheck])
  })

  it('shares the budget with cold companions and reports a timeout as pending', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    onTestFinished(() => vi.useRealTimers())
    const cwd = await makeTempWorkspace(project)
    const h = createHarness({ cwd, config: { autoVerifyBudgetMs: 15_000 } })
    h.execute.mockImplementation(async ({ calls: [call] }) => {
      const args = JSON.parse(call!.arguments)
      const timedOut = args.command !== typecheck
      vi.advanceTimersByTime(timedOut ? args.timeoutMs : 12_000)
      return {
        results: [{ callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: timedOut ? null : 0, timedOut }, content: [],
        } }],
        additionalContexts: [], concluded: false,
      }
    })
    await h.preStep(1, 'Fix CI, then run `pnpm run typecheck`, `pnpm run lint` and `pnpm test`.')
    h.postExecute('pwsh', { command: typecheck }, failure, { value: { exitCode: 1 } })
    await h.preStep(1)
    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited')
    const receipt = await nextNotice(h, 1)
    expect(replayedCommands(h)).toEqual([typecheck, lint])
    expect(h.execute.mock.calls.map(([batch]) => JSON.parse(batch.calls[0]!.arguments).timeoutMs)).toEqual([15_000, 3_000])
    expect(receipt).toContain('chain (1/3 PASS)')
    expect(receipt).toContain('`pnpm run lint`: the check reached the automatic time budget')
    expect(receipt).toContain('`pnpm test`: the check does not fit in the remaining automatic time budget')

    // A companion that only ran out of a short leftover slice (3s < 15s full budget) is not poisoned for a fresh batch.
    h.execute.mockImplementation(async ({ calls: [call] }) => {
      vi.advanceTimersByTime(4_000)
      return {
        results: [{ callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: 0 }, content: [],
        } }],
        additionalContexts: [], concluded: false,
      }
    })
    h.postExecute('edit', { file_path: 'src/feature.ts' }, 'edited again')
    h.postExecute('pwsh', { command: typecheck }, '', { value: { exitCode: 0 } })
    const retry = await nextNotice(h, 1)
    expect(retry).toContain('`pnpm run lint`: PASS')
    expect(retry).toContain('`pnpm test`: PASS')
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
        source: { kind: 'dsh-interstep', form: 'notice', summary: 'preloaded' },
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

describe('verification workflow', () => {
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
      { kind: 'dsh-interstep', form: 'notice', summary: 'Auto-verification failed with remaining errors' },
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

  it('does not consume a PASS from a check that overlapped an edit', async () => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 1\n' })
    const h = createHarness({ cwd })
    const args = { command: 'node check.mjs' }
    await h.preStep(1, 'Fix the failing check')
    h.postExecute('pwsh', args, '[exit code: 1]', { value: { exitCode: 1 } })
    await h.preStep(1)

    const finishCheck = h.startExecute('pwsh', args)
    h.postExecute('edit', { file_path: 'check.mjs' }, 'edited')
    finishCheck('old snapshot passed', { value: { exitCode: 0 } })
    const outcome = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(outcome.kind === 'enter' && outcome.messages[0]?.source).toMatchObject({
      summary: 'Auto-verification failed with remaining errors',
    })
  })

  it('does not start a loop for an earlier failure superseded by a PASS in the same batch', async () => {
    const cwd = await makeTempWorkspace({ 'check.mjs': 'process.exitCode = 0\n', 'src/app.ts': 'export const app = 1\n' })
    const h = createHarness({ cwd })
    const args = { command: 'node check.mjs' }
    await h.preStep(1, 'Fix the failing check')
    h.postExecute('pwsh', args, 'src/app.ts(1,1): error TS2322: old failure', { value: { exitCode: 1 } })
    h.postExecute('pwsh', args, 'passed', { value: { exitCode: 0 } })
    const outcome = await h.preStep(1)
    expect(outcome.kind === 'enter' && outcome.messages).toEqual([])
    h.postExecute('edit', { file_path: 'src/app.ts' }, 'edited')
    await h.preStep(1)
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('locks a Ruff undefined-name check and waits for the edit without preloading its sources', async () => {
    const cwd = await makeTempWorkspace({ 'src/app.py': 'return missing_name\n' })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Fix the Ruff diagnostics')
    const command = 'ruff check src --output-format=concise'
    h.postExecute('pwsh', { command }, 'src/app.py:1:8: F821 Undefined name missing_name\nFound 1 error.', { value: { exitCode: 1 } })
    const initial = await h.preStep(1)
    expect(initial.kind === 'enter' && initial.messages).toEqual([])

    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{
        callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
          content: [{ type: 'text', text: 'All checks passed!' }],
        },
      }],
      additionalContexts: [], concluded: false,
    }))
    h.postExecute('edit', { file_path: 'src/app.py' }, 'edited')
    const verify = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(verify.kind === 'enter' && verify.messages[0]?.source).toMatchObject({ summary: 'Auto-verification passed' })
    expect(h.observedEvents).toHaveLength(0)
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

  it('keeps located lint/type diagnostics compact across initial, progress, and stalled cycles without full-file preload', async () => {
    const cwd = await makeTempWorkspace({
      'src/helper.py': 'def clean(x):\n    return x.strip()\n',
      'src/app.py': 'from .helper import clean\ndef run(x):\n    val = clean(x)\n    x == None\n    return x\n',
    })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Run `ruff check --select F,B src` and fix lint bugs.')
    const command = 'ruff check --select F,B src'
    const twoErrors = [
      'src/app.py:3:5: F841 Local variable `val` is assigned to but never used',
      'src/app.py:4:5: B015 Pointless comparison. Otherwise, prepend `assert` or remove it.',
      'Found 2 errors.',
    ].join('\n')
    const oneError = 'src/app.py:4:5: B015 Pointless comparison. Otherwise, prepend `assert` or remove it.\nFound 1 error.'

    h.postExecute('pwsh', { command }, twoErrors, { value: { exitCode: 1, cwd } })
    const initial = await h.preStep(1)
    expect(initial.kind === 'enter' && initial.messages).toEqual([])
    expect(h.observedEvents).toHaveLength(0)

    // Partial edit makes progress (2 -> 1): compact remaining diagnostics, no full-file dump
    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{
        callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: 1 },
          content: [{ type: 'text', text: oneError }],
        },
      }],
      additionalContexts: [], concluded: false,
    }))
    h.postExecute('edit', { file_path: 'src/app.py' }, 'edited')
    const progress = await h.preStep(1)
    expect(progress.kind === 'enter' && progress.messages).toHaveLength(1)
    const progressText = progress.kind === 'enter' && progress.messages[0]!.content[0]!.type === 'text'
      ? progress.messages[0]!.content[0]!.text : ''
    expect(progressText).toContain('failures 2 → 1')
    expect(progressText).toContain('## Remaining Diagnostics')
    expect(progressText).not.toContain('<file path="src/app.py"')

    // Even when stalled (1 -> 1), line-located lint/type errors stay compact and avoid uncached full-file bloat
    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{
        callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: 1 },
          content: [{ type: 'text', text: oneError }],
        },
      }],
      additionalContexts: [], concluded: false,
    }))
    h.postExecute('edit', { file_path: 'src/app.py' }, 'edited')
    const stalled = await h.preStep(1)
    expect(stalled.kind === 'enter' && stalled.messages).toHaveLength(1)
    const stalledText = stalled.kind === 'enter' && stalled.messages[0]!.content[0]!.type === 'text'
      ? stalled.messages[0]!.content[0]!.text : ''
    expect(stalledText).toContain('## Remaining Diagnostics')
    expect(stalledText).not.toContain('<file path="src/app.py"')
    expect(h.observedEvents).toHaveLength(0)
  })

  it('chains companion verification gates after edits and hands off when a companion fails', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({
        name: 'chain-demo',
        type: 'module',
        scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
      }),
      'src/types.js': 'export const bad = 1\n',
      'src/math.js': 'export function sum(a, b) { return a - b }\n',
      'test/math.test.js': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { sum } from '../src/math.js'",
        "test('sum', () => assert.equal(sum(2, 3), 5))",
        '',
      ].join('\n'),
    })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Run `pnpm run typecheck` and fix until `pnpm run typecheck` and `pnpm test` pass. Do not run `pnpm run missing`.')

    // 1. Primary typecheck fails (located static -> arms silently without full-file preload)
    h.postExecute('pwsh', { command: 'pnpm run typecheck' }, 'src/types.js(1,1): error TS2322: bad type', { value: { exitCode: 2, cwd } })
    const initial = await h.preStep(1)
    expect(initial.kind === 'enter' && initial.messages).toEqual([])

    // 2. Edit fixes typecheck, auto-replay passes typecheck AND immediately chains `pnpm test` which FAILS!
    const realTestFail = await runChecksSequentially(['node --test'], cwd, 20_000)
    const testFailOut = realTestFail.results[0]!.rawOutput
    h.execute
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
            content: [{ type: 'text', text: '' }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 1 },
            content: [{ type: 'text', text: testFailOut }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
    h.postExecute('edit', { file_path: 'src/math.js' }, 'edited')
    const handoff = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(2)
    expect(JSON.parse(h.execute.mock.calls[0]![0].calls[0]!.arguments).command).toBe('pnpm run typecheck')
    expect(JSON.parse(h.execute.mock.calls[1]![0].calls[0]!.arguments).command).toBe('pnpm test')
    const handoffText = handoff.kind === 'enter' && handoff.messages[0]!.content[0]!.type === 'text'
      ? handoff.messages[0]!.content[0]!.text : ''
    expect(handoffText).toContain('Passed earlier gate(s): `pnpm run typecheck`')
    expect(handoffText).toContain('Auto-verified companion gate `pnpm test`: FAIL')
    expect(handoffText).toContain('<file path="src/math.js"')

    // 3. Edit fixes math.js -> replays active `pnpm test` PASS AND re-chains `pnpm run typecheck` PASS -> 2/2 combined receipt!
    h.execute
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
            content: [{ type: 'text', text: '# pass 1\n# fail 0' }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
            content: [{ type: 'text', text: '' }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
    h.postExecute('edit', { file_path: 'src/math.js' }, 'edited again')
    const final = await h.preStep(1)
    expect(h.execute).toHaveBeenCalledTimes(4)
    const finalText = final.kind === 'enter' && final.messages[0]!.content[0]!.type === 'text'
      ? final.messages[0]!.content[0]!.text : ''
    expect(finalText).toContain('Auto-verified verification chain (2/2 PASS)')
    expect(finalText).toContain('`pnpm test`')
    expect(finalText).toContain('`pnpm run typecheck`')
  })

  it('follows through on companion gate after a clean post-edit pass, but stays silent when no edits occurred', async () => {
    const cwd = await makeTempWorkspace({
      'package.json': JSON.stringify({
        name: 'clean-chain',
        type: 'module',
        scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
      }),
      'src/feature.js': 'export const ok = true\n',
    })
    const h = createHarness({ cwd })

    // No edits occurred -> clean check must NOT trigger companion follow-through
    await h.preStep(1, 'Check `pnpm run typecheck` and `pnpm test` without editing.')
    h.postExecute('pwsh', { command: 'pnpm run typecheck' }, '', { value: { exitCode: 0, cwd } })
    const noEdit = await h.preStep(1)
    expect(h.execute).not.toHaveBeenCalled()
    expect(noEdit.kind === 'enter' && noEdit.messages).toEqual([])

    // Turn with edits -> passing `pnpm run typecheck` immediately chains `pnpm test`
    h.emitTurnEnd()
    await h.preStep(2, 'Add a helper, then run `pnpm run typecheck` and `pnpm test` to verify.')
    h.postExecute('write', { file_path: 'src/feature.js' }, 'written')
    await h.preStep(2)
    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{
        callId: call!.id, result: {
          isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
          content: [{ type: 'text', text: '# pass 1\n# fail 0' }],
        },
      }],
      additionalContexts: [], concluded: false,
    }))
    h.postExecute('pwsh', { command: 'pnpm run typecheck' }, '', { value: { exitCode: 0, cwd } })
    const follow = await h.preStep(2)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(JSON.parse(h.execute.mock.calls[0]![0].calls[0]!.arguments).command).toBe('pnpm test')
    const followText = follow.kind === 'enter' && follow.messages[0]!.content[0]!.type === 'text'
      ? follow.messages[0]!.content[0]!.text : ''
    expect(followText).toContain('Auto-verified `pnpm test`: PASS')

    // The companion was run only by the plugin, and is available in the next turn.
    h.emitTurnEnd()
    await h.preStep(3, 'CI 挂了帮我修。')
    h.postExecute('edit', { file_path: 'src/feature.js' }, 'edited')
    h.postExecute('pwsh', { command: 'pnpm run typecheck' }, '', { value: { exitCode: 0, cwd } })
    const reused = await h.preStep(3)
    expect(h.execute).toHaveBeenCalledTimes(2)
    expect(JSON.parse(h.execute.mock.calls[1]![0].calls[0]!.arguments).command).toBe('pnpm test')
    expect(reused.kind === 'enter' && reused.messages[0]?.source).toMatchObject({ summary: 'Auto-verification passed' })
  })
})
