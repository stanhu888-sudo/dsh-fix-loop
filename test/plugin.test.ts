import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { LlmRuntime, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolsService, type ToolExecutionInput } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as dshFixLoop from '../src/index.js'

function mountMinimalSystemPrompt(ctx: Context): {
  readonly sections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean; text?: unknown }>
} {
  const sections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean; text?: unknown }> = []
  ctx.provide('systemPrompt' as never)
  ;(ctx as unknown as { set(k: string, v: unknown): void }).set('systemPrompt', {
    tools: () => () => {},
    section: (entry: { name: string; order: number; interpolate?: boolean; text?: unknown }) => {
      const rec = { name: entry.name, order: entry.order, interpolate: entry.interpolate, disposed: false, text: entry.text }
      sections.push(rec)
      return () => {
        rec.disposed = true
      }
    },
    context: () => () => {},
  })
  return { sections }
}

async function runTool(
  pipeline: ToolExecutionPipeline,
  name: string,
  args: unknown,
  callId = 'call-1',
  agent?: ToolExecutionInput['agent'],
  parent?: ToolExecutionInput['parent'],
) {
  const signal = new AbortController().signal
  const prepared = await pipeline.prepare({
    callId: callId as ToolCallId,
    name,
    arguments: args,
    signal,
    agent,
    parent,
  })
  if (prepared.kind !== 'dispatch') {
    return pipeline.complete(prepared.exec, prepared)
  }
  const dispatched = await pipeline.dispatch(prepared.exec)
  return pipeline.complete(prepared.exec, dispatched)
}

describe('dsh-fix-loop Cordis + DSH ToolsService integration', () => {
  let ctx: Context
  let workDir: string
  let promptSections: Array<{ name: string; order: number; interpolate?: boolean; disposed: boolean; text?: unknown }>

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-fix-loop-plugin-'))
    ctx = new Context()
    promptSections = mountMinimalSystemPrompt(ctx).sections
    ctx.plugin(ToolsService)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(workDir, { recursive: true, force: true })
  })

  it.each([
    { usePreset: false, longDiff: false },
    { usePreset: true, longDiff: false },
    { usePreset: false, longDiff: true },
  ])('repairs through offload_fix_loop, syncs fs/observed, registers only offload_fix_loop, and disposes cleanly (%j)', async ({ usePreset, longDiff }) => {
    const farContext = '// ' + 'unchanged context '.repeat(255)
    const prefix = longDiff ? `${farContext}\n// nearby context\n` : ''
    await writeFile(join(workDir, 'app.mjs'), prefix + 'export const answer = 41\n')
    if (usePreset) {
      await writeFile(join(workDir, '.dsh-fix-loop.json'), JSON.stringify({ presets: { check: ['node verify.mjs'] } }))
    }
    await writeFile(
      join(workDir, 'verify.mjs'),
      'import { answer } from "./app.mjs"\nif (answer !== 42) { console.error(" FAIL app.mjs > answer\\nAssertionError: expected " + answer + " to be 42\\n ❯ app.mjs:1:1"); process.exit(1) }\nconsole.log("Tests  1 passed (1)")\n',
    )

    // Mount mock DSH `llm` service verifying unified `deepseek-flash` + `low` + no `maxTokens`
    const capturedLlmOpts: Array<Record<string, unknown>> = []
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream(opts: Record<string, unknown>) {
        capturedLlmOpts.push(opts)
        const json = JSON.stringify({
          analysis: 'Set answer to 42.',
          edits: [{ file: 'app.mjs', old_string: 'answer = 41', new_string: 'answer = 42', reason: 'Fix expected answer' }],
        })
        yield { type: 'text-delta', index: 0, text: json }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)

    // Mount mock DSH `fs` service to verify post-edit `fs/observed` event emission
    const observed: Array<{ targetKey: string; version: string }> = []
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (p: string) => ({ targetKey: p, displayPath: p }),
      stat: async () => ({ type: 'file', version: 'cas-v2' }),
    })
    ;(ctx as unknown as { on(e: string, cb: (t: { targetKey: string }, obs: { kind: string; version?: string }) => void): void }).on(
      'fs/observed',
      (t, obs) => {
        if (obs.kind === 'present' && typeof obs.version === 'string') {
          observed.push({ targetKey: t.targetKey, version: obs.version })
        }
      },
    )

    const fiber = ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const res = await runTool(
      pipeline,
      'offload_fix_loop',
      {
        cwd: workDir,
        ...(usePreset ? { preset: 'check', mode: 'repair' } : { commands: ['node verify.mjs'] }),
        goal: 'Make verify.mjs pass',
      },
      'call-fix-1',
    )
    expect(ctx.tools.get('offload_fix_loop')).toBeDefined()
    expect(ctx.tools.get('offload_refactor_migrate')).toBeUndefined()
    expect(ctx.tools.get('offload_live_server_verify')).toBeUndefined()
    expect(ctx.tools.get('offload_repro_and_fix')).toBeUndefined()
    expect(ctx.tools.get('offload_inspect')).toBeUndefined()
    expect(ctx.tools.get('offload_session_changes')).toBeUndefined()

    expect(res.isError).toBe(false)
    const text = res.content[0]?.type === 'text' ? res.content[0].text : ''
    expect(text).toContain('[Offload Fix Loop] RESOLVED')
    expect(text).toContain(`Working directory: \`${workDir}\``)
    expect(text).toContain('checks passed after applying the changes')
    expect(text).toContain('DSH file observations: 1/1 synchronized.')
    expect(text).toContain('Fix expected answer')
    expect(text).toContain('Tests  1 passed (1)')
    expect(text).toContain('-export const answer = 41\n+export const answer = 42')
    if (longDiff) {
      expect(text).toContain('snapshot unified diff with reduced context')
      expect(text).toContain('// nearby context')
      expect(text).not.toContain(farContext)
      expect(res.meta).toMatchObject({ snapshotDiff: expect.stringContaining(farContext) })
    } else {
      expect(text).toContain('complete snapshot unified diff')
    }
    expect(res.additionalContexts?.[0]?.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('final verification for its listed commands'),
    })
    expect(await readFile(join(workDir, 'app.mjs'), 'utf8')).toBe(prefix + 'export const answer = 42\n')

    // Confirm unified DeepSeek-V4.1-Flash policy: model=deepseek-flash, reasoningEffort=low, NO maxTokens
    expect(capturedLlmOpts).toHaveLength(1)
    expect(capturedLlmOpts[0]?.['model']).toBe('deepseek-flash')
    expect(capturedLlmOpts[0]?.['reasoningEffort']).toBe('low')
    expect(capturedLlmOpts[0]?.['maxTokens']).toBeUndefined()
    expect(capturedLlmOpts[0]?.['max_tokens']).toBeUndefined()

    // Confirm DSH `fs/observed` emitted for modified file
    expect(observed).toHaveLength(1)
    expect(observed[0]?.version).toBe('cas-v2')

    // Confirm ONLY the two fix-loop static systemPrompt sections were registered and dispose cleanly
    expect(promptSections.map((s) => s.name).sort()).toEqual(['tool:offload_delegation', 'tool:offload_fix_loop'])
    expect(promptSections.every((s) => s.interpolate === false && !s.disposed)).toBe(true)

    await fiber.dispose()
    expect(ctx.tools.get('offload_fix_loop')).toBeUndefined()
    expect(promptSections.every((s) => s.disposed)).toBe(true)
  })

  it.each([true, false])('runs preset checks without an LLM route (all pass=%s)', async (passing) => {
    const original = 'export const answer = 41\n'
    await writeFile(join(workDir, 'app.mjs'), original)
    await writeFile(join(workDir, '.dsh-fix-loop.json'), JSON.stringify({
      presets: { check: ['node first.mjs', 'node second.mjs'] },
    }))
    await writeFile(join(workDir, 'first.mjs'), passing
      ? 'process.exit(0)\n'
      : 'console.log("Tests  1 failed (1)"); console.error("exports points to dist/index.js, which is not published."); process.exit(9)\n')
    await writeFile(join(workDir, 'second.mjs'), 'console.log("Tests  1 passed (1)")\n')

    ctx.plugin(dshFixLoop, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', {
      cwd: workDir, preset: 'check', maxIterations: 2, ...(passing ? { mode: 'verify' } : {}),
    })
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ resolved: passing, iterations: 0, llmCalls: 0, modifiedFiles: [] })
    const report = result.content[0]?.type === 'text' ? result.content[0].text : ''
    expect(report).toContain(passing ? '[Offload Fix Loop] VERIFIED' : '[Offload Fix Loop] VERIFICATION FAILED')
    expect(report).toContain(passing ? 'PASS `node first.mjs` (exit=0' : 'FAIL `node first.mjs` (exit=9')
    expect(report).toContain('PASS `node second.mjs` (exit=0')
    expect(report.indexOf('node first.mjs')).toBeLessThan(report.indexOf('node second.mjs'))
    expect(await readFile(join(workDir, 'app.mjs'), 'utf8')).toBe(original)
    if (passing) {
      expect(result.additionalContexts?.[0]?.content[0]).toMatchObject({
        type: 'text', text: expect.stringContaining('final verification for its listed commands'),
      })
    } else {
      expect(report).toContain('exports points to dist/index.js, which is not published.')
      expect(result.additionalContexts?.[0]).toBeUndefined()
    }
  })

  it.each([
    { args: { preset: 'missing' }, message: 'Unknown check preset' },
    { args: { preset: 'check', commands: ['node verify.mjs'] }, message: 'exactly one' },
  ])('rejects ambiguous or unknown presets ($message)', async ({ args, message }) => {
    await writeFile(join(workDir, '.dsh-fix-loop.json'), JSON.stringify({ presets: { check: ['node verify.mjs'] } }))
    ctx.plugin(dshFixLoop, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', { cwd: workDir, ...args })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : '').toContain(message)
  })

  it.each(['reuse', 'truncated', 'other cwd', 'other command', 'later success', 'verify'] as const)(
    'runs the full preset with correctly scoped shell evidence (%s)',
    async (scenario) => {
      const observedCwd = scenario === 'other cwd' ? join(workDir, 'nested') : workDir
      await mkdir(observedCwd, { recursive: true })
      for (const cwd of new Set([workDir, observedCwd])) {
        await writeFile(join(cwd, '.dsh-fix-loop.json'), JSON.stringify({
          presets: { check: ['node gate.mjs types', 'pnpm test', 'node gate.mjs build'] },
        }))
        await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'preset-fixture', scripts: { test: 'node gate.mjs test' } }))
        await writeFile(join(cwd, 'app.mjs'), 'export const answer = 41\n')
        await writeFile(join(cwd, 'gate.mjs'), `
          import { appendFileSync } from 'node:fs'
          import { answer } from './app.mjs'
          const check = process.argv[2]
          appendFileSync('runs.log', check + '\\n')
          if (check === 'test' && answer !== 42) {
            console.error(' FAIL app.mjs > answer\\nAssertionError: expected ' + answer + ' to be 42\\n ❯ app.mjs:1:1\\nTests  1 failed (1)')
            process.exitCode = 9
          }
        `)
      }

      ctx.tools.register(defineTool({
        name: 'pwsh',
        description: 'Fixture shell with the reported working directory and stream metadata',
        parameters: { command: { type: 'string', required: true }, workdir: { type: 'string' } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {
            cwd: { type: 'string', required: true },
            exitCode: { type: 'integer', required: true },
            stderr: { type: 'object', required: true, additionalProperties: false, properties: {
              text: { type: 'string', required: true }, truncated: { type: 'boolean', required: true },
            } },
          } },
          render: (_args, value) => [{ type: 'text', text: value.stderr.text }],
        },
        async execute() {
          const child = spawnSync(process.execPath, ['gate.mjs', 'test'], { cwd: observedCwd, encoding: 'utf8', windowsHide: true })
          if (child.status === null) throw child.error ?? new Error('Fixture shell did not complete')
          return { cwd: observedCwd, exitCode: child.status, stderr: { text: child.stderr, truncated: scenario === 'truncated' } }
        },
      }))

      const repair = vi.fn()
      ctx.provide('llm' as never)
      ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
        async *stream() {
          repair()
          yield { type: 'text-delta', index: 0, text: JSON.stringify({
            edits: [{ file: 'app.mjs', old_string: 'answer = 41', new_string: 'answer = 42', reason: 'Return the expected value' }],
          }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      } as unknown as LlmRuntime)
      ctx.plugin(dshFixLoop, {})
      const pipeline = new ToolExecutionPipeline(ctx)
      const command = scenario === 'other command' ? 'pnpm  test' : 'pnpm test'
      const prior = await runTool(pipeline, 'pwsh', { command, workdir: workDir }, 'initial-shell')
      expect(prior.isError).toBe(false)
      expect(prior.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Tests  1 failed (1)') })
      const notice = prior.additionalContexts?.[0]?.content[0]
      expect(notice).toMatchObject({ type: 'text', text: expect.stringContaining(
        scenario === 'other command' ? '"commands":["pnpm  test"]' : '"preset":"check"',
      ) })
      expect(notice).toMatchObject({ type: 'text', text: expect.stringContaining(`"cwd":${JSON.stringify(observedCwd)}`) })

      if (scenario === 'later success') {
        await writeFile(join(workDir, 'app.mjs'), 'export const answer = 42\n')
        const success = await runTool(pipeline, 'pwsh', { command, workdir: workDir }, 'second-shell')
        expect(success.value).toMatchObject({ exitCode: 0 })
      }
      const fix = await runTool(pipeline, 'offload_fix_loop', {
        cwd: workDir, preset: 'check', mode: scenario === 'verify' ? 'verify' : 'repair', targetFiles: ['app.mjs'], maxIterations: 1,
      }, 'preset-repair')
      const shouldRepair = scenario !== 'verify' && scenario !== 'later success'
      expect(fix.isError).toBe(false)
      expect(fix.value).toMatchObject({
        resolved: scenario !== 'verify', reusedCachedFailures: scenario === 'reuse' ? 1 : 0,
        llmCalls: shouldRepair ? 1 : 0, modifiedFiles: shouldRepair ? ['app.mjs'] : [],
      })
      expect(repair).toHaveBeenCalledTimes(shouldRepair ? 1 : 0)
      const report = fix.content[0]?.type === 'text' ? fix.content[0].text : ''
      if (scenario === 'reuse') expect(report).toContain('Initial diagnosis reused 1 failed shell check')
      if (shouldRepair) {
        for (const cmd of ['node gate.mjs types', 'pnpm test', 'node gate.mjs build']) {
          expect(report).toContain(`PASS \`${cmd}\` (exit=0`)
        }
      }
      const calls = (await readFile(join(workDir, 'runs.log'), 'utf8')).trim().split(/\r?\n/)
      expect(calls).toEqual([
        ...(scenario === 'other cwd' ? [] : ['test']),
        ...(scenario === 'later success' ? ['test'] : []),
        'types', ...(scenario === 'reuse' ? [] : ['test']), 'build',
        ...(shouldRepair ? ['types', 'test', 'build'] : []),
      ])
      if (scenario === 'other cwd') expect(await readFile(join(observedCwd, 'runs.log'), 'utf8')).toBe('test\n')
    },
  )

  it('verifies and repairs affected pnpm consumers in dependency order, reporting coverage gaps', async () => {
    await writeFile(join(workDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    await writeFile(join(workDir, 'package.json'), JSON.stringify({ name: 'workspace', private: true }))
    await writeFile(join(workDir, '.gitignore'), 'built.txt\nnode_modules/\n')
    const pkg = async (folder: string, scripts: Record<string, string>, dependency?: string) => {
      const path = join(workDir, 'packages', folder)
      await mkdir(join(path, 'src'), { recursive: true })
      await writeFile(join(path, 'package.json'), JSON.stringify({
        name: folder, version: '1.0.0', scripts, ...(dependency ? { dependencies: { [dependency]: 'workspace:*' } } : {}),
      }))
      await writeFile(join(path, 'src', 'index.ts'), 'export const value = "old"\n')
      return path
    }
    const shared = await pkg('z-shared', { build: 'node build.cjs', check: 'node -e "process.exit(0)"' })
    await writeFile(join(shared, 'build.cjs'), 'require("node:fs").writeFileSync("built.txt", require("node:fs").readFileSync("src/index.ts"))\n')
    const app = await pkg('a-app', { typecheck: 'node check.cjs' }, 'z-shared')
    await writeFile(join(app, 'check.cjs'), [
      'const { readFileSync } = require("node:fs")',
      'if (readFileSync("../z-shared/built.txt", "utf8").includes("new") && !readFileSync("src/index.ts", "utf8").includes("new")) {',
      '  console.log("src/index.ts(1,14): error TS2322: Incompatible shared type."); process.exitCode = 1',
      '}',
    ].join('\n'))
    await pkg('unrelated', { check: 'node -e "process.exit(23)"' })
    await pkg('dashboard', {}, 'a-app')
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: workDir, encoding: 'utf8', windowsHide: true })
      expect(result.status, result.stderr).toBe(0)
    }
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline')
    await writeFile(join(shared, 'src', 'index.ts'), 'export const value = "new"\n')

    ctx.provide('llm' as never)
    const model = vi.fn(async function* () {
      yield { type: 'text-delta', index: 0, text: JSON.stringify({
        analysis: 'Adapt the consumer to the changed contract.',
        edits: [
          { file: 'packages/a-app/src/index.ts', old_string: '"old"', new_string: '"new"', reason: 'Adapt consumer' },
          { file: 'packages/unrelated/src/index.ts', old_string: '"old"', new_string: '"new"', reason: 'Out of scope' },
        ],
      }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }], stream: model,
    } as unknown as LlmRuntime)
    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const verify = await runTool(pipeline, 'offload_fix_loop', { affected: true, cwd: app }, 'affected-verify')
    expect(verify.isError).toBe(false)
    const report = verify.content[0]?.type === 'text' ? verify.content[0].text : ''
    expect(report).toContain('Git paths used for selection: "packages/z-shared/src/index.ts"')
    expect(report).toContain('Affected packages: z-shared, a-app, dashboard')
    expect(report).toContain('Packages without checks: dashboard (`packages/dashboard/package.json`)')
    expect(report).toContain('no build, check, typecheck, test, or lint script declared')
    expect(report).toContain('PASS `pnpm -C "./packages/z-shared" run build`')
    expect(report).toContain('FAIL `pnpm -C "./packages/a-app" run typecheck`')
    expect(report.match(/TS2322/g)).toHaveLength(1)
    expect(report.match(/run typecheck/g)).toHaveLength(1)
    expect(report).not.toContain('unrelated')
    expect(model).not.toHaveBeenCalled()
    expect(verify.additionalContexts).toBeUndefined()

    git('add', 'packages/z-shared/src/index.ts')
    const repair = await runTool(pipeline, 'offload_fix_loop', {
      affected: true, mode: 'repair', cwd: workDir, maxIterations: 1,
    }, 'affected-repair')
    expect(repair.isError).toBe(false)
    expect(model, repair.content[0]?.type === 'text' ? repair.content[0].text : '').toHaveBeenCalledTimes(1)
    const repairReport = repair.content[0]?.type === 'text' ? repair.content[0].text : ''
    expect(repair.value).toMatchObject({ resolved: false })
    expect(repairReport.split('\n')[0]).toBe('[Offload Fix Loop] CHECKS COMPLETE — 3/3 defined checks passed. COVERAGE INCOMPLETE')
    expect(repairReport).toContain('Packages without checks: dashboard')
    expect(repairReport).toContain('PASS `pnpm -C "./packages/a-app" run typecheck`')
    expect(repair.additionalContexts).toBeUndefined()
    await expect(readFile(join(app, 'src', 'index.ts'), 'utf8')).resolves.toContain('"new"')
    await expect(readFile(join(workDir, 'packages', 'unrelated', 'src', 'index.ts'), 'utf8')).resolves.toContain('"old"')
  }, 30_000)

  it('runs structural changes through ToolsService and sends present and absent observations', async () => {
    const oldPath = join(workDir, 'legacy.mjs')
    const newPath = join(workDir, 'replacement.mjs')
    await writeFile(oldPath, 'export const answer = 42\n')
    await writeFile(join(workDir, 'check.mjs'), [
      'import assert from "node:assert/strict"',
      'import { existsSync } from "node:fs"',
      'assert.notEqual(existsSync("legacy.mjs"), existsSync("replacement.mjs"))',
    ].join('\n'))
    const operations = [{ op: 'rename', file: 'legacy.mjs', to: 'replacement.mjs' }]
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream() {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ analysis: 'Rename the module.', fileChanges: operations }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime)
    ctx.provide('fs' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('fs', {
      resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
      stat: async ({ targetKey }: { targetKey: string }) => stat(targetKey).then(
        () => ({ type: 'file', version: 'v1' }),
        (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error },
      ),
    })
    const observed = new Map<string, object>()
    ;(ctx as unknown as { on(event: string, observe: (target: { targetKey: string }, observation: object) => void): void })
      .on('fs/observed', (target, observation) => { observed.set(target.targetKey, observation) })
    ctx.plugin(dshFixLoop, {})
    const result = await runTool(new ToolExecutionPipeline(ctx), 'offload_fix_loop', {
      cwd: workDir, mode: 'change', commands: ['node check.mjs'], goal: 'Rename the module.', fileOperations: operations,
    })
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({ resolved: true, iterations: 1, modifiedFiles: ['replacement.mjs', 'legacy.mjs'] })
    expect(observed.get(oldPath)).toEqual({ kind: 'absent' })
    expect(observed.get(newPath)).toEqual({ kind: 'present', version: 'v1' })
    expect(await readFile(newPath, 'utf8')).toBe('export const answer = 42\n')
  })

  it('resolves unified DeepSeek-V4.1-Flash config for both DSH providers and HTTP endpoints', () => {
    const resolved = dshFixLoop.resolveOffloadConfig()
    expect(resolved.llm.model).toBe('deepseek-flash')
    expect(resolved.llm.reasoningEffort).toBe('low')
    expect(resolved.fixLoop.focusedLlmTimeoutMs).toBe(40_000)
    expect(
      dshFixLoop.resolveFixLoopConfig({ fixLoop: { focusedLlmTimeoutMs: 120_000 } }).fixLoop.focusedLlmTimeoutMs,
    ).toBe(120_000)

    const fakeLlm = {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      stream: vi.fn(),
    } as unknown as LlmRuntime
    expect(dshFixLoop.resolveOffloadLlmClient(resolved.llm, { llm: fakeLlm })?.label).toBe(
      'dsh:deepseek-official/deepseek-flash',
    )

    const httpCfg = dshFixLoop.resolveOffloadConfig({
      llm: { endpoint: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k' } },
    })
    expect(dshFixLoop.resolveOffloadLlmClient(httpCfg.llm)?.label).toBe('http:deepseek-flash')
  })

  it('attaches an official additionalContexts routing notice after a failing shell verification command without altering raw output', async () => {
    const rawFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  1 failed (1)\n[exit code: 1]'
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_a, v) => [{ type: 'text', text: v }],
        },
        async execute(args) {
          return args.command.includes('vitest') ? rawFailure : 'ok'
        },
      }),
    )

    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)

    // Non-verification command -> NO routing notice
    const okRes = await runTool(pipeline, 'pwsh', { command: 'git status' }, 'call-sh-1')
    expect(okRes.additionalContexts).toBeUndefined()

    // Failing verification command -> leaves raw output untouched & attaches official additionalContexts notice
    const failRes = await runTool(
      pipeline,
      'pwsh',
      { command: 'pnpm exec vitest run src/a.test.ts 2>&1 | Select-Object -Last 80' },
      'call-sh-2',
    )
    expect(failRes.content[0]?.type === 'text' ? failRes.content[0].text : '').toBe(rawFailure)
    expect(failRes.additionalContexts).toHaveLength(1)
    const noticeText = failRes.additionalContexts?.[0]?.content[0]
    expect(noticeText?.type === 'text' ? noticeText.text : '').toContain('offload_fix_loop')
    expect(noticeText?.type === 'text' ? noticeText.text : '').toContain('"pnpm exec vitest run src/a.test.ts"')
    expect(noticeText?.type === 'text' ? noticeText.text : '').not.toContain('offload_inspect')
  })

  it.each(['shell', 'offload', 'default'] as const)('checks session history opt-in and reruns (%s)', async (source) => {
    const file = join(workDir, 'app.py')
    await writeFile(file, 'answer = 42\n')
    const command = source === 'offload' ? 'node verify.mjs' : 'python -m pytest'
    await writeFile(join(workDir, 'verify.mjs'), [
      'import { readFileSync } from "node:fs"',
      'process.exitCode = Number(!readFileSync("app.py", "utf8").includes("answer = 42"))',
    ].join('\n'))
    ctx.tools.register(defineTool({
      name: 'pwsh',
      description: 'Fixture shell',
      parameters: { command: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          cwd: { type: 'string', required: true }, exitCode: { type: 'integer', required: true },
        } },
        render: () => [{ type: 'text', text: 'shell raw output' }],
      },
      async execute(args) {
        const exitCode = args.command === 'python -m pytest'
          ? Number(!(await readFile(file, 'utf8')).includes('answer = 42')) : 0
        return { cwd: workDir, exitCode }
      },
    }))
    ctx.tools.register(defineTool({
      name: 'edit',
      description: 'Fixture file edit',
      parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          path: { type: 'string', required: true }, before: { type: 'string', required: true }, after: { type: 'string', required: true },
        } },
        render: () => [{ type: 'text', text: 'file changed' }],
      },
      async execute(args) {
        const before = await readFile(args.file_path, 'utf8')
        await writeFile(args.file_path, args.content)
        return { path: args.file_path, before, after: args.content }
      },
    }))
    ctx.plugin(dshFixLoop, source === 'default' ? {} : { checkHistory: true })
    const pipeline = new ToolExecutionPipeline(ctx)
    const check = () => source === 'offload'
      ? runTool(pipeline, 'offload_fix_loop', { cwd: workDir, commands: [command], mode: 'verify' })
      : runTool(pipeline, 'pwsh', { command })
    const edit = (answer: number) => runTool(pipeline, 'edit', { file_path: file, content: `answer = ${answer}\n` })
    const notices = (result: Awaited<ReturnType<typeof runTool>>) => result.additionalContexts?.flatMap(message =>
      message.content.map(block => block.type === 'text' ? block.text : '')).join('\n') ?? ''

    await runTool(pipeline, 'pwsh', { command: 'echo "python -m pytest"' })
    expect(notices(await edit(41))).toBe('')
    expect(notices(await edit(42))).toBe('')
    const initial = await check()
    expect(initial.value).toMatchObject(source === 'offload' ? { resolved: true, llmCalls: 0 } : { exitCode: 0 })
    const opaque = await runTool(pipeline, 'pwsh', { command: 'node other-task.mjs' })
    if (source === 'default') {
      expect(notices(opaque)).toBe('')
      expect(notices(await edit(41))).toBe('')
      return
    }
    expect(notices(opaque)).toContain('Current applicability unknown')
    expect(opaque.content).toEqual([{ type: 'text', text: 'shell raw output' }])

    const changed = notices(await edit(41))
    expect(changed).toContain(JSON.stringify(command))
    expect(changed).toContain('app.py')
    expect(changed).toContain('This result predates those changes.')
    expect(notices(await edit(40))).toBe('')

    const rerun = await check()
    expect(rerun.value).toMatchObject(source === 'shell' ? { exitCode: 1 } : { resolved: false, llmCalls: 0 })
    expect(notices(await edit(42))).toContain('last failed (exit 1)')
  })

  it.each([false, true])('keeps check history opt-in, quiet on repeats, and model-free (checkHistory=%s)', async (checkHistory) => {
    const file = join(workDir, 'app.py')
    await writeFile(file, 'answer = 41\n')
    ctx.tools.register(defineTool({
      name: 'pwsh',
      description: 'Fixture shell',
      parameters: { command: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          cwd: { type: 'string', required: true }, exitCode: { type: 'integer', required: true },
        } },
        render: () => [{ type: 'text', text: 'FAIL src/app.test.ts > answer\nTests  1 failed (1)' }],
      },
      async execute() {
        return { cwd: workDir, exitCode: 1 }
      },
    }))
    ctx.tools.register(defineTool({
      name: 'edit',
      description: 'Fixture edit',
      parameters: { content: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          path: { type: 'string', required: true }, before: { type: 'string', required: true }, after: { type: 'string', required: true },
        } },
        render: () => [{ type: 'text', text: 'file changed' }],
      },
      async execute(args) {
        const before = await readFile(file, 'utf8')
        await writeFile(file, args.content)
        return { path: file, before, after: args.content }
      },
    }))
    ctx.provide('llm' as never)
    ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      async *stream() { throw new Error('check history must not call a model') },
    })
    ctx.plugin(dshFixLoop, { checkHistory })
    const pipeline = new ToolExecutionPipeline(ctx)
    const notices = (result: Awaited<ReturnType<typeof runTool>>) => result.additionalContexts?.flatMap(message =>
      message.content.map(block => block.type === 'text' ? block.text : '')).join('\n') ?? ''

    await runTool(pipeline, 'pwsh', { command: 'pnpm exec vitest run' }, 'check-1')
    const first = notices(await runTool(pipeline, 'edit', { content: 'answer = 42\n' }, 'edit-1'))
    const second = notices(await runTool(pipeline, 'edit', { content: 'answer = 43\n' }, 'edit-2'))
    const third = notices(await runTool(pipeline, 'edit', { content: 'answer = 44\n' }, 'edit-3'))

    if (!checkHistory) {
      expect([first, second, third]).toEqual(['', '', ''])
      return
    }
    expect(first).toContain('[dsh-fix-loop] Earlier project checks')
    expect(first).toContain('last failed (exit 1)')
    expect(first).toContain('This result predates those changes.')
    expect([second, third]).toEqual(['', ''])
  })

  it('offers repair on the first eligible failure and again after the same check passes', async () => {
    const singleFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  1 failed (1)\n[exit code: 1]'
    const multiFailure = ' FAIL  src/a.test.ts > math\nAssertionError: expected 1 to be 2\nTests  2 failed (2)\n[exit code: 1]'
    let output = singleFailure
    ctx.tools.register(
      defineTool({
        name: 'read',
        description: 'mock read',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() {
          return 'export const x = 1'
        },
      }),
    )
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() {
          return output
        },
      }),
    )

    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const runCheck = (id: string) => runTool(pipeline, 'pwsh', { command: 'pnpm exec vitest run src/a.test.ts' }, id)

    await runTool(pipeline, 'read', { file_path: 'src/a.ts' }, 'call-read-1')
    expect((await runCheck('single')).additionalContexts).toBeUndefined()

    output = multiFailure
    const first = await runCheck('multi')
    expect(first.additionalContexts?.[0]?.content[0]).toMatchObject({
      type: 'text', text: expect.stringContaining('call `offload_fix_loop` next'),
    })
    expect((await runCheck('repeat')).additionalContexts).toBeUndefined()

    output = 'EXIT_CODE=0\n[stdout]\nTests  2 passed (2)'
    expect((await runCheck('passed')).additionalContexts).toBeUndefined()

    output = multiFailure
    expect((await runCheck('failed-again')).additionalContexts).toHaveLength(1)
  })

  it('ships the delegation rule in the static prompt by default, and drops it when disabled', async () => {
    const readRule = (sections: typeof promptSections) => {
      const section = sections.find((entry) => entry.name === 'tool:offload_delegation')
      expect(section).toBeDefined()
      const text = section!.text as (context: { scope?: unknown }) => string
      return text({ scope: undefined })
    }

    await ctx.plugin(dshFixLoop, {}).await()
    const activeRule = readRule(promptSections)
    expect(activeRule).toContain('first tool call')
    expect(activeRule).toContain('exact failing command')
    expect(activeRule).toContain('verification-only')
    expect(activeRule).not.toContain('offload_inspect')

    const disabled = new Context()
    const disabledSections = mountMinimalSystemPrompt(disabled).sections
    disabled.plugin(ToolsService)
    await disabled.plugin(dshFixLoop, { delegateOnFailingCheck: false }).await()
    expect(readRule(disabledSections)).toBe('')
    await disabled.fiber.dispose()
  })

  it.each(['armed', 'verify-only', 'injected', 'superseded', 'edited', 'passed', 'denied'] as const)(
    'runs automatic repairs between tool batches only for current authorized failures (%s)',
    async (scenario) => {
      const command = 'node verify.mjs'
      const failure = ' FAIL app.mjs > answer\nAssertionError: expected 41 to be 42\n ❯ app.mjs:1:1\nTests  1 failed (1)'
      const file = join(workDir, 'app.mjs')
      await writeFile(file, 'export const answer = 41\n')
      await writeFile(join(workDir, 'verify.mjs'), 'import { answer } from "./app.mjs"\nprocess.exitCode = Number(answer !== 42)\n')
      ctx.provide('workingDirectory')
      ;(ctx as unknown as { set(k: string, v: unknown): void }).set('workingDirectory', { get: () => workDir })
      let exitCode = 1
      ctx.tools.register(defineTool({
        name: 'pwsh', description: 'Fixture shell', parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { exitCode: { type: 'integer', required: true } } },
          render: (_args, value) => [{ type: 'text', text: value.exitCode ? failure : 'Tests  1 passed (1)' }],
        },
        async execute() { return { exitCode } },
      }))
      ctx.tools.register(defineTool({
        name: 'edit', description: 'Fixture edit', parameters: {}, output: { schema: { type: 'string' } },
        async execute() { await writeFile(file, 'export const answer = 43\n'); return 'changed' },
      }))
      const calls = vi.fn()
      ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.name === 'offload_fix_loop') {
          calls(exec.arguments)
          if (scenario === 'denied') return { kind: 'deny', reason: 'Repair policy denied the call' }
        }
        return next()
      })
      ctx.provide('llm' as never)
      ;(ctx as unknown as { set(k: string, v: unknown): void }).set('llm', {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
        async *stream() {
          yield { type: 'text-delta', index: 0, text: JSON.stringify({
            analysis: 'Return the expected answer.',
            edits: [{ file: 'app.mjs', old_string: 'answer = 41', new_string: 'answer = 42' }],
          }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })
      await ctx.plugin(dshFixLoop, {}).await()
      const agent = { session: { id: 'automatic-repair', requestHeader: () => undefined }, options: {} } as NonNullable<ToolExecutionInput['agent']>
      const pipeline = new ToolExecutionPipeline(ctx)
      const signal = new AbortController().signal
      const prepareStep = (messages: UserMessage[], step: number) => ctx.waterfall('agent/pre-step', {
        agent, messages, turn: 1, step, signal, modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' },
      }, async () => ({ kind: 'enter', messages } as const))
      const goal = 'Fix the implementation if the project check fails.'
      const userMessage = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const authorized = `[offload-repair]\n${goal}`
      const verifyOnly = userMessage('Run the check and report any failures.')
      const request = scenario === 'injected' ? createUserMessage({
        source: { kind: 'dsh-fix-loop-router', form: 'notice', summary: 'Injected context' },
        content: [{ type: 'text', text: authorized }],
      }) : scenario === 'verify-only' ? verifyOnly : userMessage(authorized)
      await prepareStep([request], 1)
      const initial = await runTool(pipeline, 'pwsh', { command }, 'check', agent)
      expect(initial.content).toEqual([{ type: 'text', text: failure }])
      expect(calls).not.toHaveBeenCalled()
      if (scenario === 'edited') await runTool(pipeline, 'edit', {}, 'edit', agent)
      if (scenario === 'passed') {
        exitCode = 0
        await runTool(pipeline, 'pwsh', { command }, 'passed', agent)
      }
      const notices = [...(initial.additionalContexts ?? []), ...(scenario === 'superseded' ? [verifyOnly] : [])]
      const prepared = await prepareStep(notices, 2)
      const text = JSON.stringify(prepared)
      if (scenario === 'armed' || scenario === 'denied') {
        expect(calls).toHaveBeenCalledExactlyOnceWith({ commands: [command], cwd: workDir, mode: 'repair', goal, allowEditTests: false })
        expect(text).toContain(scenario === 'armed' ? 'Initial diagnosis reused 1 failed shell check' : 'Repair policy denied the call')
        expect(text).not.toContain('call `offload_fix_loop` next')
        const repeat = await runTool(pipeline, 'pwsh', { command }, 'repeat', agent)
        await prepareStep(repeat.additionalContexts ?? [], 3)
        expect(calls).toHaveBeenCalledTimes(1)
      } else {
        expect(calls).not.toHaveBeenCalled()
      }
      expect(await readFile(file, 'utf8')).toBe(`export const answer = ${scenario === 'armed' ? 42 : scenario === 'edited' ? 43 : 41}\n`)
    },
  )

  it('routes a failing project gate that reports its status as EXIT_CODE', async () => {
    const gateFailure = 'EXIT_CODE=1\r\n[stderr]\nstage 00 expected 5 got 6\n'
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() {
          return gateFailure
        },
      }),
    )

    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const result = await runTool(pipeline, 'pwsh', { command: 'node check.js' }, 'call-gate-1')
    expect(result.additionalContexts).toHaveLength(1)
    const notice = result.additionalContexts?.[0]?.content[0]?.type === 'text'
      ? result.additionalContexts[0].content[0].text
      : ''
    expect(notice).toContain('`node check.js`')
    expect(notice).toContain('offload_fix_loop')
  })

  it.each([
    ['[exit: 1]', 'node check.js; Write-Output "[exit: $LASTEXITCODE]"'],
    ['EXIT: 1', 'node check.js; Write-Host "EXIT: $LASTEXITCODE"'],
    ['ExitCode=1', 'node check.js; Write-Output "ExitCode=$LASTEXITCODE"'],
    ['[check exit: 1]', 'node check.js; Write-Output "[check exit: $LASTEXITCODE]"'],
  ])('routes a compound PowerShell wrapper that exits 0 after printing %s', async (tag, command) => {
    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { exitCode: { type: 'integer', required: true } } },
          render: () => [{ type: 'text', text: `${tag}\r\n[stderr]\nstage 00 (gates/gate_00.js) expected 12 got 13\n` }],
        },
        async execute() {
          return { exitCode: 0 }
        },
      }),
    )

    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)
    const result = await runTool(
      pipeline,
      'pwsh',
      { command },
      `call-gate-wrapper-${tag}`,
    )
    expect(result.additionalContexts).toHaveLength(1)
    const notice = result.additionalContexts?.[0]?.content[0]?.type === 'text'
      ? result.additionalContexts[0].content[0].text
      : ''
    expect(notice).toContain('`node check.js`')
    expect(notice).toContain('offload_fix_loop')
  })

  it('routes `node --test` failures to offload_fix_loop and stays quiet on a green run', async () => {
    const tapFailure = [
      'not ok 2 - total sums prices',
      '  ---',
      '  error: Expected values to be strictly equal:',
      '  ---',
      '# tests 3',
      '# pass 2',
      '# fail 1',
      '[exit code: 1]',
    ].join('\n')
    const specFailure = [
      '✖ total sums prices (1.2ms)',
      'ℹ tests 3',
      'ℹ pass 2',
      'ℹ fail 1',
      '[exit code: 1]',
    ].join('\n')
    const green = ['# tests 3', '# pass 3', '# fail 0', '[exit code: 0]'].join('\n')

    ctx.tools.register(
      defineTool({
        name: 'pwsh',
        description: 'mock shell',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (args.command.includes('--spec')) return specFailure
          if (args.command.includes('--green')) return green
          return tapFailure
        },
      }),
    )

    ctx.plugin(dshFixLoop, {})
    const pipeline = new ToolExecutionPipeline(ctx)

    const tap = await runTool(pipeline, 'pwsh', { command: 'node --test' }, 'call-node-1')
    expect(tap.additionalContexts).toHaveLength(1)
    const tapNotice = tap.additionalContexts?.[0]?.content[0]?.type === 'text'
      ? tap.additionalContexts[0].content[0].text
      : ''
    expect(tapNotice).toContain('`node --test`')
    expect(tapNotice).toContain('~1 failure')
    expect(tapNotice).toContain('offload_fix_loop')

    const spec = await runTool(pipeline, 'pwsh', { command: 'node --test --spec' }, 'call-node-2')
    expect(spec.additionalContexts).toHaveLength(1)
    const specNotice = spec.additionalContexts?.[0]?.content[0]?.type === 'text'
      ? spec.additionalContexts[0].content[0].text
      : ''
    expect(specNotice).toContain('~1 failure')

    const clean = await runTool(pipeline, 'pwsh', { command: 'node --test --green' }, 'call-node-3')
    expect(clean.additionalContexts).toBeUndefined()
  })

  it('inherits read-only parent session prefix (system + tools + messages) for Prefix KV Cache sharing and rescues direct edit tool calls', async () => {
    const capturedOpts: Array<Record<string, unknown>> = []
    const fakeLlm = {
      listProviders: () => [{ id: 'local-gw', name: 'Local GW' }],
      async *stream(opts: Record<string, unknown>) {
        capturedOpts.push(opts)
        if (opts['system'] === 'Discovery planner') {
          yield { type: 'text-delta', index: 0, text: '{"targetFiles":["src/a.ts"]}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'usage', usage: { inputTokens: 120, cacheReadTokens: 8000, outputTokens: 90, reasoningTokens: 40 } }
        yield { type: 'text-delta', index: 0, text: '- `src/a.ts`: The comparison excluded zero. Accept zero.' }
        yield {
          type: 'tool-call-delta',
          index: 1,
          id: 'tc-rescue-1',
          name: 'edit',
          argumentsDelta: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' }),
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as unknown as LlmRuntime

    const parentSys = createSystemMessage('Exact parent system prompt')
    const parentUser = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix bug in src/a.ts' }] })
    const parentAssist = createAssistantMessage({
      source: { provider: 'local-gw', model: 'deepseek-v4.1-flash' },
      content: [{ type: 'tool-call', id: 'call-parent-1' as ToolCallId, name: 'offload_fix_loop', arguments: '{}' }],
    })
    const parentTools = [{ name: 'edit', description: 'edit file', inputSchema: { type: 'object' } }]

    const prefix = dshFixLoop.captureParentPrefix({
      callId: 'call-parent-1' as ToolCallId,
      rootCallId: 'call-parent-1' as ToolCallId,
      name: 'offload_fix_loop',
      arguments: {},
      token: Symbol('tok') as never,
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
      agent: {
        options: { provider: 'local-gw' },
        session: {
          id: 'sess-1',
          requestHeader: () => ({ config: { provider: 'local-gw', model: 'deepseek-v4.1-flash' }, tools: parentTools }),
          deriveMessages: () => [parentSys, parentUser, parentAssist],
        },
      } as never,
    })

    expect(prefix).toBeDefined()
    expect(prefix?.prefixMessages).toHaveLength(4)
    expect(prefix?.prefixMessages[3]?.role).toBe('tool')

    const client = dshFixLoop.createDshLlmClient(fakeLlm, {
      provider: 'local-gw',
      model: 'deepseek-v4.1-flash',
      parentPrefix: prefix,
    })
    const plan = await client.complete({ system: 'Discovery planner', prompt: 'Pick files.', responseMode: 'json' })
    expect(plan.text).toBe('{"targetFiles":["src/a.ts"]}')
    expect(capturedOpts[0]?.['system']).toBe('Discovery planner')
    expect(capturedOpts[0]?.['tools']).toBeUndefined()
    expect(capturedOpts[0]?.['messages']).toHaveLength(1)
    capturedOpts.length = 0
    const res = await client.complete({ system: 'Patch system', prompt: 'Patch prompt' })

    expect(capturedOpts).toHaveLength(1)
    expect(capturedOpts[0]?.['system']).toBeUndefined()
    expect(capturedOpts[0]?.['tools']).toEqual(parentTools)
    expect((capturedOpts[0]?.['messages'] as unknown[]).length).toBe(5)
    expect(res.usage?.cacheReadTokens).toBe(8000)

    const parsed = JSON.parse(res.text) as { edits: Array<{ file: string; old_string: string; new_string: string }> }
    expect(parsed.edits).toHaveLength(1)
    expect(parsed.edits[0]).toMatchObject({
      file: 'src/a.ts',
      old_string: 'x > 0',
      new_string: 'x >= 0',
      reason: 'The comparison excluded zero. Accept zero.',
    })
  })

  it('recovers from reflexive non-edit tool calls (e.g. read) via KV-cache-preserving continuation instead of cold-start fallback', async () => {
    const capturedOpts: Array<Record<string, unknown>> = []
    let turn = 0
    const fakeLlm = {
      listProviders: () => [{ id: 'local-gw', name: 'Local GW' }],
      async *stream(opts: Record<string, unknown>) {
        capturedOpts.push(opts)
        turn += 1
        if (turn === 1) {
          yield { type: 'usage', usage: { inputTokens: 4000, cacheReadTokens: 8000, outputTokens: 80, reasoningTokens: 40 } }
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: 'tc-read-1',
            name: 'read',
            argumentsDelta: JSON.stringify({ file_path: 'src/a.ts' }),
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'usage', usage: { inputTokens: 80, cacheReadTokens: 12000, outputTokens: 110, reasoningTokens: 30 } }
        yield { type: 'text-delta', text: '- `src/a.ts`: Fix boundary check.' }
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: 'tc-edit-2',
          name: 'edit',
          argumentsDelta: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' }),
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as unknown as LlmRuntime

    const parentSys = createSystemMessage('Exact parent system prompt')
    const parentUser = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix bug in src/a.ts' }] })
    const parentTools = [
      { name: 'read', description: 'read file', inputSchema: { type: 'object' } },
      { name: 'edit', description: 'edit file', inputSchema: { type: 'object' } },
    ]
    const client = dshFixLoop.createDshLlmClient(fakeLlm, {
      provider: 'local-gw',
      model: 'deepseek-v4.1-flash',
      parentPrefix: {
        provider: 'local-gw',
        parentModel: 'deepseek-v4.1-flash',
        tools: parentTools as never,
        prefixMessages: [parentSys, parentUser],
      },
    })

    const res = await client.complete({ system: 'Patch system', prompt: 'Patch prompt' })

    expect(capturedOpts).toHaveLength(2)
    expect(capturedOpts[1]?.['system']).toBeUndefined()
    expect(capturedOpts[1]?.['tools']).toEqual(parentTools)
    expect((capturedOpts[1]?.['messages'] as unknown[]).length).toBe(5)
    expect(res.usage).toEqual({
      inputTokens: 4080,
      cacheReadTokens: 20000,
      outputTokens: 190,
      reasoningTokens: 70,
    })
    const parsed = JSON.parse(res.text) as { edits: Array<{ file: string; old_string: string; new_string: string }> }
    expect(parsed.edits).toHaveLength(1)
    expect(parsed.edits[0]).toMatchObject({ file: 'src/a.ts', old_string: 'x > 0', new_string: 'x >= 0' })
  })

  it('retries without reasoningEffort when the route rejects it, and stops sending it afterwards', async () => {
    const capturedOpts: Array<Record<string, unknown>> = []
    const fakeLlm = {
      listProviders: () => [{ id: 'local', name: 'Local' }],
      async *stream(opts: Record<string, unknown>) {
        capturedOpts.push(opts)
        if (opts['reasoningEffort'] !== undefined) {
          throw new Error(
            'dsh llm error (UNSUPPORTED_REASONING_EFFORT): provider "local" model "deepseek-v4.1-flash" does not support reasoning effort "low"',
          )
        }
        yield { type: 'usage', usage: { inputTokens: 40, cacheReadTokens: 8000, outputTokens: 12, reasoningTokens: 0 } }
        yield { type: 'text-delta', text: '{"analysis":"ok","edits":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    } as unknown as LlmRuntime

    const client = dshFixLoop.createDshLlmClient(fakeLlm, { provider: 'local', model: 'deepseek-v4.1-flash' })

    const first = await client.complete({ system: 'Patch system', prompt: 'Patch prompt' })
    expect(first.text).toContain('edits')
    expect(capturedOpts[0]?.['reasoningEffort']).toBe('low')
    expect(capturedOpts[1]?.['reasoningEffort']).toBeUndefined()

    await client.complete({ system: 'Patch system', prompt: 'Next attempt' })
    expect(capturedOpts).toHaveLength(3)
    expect(capturedOpts[2]?.['reasoningEffort']).toBeUndefined()
  })
})

describe('offload_fix_loop command-source contracts & Direct Edit Mode needFiles rescue', () => {
  let ctx: Context
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-fix-args-'))
    ctx = new Context()
    mountMinimalSystemPrompt(ctx)
    ctx.plugin(ToolsService)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(workDir, { recursive: true, force: true })
  })

  async function mount(): Promise<ToolExecutionPipeline> {
    await ctx.plugin(dshFixLoop, {}).await()
    return new ToolExecutionPipeline(ctx)
  }

  function errorText(result: { content: readonly unknown[] }): string {
    const block = result.content[0] as { type?: string; text?: string } | undefined
    return block?.type === 'text' ? block.text ?? '' : ''
  }

  it.each([
    ['preset', { preset: 'check' }],
    ['commands', { commands: ['node --test'] }],
  ] as const)('refuses affected: true together with %s', async (_label, extra) => {
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', {
      cwd: workDir, affected: true, goal: 'Verify the workspace.', ...extra,
    }, 'affected-mix')
    expect(result.isError).toBe(true)
    expect(errorText(result)).toContain('Supply exactly one of `commands`, `preset`, or `affected: true`.')
  })

  it('refuses a blank preset name instead of falling back to the other sources', async () => {
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', { cwd: workDir, preset: '   ' }, 'blank-preset')
    expect(result.isError).toBe(true)
    expect(errorText(result)).toContain('`preset` must be a non-empty name.')
  })

  it('refuses an empty command list', async () => {
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', { cwd: workDir, commands: ['  '] }, 'empty-commands')
    expect(result.isError).toBe(true)
    expect(errorText(result)).toContain('`commands` must include at least one non-empty verification command')
  })

  it('trims a padded preset name before the literal lookup', async () => {
    await writeFile(join(workDir, '.dsh-fix-loop.json'), JSON.stringify({ presets: { check: ['node ok.mjs'] } }))
    await writeFile(join(workDir, 'ok.mjs'), 'console.log("Tests  1 passed (1)")\n')
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', {
      cwd: workDir, preset: '  check  ', maxIterations: 0,
    }, 'padded-preset')
    expect(result.isError, errorText(result)).toBe(false)
    expect(result.value).toMatchObject({ resolved: true, llmCalls: 0 })
  })

  it('refuses affected: true outside a Git worktree instead of degrading to a plain check', async () => {
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', {
      cwd: workDir, affected: true, goal: 'Verify the workspace.',
    }, 'affected-no-git')
    expect(result.isError).toBe(true)
    expect(errorText(result)).toContain('Affected checks require a Git worktree.')
  })

  it('refuses affected: true when the Git worktree has no pnpm workspace', async () => {
    const init = spawnSync('git', ['init', '-q'], { cwd: workDir, encoding: 'utf8', windowsHide: true })
    expect(init.status, init.stderr).toBe(0)
    const pipeline = await mount()
    const result = await runTool(pipeline, 'offload_fix_loop', {
      cwd: workDir, affected: true, goal: 'Verify the workspace.',
    }, 'affected-no-workspace')
    expect(result.isError).toBe(true)
    expect(errorText(result)).toContain('No pnpm-workspace.yaml was found')
  })

  it('rescues native read tool calls for unloaded files into needFiles in Direct Edit Mode', async () => {
    const stream = vi.fn<LlmRuntime['stream']>().mockImplementationOnce(async function* () {
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'tc-1',
        name: 'read',
        argumentsDelta: JSON.stringify({ file_path: 'src/index.js' }),
      } as never
      yield {
        type: 'tool-call-delta',
        index: 1,
        id: 'tc-2',
        name: 'read',
        argumentsDelta: JSON.stringify({ file_path: 'src/utils.js' }),
      } as never
      yield {
        type: 'tool-call-delta',
        index: 2,
        id: 'tc-3',
        name: 'read',
        argumentsDelta: JSON.stringify({ file_path: 'src/plugin/utc/index.js' }),
      } as never
      yield { type: 'finish', reason: { kind: 'tool-calls' } } as never
    })

    const client = dshFixLoop.createDshLlmClient(
      { stream } as unknown as LlmRuntime,
      {
        provider: 'mock-provider',
        purpose: 'offload-fix-loop',
        parentPrefix: {
          prefixMessages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Update README and fix tests.' }] })],
          tools: [{ name: 'edit', description: 'edit', parameters: {} } as never],
        },
      },
    )

    const response = await client.complete({
      system: 'sys',
      prompt: '<file path="src/index.js" totalLines="10" complete="true" reason="caller target file">\nexport {}\n</file>',
    })

    expect(stream).toHaveBeenCalledTimes(1)
    expect(JSON.parse(response.text)).toMatchObject({
      edits: [],
      needFiles: ['src/utils.js', 'src/plugin/utc/index.js'],
    })
  })
})
