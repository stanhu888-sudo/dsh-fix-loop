import { describe, expect, it } from 'vitest'
import { cleanBuildLog, parseAndClusterErrors } from '../src/index.js'

describe('cleanBuildLog', () => {
  it('strips ANSI escapes, spinner carriage returns, and passing-test noise', () => {
    const raw = [
      '\x1B[32m✓\x1B[39m src/a.test.ts (3 tests) 12ms',
      '\x1B[32m✓\x1B[39m src/b.test.ts (5 tests) 18ms',
      'Downloading pkg-1\rDownloading pkg-2\rDone',
      'Packages: +42',
      '++++++++++++++++++++++++++++++++++++++++++',
      '\x1B[31msrc/app.ts(14,7): error TS2307: Cannot find module \'./missing.js\'.\x1B[39m',
    ].join('\n')

    const res = cleanBuildLog(raw)
    expect(res.cleaned).not.toContain('\x1B[')
    expect(res.cleaned).not.toContain('src/a.test.ts')
    expect(res.cleaned).not.toContain('Packages: +42')
    expect(res.cleaned).toContain("src/app.ts(14,7): error TS2307: Cannot find module './missing.js'.")
    expect(res.droppedNoiseLines).toBeGreaterThanOrEqual(3)
  })
})

describe('parseAndClusterErrors (multi-toolchain)', () => {
  it('parses TypeScript errors, deduplicates repeats, and ranks import/syntax root causes above cascade errors', () => {
    const log = [
      "src/consumer1.ts(10,3): error TS2339: Property 'foo' does not exist on type 'never'.",
      "src/consumer2.ts(22,3): error TS2339: Property 'bar' does not exist on type 'never'.",
      "src/consumer3.ts(35,3): error TS2339: Property 'baz' does not exist on type 'never'.",
      "src/core.ts:5:21 - error TS2307: Cannot find module './schema.js' or its corresponding type declarations.",
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('typescript')
    expect(parsed.parsedErrorCount).toBe(4)
    // Root-cause dependency-import TS2307 should outrank the 3 cascading TS2339 errors!
    expect(parsed.clusters[0]?.code).toBe('TS2307')
    expect(parsed.clusters[0]?.category).toBe('dependency-import')
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: 'src/core.ts', line: 5, column: 21 })
    // The 3 TS2339 errors with normalized string literals should deduplicate into 1 cluster with count 3
    expect(parsed.clusters[1]?.code).toBe('TS2339')
    expect(parsed.clusters[1]?.count).toBe(3)
  })

  it('parses Vitest/Jest assertion failures and captures user code stack location', () => {
    const log = [
      'FAIL src/calc.test.ts > Calculator > adds positive numbers',
      'AssertionError: expected 5 to be 4',
      ' ❯ src/calc.test.ts:18:22',
      '    at node_modules/vitest/dist/runner.js:120:10',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('vitest-jest')
    expect(parsed.clusters[0]?.category).toBe('test-assertion')
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: 'src/calc.test.ts', line: 18, column: 22 })
  })

  it.each([
    ['Expected', 'Received'],
    ['Expected substring', 'Received string'],
  ])('keeps TypeScript-looking assertion details out of diagnostics (%s)', (expected, received) => {
    const raw = [
      ' FAIL  test/log.test.ts > contains the expected diagnostic',
      "AssertionError: expected 'src/input.ts:1:4 - error TS2322: examp…' to contain 'src/app.ts(14,7): error TS2307: Canno…'",
      '',
      expected + ': "src/app.ts(14,7): error TS2307: Cannot find module \'./missing.js\'."',
      received + ': "src/input.ts:1:4 - error TS2322: example"',
      '',
      ' ❯ test/log.test.ts:2:26',
      '      2|   expect(output).toContain("src/app.ts(14,7): error TS2307: Ca…',
      '⎯⎯⎯[1/2]⎯',
      '',
      ' FAIL  test/log.test.ts > compares two compiler output strings',
      'AssertionError: expected two compiler output strings to match',
      '',
      '- Expected',
      '+ Received',
      '',
      '  src/common.ts(1,4): error TS2307: common diagnostic',
      '- src/expected.ts(2,3): error TS2322: example',
      '+ src/actual.ts(2,3): error TS2322: example',
      '',
      ' ❯ test/log.test.ts:6:64',
      '⎯⎯⎯[2/2]⎯',
      '',
      'F:\\workspace with spaces\\src\\real.ts:5:21 - error TS2322: real diagnostic',
    ].join('\n')

    const parsed = parseAndClusterErrors(cleanBuildLog(raw).cleaned)
    expect(parsed.parsedErrorCount).toBe(3)
    expect(parsed.clusters).toMatchObject([
      { toolchain: 'typescript', code: 'TS2322', locations: [{ file: 'F:\\workspace with spaces\\src\\real.ts', line: 5, column: 21 }] },
      { toolchain: 'vitest-jest', category: 'test-assertion', locations: [{ file: 'test/log.test.ts', line: 2, column: 26 }] },
      { toolchain: 'vitest-jest', category: 'test-assertion', locations: [{ file: 'test/log.test.ts', line: 6, column: 64 }] },
    ])
  })

  it('parses Vitest v5 leading-space project failures while stripping passing-test stderr noise', () => {
    const raw = [
      'stderr | src/utils/mount.test.ts > app.mount() > expected 500',
      'Error: mount(): Duplicate path parameter "id" in "/mount/:id/:id/*".',
      '    at getPathPrefixLength (src/utils/mount.ts:33:15)',
      '',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯',
      '',
      ' FAIL   main  src/utils/cookie.test.ts > Set cookie > Should serialize cookie with maxAge is 0',
      "AssertionError: expected 'great_cookie=banana' to be 'great_cookie=banana; Max-Age=0'",
      ' ❯ src/utils/cookie.test.ts:355:24',
      '',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯',
      '',
      ' FAIL   main  src/helper/cookie/index.test.ts > Delete cookie > Delete cookie',
      "AssertionError: expected 'a=; Path=/' to be 'a=; Max-Age=0; Path=/'",
      ' ❯ src/helper/cookie/index.test.ts:403:23',
    ].join('\n')

    const cleaned = cleanBuildLog(raw)
    expect(cleaned.cleaned).not.toContain('Duplicate path parameter')

    const parsed = parseAndClusterErrors(cleaned.cleaned)
    expect(parsed.detectedToolchain).toBe('vitest-jest')
    expect(parsed.parsedErrorCount).toBe(2)
    expect(parsed.clusters[0]?.locations[0]).toEqual({
      file: 'src/utils/cookie.test.ts',
      line: 355,
      column: 24,
    })
  })

  it('captures custom Vitest error classes, impl stack frames, and keeps distinct failing tests separate', () => {
    const raw = [
      ' FAIL   main  src/utils/jwt/jwt.test.ts > JWT > sign without alg',
      'JwtAlgorithmNotImplemented: undefined is not an implemented algorithm',
      ' ❯ getKeyAlgorithm src/utils/jwt/jws.ts:222:13',
      ' ❯ Module.sign src/utils/jwt/jwt.ts:83:31',
      ' ❯ src/utils/jwt/jwt.test.ts:134:27',
      '⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯',
      ' FAIL   main  src/helper/cookie/index.test.ts > signed cookie invalid',
      "AssertionError: expected null to be 'INVALID'",
      ' ❯ src/helper/cookie/index.test.ts:124:20',
      '⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯',
      ' FAIL   main  src/middleware/cors/index.test.ts > maxAge zero',
      "AssertionError: expected null to be '0'",
      ' ❯ src/middleware/cors/index.test.ts:210:20',
    ].join('\n')

    const parsed = parseAndClusterErrors(raw, 10)
    expect(parsed.clusters).toHaveLength(3)
    const jwtCluster = parsed.clusters.find((c) => c.locations[0]?.file === 'src/utils/jwt/jwt.test.ts')
    expect(jwtCluster?.message).toBe('JwtAlgorithmNotImplemented: undefined is not an implemented algorithm')
    expect(jwtCluster?.locations.map((l) => `${l.file}:${l.line}`)).toContain('src/utils/jwt/jwt.ts:83')
    expect(jwtCluster?.locations.map((l) => `${l.file}:${l.line}`)).toContain('src/utils/jwt/jws.ts:222')
    // Two distinct failing tests with `expected null to be <str>` in different files must NOT collapse into one cluster!
    expect(parsed.clusters.some((c) => c.locations[0]?.file === 'src/middleware/cors/index.test.ts')).toBe(true)
  })

  it('parses ESLint stylish output', () => {
    const log = [
      'src/service/auth.ts',
      '  42:10  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '  58:5   error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('eslint')
    expect(parsed.clusters).toHaveLength(1)
    expect(parsed.clusters[0]?.code).toBe('@typescript-eslint/no-explicit-any')
    expect(parsed.clusters[0]?.count).toBe(2)
    expect(parsed.clusters[0]?.locations).toHaveLength(2)
  })

  it('parses Python pytest & Traceback failures', () => {
    const log = [
      'Traceback (most recent call last):',
      '  File "app/auth.py", line 88, in verify_token',
      '    return payload["sub"]',
      "KeyError: 'sub'",
      'FAILED tests/test_auth.py::test_verify - KeyError: \'sub\'',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('pytest')
    expect(parsed.parsedErrorCount).toBeGreaterThanOrEqual(1)
    expect(parsed.clusters.some((c) => c.locations.some((l) => l.file === 'app/auth.py' && l.line === 88))).toBe(true)
  })

  it('parses Go compiler and test failures', () => {
    const log = [
      './pkg/server.go:27:14: undefined: NewRouter',
      '--- FAIL: TestHealth (0.00s)',
      '    server_test.go:19: expected 200, got 503',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('go')
    expect(parsed.clusters).toHaveLength(2)
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: './pkg/server.go', line: 27, column: 14 })
  })

  it('parses Rust cargo/rustc errors', () => {
    const log = [
      'error[E0308]: mismatched types',
      '  --> src/main.rs:24:12',
      '   |',
      '24 |     let x: u32 = "hello";',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('rust')
    expect(parsed.clusters[0]?.code).toBe('E0308')
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: 'src/main.rs', line: 24, column: 12 })
  })

  it('parses Java/Maven compile errors', () => {
    const log = [
      '[ERROR] /repo/src/Main.java:[42,10] cannot find symbol',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.detectedToolchain).toBe('java')
    expect(parsed.clusters[0]?.category).toBe('dependency-import')
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: '/repo/src/Main.java', line: 42, column: 10 })
  })

  it('recognizes GCC and MSVC diagnostics alongside other toolchains', () => {
    const log = [
      "src/lib.ts(14,5): error TS2304: Cannot find name 'value'.",
      'src/native.cpp:104:9: fatal error: missing_header.h: No such file or directory',
      'F:\\workspace\\native.cpp(88,4): error C2338: static assertion failed',
    ].join('\n')

    const parsed = parseAndClusterErrors(log)
    expect(parsed.clusters).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolchain: 'cpp', category: 'dependency-import',
        locations: [expect.objectContaining({ file: 'src/native.cpp', line: 104, column: 9 })],
      }),
      expect.objectContaining({ toolchain: 'cpp', code: 'C2338' }),
      expect.objectContaining({ toolchain: 'typescript', code: 'TS2304' }),
    ]))
  })

  it('falls back to generic heuristic parsing for unknown build tools', () => {
    const parsed = parseAndClusterErrors('src/native.zig:104:9: error: dependency not found')
    expect(parsed.detectedToolchain).toBe('generic')
    expect(parsed.clusters[0]?.category).toBe('dependency-import')
    expect(parsed.clusters[0]?.locations[0]).toEqual({ file: 'src/native.zig', line: 104, column: 9 })
  })
})

it.each([
  ['ruff', 'src/model.py:11:2: F821 Undefined name model', 'src/model.py', 11],
  ['ruff', 'F821 Undefined name model\n --> src/model.py:12:2', 'src/model.py', 12],
  ['ruff', 'Would reformat: src/model.py', 'src/model.py', undefined],
  ['python-type', 'src/model.py:5: error: Bad type [arg-type]', 'src/model.py', 5],
  ['python-type', String.raw`  C:\work tree\src\model.py:7:5 - error: Bad type (reportReturnType)`, String.raw`C:\work tree\src\model.py`, 7],
  ['biome', 'src/model.ts:6:8 lint/style/useConst ━━━━━━━━━━━━━\n  × Use const.', 'src/model.ts', 6],
  ['go', 'src/model.go:11:2: unchecked error (errcheck)', 'src/model.go', 11],
  ['rust', 'error: this operation has no effect\n --> src/lib.rs:7:4\n = note: -D clippy::identity_op', 'src/lib.rs', 7],
  ['bundle', 'src/main.ts:1:6: ERROR: Unexpected identifier', 'src/main.ts', 1],
  ['bundle', 'ERROR in ./src/index.ts 4:0-36\nModule not found: cannot resolve import', './src/index.ts', 4],
  ['bundle', '[vite]: Rollup failed to resolve import "./x" from "/work/src/main.ts".', '/work/src/main.ts', undefined],
  ['iac', '│ Error: Unsupported argument\n│   on main.tf line 3, in resource "resource":', 'main.tf', 3],
  ['iac', 'Error: template: chart/templates/app.yaml:7:9: executing template failed', 'chart/templates/app.yaml', 7],
  ['iac', 'Dockerfile:9\n-----\nERROR: failed to solve: file missing', 'Dockerfile', 9],
  ['schema', '[1] openapi.yaml:6:4 at #/info\nMissing title', 'openapi.yaml', 6],
  ['semgrep', '{"results":[{"path":"app.py","start":{"line":4,"col":2},"check_id":"local.rule","extra":{"message":"Unsafe configuration"}}]}', 'app.py', 4],
  ['iac', '{"diagnostics":[{"severity":"error","summary":"Invalid attribute","range":{"filename":"main.tf","start":{"line":7,"column":5}}}]}', 'main.tf', 7],
] as const)('extracts %s diagnostic locations from %s', (toolchain, output, file, line) => {
  const parsed = parseAndClusterErrors(cleanBuildLog(output).cleaned)
  expect(parsed.clusters).toContainEqual(expect.objectContaining({
    toolchain,
    locations: expect.arrayContaining([expect.objectContaining({ file, line })]),
  }))
})

it('does not misclassify Ruff B904/B015 concise lint lines as pytest exceptions or assertions', () => {
  const output = [
    'src/pkg/a.py:12:9: B015 Pointless comparison. Otherwise, prepend `assert` or remove it.',
    'src/pkg/b.py:34:13: B904 Within an `except` clause, raise exceptions with `raise ... from err`',
    'Found 2 errors.',
  ].join('\n')
  const parsed = parseAndClusterErrors(cleanBuildLog(output).cleaned)
  expect(parsed.clusters.length).toBe(2)
  expect(parsed.clusters.every((c) => c.toolchain === 'ruff' && c.category === 'lint')).toBe(true)
})
