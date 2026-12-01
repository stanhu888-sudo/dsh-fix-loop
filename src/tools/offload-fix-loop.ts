import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import type { CheckHistory } from '../dsh/check-history.js'
import type { RecentFailedCheckCache } from '../dsh/failure-router.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runFixLoop } from '../graphs/fix-loop/index.js'
import type { FileOperation } from '../graphs/fix-loop/types.js'
import type { OffloadLlmClient } from '../llm/client.js'
import { planAffectedChecks } from './affected-checks.js'
import { loadCheckPreset } from './check-presets.js'
import { resolveOffloadToolContext, resolveOffloadToolCwd } from './context.js'

/**
 * Primary DSH tool offloading the entire diagnose -> localize -> patch -> re-verify
 * engineering loop into a sequential, transactional, isolated StateGraph.
 */
export function createOffloadFixLoopTool(
  ctx: Context,
  config: ResolvedOffloadConfig,
  failedCheckCache?: RecentFailedCheckCache,
  checkHistory?: CheckHistory,
) {
  return defineTool({
    name: 'offload_fix_loop',
    description:
      'Run project checks or repair failures in a sequential loop with rollback. '
      + 'Choose explicit commands or a project preset. Use verify mode to check and report, and change mode to make requested edits even when the checks pass. '
      + 'Use affected: true to select checks from current Git changes and their consumers in a pnpm workspace. It defaults to verify. '
      + 'Finish directly from a passing receipt that covers the requested scope.',
    parameters: {
      commands: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exact verification commands to run in order. Supply commands or preset.',
      },
      preset: {
        type: 'string',
        description: 'Name of a check preset in .dsh-fix-loop.json (or .dsh-offload.json) at the project root, such as "check".',
      },
      affected: {
        type: 'boolean',
        description: 'Plan workspace package checks from staged, unstaged and non-ignored untracked Git changes. Use in place of commands or preset.',
      },
      mode: {
        type: 'string',
        enum: ['verify', 'repair', 'change'] as const,
        description: 'Verify checks, repair failures, or implement a requested change even on a passing baseline. Presets default to verify and explicit commands default to repair.',
      },
      goal: {
        type: 'string',
        description: 'Concise description of what must be fixed and any constraints (e.g. "Fix all implementation regressions without modifying test files").',
      },
      targetFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional relative paths or directories of suspected implementation files (automatically discovered from failing stacks, imports, and verification scripts if omitted).',
      },
      focusedCommands: {
        type: 'object', additionalProperties: true,
        description: 'Optional fast check commands keyed by workspace-relative failing test file. Always followed by the full check suite.',
      },
      fileOperations: {
        type: 'array', description: 'Exact set of required and authorized creations, deletions or renames. A rename needs file (source) and to (destination).',
        items: { type: 'object', additionalProperties: false, properties: {
          op: { type: 'string', enum: ['create', 'delete', 'rename'] as const, required: true },
          file: { type: 'string', required: true },
          to: { type: 'string' },
        } },
      },
      allowEditTests: {
        type: 'boolean',
        description: 'Allow editing test files and directly invoked Node check, verify, or gate scripts in repair mode. Defaults to false.',
      },
      maxIterations: {
        type: 'integer',
        description: 'Maximum iterations in repair mode (default: 5, max: 8).',
      },
      cwd: {
        type: 'string',
        description: 'Optional project root directory (defaults to the active session workspace).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string', required: true },
          resolved: { type: 'boolean', required: true },
          iterations: { type: 'integer', required: true },
          llmCalls: { type: 'integer', required: true },
          reusedCachedFailures: { type: 'integer', required: true },
          modifiedFiles: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          initialFailureScore: { type: 'integer', required: true },
          finalFailureScore: { type: 'integer', required: true },
          snapshotDiff: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
      presentationMeta: (_args, value) => value.snapshotDiff ? { snapshotDiff: value.snapshotDiff } : null,
    },
    isConcurrencySafe: () => false,
    timeoutMs: config.fixLoop.timeoutMs,
    async execute(args, exec) {
      const startedAtMs = performance.now()
      const preset = args.preset?.trim()
      if ([args.preset !== undefined, args.commands !== undefined, args.affected === true].filter(Boolean).length !== 1) {
        throw new ToolArgsError(['Supply exactly one of `commands`, `preset`, or `affected: true`.'])
      }
      if (preset === '') throw new ToolArgsError(['`preset` must be a non-empty name.'])

      let effectiveCwd = resolve(resolveOffloadToolCwd(ctx, exec, args.cwd))
      const mode = args.mode ?? (preset === undefined && !args.affected ? 'repair' : 'verify')
      if (args.affected && (mode === 'change' || args.fileOperations?.length || args.focusedCommands)) {
        throw new ToolArgsError(['Affected checks support verify and repair with the generated workspace commands.'])
      }
      if (mode === 'change' && !args.goal?.trim()) throw new ToolArgsError(['Change mode requires a non-empty goal.'])
      const fileOperations: FileOperation[] = (args.fileOperations ?? []).map(({ op, file, to }) => {
        if (!file.trim() || (op === 'rename' ? !to?.trim() : to !== undefined)) {
          throw new ToolArgsError(['Each file operation needs a file. Supply to only for a rename.'])
        }
        return op === 'rename' ? { op, file, to: to! } : { op, file }
      })
      const focusedCommands: Record<string, string> = Object.create(null)
      for (const [file, command] of Object.entries(args.focusedCommands ?? {})) {
        if (typeof command !== 'string' || !command.trim()) throw new ToolArgsError(['focusedCommands values must be non-empty commands.'])
        focusedCommands[file] = command.trim()
      }
      const plan = args.affected ? await planAffectedChecks(
        effectiveCwd,
        AbortSignal.any([exec.signal, AbortSignal.timeout(config.fixLoop.timeoutMs)]),
        startedAtMs + config.fixLoop.timeoutMs,
      ) : undefined
      if (plan) effectiveCwd = plan.root
      const changedPaths = plan?.changes.slice(0, 5).map(path => JSON.stringify(path)) ?? []
      const scope = plan ? [
        ...(changedPaths.length ? [
          'Git paths used for selection: ' + changedPaths.join(', ')
            + (plan.changes.length > changedPaths.length ? ` (${plan.changes.length - changedPaths.length} more)` : ''),
        ] : []),
        'Changed packages: ' + (plan.changedPackages.join(', ') || 'none'),
        'Affected packages: ' + (plan.affectedPackages.join(', ') || 'none') + ' (pnpm workspace dependency graph)',
        ...(plan.workspaceWide ? ['Workspace-wide selection because a changed path or package cannot be safely scoped.'] : []),
        ...(plan.missing.length ? [
          'Packages without checks: ' + plan.missing.map(({ name, manifest }) => `${name} (\`${manifest}\`)`).join(', ')
            + ' — no build, check, typecheck, test, or lint script declared in these manifests',
        ] : []),
      ] : []
      const coverageIncomplete = Boolean(plan?.missing.length)
      const commands = plan?.commands ?? (preset === undefined
        ? (args.commands ?? []).map((command) => command.trim()).filter(Boolean)
        : await loadCheckPreset(effectiveCwd, preset, exec.signal))
      if (commands.length === 0) {
        if (plan) return {
          report: [
            '[Offload Fix Loop] ' + (plan.changes.length
              ? 'COVERAGE INCOMPLETE — No checks were defined for the affected packages.'
              : 'NO CHANGES — No current Git changes were found.'),
            `Working directory: \`${effectiveCwd}\``,
            ...scope,
          ].join('\n'),
          resolved: false, iterations: 0, llmCalls: 0, reusedCachedFailures: 0, modifiedFiles: [],
          initialFailureScore: 0, finalFailureScore: 0,
        }
        throw new ToolArgsError(['`commands` must include at least one non-empty verification command'])
      }

      let repairClient: Promise<OffloadLlmClient> | undefined
      const getRepairClient = () => {
        repairClient ??= resolveOffloadToolContext(
          ctx, config, exec, effectiveCwd, 'offload-fix-loop', config.fixLoop.inheritParentContext,
        ).then((context) => context.llmClient)
        return repairClient
      }

      const sessionKey = exec.agent?.session?.id ?? '__default__'
      const initialCachedChecks = mode === 'repair' && !plan
        ? failedCheckCache?.getFreshMap(sessionKey, effectiveCwd, commands)
        : undefined

      const run = await runFixLoop({
        input: {
          cwd: effectiveCwd,
          commands,
          mode,
          ...(args.goal ? { goal: args.goal } : {}),
          ...(args.targetFiles && args.targetFiles.length > 0 ? { targetFiles: args.targetFiles } : {}),
          ...(fileOperations.length ? { fileOperations } : {}),
          ...(Object.keys(focusedCommands).length ? { focusedCommands } : {}),
          allowEditTests: args.allowEditTests ?? false,
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          observeFiles: (paths, deleted) => observeFilesInSession(ctx, exec, paths, effectiveCwd, deleted),
          ...(initialCachedChecks && initialCachedChecks.size > 0 ? { initialCachedChecks } : {}),
        },
        config,
        receipt: { scope, coverageIncomplete },
        resolveAllowedFile: plan?.resolveAllowedFile,
        llmClient: mode === 'verify' ? undefined : getRepairClient,
        signal: exec.signal,
        startedAtMs,
      })

      const stats = run.state.stats
      if (!run.state.focusedCheckResults?.length && !run.state.incompleteChecks?.length) {
        checkHistory?.stage(exec, effectiveCwd, run.state.checkResults)
      }
      return {
        report: run.state.report,
        resolved: stats?.resolved ?? (run.state.allPassed && !coverageIncomplete),
        iterations: stats?.iterations ?? run.state.iteration,
        llmCalls: stats?.llmCalls ?? run.state.llmCalls,
        reusedCachedFailures: stats?.reusedCachedFailures ?? 0,
        modifiedFiles: [...run.state.modifiedFilesMap.values()].map((m) => m.file),
        initialFailureScore: stats?.initialFailureScore ?? run.state.initialFailureScore,
        finalFailureScore: stats?.finalFailureScore ?? run.state.currentFailureScore,
        ...(run.state.receiptDiff ? { snapshotDiff: run.state.unifiedDiff } : {}),
      }
    },
  })
}
