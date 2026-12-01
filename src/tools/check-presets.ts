import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'

export const PRESET_CONFIG_FILES = ['.dsh-fix-loop.json', '.dsh-offload.json'] as const

export async function loadCheckPreset(cwd: string, name: string, signal: AbortSignal): Promise<string[]> {
  let path = join(cwd, PRESET_CONFIG_FILES[0])
  let content: string | undefined
  let lastCode: string | undefined

  for (const filename of PRESET_CONFIG_FILES) {
    const candidate = join(cwd, filename)
    try {
      content = await readFile(candidate, { encoding: 'utf8', signal })
      path = candidate
      break
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as NodeJS.ErrnoException).code
      lastCode = code
      if (code === 'ENOENT') continue
      throw new ToolArgsError([`Cannot read project presets from ${candidate}${code ? ` (${code})` : ''}.`])
    }
  }

  if (content === undefined) {
    throw new ToolArgsError([
      `Cannot read project presets from ${join(cwd, PRESET_CONFIG_FILES[0])} or ${PRESET_CONFIG_FILES[1]}${lastCode ? ` (${lastCode})` : ''}.`,
    ])
  }

  const presets = parseCheckPresets(content, path)
  if (!Object.hasOwn(presets, name)) throw new ToolArgsError([`Unknown check preset ${JSON.stringify(name)} in ${path}.`])
  const commands = checkPresetCommands(presets[name])
  if (!commands) throw new ToolArgsError([`Preset ${JSON.stringify(name)} must contain a non-empty array of command strings.`])
  return commands
}

export function parseCheckPresets(content: string, path: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ''))
  } catch {
    throw new ToolArgsError([`Invalid JSON in ${path}.`])
  }
  const presets = parsed && typeof parsed === 'object' && 'presets' in parsed ? parsed.presets : undefined
  if (!presets || typeof presets !== 'object' || Array.isArray(presets)) {
    throw new ToolArgsError([`Expected a presets object in ${path}.`])
  }
  return presets as Record<string, unknown>
}

export function checkPresetCommands(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.length || !value.every(command => typeof command === 'string' && command.trim())) return
  return value.map(command => command.trim())
}
