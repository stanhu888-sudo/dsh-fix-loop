import { describe, expect, it } from 'vitest'
import {
  canonicalCheckKey, extractCleanVerificationCommand, extractPromptVerificationCommands,
  isFastStaticCheck, isSubsetCheckCommand, restrictsInferredChecks, shellWords,
} from '../src/dsh/shell-command.js'

describe('extractCleanVerificationCommand', () => {
  it('recognizes standard test, typecheck, lint, and custom check commands', () => {
    expect(extractCleanVerificationCommand('node --test')).toBe('node --test')
    expect(extractCleanVerificationCommand('node --test test/plugins.test.js')).toBe('node --test test/plugins.test.js')
    expect(extractCleanVerificationCommand('node check.js')).toBe('node check.js')
    expect(extractCleanVerificationCommand('node verify.mjs')).toBe('node verify.mjs')
    expect(extractCleanVerificationCommand('pnpm test')).toBe('pnpm test')
    expect(extractCleanVerificationCommand('npm run typecheck')).toBe('npm run typecheck')
    expect(extractCleanVerificationCommand('pytest -q')).toBe('pytest -q')
    expect(extractCleanVerificationCommand('python -m pytest -q')).toBe('python -m pytest -q')
    expect(extractCleanVerificationCommand('npx --no-install vitest run')).toBe('npx --no-install vitest run')
    expect(extractCleanVerificationCommand('cargo test --lib')).toBe('cargo test --lib')
    expect(extractCleanVerificationCommand('go test ./...')).toBe('go test ./...')
  })

  it('strips known PowerShell and Unix log-slicing suffixes', () => {
    expect(extractCleanVerificationCommand('node --test 2>&1 | Select-Object -Last 120')).toBe('node --test')
    expect(extractCleanVerificationCommand('node --test 2>&1 | Out-String')).toBe('node --test')
    expect(extractCleanVerificationCommand('node --test | Out-String -Width 200')).toBe('node --test')
    expect(extractCleanVerificationCommand('pnpm run test | tail -n 50')).toBe('pnpm run test')
    expect(extractCleanVerificationCommand('node --test 2>&1')).toBe('node --test')
  })

  it.each([
    'eslint src',
    'pnpm -C packages/api exec biome check src',
    'ruff check --output-format=concise src',
    'ruff format --check src',
    'golangci-lint run ./...',
    'cargo clippy --all-targets',
    'cargo check --workspace',
    'go build ./...',
    'go vet ./...',
    'python -m mypy src',
    'uv run pyright src',
    'vite build',
    'pnpm exec webpack build',
    'tsup src/main.ts',
    'semgrep scan --json --error',
    'terraform -chdir=infra validate -json',
    'terraform plan -detailed-exitcode',
    'helm template charts/app',
    'docker build -f Dockerfile .',
    'ajv validate -s schema.json -d examples.json',
    'node scripts/validate-openapi.mjs',
  ])('recognizes %s as a check', (command) => {
    expect(extractCleanVerificationCommand(command)).toBe(command)
  })

  it.each([
    'ruff format src',
    'biome check --write src',
    'eslint --fix src',
    'vite --host',
    'terraform apply',
    'terraform plan -out=deployment.plan',
    'helm template charts/app --output-dir charts/out',
    'docker build --push .',
    'pnpm dlx ruff check src',
    'tsc $unsafe',
    'node scripts/validate-openapi.mjs "unterminated',
  ])('ignores mutating and ambiguous invocations of %s', (command) => {
    expect(extractCleanVerificationCommand(command)).toBeUndefined()
  })

  it('leaves compound commands and validation pipes intact for the owning Agent', () => {
    expect(extractCleanVerificationCommand('cd sub; node --test 2>&1 | Select-Object -Last 80')).toBeUndefined()
    expect(extractCleanVerificationCommand('git status && pytest -q')).toBeUndefined()
    expect(extractCleanVerificationCommand('node check.js && pnpm test')).toBeUndefined()
    expect(extractCleanVerificationCommand('node check.js 2>&1 | grep expected')).toBeUndefined()
    expect(extractCleanVerificationCommand('node check.js > check.log')).toBeUndefined()
    expect(extractCleanVerificationCommand('node check.js\nnode --test')).toBeUndefined()
  })

  it('ignores non-verification shell commands', () => {
    expect(extractCleanVerificationCommand('git status')).toBeUndefined()
    expect(extractCleanVerificationCommand('ls -la')).toBeUndefined()
    expect(extractCleanVerificationCommand('node -e "console.log(1)"')).toBeUndefined()
    expect(extractCleanVerificationCommand('echo hello')).toBeUndefined()
    expect(extractCleanVerificationCommand('echo pnpm test')).toBeUndefined()
    expect(extractCleanVerificationCommand('   ')).toBeUndefined()
  })

  it('extracts non-negated companion verification commands from prompts and deduplicates aliases', () => {
    const prompt = [
      'Run `pnpm run typecheck` and fix callers until `pnpm test` and `pnpm run test` pass.',
      'Do not run `pytest` or `ruff check src`. Also ignore `git status`.',
    ].join(' ')
    expect(extractPromptVerificationCommands(prompt)).toEqual(['pnpm run typecheck', 'pnpm test'])
    expect(canonicalCheckKey(shellWords('pnpm test')!)).toBe(canonicalCheckKey(shellWords('pnpm run test')!))
    expect(isSubsetCheckCommand(shellWords('node --test test/plugins.test.js')!, shellWords('node --test')!)).toBe(true)
    expect(isSubsetCheckCommand(shellWords('node --test')!, shellWords('node --test test/plugins.test.js')!)).toBe(false)
    expect(isFastStaticCheck(shellWords('pnpm run typecheck')!)).toBe(true)
    expect(isFastStaticCheck(shellWords('ruff check src')!)).toBe(true)
    expect(isFastStaticCheck(shellWords('pnpm test')!)).toBe(false)
  })

  it('restricts inferred checks only when narrowing verification commands, not file paths', () => {
    expect(restrictsInferredChecks('Edit only `src/foo.ts` and fix CI.')).toBe(false)
    expect(restrictsInferredChecks('Only `src/utils/buffer.ts` changed; fix the failing checks.')).toBe(false)
    expect(restrictsInferredChecks('Run only `pnpm run typecheck`.')).toBe(true)
    expect(restrictsInferredChecks('Skip `pnpm test` for now.')).toBe(true)
    expect(restrictsInferredChecks('跳过 `pnpm test`。')).toBe(true)
    expect(restrictsInferredChecks('顺便改一下，只跑类型检查。')).toBe(true)
  })
})
