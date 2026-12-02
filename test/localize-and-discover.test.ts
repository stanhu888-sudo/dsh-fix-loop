import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runChecksSequentially } from '../src/graphs/fix-loop/checks.js'
import {
  detectNonCodeEnvironmentFailure,
  discoverTargetScope,
  expandDeepContext,
  extractLocalCheckScripts,
} from '../src/graphs/fix-loop/discover.js'
import { localizeFailures } from '../src/graphs/fix-loop/localize.js'
import type { CheckCommandResult } from '../src/graphs/fix-loop/types.js'

const tempDirs: string[] = []

async function makeTempProject(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fix-loop-loc-'))
  tempDirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return dir
}

function fakeFail(rawOutput: string, command = 'node --test'): CheckCommandResult {
  return {
    command,
    passed: false,
    exitCode: 1,
    observation: 'exit=1',
    timedOut: false,
    signalName: null,
    durationMs: 10,
    rawOutput,
    failureScore: 1,
    summaryLines: [],
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('localizeFailures', () => {
  it('localizes failing implementation and complete short test files via 1-hop imports', async () => {
    const cwd = await makeTempProject({
      'package.json': JSON.stringify({ name: 'demo', type: 'module' }),
      'src/calc.js': 'export function add(a, b) {\n  return a - b\n}\n',
      'test/calc.test.js': [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { add } from '../src/calc.js'",
        '',
        "test('adds two numbers', () => {",
        '  assert.equal(add(2, 3), 5)',
        '})',
        '',
      ].join('\n'),
    })

    const run = await runChecksSequentially(['node --test'], cwd, 20_000)
    expect(run.allPassed).toBe(false)

    const localized = await localizeFailures({
      cwd,
      checkResults: run.results,
      allowEditTests: false,
    })

    expect(localized.implFiles.map((f) => f.file)).toContain('src/calc.js')
    expect(localized.implFiles.every((f) => !f.file.startsWith('test/'))).toBe(true)
    const testFile = localized.testContextFiles.find((f) => f.file === 'test/calc.test.js')
    expect(testFile).toBeDefined()
    expect(testFile?.isComplete).toBe(true)
    expect(localized.failingAssertions.length).toBeGreaterThan(0)
  })

  it('promotes all multi-file compiler error locations to Tier 1 and surfaces their shared imported definition', async () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'tsc-multi', type: 'module' }),
      'src/api.ts': 'export class ApiError extends Error {\n  constructor(public opts: { status: number; message?: string }) {\n    super(opts.message)\n  }\n}\n',
    }
    const tscLines: string[] = []
    for (let i = 1; i <= 8; i++) {
      const rel = `src/mod_${i}.ts`
      files[rel] = `import { ApiError } from './api'\nexport const fail${i} = () => new ApiError(400, 'bad')\nexport const fail${i}b = () => new ApiError(401, 'bad2')\n`
      tscLines.push(`${rel}(2,31): error TS2554: Expected 1 arguments, but got 2.`)
      tscLines.push(`${rel}(3,32): error TS2554: Expected 1 arguments, but got 2.`)
    }
    const cwd = await makeTempProject(files)
    const localized = await localizeFailures({
      cwd,
      checkResults: [fakeFail(tscLines.join('\n'), 'pnpm exec tsc --noEmit')],
      allowEditTests: false,
    })

    const localizedPaths = localized.implFiles.map((f) => f.file)
    for (let i = 1; i <= 8; i++) {
      expect(localizedPaths).toContain(`src/mod_${i}.ts`)
    }
    expect(localizedPaths).toContain('src/api.ts')
    expect(localized.implFiles.every((f) => f.isComplete)).toBe(true)
  })

  it('prioritizes direct Python test imports over alphabetically earlier transitive _helper modules', async () => {
    const cwd = await makeTempProject({
      'src/pkg/__init__.py': '',
      'src/pkg/_parser.py': 'def parse(s):\n    return s\n',
      'src/pkg/_tokenizer.py': 'def tokenize(s):\n    return [s]\n',
      'src/pkg/version.py': 'from ._parser import parse\ndef parse_version(v):\n    return parse(v)\n',
      'src/pkg/specifiers.py': 'from ._tokenizer import tokenize\ndef parse_spec(s):\n    return tokenize(s)\n',
      'src/pkg/markers.py': 'from ._parser import parse\nfrom ._tokenizer import tokenize\ndef eval_marker(m):\n    return (parse(m), tokenize(m))\n',
      'src/pkg/requirements.py': 'from ._parser import parse\nfrom ._tokenizer import tokenize\ndef parse_req(r):\n    return (parse(r), tokenize(r))\n',
      'src/pkg/utils.py': 'def norm(name):\n    return name.lower()\n',
      'tests/test_pkg.py': [
        'import unittest',
        'from pkg.version import parse_version',
        'from pkg.specifiers import parse_spec',
        'from pkg.markers import eval_marker',
        'from pkg.requirements import parse_req',
        'from pkg.utils import norm',
        '',
        'class TestPkg(unittest.TestCase):',
        '    def test_all(self):',
        '        self.assertEqual(parse_version("1"), "2")',
        '        self.assertEqual(parse_spec("1"), ["2"])',
        '        self.assertEqual(eval_marker("a"), ("b", ["b"]))',
        '        self.assertEqual(parse_req("x"), ("y", ["y"]))',
        '        self.assertEqual(norm("A"), "b")',
        '',
      ].join('\n'),
    })

    const rawOutput = [
      'FAIL: test_all (test_pkg.TestPkg.test_all)',
      'Traceback (most recent call last):',
      `  File "${join(cwd, 'tests', 'test_pkg.py')}", line 10, in test_all`,
      '    self.assertEqual(parse_version("1"), "2")',
      "AssertionError: '1' != '2'",
      'FAILED (failures=1)',
    ].join('\n')

    const localized = await localizeFailures({
      cwd,
      checkResults: [fakeFail(rawOutput, 'python -m unittest discover -s tests')],
      allowEditTests: false,
    })

    const localizedPaths = localized.implFiles.map((f) => f.file)
    expect(localizedPaths).toContain('src/pkg/version.py')
    expect(localizedPaths).toContain('src/pkg/specifiers.py')
    expect(localizedPaths).toContain('src/pkg/markers.py')
    expect(localizedPaths).toContain('src/pkg/requirements.py')
    expect(localizedPaths).toContain('src/pkg/utils.py')
    expect(localizedPaths).not.toContain('src/pkg/_parser.py')
  })

  it('windows large multi-file compiler error files around failing lines instead of dumping full text', async () => {
    const pad = Array.from({ length: 80 }, (_, idx) => `const pad_${idx} = ${idx}`).join('\n')
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'tsc-windowed', type: 'module' }),
      'src/api.ts': 'export const callApi = (opts: { id: number }) => opts.id\n',
    }
    const tscLines: string[] = []
    for (let i = 1; i <= 5; i++) {
      const rel = `src/service_${i}.ts`
      files[rel] = `import { callApi } from './api'\n${pad}\nexport const run${i} = () => callApi(1, 2)\n`
      tscLines.push(`${rel}(82,30): error TS2554: Expected 1 arguments, but got 2.`)
    }
    const cwd = await makeTempProject(files)
    const localized = await localizeFailures({
      cwd,
      checkResults: [fakeFail(tscLines.join('\n'), 'pnpm exec tsc --noEmit')],
      allowEditTests: false,
    })

    for (let i = 1; i <= 5; i++) {
      const entry = localized.implFiles.find((f) => f.file === `src/service_${i}.ts`)
      expect(entry).toBeDefined()
      expect(entry?.isComplete).toBe(false)
      expect(entry?.content).toContain(`callApi(1, 2)`)
    }
    expect(localized.implFiles.find((f) => f.file === 'src/api.ts')?.isComplete).toBe(true)
  })
})

describe('0-LLM discoverTargetScope & extractLocalCheckScripts', () => {
  it('discovers dynamic gate templates and read-only check script from node check.js', async () => {
    const cwd = await makeTempProject({
      'package.json': JSON.stringify({ name: 'gates-demo', type: 'module', scripts: { gate: 'node check.js' } }),
      'gates/gate_00.js': 'export function stage(v) { return v + 1 }\n',
      'gates/gate_01.js': 'export function stage(v) { return v + 2 }\n',
      'gates/gate_02.js': 'export function stage(v) { return v + 3 }\n',
      'checks.json': JSON.stringify({ expected: 10 }),
      '.env': 'SECRET=should-never-be-read\n',
      'check.js': [
        "import { readFileSync } from 'node:fs'",
        "const spec = JSON.parse(readFileSync('./checks.json', 'utf8'))",
        "const secret = '.env'",
        'for (let i = 0; i < 3; i++) {',
        '  const id = String(i).padStart(2, "0")',
        '  await import(`./gates/gate_${id}.js`)',
        '}',
        'console.log(spec.expected, secret.length)',
      ].join('\n'),
    })

    const directScripts = await extractLocalCheckScripts(['node check.js'], cwd)
    expect(directScripts).toEqual(['check.js'])

    const npmScripts = await extractLocalCheckScripts(['pnpm run gate'], cwd)
    expect(npmScripts).toEqual(['check.js'])

    const discovered = await discoverTargetScope({
      cwd,
      checkScripts: directScripts,
      currentImplFiles: [],
      existingTargets: [],
      allowEditTests: false,
    })

    expect(discovered.source).toBe('static')
    expect(discovered.targets).toEqual(['gates/gate_00.js', 'gates/gate_01.js', 'gates/gate_02.js'])
    expect(discovered.referenceFiles).toContain('check.js')
    expect(discovered.referenceFiles).toContain('checks.json')
    expect(discovered.referenceFiles).not.toContain('.env')
  })
})

describe('expandDeepContext', () => {
  it('expands 2-hop implementation imports beyond the initially localized file', async () => {
    const cwd = await makeTempProject({
      'package.json': JSON.stringify({ name: 'deep-demo', type: 'module' }),
      'src/entry.js': "import { mid } from './mid.js'\nexport const run = () => mid()\n",
      'src/mid.js': "import { leaf } from './leaf.js'\nexport const mid = () => leaf()\n",
      'src/leaf.js': 'export const leaf = () => 42\n',
    })

    const expanded = await expandDeepContext({
      cwd,
      implFiles: [{
        file: 'src/entry.js',
        resolvedPath: join(cwd, 'src/entry.js'),
        content: "import { mid } from './mid.js'\nexport const run = () => mid()\n",
        totalLines: 2,
        isComplete: true,
        reason: 'direct',
      }],
      failingAssertions: [],
      testContextFiles: [],
      existingExpanded: [],
      allowEditTests: false,
    })

    expect(expanded.source).toBe('2-hop-import')
    expect(expanded.expandedFiles).toContain('src/mid.js')
    expect(expanded.expandedFiles).toContain('src/leaf.js')
  })
})

describe('detectNonCodeEnvironmentFailure', () => {
  it('detects missing CLI, uninstalled declared dependency, permission error, and unreachable DB', async () => {
    const cwd = await makeTempProject({
      'package.json': JSON.stringify({
        name: 'env-demo',
        dependencies: { zod: '^3.0.0' },
      }),
    })

    const missingCli = await detectNonCodeEnvironmentFailure(
      [fakeFail("'vitest' is not recognized as an internal or external command", 'vitest')],
      cwd,
    )
    expect(missingCli?.category).toBe('missing-command')

    const missingDep = await detectNonCodeEnvironmentFailure(
      [fakeFail("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from /app/index.js")],
      cwd,
    )
    expect(missingDep?.category).toBe('missing-dependency')

    const perm = await detectNonCodeEnvironmentFailure(
      [fakeFail('Error: EACCES: permission denied, open /etc/shadow')],
      cwd,
    )
    expect(perm?.category).toBe('environment-io')

    const db = await detectNonCodeEnvironmentFailure(
      [fakeFail('Error: connect ECONNREFUSED 127.0.0.1:5432')],
      cwd,
    )
    expect(db?.category).toBe('external-service')
  })

  it('never false-positives on ordinary code or test assertion failures', async () => {
    const cwd = await makeTempProject({
      'package.json': JSON.stringify({ name: 'code-fail' }),
    })

    const assertion = await detectNonCodeEnvironmentFailure(
      [fakeFail('not ok 1 - adds numbers\nAssertionError [ERR_ASSERTION]: Expected 4 to equal 5\n# fail 1')],
      cwd,
    )
    expect(assertion).toBeUndefined()

    const tsErr = await detectNonCodeEnvironmentFailure(
      [fakeFail("src/app.ts(10,3): error TS2322: Type 'string' is not assignable to type 'number'.")],
      cwd,
    )
    expect(tsErr).toBeUndefined()
  })
})
