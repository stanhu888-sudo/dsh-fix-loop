import { isAbsolute, relative, sep } from 'node:path'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { CheckCommandResult } from '../graphs/fix-loop/types.js'

interface CheckRun {
  readonly command: string
  readonly passed: boolean
  readonly exitCode: number
}

interface Observation extends CheckRun {
  readonly cwd: string
  notice?: 'edit' | 'unknown'
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

/** Session history for reporting only. The repair cache has its own TTL and invalidation. */
export class CheckHistory {
  private readonly sessions = new Map<string, Map<string, Observation>>()
  private readonly completed = new WeakMap<ToolExecution, { cwd: string; runs: readonly CheckRun[] }>()

  stage(exec: ToolExecution, cwd: string, results: readonly CheckCommandResult[]): void {
    const runs = results.flatMap(({ command, passed, exitCode, pending, timedOut, signalName, observation }) =>
      exitCode === null || pending || timedOut || signalName || observation ? [] : [{ command, passed, exitCode }])
    this.completed.set(exec, { cwd, runs })
  }

  take(exec: ToolExecution) {
    const run = this.completed.get(exec)
    this.completed.delete(exec)
    return run
  }

  remember(session: string, cwd: string, runs: readonly CheckRun[]): void {
    if (!runs.length) return
    const entries = this.sessions.get(session) ?? new Map<string, Observation>()
    this.sessions.delete(session)
    this.sessions.set(session, entries)
    if (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value!)
    for (const run of runs) {
      const key = JSON.stringify([process.platform === 'win32' ? cwd.toLowerCase() : cwd, run.command])
      entries.delete(key)
      entries.set(key, { ...run, cwd })
      if (entries.size > 12) entries.delete(entries.keys().next().value!)
    }
  }

  afterChange(session: string, workspace: string, paths: readonly string[] | undefined, skip?: { cwd: string; runs: readonly CheckRun[] }): string | undefined {
    const entries = this.sessions.get(session)
    if (!entries) return
    const lines: string[] = []
    const kind = paths ? 'edit' : 'unknown'
    for (const check of Array.from(entries.values()).reverse()) {
      if (check.notice === 'edit' || check.notice === kind) continue
      if (skip && relative(skip.cwd, check.cwd) === '' && skip.runs.some(run => run.command === check.command)) continue
      const changed = paths?.filter(path => contains(check.cwd, path) || (contains(workspace, check.cwd) && contains(workspace, path)))
      if (changed && !changed.length) continue
      check.notice = kind
      if (lines.length >= 4) continue
      const status = check.passed ? 'passed'
        : check.exitCode === 0 ? 'reported failure despite exit 0' : 'failed (exit ' + check.exitCode + ')'
      const scope = changed
        ? 'Observed later file changes in ' + changed.slice(0, 3).map(path => JSON.stringify((relative(workspace, path) || path).slice(0, 180))).join(', ')
          + (changed.length > 3 ? ' and ' + (changed.length - 3) + ' more' : '') + '. This result predates those changes.'
        : 'Current applicability unknown after a tool call whose workspace writes were not tracked.'
      lines.push('- ' + JSON.stringify(check.command.slice(0, 280)) + ' in ' + JSON.stringify(check.cwd.slice(0, 240)) + ' last ' + status + '. ' + scope)
    }
    if (lines.length) return '[dsh-fix-loop] Earlier project checks\n' + lines.join('\n')
  }
}
