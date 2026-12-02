import { isAbsolute } from 'node:path'
import { objectRecord, validateWorkflowRules, type ResolvedInterstepConfig, type ResolvedWorkflowRule } from '../config.js'
import { allowsCustomReplay, sameShellTarget, shellWords } from '../dsh/shell-command.js'
import { resolveScopedPath, type WorkspaceFiles } from '../graphs/scoped-files.js'
import { parseUnifiedDiff } from '../graphs/unified-diff.js'
import { localizeFailures } from '../graphs/verify-loop/localize.js'
import { collectSourceContext, renderSourceFile, unseenFiles, type ContextCandidate } from '../runtime/context.js'
import {
  afterAllEdits, EXIT_WORKFLOW,
  type InSessionWorkflow, type StepContext, type ShellCall, type WorkflowOutcome,
} from '../runtime/index.js'
import { diffCandidates, diffDirectory } from './diff-review.js'

const MAX_CHARS = 12_000
const MAX_FILES = 6

async function readWorkspaceRules(files: WorkspaceFiles, signal: AbortSignal): Promise<ResolvedWorkflowRule[]> {
  const raw = await files.read('.dsh-interstep.json', signal, 64 * 1024)
  if (!raw) return []
  try {
    const root = objectRecord(JSON.parse(raw.replace(/^\uFEFF/, '')))
    return root && Object.keys(root).length === 1 ? validateWorkflowRules(root.workflows) : []
  } catch {
    return []
  }
}

function createRule(rule: ResolvedWorkflowRule, allowReplay: boolean): InSessionWorkflow | undefined {
  const prefix = shellWords(rule.trigger.prefix)
  if (!rule.enabled || !prefix) return undefined
  return {
    id: rule.id,
    priority: rule.priority,
    trigger(step) {
      const initial = step.shells.find((call) => call.foreground && !call.issue && !call.clipped && call.exitCode !== null
        && (rule.trigger.exit === 'zero' ? call.exitCode === 0 : call.exitCode !== 0)
        && prefix.every((word, index) => word === call.words[index]))
      if (!initial) return undefined
      const replay = allowReplay && !step.readOnly && rule.afterEdit === 'replay-trigger' && allowsCustomReplay(initial)
      const label = `Workflow ${rule.id}`

      async function context(call: ShellCall, step: StepContext): Promise<string[]> {
        const candidates: ContextCandidate[] = []
        for (const relative of rule.preload?.files ?? []) {
          if (isAbsolute(relative)) continue
          const path = resolveScopedPath(step.files.root, relative)
          if (path) candidates.push({ path, reason: 'project workflow reference' })
        }
        if (rule.preload?.autoLocate === 'diff') {
          const diff = parseUnifiedDiff(call.output, call.truncated)
          const base = diffDirectory(call) ?? call.target.cwd
          if (diff.files.length) candidates.push(...await diffCandidates(diff, base, step))
        }
        const result = await collectSourceContext(candidates, step, MAX_FILES, MAX_CHARS - 1000)
        if (step.editing) await step.observe(call.exec, result.editable)
        if (rule.preload?.autoLocate !== 'errors' || call.exitCode === 0) return result.blocks

        const localized = await localizeFailures({
          cwd: call.target.cwd, signal: step.signal, checkResults: [{
            command: call.target.command, passed: false, exitCode: call.exitCode, timedOut: false, signalName: null,
            durationMs: 0, rawOutput: call.output, failureScore: 1, summaryLines: [],
          }],
        })
        const existing = new Set(candidates.map((candidate) => candidate.path))
        const sources = [...localized.implFiles, ...localized.testContextFiles].filter((source) => !existing.has(source.resolvedPath))
        let remaining = MAX_CHARS - 1000 - result.blocks.join('\n\n').length
        const editable = []
        for (const source of await unseenFiles(sources, step)) {
          if (result.blocks.length >= MAX_FILES) break
          const editableSource = step.editing && !source.isTestFile
          const block = renderSourceFile(step.files.root, source, source.isTestFile ? 'test_file' : editableSource ? 'file' : 'reference_file')
          if (block.length + 2 > remaining) continue
          result.blocks.push(block)
          remaining -= block.length + 2
          if (editableSource) editable.push(source)
        }
        await step.observe(call.exec, editable)
        return result.blocks
      }

      const manualPass = (call: ShellCall) => call.foreground && !call.issue && !call.clipped
        && call.exitCode === 0 && sameShellTarget(call.target, initial.target)
      let started = false
      return {
        async collect(step): Promise<WorkflowOutcome> {
          if (started) return { exit: step.shells.some(manualPass) }
          started = true
          if (!await step.inScope(initial)) return EXIT_WORKFLOW
          const blocks = await context(initial, step)
          return {
            exit: !replay,
            notice: blocks.length ? { summary: label, text: [label + ' context.', ...blocks].join('\n\n') } : undefined,
          }
        },
        ...(replay ? {
          async afterEdit(step: StepContext): Promise<WorkflowOutcome> {
            if (step.shells.some((call) => manualPass(call) && afterAllEdits(call, step.edits))
              || !step.takeCycle(rule.id, rule.maxCycles)) return EXIT_WORKFLOW
            const run = await step.replay(initial, true)
            const contexts = [...run.contexts]
            const check = run.check
            const summary = `${label} automatic check`
            if (!check) {
              return {
                exit: true,
                contexts,
                notice: { summary, text: `${summary} \`${initial.target.command.slice(0, 360)}\`: incomplete (${run.issue}).` },
              }
            }
            if (!check.passed) {
              const detail = check.summaryLines.slice(0, 3)
              const message = `${summary} \`${initial.target.command.slice(0, 360)}\`: FAIL (exit=${check.exitCode ?? 'unknown'}).`
              const blocks = await context({ ...initial, output: check.rawOutput, exitCode: check.exitCode }, step)
              return {
                exit: false,
                contexts,
                notice: { summary, text: [message, ...detail, ...blocks].join('\n\n') },
              }
            }
            const passed: Array<{ command: string; check: typeof check }> = [{ command: initial.target.command, check }]
            for (const nextCmd of rule.then ?? []) {
              if (step.signal.aborted) break
              if (step.hasPassedAfterEdits(nextCmd, initial.target.cwd)) continue
              const nextRun = await step.replayCommand(initial, nextCmd, true)
              contexts.push(...nextRun.contexts)
              if (!nextRun.check) {
                return {
                  exit: true,
                  contexts,
                  notice: { summary, text: `${summary} \`${nextCmd.slice(0, 360)}\`: incomplete (${nextRun.issue}).` },
                }
              }
              if (!nextRun.check.passed) {
                const detail = nextRun.check.summaryLines.slice(0, 3)
                const passedList = passed.map((p) => `\`${p.command.slice(0, 120)}\``).join(', ')
                const message = `${summary}: earlier gate(s) passed (${passedList}), \`${nextCmd.slice(0, 360)}\` FAIL (exit=${nextRun.check.exitCode ?? 'unknown'}).`
                const blocks = await context({ ...initial, output: nextRun.check.rawOutput, exitCode: nextRun.check.exitCode }, step)
                return {
                  exit: false,
                  contexts,
                  notice: { summary, text: [message, ...detail, ...blocks].join('\n\n') },
                }
              }
              passed.push({ command: nextCmd, check: nextRun.check })
            }
            if (passed.length === 1) {
              const detail = check.summaryLines.slice(0, 3)
              const message = `${summary} \`${initial.target.command.slice(0, 360)}\`: PASS (exit=${check.exitCode ?? 'unknown'}).`
              return { exit: true, contexts, notice: { summary, text: [message, ...detail].join('\n\n') } }
            }
            const lines = [`${summary} chain (${passed.length}/${passed.length} PASS):`]
            for (const item of passed) {
              lines.push(`- \`${item.command.slice(0, 240)}\`: PASS (exit=${item.check.exitCode ?? 'unknown'})`)
            }
            return { exit: true, contexts, notice: { summary, text: lines.join('\n') } }
          },
        } : {}),
      }
    },
  }
}

export async function projectWorkflows(config: ResolvedInterstepConfig, files: WorkspaceFiles, signal: AbortSignal) {
  const workspace = await readWorkspaceRules(files, signal)
  const configuredIds = new Set(config.workflows.map((rule) => rule.id))
  const discovered = workspace.filter((rule) => !configuredIds.has(rule.id))
  return [
    ...config.workflows.map((rule) => createRule(rule, true)),
    ...discovered.map((rule) => createRule(rule, config.allowWorkspaceReplay)),
  ].filter((workflow) => workflow !== undefined)
}
