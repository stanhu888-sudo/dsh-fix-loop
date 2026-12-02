import { describe, expect, it } from 'vitest'
import { extractCleanVerificationCommand } from '../src/dsh/shell-command.js'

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
})
