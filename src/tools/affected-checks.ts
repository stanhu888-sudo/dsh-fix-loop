import { execFile } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { runChecksSequentially } from '../graphs/fix-loop/checks.js'
import { workspaceWritePath } from '../graphs/scoped-files.js'

const git = promisify(execFile)
const packageName = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const scriptOrder = ['build', 'typecheck', 'test', 'lint']

interface Project {
  readonly path: string
  readonly name?: string
}

function within(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** Use pnpm's own workspace graph, including its dependency range and linking rules. */
export async function planAffectedChecks(cwd: string, signal: AbortSignal, deadlineAtMs: number) {
  const gitOptions = (directory: string) => ({ cwd: directory, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  let repository: string
  try {
    const { stdout } = await git('git', ['rev-parse', '--show-toplevel'], gitOptions(cwd))
    repository = await realpath(stdout.trim())
  } catch {
    signal.throwIfAborted()
    throw new ToolArgsError(['Affected checks require a Git worktree.'])
  }
  let root = await realpath(cwd)
  while (within(repository, root)) {
    const manifest = await stat(join(root, 'pnpm-workspace.yaml')).catch(() => undefined)
    if (manifest?.isFile()) break
    root = dirname(root)
    if (root === dirname(root)) throw new ToolArgsError(['No pnpm-workspace.yaml was found.'])
  }
  if (!within(repository, root)) throw new ToolArgsError(['No pnpm-workspace.yaml was found inside this Git worktree.'])

  const options = gitOptions(root)
  const { stdout: diff } = await git('git', ['diff', '--name-only', '-z', '--relative', '--no-renames', 'HEAD', '--', '.'], options)
  const { stdout: untracked } = await git('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], options)
  const changes = [...new Set((diff + untracked).split('\0').filter(Boolean))]
  if (!changes.length) return {
    root, changes, changedPackages: [], affectedPackages: [], missing: [], commands: [],
    workspaceWide: false, resolveAllowedFile: undefined,
  }

  async function list(selectors: string[] = []): Promise<Project[]> {
    const command = ['pnpm', '-r', ...selectors.map(name => '--filter=...' + name), 'list', '--depth', '-1', '--json'].join(' ')
    const { allPassed, results } = await runChecksSequentially([command], root, 30_000, signal, { deadlineAtMs })
    signal.throwIfAborted()
    const output = results[0]?.rawOutput.trim() ?? ''
    if (!allPassed) throw new Error('Could not list pnpm workspace packages: ' + output.slice(-400))
    const projects = JSON.parse(output) as Project[]
    if (!Array.isArray(projects) || projects.some(project => typeof project.path !== 'string')) {
      throw new Error('pnpm did not return a workspace package list.')
    }
    const physical: Project[] = []
    for (const project of projects) {
      const path = await realpath(project.path)
      if (!within(root, path)) throw new Error('Workspace package is outside the project root: ' + project.path)
      physical.push({ ...project, path })
    }
    return physical
  }

  const all = await list()
  if (!all.length) throw new ToolArgsError(['pnpm did not find any workspace packages.'])
  const deepestFirst = all.slice().sort((a, b) => b.path.length - a.path.length)
  const owners = changes.map(file => deepestFirst.find(project => within(project.path, resolve(root, file))))
  const changed = [...new Set(owners.filter((project): project is Project => Boolean(project)))]
  const names = changed.map(project => project.name ?? '')
  // A root-owned or unmapped input can change the behavior of any package.
  const workspaceWide = owners.some(project => !project || project.path === root)
    || names.some(name => !packageName.test(name) || all.filter(project => project.name === name).length !== 1)
    || names.join(' --filter=...').length > 6000
  const affected = workspaceWide ? all : await list(names)
  if (!workspaceWide && changed.some(project => !affected.some(candidate => candidate.path === project.path))) {
    throw new Error('pnpm did not select all changed workspace packages.')
  }

  const label = (project: Project) => project.name || relative(root, project.path).split(sep).join('/') || '.'
  const commands: string[] = []
  const missing: { name: string; manifest: string }[] = []
  const checked = new Set<string>()
  for (const project of affected) {
    const folder = relative(root, project.path).split(sep).join('/') || '.'
    // The check runner accepts shell commands. Keep package paths literal and portable.
    if (!/^[a-zA-Z0-9_.@ /-]+$/.test(folder)) throw new ToolArgsError(['Unsupported workspace package path: ' + folder])
    const { scripts } = JSON.parse(await readFile(join(project.path, 'package.json'), { encoding: 'utf8', signal }))
    const defined = (name: string) => typeof scripts?.[name] === 'string' && scripts[name].trim().length > 0
    // Refresh published declarations/artifacts before consumers run, even when check is read-only.
    const checks = (defined('check') ? ['build', 'check'] : scriptOrder).filter(defined)
    if (!checks.length) missing.push({ name: label(project), manifest: folder === '.' ? 'package.json' : `${folder}/package.json` })
    else checked.add(project.path)
    for (const check of checks) commands.push('pnpm -C "./' + folder + '" run ' + check)
  }
  return {
    root, changes, changedPackages: changed.map(label), affectedPackages: affected.map(label),
    missing, commands, workspaceWide,
    resolveAllowedFile: async (file: string) => {
      const path = resolve(root, file)
      const owner = deepestFirst.find(project => within(project.path, path))
      return owner && checked.has(owner.path) ? workspaceWritePath(root, path) : undefined
    },
  }
}
