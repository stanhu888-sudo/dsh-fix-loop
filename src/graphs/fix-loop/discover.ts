import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { LlmTokenUsage, OffloadLlmClient } from '../../llm/client.js'
import { isPhysicalPath, pathKey } from '../scoped-files.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { createProjectModuleResolver, withinWorkspace } from '../typescript-project.js'
import {
  extractFailureAnchorSymbols,
  extractImportSpecifiers,
  findSymbolAnchorLines,
  isTestFilePath,
  resolveInsideCwd,
  resolveRelativeModulePath,
} from './localize.js'
import type { CheckCommandResult, FailingAssertionItem, LocalizedSourceFile } from './types.js'

const MAX_DISCOVERED_TARGETS = 16
const MAX_REFERENCE_FILES = 4
const MAX_EXPANDED_CONTEXT_FILES = 4
const MAX_REQUESTED_FILES = 4
const MAX_SCRIPT_CHARS = 16_000
const MAX_REFERENCE_EXCERPT_CHARS = 3_000
const MAX_WORKSPACE_SCAN_FILES = 300
const MAX_PROMPT_WORKSPACE_FILES = 120
const MAX_SCAN_DEPTH = 8
const MAX_SYMBOL_SCAN_FILES = 120
const MAX_SYMBOL_SCAN_BYTES = 512_000

const DIRECT_SCRIPT_CMD_RE =
  /^(?:node(?:\.exe)?|tsx(?:\.cmd)?|bun(?:\.exe)?|python(?:3)?(?:\.exe)?|py(?:\.exe)?)[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|<>]+))(?=[ \t]|$)/i
const PKG_RUN_CMD_RE =
  /^(?:pnpm|npm|yarn|bun)(?:\.cmd|\.exe)?(?:[ \t]+(?:-C|--dir|--prefix)[ \t]+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+)))?[ \t]+(?:run[ \t]+)?([\w:.-]+)(?=[ \t]|$)/i
const PKG_BUILTIN_SUBCOMMANDS = new Set([
  'exec', 'dlx', 'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up',
  'list', 'ls', 'outdated', 'publish', 'pack', 'link', 'unlink', 'init', 'create', 'help', 'config', 'store',
])
const KNOWN_RUNNER_SCRIPT_RE =
  /^(?:vitest|jest|mocha|ava|tap|pytest|tsc|eslint|oxlint|biome|playwright|cypress|ts-node|tsx)(?:\.[cm]?[jt]s)?$/i
const SKIP_SCAN_DIRS = new Set([
  'node_modules', 'dist', 'build', 'target', 'coverage', 'vendor', 'venv', '__pycache__', 'out',
])
const NON_SOURCE_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum)$|\.(?:png|jpe?g|gif|webp|svg|ico|bmp|woff2?|ttf|eot|otf|pdf|zip|tar|gz|tgz|7z|rar|wasm|exe|dll|so|dylib|bin|map|pyc|class|jar|o|a|obj|lib|lock)$/i
const DATA_SPEC_EXT_RE =
  /\.(?:json|ya?ml|toml|txt|md|csv|sql|snap|xml|ini|cfg|conf|graphql|proto)$/i
const IGNORED_REF_BASENAME_RE =
  /^(?:package\.json|package-lock\.json|tsconfig(?:\.[^.]+)?\.json|jsconfig\.json|pnpm-lock\.yaml|yarn\.lock)$/i
const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|credentials[^/]*|secrets?[^/]*)$|\.(?:pem|key|p12|pfx|jks|keystore)$/i
const CODE_ASSERTION_OR_COMPILER_RE =
  /(?:AssertionError|ComparisonError|ExpectError|error TS\d{4}:|error\[E\d{4}\]:|SyntaxError:|ReferenceError:|TypeError:|RangeError:)/
const TEST_SUITE_SUMMARY_RE =
  /(?:^#\s*fail\s+[1-9]\d*|^not ok\s+\d+|\bTests?\s+\d+\s+failed\b|\bTest Suites:\s*\d+\s+failed\b|^=+\s*FAILURES\s*=+)/m
const MISSING_CLI_RE =
  /(?:'[^'\r\n]+' is not recognized as an internal or external command|is not recognized as the name of a cmdlet|(?:^|\n)\s*(?:sh|bash|zsh|dash):\s*(?:\d+:\s*)?[^:\r\n]+:\s*command not found\b|\bERR_PNPM_NO_SCRIPT\b|\bMissing script:\s*["']?[^"'\r\n]+|No module named ['"](?:pytest|unittest|mypy|ruff|flake8|pylint)['"])/i
const MISSING_NODE_PKG_RE =
  /(?:Cannot find package ['"]([^'".\\/][^'"\r\n]*)['"]|Cannot find module ['"]([^'".\\/][^'"\r\n]*)['"])/
const PERMISSION_OR_DISK_RE =
  /\b(?:EACCES:\s*permission denied|EPERM:\s*operation not permitted|ENOSPC:\s*no space left on device|EROFS:\s*read-only file system)\b/i
const EXTERNAL_SERVICE_RE =
  /(?:\bECONNREFUSED\b[^\r\n]{0,80}:(?:5432|3306|6379|27017|5672|9092|9200)\b|\bMongoServerSelectionError\b|\bPostgresError\b|could not connect to server:|OperationalError:[^\r\n]*connection to server|Redis connection to [^\r\n]+ failed)/i

const DISCOVER_SYSTEM_PROMPT = `You are a fast file-scope selector inside an automated code-fixing state graph.
A verification command failed, and static localization could not determine the complete set of editable implementation files.

Given the failing command(s), failure output, optional goal, read-only check script(s), any referenced read-only data/spec file(s), already localized files, and editable workspace file list:
Return ONLY ONE raw JSON object:
{
  "canFixInLoop": true,
  "targetFiles": ["relative/path/to/file.js"],
  "referenceFiles": ["relative/path/to/spec-or-fixture.json"],
  "reason": "1 concise sentence explaining the discovered scope or why this cannot be fixed in the loop"
}

RULES:
- Keep reasoning ultra-brief (at most 2-3 short thoughts). Your ONLY job is selecting file paths; NEVER diagnose code bugs, compute expected values, or plan edits here — a separate repair stage will inspect the files and fix them.
- Include ALL editable implementation files needed to resolve the failure in a single pass (up to 16 files), using exact relative paths from the provided workspace file list.
- Optionally list up to 4 read-only spec, manifest, config, or fixture files in "referenceFiles" if the repair engineer needs them to understand exact test inputs or contracts.
- NEVER include read-only check/gate scripts or test files in "targetFiles" unless explicitly present in the editable workspace file list.
- Set "canFixInLoop": false ONLY when the failure clearly cannot be solved by editing <=16 workspace source files (for example: missing installed dependency, external service not running, environment/permission failure, or a massive refactor across 20+ files).
- Return ONLY raw JSON with no markdown fences and no prose outside the JSON.`

function isSafeReferencePath(rel: string): boolean {
  const normalized = normSlash(rel)
  if (!normalized || NON_SOURCE_FILE_RE.test(normalized) || SENSITIVE_PATH_RE.test(normalized)) return false
  return !normalized.split('/').some((seg) => seg.startsWith('.'))
}

function normSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

async function isRegularFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function resolveDirectScriptFromCommand(
  command: string,
  baseDir: string,
  cwd: string,
  workspaceFile: (file: string) => Promise<boolean>,
): Promise<string | undefined> {
  const match = DIRECT_SCRIPT_CMD_RE.exec(command.trim())
  const raw = match?.[1] ?? match?.[2] ?? match?.[3]
  if (!raw || raw.startsWith('-')) return undefined
  if (KNOWN_RUNNER_SCRIPT_RE.test(basename(raw))) return undefined
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw)
  const inside = resolveInsideCwd(candidate, cwd)
  if (!inside || !await workspaceFile(inside)) return undefined
  return normSlash(relative(cwd, inside))
}

/**
 * Extract local custom verification scripts invoked directly by `commands`
 * (or 1 level behind a `package.json` script such as `pnpm run gate`).
 */
export async function extractLocalCheckScripts(
  commands: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const physicalCwd = await realpath(cwd)
  const workspaceFile = async (file: string) =>
    await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const found = new Set<string>()
  const pkgCache = new Map<string, Record<string, unknown> | null>()

  for (const rawCommand of commands) {
    if (signal?.aborted) break
    const command = rawCommand.trim()
    if (!command) continue

    const direct = await resolveDirectScriptFromCommand(command, cwd, cwd, workspaceFile)
    if (direct) {
      found.add(direct)
      continue
    }

    const pkgMatch = PKG_RUN_CMD_RE.exec(command)
    const scriptName = pkgMatch?.[4]
    if (!scriptName || PKG_BUILTIN_SUBCOMMANDS.has(scriptName.toLowerCase())) continue
    const rawSubdir = pkgMatch?.[1] ?? pkgMatch?.[2] ?? pkgMatch?.[3]
    const scriptDir = rawSubdir ? resolve(cwd, rawSubdir) : cwd
    if (!withinWorkspace(cwd, scriptDir)) continue

    const pkgPath = join(scriptDir, 'package.json')
    let scripts = pkgCache.get(pkgPath)
    if (scripts === undefined) {
      scripts = null
      if (await workspaceFile(pkgPath)) {
        try {
          const parsed = JSON.parse(await readFile(pkgPath, { encoding: 'utf8', signal })) as { scripts?: unknown }
          if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
            scripts = parsed.scripts as Record<string, unknown>
          }
        } catch {
          // Ignore malformed package.json
        }
      }
      pkgCache.set(pkgPath, scripts)
    }

    const expanded = typeof scripts?.[scriptName] === 'string' ? scripts[scriptName].trim() : undefined
    if (!expanded) continue
    const unwrapped = await resolveDirectScriptFromCommand(expanded, scriptDir, cwd, workspaceFile)
    if (unwrapped) found.add(unwrapped)
  }

  return [...found].sort((a, b) => a.localeCompare(b))
}

async function listEditableWorkspaceFiles(options: {
  readonly cwd: string
  readonly physicalCwd: string
  readonly allowEditTests: boolean
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly signal?: AbortSignal
}): Promise<string[]> {
  const { cwd, physicalCwd, allowEditTests, resolveAllowedFile, signal } = options
  const files: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }]

  while (queue.length > 0 && files.length < MAX_WORKSPACE_SCAN_FILES && !signal?.aborted) {
    const current = queue.shift()!
    const entries = await readdir(current.dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (signal?.aborted || files.length >= MAX_WORKSPACE_SCAN_FILES) break
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name.toLowerCase()) || current.depth >= MAX_SCAN_DEPTH) continue
        const subDir = join(current.dir, entry.name)
        if (await isPhysicalPath(cwd, physicalCwd, subDir).catch(() => false)) {
          queue.push({ dir: subDir, depth: current.depth + 1 })
        }
        continue
      }
      if (!entry.isFile()) continue
      const full = join(current.dir, entry.name)
      const rel = normSlash(relative(cwd, full))
      if (!resolveInsideCwd(full, cwd) || NON_SOURCE_FILE_RE.test(rel)) continue
      if (!allowEditTests && isTestFilePath(rel)) continue
      if (!await isPhysicalPath(cwd, physicalCwd, full).catch(() => false)) continue
      if (resolveAllowedFile && !await resolveAllowedFile(full)) continue
      files.push(rel)
    }
  }

  return files
}

/** Match a dynamic module template (e.g. `` `./gates/gate_${id}.js` ``) against physical editable files. */
function matchDynamicTemplateFiles(
  template: string,
  scriptAbs: string,
  cwd: string,
  editableFiles: readonly string[],
): { readonly matches: string[]; readonly tooBroad: boolean } {
  const parts = template.split(/\$\{[^}\r\n]+\}/)
  if (parts.length < 2) return { matches: [], tooBroad: false }

  const leading = parts[0] ?? ''
  const trailing = parts.slice(1)
  const hasDir = leading.includes('/') || leading.includes('\\')
  const trimmedLeading = leading.replace(/^\.?\//, '')
  const hasLiteralConstraint = hasDir
    || trimmedLeading.length > 0
    || trailing.some((segment) => segment.replace(/^\.[a-z0-9]+$/i, '').length > 0 || segment.includes('/'))
  if (!hasLiteralConstraint) return { matches: [], tooBroad: true }

  const scriptRelDir = normSlash(relative(cwd, dirname(scriptAbs)))
  const basePrefix = scriptRelDir && scriptRelDir !== '.' ? `${scriptRelDir}/` : ''

  // Resolve the leading literal directory relative to the script so `./gates/gate_` -> `gates/gate_`.
  const slashIdx = Math.max(leading.lastIndexOf('/'), leading.lastIndexOf('\\'))
  let resolvedLeading: string
  if (slashIdx >= 0) {
    const dirPart = leading.slice(0, slashIdx)
    const filePrefix = leading.slice(slashIdx + 1)
    const resolvedDir = resolve(dirname(scriptAbs), dirPart)
    if (!withinWorkspace(cwd, resolvedDir)) return { matches: [], tooBroad: false }
    const relDir = normSlash(relative(cwd, resolvedDir))
    resolvedLeading = relDir && relDir !== '.' ? `${relDir}/${filePrefix}` : filePrefix
  } else {
    resolvedLeading = `${basePrefix}${trimmedLeading}`
  }

  const pattern = '^' + escapeRegExp(resolvedLeading) + trailing.map((seg) => `[^/]+${escapeRegExp(seg)}`).join('') + '$'
  let re: RegExp
  try {
    re = new RegExp(pattern)
  } catch {
    return { matches: [], tooBroad: false }
  }

  const matches = editableFiles.filter((file) => re.test(file))
  if (matches.length > MAX_DISCOVERED_TARGETS) {
    return { matches: [], tooBroad: true }
  }
  return { matches, tooBroad: false }
}

/** Extract existing local read-only data/spec/fixture files referenced by string literals inside a check script. */
async function extractScriptReferenceFiles(
  raw: string,
  scriptAbs: string,
  cwd: string,
  workspaceFile: (file: string) => Promise<boolean>,
): Promise<string[]> {
  const found = new Set<string>()
  const literalRe = /(['"`])([^'"`\r\n]{1,180})\1/g
  for (const match of raw.matchAll(literalRe)) {
    const token = match[2]?.trim()
    if (!token || token.includes('${') || token.includes('://') || token.includes('*')) continue
    if (!DATA_SPEC_EXT_RE.test(token)) continue
    for (const base of [dirname(scriptAbs), cwd]) {
      const candidate = resolve(base, token)
      const inside = resolveInsideCwd(candidate, cwd)
      if (!inside || !await workspaceFile(inside)) continue
      const rel = normSlash(relative(cwd, inside))
      if (!isSafeReferencePath(rel) || IGNORED_REF_BASENAME_RE.test(basename(rel))) continue
      found.add(rel)
      break
    }
    if (found.size >= MAX_REFERENCE_FILES) break
  }
  return [...found].sort((a, b) => a.localeCompare(b))
}

interface StaticScriptDiscovery {
  readonly targets: readonly string[]
  readonly referenceFiles: readonly string[]
  readonly scriptExcerpts: readonly { readonly file: string; readonly content: string }[]
  readonly referenceExcerpts: readonly { readonly file: string; readonly content: string }[]
  readonly hasUnresolvedDynamicLoad: boolean
}

async function discoverFromCheckScripts(options: {
  readonly cwd: string
  readonly physicalCwd: string
  readonly checkScripts: readonly string[]
  readonly editableFiles: readonly string[]
  readonly allowEditTests: boolean
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly signal?: AbortSignal
}): Promise<StaticScriptDiscovery> {
  const { cwd, physicalCwd, checkScripts, editableFiles, allowEditTests, resolveAllowedFile, signal } = options
  const resolveProject = createProjectModuleResolver(cwd)
  const workspaceFile = async (file: string) =>
    await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const editableKeys = new Set(editableFiles.map(pathKey))
  const found = new Set<string>()
  const referenceSet = new Set<string>()
  const scriptExcerpts: Array<{ file: string; content: string }> = []
  const referenceExcerpts: Array<{ file: string; content: string }> = []
  let hasUnresolvedDynamicLoad = false

  const acceptPath = async (absPath: string | undefined): Promise<void> => {
    if (!absPath || !resolveInsideCwd(absPath, cwd) || !await workspaceFile(absPath)) return
    const rel = normSlash(relative(cwd, absPath))
    if (!allowEditTests && isTestFilePath(rel)) return
    if (resolveAllowedFile && !await resolveAllowedFile(absPath)) return
    found.add(rel)
  }

  for (const scriptRel of checkScripts) {
    if (signal?.aborted) break
    const scriptAbs = resolveInsideCwd(scriptRel, cwd)
    if (!scriptAbs || !await workspaceFile(scriptAbs)) continue
    let raw: string
    try {
      raw = (await readFile(scriptAbs, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    } catch {
      continue
    }
    if (raw.includes('\u0000')) continue
    scriptExcerpts.push({ file: scriptRel, content: raw.slice(0, MAX_SCRIPT_CHARS) })
    if (isSafeReferencePath(scriptRel)) referenceSet.add(normSlash(scriptRel))

    // 0. Local read-only data/spec/fixture files referenced by the verification script (e.g. checks.json)
    const dataRefs = await extractScriptReferenceFiles(raw, scriptAbs, cwd, workspaceFile)
    for (const refRel of dataRefs) {
      if (referenceSet.size >= MAX_REFERENCE_FILES) break
      referenceSet.add(refRel)
      if (referenceExcerpts.length < 2) {
        const refAbs = resolve(cwd, refRel)
        const refText = await readFile(refAbs, { encoding: 'utf8', signal }).catch(() => '')
        if (refText && !refText.includes('\u0000')) {
          referenceExcerpts.push({ file: refRel, content: refText.replace(/\r\n/g, '\n').slice(0, MAX_REFERENCE_EXCERPT_CHARS) })
        }
      }
    }

    // 1. Static imports / requires from the check script
    for (const spec of extractImportSpecifiers(raw, scriptAbs)) {
      const resolved = resolveProject(spec, scriptAbs) ?? await resolveRelativeModulePath(scriptAbs, spec, cwd)
      await acceptPath(resolved)
    }

    // 2. Dynamic module loads: resolve bounded template paths (`import(`./dir/prefix_${id}.js`)`),
    //    and flag any unresolved dynamic `import(...)` / `require(...)` for Layer 2 LLM discovery.
    const dynamicImportRe = /(?:^|[^\w$.])(?:import|require)\(\s*([^)\r\n]+?)\s*\)/g
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue
      for (const match of line.matchAll(dynamicImportRe)) {
        const arg = match[1]?.trim()
        if (!arg) continue
        if (/^(?:'[^'\r\n]+'|"[^"\r\n]+")$/.test(arg)) continue
        const staticBacktick = /^`([^`$\r\n]+)`$/.exec(arg)
        if (staticBacktick?.[1]) {
          const resolved = resolveProject(staticBacktick[1], scriptAbs) ?? await resolveRelativeModulePath(scriptAbs, staticBacktick[1], cwd)
          await acceptPath(resolved)
          continue
        }
        const templateArg = /^`([^`\r\n]*\$\{[^}\r\n]+\}[^`\r\n]*)`$/.exec(arg)
        if (templateArg?.[1]) {
          const { matches, tooBroad } = matchDynamicTemplateFiles(templateArg[1], scriptAbs, cwd, editableFiles)
          if (matches.length > 0) {
            for (const rel of matches) {
              if (editableKeys.has(pathKey(rel))) found.add(rel)
            }
          } else if (tooBroad || matches.length === 0) {
            hasUnresolvedDynamicLoad = true
          }
          continue
        }
        hasUnresolvedDynamicLoad = true
      }
    }
  }

  return {
    targets: [...found].sort((a, b) => a.localeCompare(b)).slice(0, MAX_DISCOVERED_TARGETS),
    referenceFiles: [...referenceSet].slice(0, MAX_REFERENCE_FILES),
    scriptExcerpts,
    referenceExcerpts,
    hasUnresolvedDynamicLoad,
  }
}

function parseDiscoverJson(rawText: string): {
  readonly canFixInLoop: boolean
  readonly targetFiles: readonly string[]
  readonly referenceFiles: readonly string[]
  readonly reason: string
} {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) {
    throw new Error('no JSON object found in discover_targets LLM response')
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  const canFixInLoop = parsed['canFixInLoop'] !== false
  const rawTargets = Array.isArray(parsed['targetFiles']) ? parsed['targetFiles'] : []
  const targetFiles = rawTargets
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => normSlash(item.trim()))
  const rawRefs = Array.isArray(parsed['referenceFiles']) ? parsed['referenceFiles'] : []
  const referenceFiles = rawRefs
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => normSlash(item.trim()))
  const reason = typeof parsed['reason'] === 'string' && parsed['reason'].trim().length > 0
    ? parsed['reason'].trim()
    : canFixInLoop ? 'Selected implementation targets from workspace inspection.' : 'Task requires investigation outside the bounded fix loop.'
  return { canFixInLoop, targetFiles, referenceFiles, reason }
}

export type TargetDiscoveryTrigger = 'no-editable-source' | 'check-script' | 'fail-fast-cascade'

export interface TargetDiscoveryOutcome {
  readonly targets: readonly string[]
  readonly newTargets: readonly string[]
  readonly referenceFiles: readonly string[]
  readonly canFixInLoop: boolean
  readonly reason?: string
  readonly source: 'static' | 'llm' | 'none'
  readonly usedLlm: boolean
  readonly usage?: LlmTokenUsage
}

/**
 * Precondition Collector Node #1 (`discover_targets`):
 * Fills missing target-file scope using 0-LLM script/workspace analysis first,
 * falling back to at most 1 bounded standalone JSON LLM call only when unresolved.
 */
export async function discoverTargetScope(options: {
  readonly cwd: string
  readonly commands: readonly string[]
  readonly checkResults: readonly CheckCommandResult[]
  readonly checkScripts: readonly string[]
  readonly currentImplFiles: readonly LocalizedSourceFile[]
  readonly existingTargets: readonly string[]
  readonly goal?: string
  readonly trigger: TargetDiscoveryTrigger
  readonly allowEditTests: boolean
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly llmClient?: OffloadLlmClient | (() => Promise<OffloadLlmClient>)
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<TargetDiscoveryOutcome> {
  const { cwd, checkScripts, currentImplFiles, allowEditTests, resolveAllowedFile, signal } = options
  const physicalCwd = await realpath(cwd)
  const workspaceFile = async (file: string) =>
    await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const existingKeys = new Set([
    ...currentImplFiles.map((f) => pathKey(f.file)),
    ...options.existingTargets.map((f) => pathKey(normSlash(f))),
  ])

  const editableFiles = await listEditableWorkspaceFiles({
    cwd, physicalCwd, allowEditTests, resolveAllowedFile, signal,
  })
  if (editableFiles.length === 0) {
    return { targets: [], newTargets: [], referenceFiles: [], canFixInLoop: true, source: 'none', usedLlm: false }
  }

  // Layer 1 (0-LLM): inspect local check scripts for static & bounded dynamic module imports + read-only data/spec refs
  const staticDiscovery = checkScripts.length > 0
    ? await discoverFromCheckScripts({
        cwd, physicalCwd, checkScripts, editableFiles, allowEditTests, resolveAllowedFile, signal,
      })
    : { targets: [], referenceFiles: [], scriptExcerpts: [], referenceExcerpts: [], hasUnresolvedDynamicLoad: false }

  const staticNew = staticDiscovery.targets.filter((file) => !existingKeys.has(pathKey(file)))
  const shouldUseLlm = Boolean(options.llmClient) && options.timeoutMs > 1_000 && !signal?.aborted && (
    (currentImplFiles.length === 0 && staticDiscovery.targets.length === 0)
    || (staticDiscovery.hasUnresolvedDynamicLoad && staticNew.length === 0)
    || (options.trigger === 'fail-fast-cascade' && staticNew.length === 0)
  )

  if (!shouldUseLlm) {
    return {
      targets: staticDiscovery.targets,
      newTargets: staticNew,
      referenceFiles: staticDiscovery.referenceFiles,
      canFixInLoop: true,
      source: staticDiscovery.targets.length > 0 ? 'static' : 'none',
      usedLlm: false,
    }
  }

  // Layer 2 (<= 1 bounded standalone JSON LLM call)
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`discover_targets LLM timed out after ${options.timeoutMs}ms`)), options.timeoutMs)
  if (typeof timer === 'object' && 'unref' in timer) timer.unref()

  try {
    const client = typeof options.llmClient === 'function' ? await options.llmClient() : options.llmClient
    controller.signal.throwIfAborted()
    if (!client) {
      return {
        targets: staticDiscovery.targets, newTargets: staticNew, referenceFiles: staticDiscovery.referenceFiles,
        canFixInLoop: true, source: staticDiscovery.targets.length > 0 ? 'static' : 'none', usedLlm: false,
      }
    }

    const promptParts: string[] = [
      `Trigger: ${options.trigger}`,
      `Verification commands:\n${options.commands.map((c) => `- ${c}`).join('\n')}`,
    ]
    if (options.goal?.trim()) {
      promptParts.push(`Goal: ${options.goal.trim().slice(0, 2_000)}`)
    }
    const failingOutputs = options.checkResults
      .filter((r) => !r.passed && !r.pending)
      .slice(0, 3)
      .map((r) => `Command: ${r.command} (exit=${r.exitCode ?? 'err'})\n${cleanBuildLog(r.rawOutput).cleaned.slice(-1_500)}`)
      .join('\n\n')
    if (failingOutputs) {
      promptParts.push(`## Failing Check Output\n${failingOutputs}`)
    }
    if (staticDiscovery.scriptExcerpts.length > 0) {
      const scriptsText = staticDiscovery.scriptExcerpts
        .slice(0, 2)
        .map((s) => `<check_script path="${s.file}">\n${s.content.slice(0, 4_000)}\n</check_script>`)
        .join('\n\n')
      promptParts.push(`## Read-Only Check Script(s)\n${scriptsText}`)
    }
    if (staticDiscovery.referenceExcerpts.length > 0) {
      const refsText = staticDiscovery.referenceExcerpts
        .slice(0, 2)
        .map((r) => `<reference_file path="${r.file}">\n${r.content}\n</reference_file>`)
        .join('\n\n')
      promptParts.push(`## Referenced Read-Only Data / Spec File(s)\n${refsText}`)
    }
    if (currentImplFiles.length > 0) {
      promptParts.push(`Already localized files: ${currentImplFiles.map((f) => f.file).join(', ')}`)
    }
    const shownFiles = editableFiles.slice(0, MAX_PROMPT_WORKSPACE_FILES)
    promptParts.push(
      `## Editable Workspace Files (${shownFiles.length} of ${editableFiles.length})\n`
      + shownFiles.map((f) => `- ${f}`).join('\n'),
    )

    const response = await client.complete({
      system: DISCOVER_SYSTEM_PROMPT,
      prompt: promptParts.join('\n\n'),
      responseMode: 'json',
      signal: controller.signal,
    })
    controller.signal.throwIfAborted()

    const plan = parseDiscoverJson(response.text)
    const merged = new Set<string>(staticDiscovery.targets)
    for (const candidate of plan.targetFiles) {
      const abs = resolveInsideCwd(candidate, cwd)
      if (!abs || !await workspaceFile(abs)) continue
      const rel = normSlash(relative(cwd, abs))
      if (!allowEditTests && isTestFilePath(rel)) continue
      if (resolveAllowedFile && !await resolveAllowedFile(abs)) continue
      merged.add(rel)
      if (merged.size >= MAX_DISCOVERED_TARGETS) break
    }
    const targets = [...merged].sort((a, b) => a.localeCompare(b))
    const targetKeys = new Set(targets.map(pathKey))
    const mergedRefs = new Set<string>(staticDiscovery.referenceFiles.filter((file) => !targetKeys.has(pathKey(file))))
    for (const candidate of plan.referenceFiles) {
      if (mergedRefs.size >= MAX_REFERENCE_FILES) break
      const abs = resolveInsideCwd(candidate, cwd)
      if (!abs || !await workspaceFile(abs)) continue
      const rel = normSlash(relative(cwd, abs))
      if (!isSafeReferencePath(rel) || targetKeys.has(pathKey(rel))) continue
      mergedRefs.add(rel)
    }
    const referenceFiles = [...mergedRefs].slice(0, MAX_REFERENCE_FILES)
    const newTargets = targets.filter((file) => !existingKeys.has(pathKey(file)))
    return {
      targets,
      newTargets,
      referenceFiles,
      canFixInLoop: plan.canFixInLoop,
      reason: plan.reason,
      source: 'llm',
      usedLlm: true,
      ...(response.usage ? { usage: response.usage } : {}),
    }
  } catch {
    signal?.throwIfAborted()
    return {
      targets: staticDiscovery.targets,
      newTargets: staticNew,
      referenceFiles: staticDiscovery.referenceFiles,
      canFixInLoop: true,
      source: staticDiscovery.targets.length > 0 ? 'static' : 'none',
      usedLlm: true,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export interface RequestedFilesOutcome {
  readonly addedEditable: readonly string[]
  readonly addedReference: readonly string[]
}

/**
 * Precondition Collector Node #3 (`fetch_requested_files`, 0-LLM):
 * Validates and classifies bounded workspace files requested on-demand by `generate_patch` (`needFiles`).
 * Editable source files join `expandedContextFiles`; read-only data/spec/test/check files join `referenceFiles`.
 */
export async function collectRequestedFiles(options: {
  readonly cwd: string
  readonly requestedFiles: readonly string[]
  readonly alreadyLoaded: readonly string[]
  readonly checkScripts: readonly string[]
  readonly allowEditTests: boolean
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly signal?: AbortSignal
}): Promise<RequestedFilesOutcome> {
  const { cwd, requestedFiles, allowEditTests, resolveAllowedFile, signal } = options
  if (requestedFiles.length === 0) return { addedEditable: [], addedReference: [] }

  const physicalCwd = await realpath(cwd)
  const workspaceFile = async (file: string) =>
    await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const loadedKeys = new Set(options.alreadyLoaded.map((f) => pathKey(normSlash(f))))
  const scriptKeys = new Set(options.checkScripts.map((f) => pathKey(normSlash(f))))
  const seen = new Set<string>()
  const addedEditable: string[] = []
  const addedReference: string[] = []

  for (const raw of requestedFiles.slice(0, MAX_REQUESTED_FILES)) {
    if (signal?.aborted) break
    const abs = resolveInsideCwd(raw.trim(), cwd)
    if (!abs || !await workspaceFile(abs)) continue
    const rel = normSlash(relative(cwd, abs))
    const key = pathKey(rel)
    if (loadedKeys.has(key) || seen.has(key) || !isSafeReferencePath(rel)) continue
    const text = await readFile(abs, { encoding: 'utf8', signal }).catch(() => undefined)
    if (text === undefined || text.includes('\u0000')) continue
    seen.add(key)

    const isCheckScript = scriptKeys.has(key)
    const isReadOnlyData = DATA_SPEC_EXT_RE.test(rel)
    const testBlocked = !allowEditTests && isTestFilePath(rel)
    const allowed = !isCheckScript && !isReadOnlyData && !testBlocked
      && (!resolveAllowedFile || Boolean(await resolveAllowedFile(abs)))

    if (allowed) {
      addedEditable.push(rel)
    } else {
      addedReference.push(rel)
    }
  }

  return { addedEditable, addedReference }
}

export interface ExpandContextOutcome {
  readonly expandedFiles: readonly string[]
  readonly source: '2-hop-import' | 'symbol-search' | 'none'
}

/**
 * Precondition Collector Node #2 (`expand_context`, 0-LLM):
 * Runs once after a rolled-back patch attempt to pull in deeper 2-hop implementation
 * dependencies and workspace declarations of failing anchor symbols.
 */
export async function expandDeepContext(options: {
  readonly cwd: string
  readonly implFiles: readonly LocalizedSourceFile[]
  readonly failingAssertions: readonly FailingAssertionItem[]
  readonly testContextFiles: readonly LocalizedSourceFile[]
  readonly existingExpanded: readonly string[]
  readonly allowEditTests: boolean
  readonly resolveAllowedFile?: (path: string) => Promise<string | undefined>
  readonly signal?: AbortSignal
}): Promise<ExpandContextOutcome> {
  const { cwd, implFiles, failingAssertions, testContextFiles, allowEditTests, resolveAllowedFile, signal } = options
  if (implFiles.length === 0) return { expandedFiles: [], source: 'none' }

  const physicalCwd = await realpath(cwd)
  const workspaceFile = async (file: string) =>
    await isPhysicalPath(cwd, physicalCwd, file).catch(() => false) && await isRegularFile(file)
  const resolveProject = createProjectModuleResolver(cwd)
  const alreadyLoaded = new Set<string>([
    ...implFiles.map((f) => pathKey(f.file)),
    ...options.existingExpanded.map((f) => pathKey(normSlash(f))),
  ])

  const importHits: string[] = []
  const importSeen = new Set<string>()
  const addImportHit = async (absPath: string | undefined): Promise<void> => {
    if (!absPath || !resolveInsideCwd(absPath, cwd) || !await workspaceFile(absPath)) return
    const rel = normSlash(relative(cwd, absPath))
    const key = pathKey(rel)
    if (alreadyLoaded.has(key) || importSeen.has(key)) return
    if (!allowEditTests && isTestFilePath(rel)) return
    if (resolveAllowedFile && !await resolveAllowedFile(absPath)) return
    importSeen.add(key)
    importHits.push(rel)
  }

  // Step A: Bounded 2-hop BFS of local imports from all currently loaded implementation files
  const importQueue: Array<{ absPath: string; depth: number }> = implFiles.map((impl) => ({
    absPath: impl.resolvedPath,
    depth: 0,
  }))
  const visitedForImports = new Set<string>(implFiles.map((impl) => pathKey(impl.resolvedPath)))
  while (importQueue.length > 0 && importHits.length < MAX_EXPANDED_CONTEXT_FILES && !signal?.aborted) {
    const current = importQueue.shift()!
    if (current.depth >= 2) continue
    let source: string
    try {
      source = (await readFile(current.absPath, { encoding: 'utf8', signal })).replace(/\r\n/g, '\n')
    } catch {
      continue
    }
    for (const spec of extractImportSpecifiers(source, current.absPath)) {
      const resolved = resolveProject(spec, current.absPath) ?? await resolveRelativeModulePath(current.absPath, spec, cwd)
      if (!resolved) continue
      const beforeCount = importHits.length
      await addImportHit(resolved)
      const resolvedKey = pathKey(resolved)
      if (importHits.length > beforeCount && !visitedForImports.has(resolvedKey) && current.depth + 1 < 2) {
        visitedForImports.add(resolvedKey)
        importQueue.push({ absPath: resolved, depth: current.depth + 1 })
      }
      if (importHits.length >= MAX_EXPANDED_CONTEXT_FILES) break
    }
  }

  // Step B: If we still have slots, search workspace files of matching extensions for missing anchor symbol declarations
  const symbolHits: Array<{ file: string; hits: number }> = []
  if (importHits.length < MAX_EXPANDED_CONTEXT_FILES && !signal?.aborted) {
    const symbols = extractFailureAnchorSymbols(failingAssertions, testContextFiles).slice(0, 10)
    if (symbols.length > 0) {
      const loadedLines = implFiles.flatMap((f) => f.content.split('\n'))
      const missingSymbols = symbols.filter((sym) => findSymbolAnchorLines(loadedLines, [sym]).length === 0)
      if (missingSymbols.length > 0) {
        const extSet = new Set(
          [...implFiles, ...testContextFiles].map((f) => extname(f.file).toLowerCase()).filter(Boolean),
        )
        const editable = await listEditableWorkspaceFiles({
          cwd, physicalCwd, allowEditTests, resolveAllowedFile, signal,
        })
        let scannedBytes = 0
        let scannedFiles = 0
        for (const rel of editable) {
          if (signal?.aborted || scannedFiles >= MAX_SYMBOL_SCAN_FILES || scannedBytes >= MAX_SYMBOL_SCAN_BYTES) break
          const key = pathKey(rel)
          if (alreadyLoaded.has(key) || importSeen.has(key)) continue
          if (extSet.size > 0 && !extSet.has(extname(rel).toLowerCase())) continue
          const abs = resolve(cwd, rel)
          let text: string
          try {
            text = await readFile(abs, { encoding: 'utf8', signal })
          } catch {
            continue
          }
          if (text.includes('\u0000')) continue
          scannedFiles += 1
          scannedBytes += text.length
          if (!missingSymbols.some((sym) => text.includes(sym))) continue
          const anchorLines = findSymbolAnchorLines(text.split('\n'), missingSymbols)
          if (anchorLines.length > 0) {
            symbolHits.push({ file: rel, hits: anchorLines.length })
          }
        }
        symbolHits.sort((a, b) => b.hits - a.hits || a.file.localeCompare(b.file))
      }
    }
  }

  const combined = [
    ...importHits.sort((a, b) => a.localeCompare(b)),
    ...symbolHits.map((entry) => entry.file),
  ].slice(0, MAX_EXPANDED_CONTEXT_FILES)

  const source = importHits.length > 0 ? '2-hop-import' : symbolHits.length > 0 ? 'symbol-search' : 'none'
  return { expandedFiles: combined, source }
}

export interface EnvironmentFailureDiagnosis {
  readonly category: 'missing-command' | 'missing-dependency' | 'environment-io' | 'external-service'
  readonly reason: string
}

function rootPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/')
    return scope && name ? `${scope}/${name}` : specifier
  }
  return specifier.split('/')[0] ?? specifier
}

async function readDeclaredNodeDependencies(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly names: ReadonlySet<string>; readonly hasNodeModules: boolean }> {
  const names = new Set<string>()
  const pkgPath = join(cwd, 'package.json')
  try {
    const parsed = JSON.parse(await readFile(pkgPath, { encoding: 'utf8', signal })) as Record<string, unknown>
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const section = parsed[field]
      if (section && typeof section === 'object' && !Array.isArray(section)) {
        for (const name of Object.keys(section)) names.add(name)
      }
    }
  } catch {
    // Ignore absent or malformed package.json
  }
  const hasNodeModules = await stat(join(cwd, 'node_modules')).then((s) => s.isDirectory(), () => false)
  return { names, hasNodeModules }
}

/**
 * 0-LLM pre-check fast-fail detector: catches clear non-code environment/external failures
 * (missing CLI/script, uninstalled declared dependency, OS permission/disk error, or unreachable
 * external DB/broker) so `offload_fix_loop` hands back to the main agent with 0 subagent LLM calls.
 */
export async function detectNonCodeEnvironmentFailure(
  checkResults: readonly CheckCommandResult[],
  cwd: string,
  signal?: AbortSignal,
): Promise<EnvironmentFailureDiagnosis | undefined> {
  const failing = checkResults.filter((r) => !r.passed && !r.pending)
  if (failing.length === 0) return undefined

  let pkgDeps: { readonly names: ReadonlySet<string>; readonly hasNodeModules: boolean } | undefined

  for (const result of failing) {
    if (signal?.aborted) break
    const cleaned = cleanBuildLog(result.rawOutput).cleaned
    if (!cleaned.trim()) continue
    const hasCodeFailure = CODE_ASSERTION_OR_COMPILER_RE.test(cleaned)

    if (!hasCodeFailure && !TEST_SUITE_SUMMARY_RE.test(cleaned)) {
      const cliMatch = MISSING_CLI_RE.exec(cleaned)
      if (cliMatch) {
        return {
          category: 'missing-command',
          reason: `Verification command or runner is missing (${cliMatch[0].trim().slice(0, 100)}); install the required tool or fix the command before repairing code.`,
        }
      }
    }

    if (!hasCodeFailure) {
      const pkgMatch = MISSING_NODE_PKG_RE.exec(cleaned)
      const missingSpec = pkgMatch?.[1] ?? pkgMatch?.[2]
      if (missingSpec && !missingSpec.startsWith('node:')) {
        pkgDeps ??= await readDeclaredNodeDependencies(cwd, signal)
        const pkgName = rootPackageName(missingSpec)
        if (pkgDeps.names.has(pkgName)) {
          return {
            category: 'missing-dependency',
            reason: `Declared dependency "${pkgName}" is not installed; install project dependencies before repairing code.`,
          }
        }
        if (!pkgDeps.hasNodeModules && pkgDeps.names.size > 0) {
          return {
            category: 'missing-dependency',
            reason: `Dependency "${pkgName}" cannot be resolved and node_modules is missing; install project dependencies first.`,
          }
        }
      }

      const permMatch = PERMISSION_OR_DISK_RE.exec(cleaned)
      if (permMatch) {
        return {
          category: 'environment-io',
          reason: `Environment filesystem/permission error (${permMatch[0].trim()}); resolve host permissions or disk space before repairing code.`,
        }
      }

      const svcMatch = EXTERNAL_SERVICE_RE.exec(cleaned)
      if (svcMatch) {
        return {
          category: 'external-service',
          reason: `External service or database is unreachable (${svcMatch[0].trim().slice(0, 100)}); start or configure the dependency before repairing code.`,
        }
      }
    }
  }

  return undefined
}
