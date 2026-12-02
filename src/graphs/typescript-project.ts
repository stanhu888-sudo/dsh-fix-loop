import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { withinWorkspace, type WorkspaceFiles } from './scoped-files.js'

export function nearestWorkspaceFile(cwd: string, from: string, name: string): string | undefined {
  let dir = dirname(from)
  while (withinWorkspace(cwd, dir)) {
    const path = join(dir, name)
    if (existsSync(path)) return path
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

type ProjectOptions = {
  readonly baseUrl?: string
  readonly pathBase?: string
  readonly paths?: Record<string, unknown>
}

function parseJsonc(text: string) {
  const uncommented = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (token) => token.startsWith('"') ? token : ' ')
  return JSON.parse(uncommented.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|,(?=\s*[\]}])/g,
    (token) => token.startsWith('"') ? token : '')) as {
    extends?: unknown
    compilerOptions?: { baseUrl?: unknown; paths?: unknown }
  }
}

/** Resolve local TypeScript aliases from data files, including relative config inheritance. */
export function createProjectModuleResolver(cwd: string, workspace: WorkspaceFiles) {
  const configs = new Map<string, Promise<ProjectOptions | undefined>>()

  async function readOptions(file: string, visited: ReadonlySet<string>, budget: { remaining: number }): Promise<ProjectOptions | undefined> {
    if (visited.has(file) || visited.size >= 8 || budget.remaining-- <= 0) return undefined
    const raw = await workspace.read(file, undefined, 64 * 1024)
    if (!raw) return undefined
    try {
      const config = parseJsonc(raw)
      const options = config.compilerOptions
      const dir = dirname(file)
      let inherited: ProjectOptions = {}
      const chain = Array.isArray(config.extends) ? config.extends.slice(0, 8) : [config.extends]
      if (chain.length) {
        const nextVisited = new Set([...visited, file])
        for (const parent of chain) {
          if (typeof parent !== 'string' || !/^\.\.?[\\/]/.test(parent)) continue
          const path = resolve(dir, parent.endsWith('.json') ? parent : parent + '.json')
          inherited = { ...inherited, ...await readOptions(path, nextVisited, budget) }
        }
      }
      const paths = options?.paths && typeof options.paths === 'object' && !Array.isArray(options.paths)
        ? options.paths as Record<string, unknown> : undefined
      return {
        baseUrl: typeof options?.baseUrl === 'string' ? resolve(dir, options.baseUrl) : inherited.baseUrl,
        pathBase: paths ? dir : inherited.pathBase,
        paths: paths ?? inherited.paths,
      }
    } catch {
      return undefined
    }
  }

  async function resolveSource(path: string): Promise<string | undefined> {
    const stem = path.replace(/\.[cm]?[jt]sx?$/i, '')
    for (const candidate of [path, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.jsx'].map((ext) => stem + ext),
      ...['index.ts', 'index.tsx', 'index.js'].map((name) => join(path, name))]) {
      if (await workspace.file(candidate)) return candidate
    }
    return undefined
  }

  return async (specifier: string, from: string): Promise<string | undefined> => {
    if (!/\.[cm]?[jt]sx?$/i.test(from) || /^(?:[./\\]|node:)/.test(specifier)) return undefined
    const configFile = nearestWorkspaceFile(cwd, from, 'tsconfig.json')
    if (!configFile) return undefined
    let pending = configs.get(configFile)
    if (!pending) {
      pending = readOptions(configFile, new Set(), { remaining: 24 })
      configs.set(configFile, pending)
    }
    const config = await pending
    if (!config) return undefined
    const paths = config.paths ?? {}
    const patterns = Object.keys(paths).filter((pattern) => {
      if (!pattern.includes('*')) return pattern === specifier
      const [before, after, extra] = pattern.split('*')
      return extra === undefined && specifier.length >= before!.length + after!.length
        && specifier.startsWith(before!) && specifier.endsWith(after!)
    }).sort((a, b) => Number(a.includes('*')) - Number(b.includes('*')) || b.split('*')[0]!.length - a.split('*')[0]!.length)
    const match = patterns[0]
    if (match && Array.isArray(paths[match])) {
      const [before, after] = match.split('*')
      const wildcard = after === undefined ? '' : specifier.slice(before!.length, specifier.length - after.length)
      for (const target of paths[match].slice(0, 16)) {
        if (typeof target !== 'string') continue
        const path = await resolveSource(resolve(config.baseUrl ?? config.pathBase ?? dirname(configFile), target.replace('*', wildcard)))
        if (path) return path
      }
    }
    return config.baseUrl ? resolveSource(resolve(config.baseUrl, specifier)) : undefined
  }
}
