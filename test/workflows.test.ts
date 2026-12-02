import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ConfigSchema, type WorkflowRule } from '../src/config.js'
import { createHarness, makeTempWorkspace } from './support/harness.js'

async function notice(h: ReturnType<typeof createHarness>, turn = 1) {
  const decision = await h.preStep(turn)
  return decision.kind === 'enter' ? decision.messages.flatMap((m) => m.content)
    .flatMap((block) => block.type === 'text' ? [block.text] : []) : []
}

const rule: WorkflowRule = {
  id: 'team-schema',
  trigger: { prefix: 'node scripts/check-schema.mjs', exit: 'non-zero' },
  preload: { files: ['docs/spec.md'] },
  afterEdit: 'replay-trigger',
  maxCycles: 1,
}
const command = rule.trigger.prefix
const project = {
  'docs/spec.md': '# Team contract\n',
  'src/target.ts': 'export const target = 1\n',
  'scripts/check-schema.mjs': 'process.exitCode = 1\n',
}

describe('workflow rules and scheduling', () => {
  it('breaks priority ties by ID and selects one workflow across a whole batch', async () => {
    const cwd = await makeTempWorkspace(project)
    const h = createHarness({ cwd, config: { workflows: [
      { ...rule, id: 'z-rule' },
      { ...rule, id: 'a-rule', preload: { files: ['docs/spec.md'], autoLocate: 'errors' } },
      { ...rule, id: 'm-rule', priority: 150 },
    ] } })
    await h.preStep(1, 'Fix the workflow failure.')
    h.postExecute('bash', { command: 'node --test' }, 'not ok 1 - boom\n# fail 1', { value: { exitCode: 1 } })
    h.postExecute('bash', { command }, 'src/target.ts(1,1): error TS2322: incompatible type', { value: { exitCode: 1 } })
    const messages = await notice(h)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('Workflow a-rule context.')
    expect(messages[0]).toContain('<file path="src/target.ts"')
    expect(messages[0]).not.toContain('Pre-loaded implicated files')
    h.emitTurnEnd()
    await h.preStep(2, 'Fix a new issue.')
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    expect(await notice(h, 2)).toEqual([])
    expect(h.execute).not.toHaveBeenCalled()
  })

  it.each([false, true])('requires a user-level switch for workspace replay (%s)', async (allowWorkspaceReplay) => {
    const cwd = await makeTempWorkspace({ ...project, '.dsh-interstep.json': JSON.stringify({ workflows: [rule] }) })
    const h = createHarness({ cwd, config: { allowWorkspaceReplay } })
    await h.preStep(1, 'Fix the schema check.')
    h.postExecute('pwsh', { command }, 'failed', { value: { exitCode: 1 } })
    expect((await notice(h))[0]).toContain('Team contract')
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    expect((await notice(h)).length).toBe(allowWorkspaceReplay ? 1 : 0)
    expect(h.execute).toHaveBeenCalledTimes(allowWorkspaceReplay ? 1 : 0)
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    expect(await notice(h)).toEqual([])
    expect(h.execute).toHaveBeenCalledTimes(allowWorkspaceReplay ? 1 : 0)
  })

  it('rejects malformed rules and untrusted replay commands and observes parameter boundaries', async () => {
    const wrong = { ...rule, afterEdit: 'node evil.mjs' }
    expect(() => ConfigSchema({ workflows: [wrong] })).toThrow()
    expect(() => ConfigSchema({ workflows: [{ ...rule, trigger: { ...rule.trigger, prefix: 'echo ok; echo wrong' } }] })).toThrow()
    const cwd = await makeTempWorkspace({
      ...project, '.dsh-interstep.json': JSON.stringify({ workflows: [wrong] }),
    })
    const config = { workflows: [{ ...rule, trigger: { prefix: 'git status', exit: 'zero' as const } }] }
    const h = createHarness({ cwd, config })
    await h.preStep(1, 'Fix an issue.')
    h.postExecute('bash', { command: 'git status-extra' }, 'ok', { value: { exitCode: 0 } })
    expect(await notice(h)).toEqual([])
    h.postExecute('bash', { command: 'git status' }, 'ok', { value: { exitCode: 0 } })
    expect((await notice(h))[0]).toContain('Team contract')
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    expect(await notice(h)).toEqual([])
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('blocks a symlinked config or preload, path traversal and sensitive files', async () => {
    const outside = await makeTempWorkspace({
      'secret.md': 'OUTSIDE_BYTES\n', '.dsh-interstep.json': JSON.stringify({ workflows: [rule] }),
    })
    const unsafe = ['link/secret.md', '../' + outside.split(/[\\/]/).at(-1) + '/secret.md', '.env', 'docs/spec.md']
    const cwd = await makeTempWorkspace({ ...project, '.env': 'LOCAL_SECRET\n' })
    await symlink(outside, join(cwd, 'link'), 'junction')
    await symlink(outside, join(cwd, '.dsh-interstep.json'), 'junction')
    const h = createHarness({
      cwd, config: { workflows: [{
        ...rule, trigger: { prefix: 'git status', exit: 'zero' }, preload: { files: unsafe },
      }] },
    })
    await h.preStep(1, 'Check status.')
    h.postExecute('bash', { command: 'git status' }, 'ok', { value: { exitCode: 0 } })
    const [text] = await notice(h)
    expect(text).toContain('Team contract')
    expect(text).not.toMatch(/OUTSIDE_BYTES|LOCAL_SECRET/)
    expect(h.observedEvents).toHaveLength(0)
  })

  it('chains project rule `then` verification commands after trigger replay passes and validates schema', async () => {
    expect(() => ConfigSchema({ workflows: [{ ...rule, afterEdit: undefined, then: ['node scripts/check-schema.mjs'] }] })).toThrow()
    expect(() => ConfigSchema({ workflows: [{ ...rule, then: ['rm -rf /'] }] })).toThrow()
    const cwd = await makeTempWorkspace({
      ...project,
      'scripts/check-two.mjs': 'process.exitCode = 0\n',
    })
    const chainedRule: WorkflowRule = { ...rule, then: ['node scripts/check-two.mjs'] }
    const h = createHarness({ cwd, config: { workflows: [chainedRule] } })
    await h.preStep(1, 'Fix schema check.')
    h.postExecute('pwsh', { command }, 'failed', { value: { exitCode: 1, cwd } })
    expect((await notice(h))[0]).toContain('Team contract')

    h.execute
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
            content: [{ type: 'text', text: 'schema ok' }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
      .mockImplementationOnce(async ({ calls: [call] }) => ({
        results: [{
          callId: call!.id, result: {
            isError: false, value: { kind: 'foreground', cwd, exitCode: 0 },
            content: [{ type: 'text', text: 'check-two ok' }],
          },
        }],
        additionalContexts: [], concluded: false,
      }))
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    const [chainedNotice] = await notice(h)
    expect(h.execute).toHaveBeenCalledTimes(2)
    expect(chainedNotice).toContain('chain (2/2 PASS)')
    expect(chainedNotice).toContain('node scripts/check-two.mjs')
  })

  it('applies the shared time budget to declared follow-up gates', async () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    onTestFinished(() => vi.useRealTimers())
    const slow = 'node scripts/check-two.mjs'
    const cwd = await makeTempWorkspace({ ...project, 'scripts/check-two.mjs': 'process.exitCode = 0\n' })
    const h = createHarness({ cwd, config: { workflows: [{ ...rule, then: [slow] }] } })
    await h.preStep(1, 'Run the schema checks.')
    await h.postExecute('pwsh', { command: slow }, '', { value: { exitCode: 0 }, durationMs: 30_000 })
    await h.preStep(1)
    h.emitTurnEnd()

    await h.preStep(2, 'Fix the schema check.')
    h.postExecute('pwsh', { command }, 'failed', { value: { exitCode: 1 } })
    await h.preStep(2)
    h.execute.mockImplementationOnce(async ({ calls: [call] }) => ({
      results: [{ callId: call!.id, result: { isError: false, value: { kind: 'foreground', cwd, exitCode: 0 }, content: [] } }],
      additionalContexts: [], concluded: false,
    }))
    h.postExecute('edit', { file_path: 'src/target.ts' }, 'edited')
    const [text] = await notice(h, 2)
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(text).toContain('`node scripts/check-two.mjs`: deferred (measured 30.0s')
    expect(text).toContain('Run it in DSH after your edits are complete.')
  })
})
