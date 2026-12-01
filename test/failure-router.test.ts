import { afterEach, describe, expect, it, vi } from 'vitest'
import { RecentFailedCheckCache, extractCleanVerificationCommand } from '../src/dsh/failure-router.js'
import { countFailuresInOutput, extractVerificationReceiptLines } from '../src/graphs/fix-loop/checks.js'

/**
 * The router's two regexes decide whether a shell call is a verification command and whether its
 * output carries failures. `node --test` used to be missing from both, so a plain `node --test`
 * run was neither routed nor cached — the router was blind to the runner the bench fixture uses.
 */

const TAP_FAILURE = [
  'TAP version 13',
  'not ok 2 - total sums prices',
  '  ---',
  '  error: |',
  '    Expected values to be strictly equal:',
  '  ---',
  '1..3',
  '# tests 3',
  '# pass 2',
  '# fail 1',
].join('\n')

const SPEC_FAILURE = [
  '✖ total sums prices (1.2ms)',
  'ℹ tests 3',
  'ℹ pass 2',
  'ℹ fail 1',
  'ℹ cancelled 0',
].join('\n')

const GREEN = ['TAP version 13', 'ok 1 - total sums prices', '1..3', '# tests 3', '# pass 3', '# fail 0'].join('\n')

describe('failure router command recognition', () => {
  it.each([
    ['node --test', 'node --test'],
    ['node --test test/cart.test.js', 'node --test test/cart.test.js'],
    ['node --test --test-reporter=tap stable.test.mjs', 'node --test --test-reporter=tap stable.test.mjs'],
    ['node --test 2>&1 | Select-Object -Last 150', 'node --test'],
    ['node --test; Write-Host done', 'node --test'],
    ['Get-ChildItem -Force | Select-Object Name; node check.js', 'node check.js'],
    ['ls && node scripts/verify.mjs 2>&1 | tail -n 40', 'node scripts/verify.mjs'],
    // A repository's own gate script is the most common shape in real projects, and it used to be
    // invisible: `node check.js` matched nothing, so the router never offered to delegate.
    ['node check.js', 'node check.js'],
    ['node .\\check.js', 'node .\\check.js'],
    ['node check.js; Write-Output "[exit: $LASTEXITCODE]"', 'node check.js'],
    ['node scripts/verify.mjs', 'node scripts/verify.mjs'],
    ['node gate.js', 'node gate.js'],
    ['node build.mjs', 'node build.mjs'],
    ['node test/unit.test.js', 'node test/unit.test.js'],
  ])('treats %s as a verification command', (raw, expected) => {
    expect(extractCleanVerificationCommand(raw)).toBe(expected)
  })

  it('still rejects commands that verify nothing', () => {
    expect(extractCleanVerificationCommand('node -e "console.log(1)"')).toBeUndefined()
    expect(extractCleanVerificationCommand('git status --short')).toBeUndefined()
    // A long-running app is not a check, even though it is a node script.
    expect(extractCleanVerificationCommand('node server.js')).toBeUndefined()
    expect(extractCleanVerificationCommand('node app.js')).toBeUndefined()
  })
})

describe('failure router output classification', () => {
  it.each([
    ['TAP reporter', TAP_FAILURE],
    ['spec reporter', SPEC_FAILURE],
  ])('caches a failing `node --test` run (%s) for the repair graph', (_label, output) => {
    const cache = new RecentFailedCheckCache()
    cache.recordFailure('session-1', 'C:/repo', 'node --test', output, 1)
    const fresh = cache.getFreshMap('session-1', 'C:/repo', ['node --test'])
    expect(fresh.size).toBe(1)
    expect(fresh.get('node --test')?.exitCode).toBe(1)
  })

  it('does not cache a green run as a failure', () => {
    const cache = new RecentFailedCheckCache()
    cache.recordFailure('session-2', 'C:/repo', 'node --test', GREEN, 0)
    expect(cache.getFreshMap('session-2', 'C:/repo', ['node --test']).size).toBe(0)
  })

  it.each([
    ['TAP reporter', TAP_FAILURE, 1],
    ['spec reporter', SPEC_FAILURE, 1],
  ])('counts failures from the `node --test` summary (%s)', (_label, output, expected) => {
    expect(countFailuresInOutput(output, false)).toBe(expected)
  })

  it('never reports the `# fail 0` summary as a failure count', () => {
    // A green run still yields the floor of 1 when the caller insists the run failed, but the
    // summary line itself must not be parsed as a count of zero failures.
    expect(countFailuresInOutput(GREEN, true)).toBe(0)
  })

  it('surfaces the `node --test` summary in the receipt', () => {
    const passingRows = Array.from({ length: 6 }, (_, index) => [
      `ok ${index + 1} - example ${index + 1}`, '  ---', `  duration_ms: ${index + 1}.25`, '  ...',
    ].join('\n'))
    const lines = extractVerificationReceiptLines([...passingRows, TAP_FAILURE].join('\n'))
    expect(lines).toContain('# fail 1')
    expect(lines.some(line => line.startsWith('duration_ms:'))).toBe(false)
  })
})

/**
 * The cache exists so `offload_fix_loop` does not re-run a check that just failed. Two properties
 * matter to callers: the window is short and bounded, and any write invalidates it immediately.
 */
describe('RecentFailedCheckCache freshness window', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const CWD = 'C:/repo'
  const COMMAND = 'node --test'

  function freshCache(): RecentFailedCheckCache {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const cache = new RecentFailedCheckCache()
    cache.recordFailure('session-1', CWD, COMMAND, TAP_FAILURE, 1)
    return cache
  }

  it('serves a failure recorded 59.9 s ago', () => {
    const cache = freshCache()
    vi.setSystemTime(Date.now() + 59_900)
    const fresh = cache.getFreshMap('session-1', CWD, [COMMAND])
    expect(fresh.size).toBe(1)
    expect(fresh.get(COMMAND)?.exitCode).toBe(1)
    expect(fresh.get(COMMAND)?.passed).toBe(false)
  })

  it('still serves the failure at exactly 60 s and drops it one millisecond later', () => {
    const cache = freshCache()
    vi.setSystemTime(Date.now() + 60_000)
    expect(cache.getFreshMap('session-1', CWD, [COMMAND]).size).toBe(1)
    vi.setSystemTime(Date.now() + 1)
    expect(cache.getFreshMap('session-1', CWD, [COMMAND]).size).toBe(0)
    // The expired entry is dropped, not merely filtered: asking again much later stays empty.
    vi.setSystemTime(Date.now() + 1_000)
    expect(cache.getFreshMap('session-1', CWD, [COMMAND]).size).toBe(0)
  })

  it('matches the command after trimming surrounding whitespace', () => {
    const cache = freshCache()
    vi.setSystemTime(Date.now() + 1_000)
    expect(cache.getFreshMap('session-1', CWD, [`  ${COMMAND}  `]).size).toBe(1)
  })

  it('keeps sessions apart and only forgets the session that was invalidated', () => {
    const cache = freshCache()
    cache.recordFailure('session-2', CWD, COMMAND, TAP_FAILURE, 1)
    vi.setSystemTime(Date.now() + 1_000)

    cache.invalidate('session-1')
    expect(cache.getFreshMap('session-1', CWD, [COMMAND]).size).toBe(0)
    expect(cache.getFreshMap('session-2', CWD, [COMMAND]).size).toBe(1)
  })

  it('forgets a single command without dropping the session', () => {
    const cache = freshCache()
    cache.recordFailure('session-1', CWD, 'pnpm test', TAP_FAILURE, 1)
    vi.setSystemTime(Date.now() + 1_000)

    cache.forgetFailure('session-1', CWD, COMMAND)
    expect(cache.getFreshMap('session-1', CWD, [COMMAND]).size).toBe(0)
    expect(cache.getFreshMap('session-1', CWD, ['pnpm test']).size).toBe(1)
  })

  it('never caches a run whose output carries no diagnostic evidence', () => {
    const cache = freshCache()
    cache.recordFailure('session-1', CWD, 'git status', 'On branch main\nnothing to commit', 1)
    expect(cache.getFreshMap('session-1', CWD, ['git status']).size).toBe(0)
  })
})
