import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkPresetCommands, loadCheckPreset, parseCheckPresets } from '../src/tools/check-presets.js'

/**
 * `.dsh-fix-loop.json` (with `.dsh-offload.json` fallback) is user-edited JSON, so every failure
 * mode must end in a readable `ToolArgsError` instead of a crash, and reading presets must never
 * touch the workspace.
 */
describe('project preset robustness', () => {
  let cwd: string
  const signal = new AbortController().signal

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dsh-presets-'))
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  async function writeConfig(content: string, filename = '.dsh-fix-loop.json'): Promise<string> {
    const path = join(cwd, filename)
    await writeFile(path, content)
    return path
  }

  it('prefers .dsh-fix-loop.json over .dsh-offload.json and falls back when .dsh-fix-loop.json is absent', async () => {
    await writeConfig('{"presets": {"check": ["node legacy.mjs"]}}', '.dsh-offload.json')
    await expect(loadCheckPreset(cwd, 'check', signal)).resolves.toEqual(['node legacy.mjs'])

    await writeConfig('{"presets": {"check": ["node primary.mjs"]}}', '.dsh-fix-loop.json')
    await expect(loadCheckPreset(cwd, 'check', signal)).resolves.toEqual(['node primary.mjs'])
  })

  it('does not silently fall back to .dsh-offload.json when .dsh-fix-loop.json is malformed', async () => {
    await writeConfig('{"presets": {"check": ["node legacy.mjs"]}}', '.dsh-offload.json')
    await writeConfig('{invalid', '.dsh-fix-loop.json')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/Invalid JSON in .*\.dsh-fix-loop\.json/)
  })

  it('rejects malformed JSON with a readable error naming the file', async () => {
    const path = await writeConfig('{"presets": {"check": ["pnpm test"]}')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(ToolArgsError)
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/Invalid JSON in .*\.dsh-fix-loop\.json/)
    expect(() => parseCheckPresets('{', path)).toThrow(/Invalid JSON in/)
  })

  it('rejects a presets value that is not an object', async () => {
    const path = await writeConfig('{"presets": ["pnpm test"]}')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/Expected a presets object/)
    expect(() => parseCheckPresets('{"presets": ["pnpm test"]}', path)).toThrow(/Expected a presets object/)
    expect(() => parseCheckPresets('{"presets": "check"}', path)).toThrow(/Expected a presets object/)
    expect(() => parseCheckPresets('[]', path)).toThrow(/Expected a presets object/)
  })

  it('tolerates a UTF-8 BOM and an empty presets object', () => {
    expect(parseCheckPresets('\uFEFF{"presets": {}}', 'x')).toEqual({})
    expect(parseCheckPresets('\uFEFF{"presets": {"check": ["pnpm test"]}}', 'x')).toEqual({ check: ['pnpm test'] })
  })

  it('rejects an empty or blank preset array without running anything', async () => {
    await writeConfig('{"presets": {"check": []}}')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/must contain a non-empty array of command strings/)
    await writeConfig('{"presets": {"check": ["   "]}}')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/must contain a non-empty array of command strings/)
    await writeConfig('{"presets": {"check": [42]}}')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/must contain a non-empty array of command strings/)
    expect(checkPresetCommands([])).toBeUndefined()
    expect(checkPresetCommands(['', '  '])).toBeUndefined()
    expect(checkPresetCommands('pnpm test')).toBeUndefined()
  })

  it('names the unknown preset instead of falling back to something else', async () => {
    await writeConfig('{"presets": {"check": ["pnpm test"]}}')
    await expect(loadCheckPreset(cwd, 'build', signal)).rejects.toThrow(/Unknown check preset "build"/)
  })

  it('matches preset names literally: case-sensitive, no trimming at the loader', async () => {
    await writeConfig('{"presets": {"Check": ["pnpm test"], "build": ["pnpm run build"]}}')
    await expect(loadCheckPreset(cwd, 'Check', signal)).resolves.toEqual(['pnpm test'])
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(/Unknown check preset "check"/)
    await expect(loadCheckPreset(cwd, 'CHECK', signal)).rejects.toThrow(/Unknown check preset "CHECK"/)
    await expect(loadCheckPreset(cwd, ' Check ', signal)).rejects.toThrow(/Unknown check preset " Check "/)
  })

  it('reports missing config files with the error code', async () => {
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(
      /Cannot read project presets from .*\.dsh-fix-loop\.json or .*\.dsh-offload\.json \(ENOENT\)/,
    )
  })

  it('treats a self-referencing preset as a literal command list (no expansion, no recursion)', async () => {
    await writeConfig(JSON.stringify({ presets: { check: ['@check'], build: ['build'] } }))
    await expect(loadCheckPreset(cwd, 'check', signal)).resolves.toEqual(['@check'])
    await expect(loadCheckPreset(cwd, 'build', signal)).resolves.toEqual(['build'])
  })

  it('trims command strings and keeps their order', async () => {
    await writeConfig(JSON.stringify({ presets: { check: ['  pnpm run typecheck  ', 'pnpm test'] } }))
    await expect(loadCheckPreset(cwd, 'check', signal)).resolves.toEqual(['pnpm run typecheck', 'pnpm test'])
  })

  it('never writes to the workspace while reading presets', async () => {
    const content = JSON.stringify({ presets: { check: ['pnpm test'] } })
    await writeConfig(content)
    const before = await readdir(cwd)
    const statBefore = await readFile(join(cwd, '.dsh-fix-loop.json'), 'utf8')

    await loadCheckPreset(cwd, 'check', signal)
    await expect(loadCheckPreset(cwd, 'missing', signal)).rejects.toThrow(ToolArgsError)
    await writeConfig('{')
    await expect(loadCheckPreset(cwd, 'check', signal)).rejects.toThrow(ToolArgsError)

    expect(await readdir(cwd)).toEqual(before)
    expect(await readFile(join(cwd, '.dsh-fix-loop.json'), 'utf8')).toBe('{')
    expect(statBefore).toBe(content)
  })
})
