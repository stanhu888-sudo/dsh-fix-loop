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
