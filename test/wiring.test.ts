import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigSchema, resolveOffloadConfig } from '../src/config.js'

/**
 * Configuration wiring gate:
 * 1. The README config table and `resolveOffloadConfig({})` agree on every default.
 * 2. Every documented field is read by runtime code (not just declared in `config.ts`).
 * 3. `ConfigSchema` applies the same defaults the resolver does.
 * 4. The shipped `cordis.patch.yml` carries no endpoint, key or token.
 */

const ROOT = resolve(import.meta.dirname, '..')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')
const PATCH = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')

/** Derived at resolve time from `DEFAULT_OFFLOAD_MODEL`; not a user-facing knob. */
const DERIVED_FIELDS = new Set(['llm.model'])

const GROUP_HINTS: Record<string, readonly string[]> = {
  llm: ['llm'],
  fixLoop: ['fixloop', 'fix-loop'],
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (full.endsWith('.ts')) out.push(full)
  }
  return out
}

/** Every runtime source file except the config module itself: declarations there prove nothing. */
function runtimeSources(): Array<[string, string]> {
  return walk(join(ROOT, 'src'))
    .filter((file) => !file.endsWith('config.ts'))
    .map((file) => [relative(ROOT, file), readFileSync(file, 'utf8')] as [string, string])
}

interface ConfigRow {
  readonly field: string
  readonly raw: string
  /** Full markdown row, so a check can ask whether the cap was disclosed. */
  readonly line: string
}

function readmeConfigRows(): ConfigRow[] {
  const start = README.indexOf('### 配置项')
  if (start < 0) throw new Error('README no longer has a "### 配置项" section')
  const section = README.slice(start).split('\n---')[0] ?? ''
  const rows: ConfigRow[] = []
  for (const line of section.split('\n')) {
    const match = /^\|\s*`([A-Za-z][\w.]*)`\s*\|\s*([^|]+?)\s*\|/.exec(line.trim())
    if (match?.[1] && match[2]) rows.push({ field: match[1], raw: match[2].trim(), line: line.trim() })
  }
  return rows
}

type ExpectedDefault =
  | { readonly kind: 'undefined' }
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'prose' }

function parseDefault(raw: string): ExpectedDefault {
  const text = raw.replace(/`/g, '').trim()
  if (text === '无') return { kind: 'undefined' }
  if (text === 'true') return { kind: 'value', value: true }
  if (text === 'false') return { kind: 'value', value: false }
  if (/^'[^']*'$/.test(text)) return { kind: 'value', value: text.slice(1, -1) }
  if (/^-?\d[\d_]*$/.test(text)) return { kind: 'value', value: Number(text.replace(/_/g, '')) }
  return { kind: 'prose' }
}

function atPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>(
    (acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined),
    value,
  )
}

function leafPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key))
}

const resolved = resolveOffloadConfig({})
const rows = readmeConfigRows()

describe('documented configuration is the configuration that runs', () => {
  it('documents a realistic number of knobs', () => {
    expect(rows.length).toBeGreaterThanOrEqual(12)
  })

  it('documents every configurable field', () => {
    const documented = new Set(rows.map((row) => row.field))
    const undocumented = leafPaths(resolved).filter((path) => !documented.has(path) && !DERIVED_FIELDS.has(path))
    expect(undocumented).toEqual([])
  })

  it('documents no phantom fields', () => {
    const phantom = rows.filter((row) => {
      const expected = parseDefault(row.raw)
      if (expected.kind !== 'value') return false
      return atPath(resolved, row.field) === undefined
    })
    expect(phantom.map((row) => row.field)).toEqual([])
  })

  it('matches resolveOffloadConfig({}) for every documented default', () => {
    const mismatches: string[] = []
    for (const row of rows) {
      const expected = parseDefault(row.raw)
      const actual = atPath(resolved, row.field)
      if (expected.kind === 'undefined') {
        if (actual !== undefined) mismatches.push(`${row.field}: README says 无, resolved has ${JSON.stringify(actual)}`)
        continue
      }
      if (expected.kind === 'prose') continue
      if (actual !== expected.value) {
        mismatches.push(`${row.field}: README ${JSON.stringify(expected.value)} vs resolved ${JSON.stringify(actual)}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('applies the same defaults through ConfigSchema', () => {
    const fromSchema = ConfigSchema({}) as unknown
    const diffs: string[] = []
    for (const path of leafPaths(resolved)) {
      const schemaValue = atPath(fromSchema, path)
      if (schemaValue === undefined) continue
      const resolvedValue = atPath(resolved, path)
      if (schemaValue !== resolvedValue) {
        diffs.push(`${path}: schema ${JSON.stringify(schemaValue)} vs resolved ${JSON.stringify(resolvedValue)}`)
      }
    }
    expect(diffs).toEqual([])
  })

  it('reads every documented field in runtime code', () => {
    const sources = runtimeSources()
    const dead: string[] = []
    for (const row of rows) {
      const segments = row.field.split('.')
      const field = segments[segments.length - 1]!
      const group = segments.length > 1 ? segments[0]! : undefined
      const hints = group ? (GROUP_HINTS[group] ?? [group]) : []
      const accessor = new RegExp(`\\.${field}\\b`)
      const reached = sources.some(([, text]) => accessor.test(text)
        && (hints.length === 0 || hints.some((hint) => text.toLowerCase().includes(hint))))
      if (!reached) dead.push(row.field)
    }
    expect(dead).toEqual([])
  })

  it('never clamps a configured value with a hardcoded constant', () => {
    const pattern = /Math\.(?:min|max)\(\s*([\d_]{2,})\s*,\s*(?:cfg|config|resolved|deps\.config)\.(\w+(?:\.\w+)?)/g
    const offenders: string[] = []
    for (const [file, text] of runtimeSources()) {
      for (const match of text.matchAll(pattern)) {
        const [, cap, field] = match
        const row = rows.find((candidate) => candidate.field === field)
        if (!row) {
          offenders.push(`${file}: ${field} is clamped by ${cap} but is not documented at all`)
          continue
        }
        if (!/(?:上限|max|cap)/i.test(row.line)) {
          offenders.push(`${file}: ${field} is clamped by ${cap} but the README row does not disclose the cap`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('ships a patch layer without endpoints, keys or tokens', () => {
    expect(PATCH).not.toMatch(/https?:\/\//i)
    expect(PATCH).not.toMatch(/(?:api[_-]?key|token|secret|password)\s*[:=]/i)
    expect(PATCH).not.toMatch(/sk-[A-Za-z0-9]{8,}/)
  })
})
