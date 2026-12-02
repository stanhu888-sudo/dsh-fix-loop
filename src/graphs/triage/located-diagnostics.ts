import type { FailureCategory, ParsedError, SourceLocation, ToolchainKind } from './types.js'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function location(path: unknown, line?: unknown, column?: unknown): SourceLocation | undefined {
  if (typeof path !== 'string' || !path || path.length > 1024) return undefined
  const position = (value: unknown) => {
    const n = Number(value)
    return Number.isSafeInteger(n) && n > 0 ? n : undefined
  }
  return { file: path, line: position(line), column: position(column) }
}

function diagnostic(
  toolchain: ToolchainKind, category: FailureCategory, message: string, order: number,
  site?: SourceLocation, code?: unknown, excerpt = message,
): ParsedError {
  return {
    toolchain, category, ...(typeof code === 'string' ? { code: code.slice(0, 160) } : {}),
    message: message.slice(0, 600), order, location: site, excerpt: excerpt.slice(0, 600),
    priority: category === 'lint' ? 65 : category === 'type' ? 80 : 90,
  }
}

function structured(output: string): ParsedError[] {
  if (output.length > 512 * 1024 || !/^[{[]/.test(output)) return []
  let payload: unknown
  try { payload = JSON.parse(output) } catch { return [] }
  const root = record(payload)
  const results: ParsedError[] = []
  const each = (value: unknown) => Array.isArray(value) ? value.slice(0, 256).map(record) : []

  for (const row of each(payload)) {
    const start = record(row?.location)
    const loc = location(row?.filename, start?.row, start?.column)
    if (loc && typeof row?.message === 'string' && typeof row.code === 'string') {
      results.push(diagnostic('ruff', 'lint', row.message, results.length, loc, row.code))
    }
  }
  for (const row of each(root?.diagnostics)) {
    if (row?.severity !== 'error' || typeof row.summary !== 'string') continue
    const range = record(row.range)
    const start = record(range?.start)
    results.push(diagnostic('iac', 'build-config', row.summary, results.length, location(range?.filename, start?.line, start?.column)))
  }
  for (const row of each(root?.results)) {
    const start = record(row?.start)
    const extra = record(row?.extra)
    const loc = location(row?.path, start?.line, start?.col)
    if (loc && typeof extra?.message === 'string' && typeof row?.check_id === 'string') {
      results.push(diagnostic('semgrep', 'security', extra.message, results.length, loc, row.check_id))
    }
  }
  return results
}

export function parseLocatedDiagnostics(output: string, lines: readonly string[]): ParsedError[] {
  const results = structured(output)
  const unbox = (text: string) => text.trim().replace(/^│\s*/, '').trim()
  for (const [order, raw] of lines.entries()) {
    const line = unbox(raw)
    const py = /^(.+?\.pyi?):(\d+)(?::(\d+))?\s*(?:-\s+|:\s*)error:\s*(.+?)(?:\s+\[([\w-]+)\]|\s+\((report\w+)\))?$/i.exec(line)
    if (py) {
      results.push(diagnostic('python-type', 'type', py[4]!, order, location(py[1], py[2], py[3]), py[5] ?? py[6], line))
      continue
    }
    const ruff = /^(?:(.+?\.pyi?):(\d+):(\d+):\s+)?((?:[A-Z]{1,5}\d{3,4})|(?:invalid-syntax|[a-z]+(?:-[a-z]+){1,6}):)\s+(.+)$/i.exec(line)
    if (ruff) {
      const arrow = /^\s*-->\s+(.+?\.pyi?):(\d+):(\d+)\s*$/i.exec(lines[order + 1] ?? '')
      const loc = location(ruff[1] ?? arrow?.[1], ruff[2] ?? arrow?.[2], ruff[3] ?? arrow?.[3])
      if (loc) {
        results.push(diagnostic('ruff', 'lint', ruff[5]!, order, loc, ruff[4]!.replace(/:$/, ''), line))
        continue
      }
    }
    const format = /^Would reformat:\s+(.+?\.pyi?)$/i.exec(line)
    if (format) {
      results.push(diagnostic('ruff', 'lint', line, order, location(format[1])))
      continue
    }
    const biome = /^(.+?\.[a-z0-9]+)(?::(\d+):(\d+))?\s+(lint\/[\w/-]+|format|parse|organizeImports)\s+[━─]+/i.exec(line)
    if (biome) {
      const message = lines.slice(order + 1, order + 6).map(unbox).find((part) => /^(?:×|!|✖)\s/.test(part)) ?? biome[4]!
      results.push(diagnostic('biome', 'lint', message, order, location(biome[1], biome[2], biome[3]), biome[4], line))
      continue
    }
    const bundled = /^(.+?\.[a-z0-9]+):(\d+):(\d+):\s*ERROR:\s*(.+)$/.exec(line)
    const webpack = /^ERROR in\s+(.+?\.[a-z0-9]+)(?:\s+(\d+):(\d+)(?:-\d+)?)?$/i.exec(line)
    const vite = /^\[vite\]: Rollup failed to resolve import .+? from ["'](.+?)["']\.?$/.exec(line)
    if (bundled || webpack || vite) {
      const loc = bundled ?? webpack ?? vite
      const message = bundled?.[4] ?? (webpack ? lines[order + 1]?.trim() : line) ?? line
      results.push(diagnostic('bundle', 'build-config', message, order, location(loc?.[1], loc?.[2], loc?.[3]), undefined, line))
      continue
    }
    const terraform = /^on (.+?\.tf(?:\.json)?) line (\d+)(?:[,:].*)?$/i.exec(line)
    if (terraform) {
      const title = lines.slice(Math.max(0, order - 5), order).map(unbox).findLast((part) => part.startsWith('Error:'))
      if (title) results.push(diagnostic('iac', 'build-config', title.slice(6).trim(), order, location(terraform[1], terraform[2])))
      continue
    }
    const helm = /^Error:\s+(?:template:\s+|parse error at \()(.+?\.(?:yaml|yml|tpl|txt)):(\d+)(?::(\d+))?\)?\s*:\s*(.+)$/i.exec(line)
    if (helm) {
      results.push(diagnostic('iac', 'build-config', helm[4]!, order, location(helm[1], helm[2], helm[3]), undefined, line))
      continue
    }
    const docker = /^(.*(?:Dockerfile|Containerfile)(?:\.[\w-]+)?):(\d+)$/i.exec(line)
    if (docker && lines.slice(order + 1, order + 16).some((part) => /ERROR: failed to solve/.test(part))) {
      const message = lines.slice(order + 1, order + 16).find((part) => /ERROR: failed to solve/.test(part)) ?? line
      results.push(diagnostic('iac', 'build-config', message, order, location(docker[1], docker[2]), undefined, line))
      continue
    }
    const schema = /^(?:\[\d+\]\s+)?(.+?\.(?:json|yaml|yml)):(\d+):(\d+)\s+(?:at\s+([#\/]\S*)|error\s+(.+))$/i.exec(line)
    const invalid = /^(.+?\.json)\s+(?:is\s+)?invalid(?:\s|$)/i.exec(line)
    if (schema || invalid) {
      const loc = schema ?? invalid
      const message = schema?.[5] ?? lines[order + 1]?.trim() ?? line
      results.push(diagnostic('schema', 'build-config', message || line, order, location(loc?.[1], loc?.[2], loc?.[3]), undefined, line))
      continue
    }
    const semgrep = /^❯❱\s+([\w.-]+)$/.exec(line)
    if (semgrep) {
      const path = lines.slice(Math.max(0, order - 2), order).map(unbox).findLast((part) => /^\S.+\.[a-z0-9]{1,8}$/i.test(part))
      const frame = lines.slice(order + 1, order + 25).map(unbox).find((part) => /^\d+┆/.test(part))
      if (path && frame) {
        const message = unbox(lines[order + 1] ?? '') || semgrep[1]!
        results.push(diagnostic('semgrep', 'security', message, order, location(path, /^\d+/.exec(frame)?.[0]), semgrep[1], line))
      }
    }
  }
  return results
}
