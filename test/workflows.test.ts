import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigSchema, type WorkflowRule } from '../src/config.js'
import { parseUnifiedDiff } from '../src/graphs/unified-diff.js'
import { createHarness, makeNativeReadToolOutput, makeTempWorkspace, makeToolExchange } from './support/harness.js'

const mathSource = [
  "import { Bound } from './bound'",
  'export function sum(a: number, b: Bound) {',
  '  return a + b.value',
  '}',
  '',
  'export const unit = 1',
  '',
].join('\n')

function patch(path: string, before: string, after: string, line = 3, hint = 'export function sum') {
  return [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -${line} +${line} @@ ${hint}`,
    '-' + before, '+' + after, '',
  ].join('\n')
}

function postDiff(h: ReturnType<typeof createHarness>, output: string, command = 'git diff') {
  h.postExecute('bash', { command }, output, { value: { exitCode: 0 } })
}

async function notice(h: ReturnType<typeof createHarness>, turn = 1) {
  const decision = await h.preStep(turn)
  return decision.kind === 'enter' ? decision.messages.flatMap((m) => m.content)
    .flatMap((block) => block.type === 'text' ? [block.text] : []) : []
}

describe('diff-review', () => {
  const change = patch('src/math.ts', '  return a - b.value', '  return a + b.value')
  const fixture = {
    'src/math.ts': mathSource,
    'src/bound.ts': 'export interface Bound { value: number }\n',
    'src/caller.ts': "import { sum } from './math'\nexport const answer = sum(1, { value: 2 })\n",
    'src/collision.ts': 'const sum = () => 9\nsum()\n',
    'test/math.test.ts': "import { sum } from '../src/math'\nexpect(sum(1, { value: 2 })).toBe(3)\n",
  }

  it('parses quoted paths and complete hunks, ignoring binary and incomplete patches', () => {
    const diff = 'diff --git a/asset.bin b/asset.bin\nBinary files differ\n'
      + change.replace('--- a/src/math.ts', '--- "a/src/space name.ts"').replace('+++ b/src/math.ts', '+++ "b/src/space name.ts"')
      + '\n' + patch('truncated.ts', 'old', 'new').replace('+new', '')
    const parsed = parseUnifiedDiff(diff)
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files[0]).toMatchObject({ path: 'src/space name.ts', hunks: [{ line: 3, newLines: ['  return a + b.value'] }] })
  })

  it('includes direct callers, interfaces and tests, skipping sources already read', async () => {
    const cwd = await makeTempWorkspace(fixture)
    const path = join(cwd, 'src/math.ts')
    const initialMessages = makeToolExchange('read-math', 'read', { file_path: path }, makeNativeReadToolOutput(path, mathSource))
    const h = createHarness({ cwd, initialMessages })
    await h.preStep(1, 'Review the patch. Do not edit any files.')
    postDiff(h, change)
    const messages = await notice(h)
    expect(messages).toHaveLength(1)
    expect(messages[0]).not.toContain('path="src/math.ts"')
    expect(messages[0]).not.toContain('path="src/collision.ts"')
    for (const file of ['src/caller.ts', 'src/bound.ts', 'test/math.test.ts']) expect(messages[0]).toContain(`<reference_file path="${file}"`)
    expect(messages[0]).toContain("1: import { sum } from './math'")
    expect(messages[0]).toContain('1 other non-test file(s) also mention sum')
    expect(h.observedEvents).toHaveLength(0)
    expect(h.execute).not.toHaveBeenCalled()
    postDiff(h, change)
    expect(await notice(h)).toEqual([])
  })

  it('extracts TypeScript class method names and orders direct callers ahead of imported interfaces', async () => {
    const streamSrc = [
      "import { Codec } from './codec'",
      'export class StreamWriter {',
      '  async write(chunk: Codec) {',
      '    return chunk.size',
      '  }',
      '}',
      '',
    ].join('\n')
    const cwd = await makeTempWorkspace({
      'src/codec.ts': 'export interface Codec { size: number }\n',
      'src/stream.ts': streamSrc,
      'src/consumer.ts': "import { StreamWriter } from './stream'\nexport const send = (w: StreamWriter) => w.write({ size: 1 })\n",
    })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Review the stream writer change. Do not edit files.')
    postDiff(h, patch('src/stream.ts', '    return 0', '    return chunk.size', 4, 'export class StreamWriter {'))
    const [text] = await notice(h)
    expect(text).toContain('<reference_file path="src/consumer.ts"')
    expect(text).toContain('<reference_file path="src/codec.ts"')
    expect(text).toContain('all 1 non-test caller(s) of write are included, and no other non-test source files mention them')
    expect(text!.indexOf('src/consumer.ts')).toBeLessThan(text!.indexOf('src/codec.ts'))
  })

  it('does not use a patch from a different revision and syncs current editable files on modification turns', async () => {
    const cwd = await makeTempWorkspace(fixture)
    const h = createHarness({ cwd })
    await h.preStep(1, 'Review and fix the change in math.')
    postDiff(h, patch('src/math.ts', '  return a - b.value', '  return a * b.value'))
    expect(await notice(h)).toEqual([])
    postDiff(h, change)
    const [text] = await notice(h)
    expect(text).toContain('<file path="src/math.ts"')
    expect(h.observedEvents).toHaveLength(1)
    h.postExecute('edit', { file_path: 'src/math.ts' }, 'modified')
    expect(await notice(h)).toEqual([])
    expect(h.execute).not.toHaveBeenCalled()
  })

  it('deduplicates a large-file window only for the same full source revision', async () => {
    const large = mathSource + Array.from({ length: 1200 }, (_, i) => `const padding${i} = 'unchanged value'\n`).join('')
    const cwd = await makeTempWorkspace({ 'src/math.ts': large })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Review only.')
    postDiff(h, change)
    const [window] = await notice(h)
    expect(window).toContain('complete="false"')
    expect(window).toMatch(/3 \| {3}return a \+ b.value/)
    postDiff(h, change)
    expect(await notice(h)).toEqual([])
    await writeFile(join(cwd, 'src/math.ts'), large + 'export const lateEdit = 1\n')
    postDiff(h, change)
    expect((await notice(h))[0]).toContain('complete="false"')
  })

  it('does not rescan a large test file which already appears in the patch', async () => {
    const largeTest = fixture['test/math.test.ts'] + 'const sample = sum(2, { value: 4 })\n'
      + 'expect(sample).toBe(6)\n' + '// Extra cases in the test suite\n'.repeat(360)
    const cwd = await makeTempWorkspace({ ...fixture, 'test/math.test.ts': largeTest })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Please review this patch.')
    postDiff(h, change + patch('test/math.test.ts', 'expect(sample).toBe(5)', 'expect(sample).toBe(6)', 4))
    const [text] = await notice(h)
    expect(text).toContain('src/math.ts')
    expect(text).not.toContain('test/math.test.ts')
  })

  it('uses the changed method rather than the enclosing Git hunk declaration', async () => {
    const cwd = await makeTempWorkspace({
      'src/gate.py': 'class Gate:\n    def accepts(self):\n        return True\n\n    def health(self):\n        return "ok"\n',
      'src/consumer.py': 'from .gate import Gate\n\nGate().accepts()\n',
      'src/unrelated.py': 'from .gate import Gate\n\nGate()\n',
      'src/argument.py': 'from .gate import Gate\n\nGate(accepts=True)\n',
    })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Review the change in Gate.')
    postDiff(h, patch('src/gate.py', '        return False', '        return True', 3, 'class Gate:'))
    const [text] = await notice(h)
    expect(text).toContain('src/consumer.py')
    expect(text).not.toContain('src/unrelated.py')
    expect(text).not.toContain('src/argument.py')
  })

  it('limits a large diff to three changed files and skips the caller scan', async () => {
    const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`src/math${i}.ts`, mathSource]))
    const cwd = await makeTempWorkspace({ ...fixture, ...files, 'src/large-caller.ts': "import { sum } from './math0'\nsum(1, { value: 2 })\n" })
    const h = createHarness({ cwd })
    await h.preStep(1, 'Please review this patch.')
    postDiff(h, Object.keys(files).map((file) => patch(file, '  return 0', '  return a + b.value')).join(''))
    const [text] = await notice(h)
    expect(text).toContain('highest-priority changed files')
    expect(text?.match(/<reference_file /g)).toHaveLength(3)
    expect(text?.length).toBeLessThanOrEqual(12_000)
    expect(text).not.toContain('large-caller.ts')
    postDiff(h, 'src/math.ts | 2 +-\n', 'git diff --stat')
    expect(await notice(h)).toEqual([])
  })
})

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
    postDiff(h, patch('src/target.ts', 'export const target = 0', 'export const target = 1', 1))
    h.postExecute('bash', { command }, 'src/target.ts(1,1): error TS2322: incompatible type', { value: { exitCode: 1 } })
    const messages = await notice(h)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('Workflow a-rule context.')
    expect(messages[0]).toContain('<file path="src/target.ts"')
    expect(messages[0]).not.toContain('Diff review context')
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
})
