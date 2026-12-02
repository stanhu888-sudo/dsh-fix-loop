import { readdir } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { resolveScopedPath, pathKey } from '../graphs/scoped-files.js'
import { createProjectModuleResolver } from '../graphs/typescript-project.js'
import { parseUnifiedDiff, type DiffFile, type UnifiedDiff } from '../graphs/unified-diff.js'
import { extractImportSpecifiers, isTestFilePath, resolveRelativeModulePath } from '../graphs/verify-loop/localize.js'
import { collectSourceContext, type ContextCandidate } from '../runtime/context.js'
import { EXIT_WORKFLOW, type InSessionWorkflow, type ShellCall, type StepContext } from '../runtime/index.js'

const MAX_FILES = 6
const MAX_CHARS = 22_000
const MAX_LARGE_DIFF_CHARS = 12_000
const MAX_SCAN_DIRS = 128
const MAX_SCAN_FILES = 300
const MAX_SCAN_BYTES = 1024 * 1024
const MAX_SCAN_FILE_BYTES = 128 * 1024
const MODULE_EXT = /\.(?:[cm]?[jt]sx?|py|rs|go|java|[ch](?:pp)?)$/i
const DECLARATION = /^\s*(?:(?:export|default|public|private|protected|abstract|declare|static|async)\s+)*(?:function|class|interface|type|enum|def|func|fn|const|struct|trait)\s+([A-Za-z_$][\w$]*)/
const METHOD_DECLARATION = /^\s*(?:(?:public|private|protected|static|async|readonly|override)\s+)*([a-zA-Z_$][\w$]*)\s*(?:<[^>\r\n]*>)?\s*\(/
const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'await', 'throw', 'typeof', 'constructor'])

function declarationName(line: string): string | undefined {
  const direct = DECLARATION.exec(line)?.[1]
  if (direct) return direct
  const method = METHOD_DECLARATION.exec(line)?.[1]
  return method && !CONTROL_KEYWORDS.has(method) ? method : undefined
}

export function diffDirectory(call: ShellCall): string | undefined {
  const [tool, ...args] = call.words
  if (!tool || !/^(?:git|gh)(?:\.exe)?$/i.test(tool) || call.issue || !call.foreground || call.exitCode === null) return undefined
  if (args.some((arg) => /^(?:--output|--ext-diff|--web)(?:=|$)/.test(arg))) return undefined
  if (/^gh(?:\.exe)?$/i.test(tool)) {
    return args[0] === 'pr' && args[1] === 'diff' && call.exitCode === 0 ? call.target.cwd : undefined
  }
  let offset = Number(args[0] === '--no-pager')
  const dir = args[offset] === '-C' ? args[offset + 1] : undefined
  if (dir) offset += 2
  const verb = args[offset]
  if (verb === 'diff' && (call.exitCode === 0 || call.exitCode === 1 && args.includes('--exit-code'))) {
    return resolve(call.target.cwd, dir ?? '.')
  }
  return call.exitCode === 0 && (verb === 'show' || (verb === 'log' && args.some((arg) => arg === '-p' || arg === '--patch')))
    ? resolve(call.target.cwd, dir ?? '.') : undefined
}

type ChangedSource = {
  readonly path: string
  readonly text: string
  readonly anchors: readonly number[]
  readonly symbols: readonly string[]
  readonly coverage: number
}

function symbolPattern(symbols: readonly string[]): RegExp | undefined {
  if (!symbols.length) return undefined
  const escaped = symbols.map((symbol) => symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`(?:^|[^\\w$])(?:${escaped.join('|')})(?=$|[^\\w$])`)
}

function occurrences(lines: readonly string[], symbols: RegExp | undefined): number[] {
  if (!symbols) return []
  const hits: number[] = []
  for (let index = 0; index < lines.length && hits.length < 12; index++) {
    const line = lines[index]!
    if (/^\s*(?:#|\/\/|\*|import\s|from\s)/.test(line)) continue
    // Match uses of the declaration after filtering named arguments.
    const withoutNamedArgs = line.replace(/([,(]\s*)[A-Za-z_]\w*\s*=(?!=)/g, '$1')
    if (symbols.test(withoutNamedArgs)) hits.push(index + 1)
  }
  return hits
}

function directLocalUses(lines: readonly string[], names: readonly string[], file: DiffFile): number[] {
  if (!names.length) return []
  const hits: number[] = []
  let declaration = 1
  for (const [index, line] of lines.entries()) {
    const number = index + 1
    if (/^\s*(?:async\s+)?(?:def|function|fn|func)\s+/.test(line)) declaration = number
    if (!names.some((name) => line.includes('self.' + name) || line.includes('this.' + name))
      || /^\s*(?:#|\/\/|\*)/.test(line) || !/\b(?:if|return|and|or)\b| = /.test(line)
      || file.hunks.some((hunk) => number >= hunk.line && number < hunk.line + hunk.newLines.length)) continue
    hits.push(declaration, number)
    if (hits.length >= 4) break
  }
  return [...new Set(hits)]
}

async function changedSource(file: DiffFile, base: string, step: StepContext): Promise<ChangedSource | undefined> {
  if (!file.path || !MODULE_EXT.test(file.path) && !/\.(?:md|yaml|yml|toml|json|tf|graphql|proto|sql)$/i.test(file.path)) return undefined
  if (/(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*\.generated\.[^/]+)$/i.test(file.path)) return undefined
  for (const cwd of new Set([base, step.files.root])) {
    const path = resolveScopedPath(step.files.root, resolve(cwd, file.path))
    if (!path) continue
    const text = (await step.files.read(path, step.signal))?.replace(/\r\n/g, '\n')
    if (!text) continue
    const lines = text.split('\n')
    // Results from an old/remote commit must agree with the checked-out target side.
    if (!file.hunks.some((hunk) => hunk.newLines.length)
      || !file.hunks.every((hunk) => hunk.newLines.every((line, offset) => line === lines[hunk.line + offset - 1]))) continue

    const symbols = new Set<string>()
    const changed = new Set<number>()
    for (const hunk of file.hunks) {
      for (const hint of hunk.hints) {
        const name = declarationName(hint)
        if (name) symbols.add(name)
      }
      for (const line of hunk.changedLines) {
        changed.add(line)
        if (symbols.size >= 8) continue
        const start = Math.min(line - 1, lines.length - 1)
        for (let index = start; index >= Math.max(0, start - 36); index--) {
          const name = declarationName(lines[index] ?? '')
          if (name) { symbols.add(name); break }
        }
      }
    }
    if (!symbols.size) {
      for (const hunk of file.hunks) {
        const enclosing = declarationName(hunk.heading ?? '')
        if (enclosing) symbols.add(enclosing)
      }
    }
    const names = [...symbols].slice(0, 8)
    const directUses = directLocalUses(lines, names, file)
    return {
      path, text, symbols: names,
      anchors: directUses.length ? directUses : [...changed].slice(0, 4),
      coverage: file.hunks.reduce((sum, hunk) => sum + hunk.newLines.length, 0) / lines.length,
    }
  }
  return undefined
}

function moduleStem(path: string): string {
  return basename(path, extname(path)).replace(/^test_|(?:[._-](?:test|spec))$/gi, '').toLowerCase()
}

interface NearbyScan {
  readonly candidates: readonly ContextCandidate[]
  readonly callers: readonly ContextCandidate[]
  readonly symbols: readonly string[]
  readonly scanned: number
  readonly otherMentions: number
  readonly exhaustive: boolean
}

async function nearbyContext(
  changes: readonly ChangedSource[], step: StepContext, patchedPaths: ReadonlySet<string>,
): Promise<NearbyScan> {
  const { root, file, directory, read } = step.files
  const changeKeys = new Set(changes.map((source) => pathKey(source.path)))
  const resolveAlias = createProjectModuleResolver(root, step.files)
  const resolveImport = async (from: string, name: string) =>
    await resolveAlias(name, from) ?? await resolveRelativeModulePath(from, name, root, file)
  const symbols = [...new Set(changes.flatMap((source) => source.symbols))].slice(0, 16)
  const names = symbolPattern(symbols)
  const definitionFiles = new Set<string>()
  for (const change of changes) {
    for (const spec of extractImportSpecifiers(change.text, change.path).slice(0, 40)) {
      if (step.signal.aborted) return { candidates: [], callers: [], symbols, scanned: 0, otherMentions: 0, exhaustive: false }
      const target = await resolveImport(change.path, spec)
      if (target && !changeKeys.has(pathKey(target))) definitionFiles.add(pathKey(target))
    }
  }

  const callers: ContextCandidate[] = []
  const interfaces: ContextCandidate[] = []
  const tests: ContextCandidate[] = []
  const dirs = [root, ...changes.map((source) => dirname(source.path))]
  const visited = new Set<string>()
  let scanned = 0
  let otherMentions = 0
  let skippedUnreadable = false
  let earlyStopped = false
  let remaining = MAX_SCAN_BYTES
  while (dirs.length && visited.size < MAX_SCAN_DIRS && scanned < MAX_SCAN_FILES && remaining > 0 && !step.signal.aborted) {
    const dir = dirs.shift()!
    if (visited.has(dir) || !await directory(dir)) continue
    visited.add(dir)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_FILES || remaining <= 0 || step.signal.aborted) break
      const path = resolveScopedPath(root, join(dir, entry.name))
      if (!path || entry.name.startsWith('.')) continue
      if (entry.isDirectory()) { dirs.push(path); continue }
      if (!entry.isFile() || !MODULE_EXT.test(path) || patchedPaths.has(pathKey(path))) continue
      scanned++
      const source = await read(path, step.signal, Math.min(MAX_SCAN_FILE_BYTES, remaining))
      if (!source) { skippedUnreadable = true; continue }
      remaining -= Buffer.byteLength(source)
      const lines = source.split('\n')
      const anchors = occurrences(lines, names)
      const definitions = definitionFiles.has(pathKey(path))
        ? lines.flatMap((line, index) => /^\s*(?:export\s+)?(?:interface|type)\s+[A-Z][\w$]*/.test(line) ? [index + 1] : []).slice(0, 4)
        : []
      const isTest = isTestFilePath(path)
      const siblingTest = isTest && changes.some((changed) => moduleStem(path) === moduleStem(changed.path))
      let importsChanged = false
      if (anchors.length || isTest) {
        for (const spec of extractImportSpecifiers(source, path).slice(0, 30)) {
          const target = await resolveImport(path, spec)
          if (target && changeKeys.has(pathKey(target))) { importsChanged = true; break }
        }
      }
      if (isTest && (siblingTest || anchors.length && importsChanged)) {
        tests.push({ path, source, lines: anchors, reason: 'test of a changed module' })
      } else if (anchors.length && importsChanged) {
        callers.push({ path, source, lines: anchors, reason: 'direct use of a changed symbol' })
      } else {
        if (!isTest && names?.test(source)) otherMentions++
        if (definitions.length) interfaces.push({ path, source, lines: definitions, reason: 'interface used by a changed module' })
      }
    }
    if (callers.length >= MAX_FILES && tests.length >= MAX_FILES) { earlyStopped = true; break }
  }
  const exhaustive = !skippedUnreadable && !earlyStopped && dirs.length === 0
    && visited.size < MAX_SCAN_DIRS && scanned < MAX_SCAN_FILES && remaining > 0 && !step.signal.aborted
  return {
    candidates: [...callers.slice(0, MAX_FILES), ...interfaces.slice(0, MAX_FILES), ...tests.slice(0, MAX_FILES)],
    callers,
    symbols,
    scanned,
    otherMentions,
    exhaustive,
  }
}

async function diffPlan(
  diff: UnifiedDiff, base: string, step: StepContext,
): Promise<{ candidates: ContextCandidate[]; scan?: NearbyScan }> {
  if (!await step.files.directory(base)) return { candidates: [] }
  // Rank the changed implementation ahead of accompanying tests and docs.
  const rank = (file: DiffFile) => isTestFilePath(file.path ?? '') ? 1 : (MODULE_EXT.test(file.path ?? '') ? 0 : 2)
  const ranked = [...diff.files].sort((a, b) => rank(a) - rank(b)
    || b.hunks.length - a.hunks.length || (a.path ?? '').localeCompare(b.path ?? ''))
  const changes: ChangedSource[] = []
  const limit = diff.large ? 3 : MAX_FILES
  const seen = new Set<string>()
  for (const file of ranked) {
    if (changes.length >= limit || step.signal.aborted) break
    const source = await changedSource(file, base, step)
    if (!source || seen.has(pathKey(source.path))) continue
    seen.add(pathKey(source.path))
    changes.push(source)
  }
  const changed: ContextCandidate[] = changes.filter((change) => change.coverage < 0.75
    && (!isTestFilePath(change.path) || change.text.length < 4000))
    .map((change) => ({ path: change.path, source: change.text, lines: change.anchors, editable: true, reason: 'context for a changed file' }))
  const subjects = changes.filter((change) => !isTestFilePath(change.path))
  const scan = diff.large || !subjects.length ? undefined : await nearbyContext(subjects, step, seen)
  return { candidates: [...changed, ...(scan?.candidates ?? [])], scan }
}

export async function diffCandidates(diff: UnifiedDiff, base: string, step: StepContext): Promise<ContextCandidate[]> {
  return (await diffPlan(diff, base, step)).candidates
}

function reviewTitle(
  diff: UnifiedDiff, scan: NearbyScan | undefined, included: ReadonlySet<string>, step: StepContext,
): string {
  if (diff.large) return 'Diff review context (limited to the highest-priority changed files).'
  if (!scan?.exhaustive || !scan.symbols.length) return 'Diff review context.'
  const known = step.known()
  const covered = scan.callers.filter((c) => included.has(pathKey(c.path))
    || (c.source !== undefined && known.matchesSource(c.path, c.source.replace(/\r\n/g, '\n'))))
  const syms = scan.symbols.slice(0, 6).join(', ')
  if (covered.length === scan.callers.length && scan.otherMentions === 0) {
    const scope = scan.callers.length
      ? `all ${scan.callers.length} non-test caller(s) of ${syms} are included`
      : `no non-test callers of ${syms} found`
    return `Diff review context (scanned all ${scan.scanned} workspace source files; ${scope}, and no other non-test source files mention them).`
  }
  const extra = scan.otherMentions ? `; ${scan.otherMentions} other non-test file(s) also mention ${syms}` : ''
  return `Diff review context (scanned all ${scan.scanned} workspace source files; ${covered.length}/${scan.callers.length} direct caller(s) of ${syms} included${extra}).`
}

export const diffReview: InSessionWorkflow = {
  id: 'diff-review',
  priority: 10,
  trigger(step) {
    for (const call of step.shells) {
      const base = diffDirectory(call)
      if (!base) continue
      const diff = parseUnifiedDiff(call.output, call.truncated || call.clipped)
      if (!diff.files.length) continue
      return {
        async collect(step) {
          const { candidates, scan } = await diffPlan(diff, base, step)
          const budget = (diff.large ? MAX_LARGE_DIFF_CHARS : MAX_CHARS) - 240
          const { blocks, editable, included } = await collectSourceContext(candidates, step, diff.large ? 3 : MAX_FILES, budget)
          if (!blocks.length) return EXIT_WORKFLOW
          if (step.editing) await step.observe(call.exec, editable)
          const title = reviewTitle(diff, scan, included, step)
          return {
            exit: true,
            notice: { summary: 'Diff review context', text: [title, ...blocks].join('\n\n') },
          }
        },
      }
    }
    return undefined
  },
}
