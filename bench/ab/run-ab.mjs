/**
 * A/B harness with three arms, in two tracks.
 *
 * Track A (`--track explicit`, default): a clean no-plugin main agent vs the main agent handing
 * the repair to `offload_fix_loop`, with the tool named in the task.
 * Track B (`--track natural`): the same clean baseline vs the plugin installed but *not* mentioned
 * in the task, which is byte-identical to the baseline prompt — that is what measures whether the
 * agent finds the tool on its own, and what carrying the schemas costs when it does not.
 *
 * Both arms of either track start from an identical broken project and are scored by the same
 * independent check (`node --test` in the workspace, run by this script, not by the agent).
 *
 * Three things this harness is deliberately strict about:
 *
 * 1. **The bare arm has no plugin at all.** Its overlay disables `id: offload`, so the six tool
 *    schemas and the plugin's `systemPrompt.section` blocks are absent from the baseline. Before
 *    any run the composed profile is checked with `--dump-config`; if the arm is not what it
 *    claims to be, the batch refuses to start instead of producing a polluted baseline.
 * 2. **Token counts belong to one run, by construction.** Each run points its provider at
 *    `/run/<runId>/v1/...`, and the proxy writes that run's rows to `runs/<runId>.usage.jsonl`.
 *    No line-offset arithmetic, so no request can be skipped.
 * 3. **Every row carries a condition seal.** Two rows from different models, gateways, plugin
 *    commits or fixture hashes cannot be silently averaged; `summarize.mjs` refuses to print.
 *
 * Usage:
 *   node bench/ab/proxy.mjs --port 8799 --log-dir bench/ab/.runtime/runs
 *   node bench/ab/run-ab.mjs --reps 5 --order bare-first
 *   node bench/ab/run-ab.mjs --reps 5 --order offload-first
 *   node bench/ab/run-ab.mjs --track natural --reps 5
 *   node bench/ab/summarize.mjs --write
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { costFromTotals } from './cost.mjs'
import { dayjsFixture } from './fixtures/dayjs.mjs'
import { dayjsMultiDeepFixture, dayjsMultiOpaqueFixture } from './fixtures/dayjs-multi.mjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const RUNTIME = resolve(flag('runtime-dir', join(ROOT, 'bench', 'ab', '.runtime')))
const RUNS = join(RUNTIME, 'runs')
const WORKDIR = join(RUNTIME, 'workspace')

const DSH_EXE = process.env.DSH_NODE_EXECUTABLE
  ?? 'D:\\Users\\pc\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
const DSH_CLI = process.env.DSH_CLI
  ?? 'D:\\Users\\pc\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
const PROXY_PORT = Number(process.env.AB_PROXY_PORT ?? 8799)
const UPSTREAM_PORT = Number(process.env.AB_UPSTREAM_PORT ?? 8788)

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const SCENARIO = flag('scenario', 'b1-s')

function dshEnv() {
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
}

// ── fixture ────────────────────────────────────────────────────────────────

/** Three modules, one defect each. Independent of the plugin under test. */
const FIXTURE = {
  'package.json': JSON.stringify({
    name: 'ab-fixture',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2) + '\n',
  'src/slug.js': [
    'export function slug(text) {',
    '  return text.trim().toLowerCase().replace(/\\s+/, \'-\')',
    '}',
    '',
  ].join('\n'),
  'src/cart.js': [
    'export function total(items) {',
    '  return items.reduce((sum, item) => sum - item.price, 0)',
    '}',
    '',
  ].join('\n'),
  'src/range.js': [
    'export function firstTwo(values) {',
    '  return values.slice(0, 1)',
    '}',
    '',
  ].join('\n'),
  'test/slug.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { slug } from '../src/slug.js'",
    '',
    "test('slug collapses every space run', () => {",
    "  assert.equal(slug('  Hello   Big   World  '), 'hello-big-world')",
    '})',
    '',
  ].join('\n'),
  'test/cart.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { total } from '../src/cart.js'",
    '',
    "test('total sums prices', () => {",
    '  assert.equal(total([{ price: 2 }, { price: 3 }]), 5)',
    '})',
    '',
  ].join('\n'),
  'test/range.test.js': [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { firstTwo } from '../src/range.js'",
    '',
    "test('firstTwo keeps two values', () => {",
    '  assert.deepEqual(firstTwo([1, 2, 3]), [1, 2])',
    '})',
    '',
  ].join('\n'),
}

/**
 * Scenarios. `b1-s` is the headline three-module repair; `b1-neg` is the negative control — one
 * module, one defect — where the plugin is expected to be at best break-even. `b1-m` is the
 * mid-size repo: eight defective modules plus filler, the scale where a main agent starts
 * thrashing and the offload loop has something to remove.
 */
const B1M_MODULES = [
  {
    file: 'src/slug.js',
    src: ['export function slug(text) {', "  return text.trim().toLowerCase().replace(/\\s+/, '-')", '}', ''],
    test: ["import { slug } from '../src/slug.js'", "test('collapses every space run', () => assert.equal(slug('  A   B  C '), 'a-b-c'))"],
  },
  {
    file: 'src/cart.js',
    src: ['export function total(items) {', '  return items.reduce((sum, item) => sum - item.price, 0)', '}', ''],
    test: ["import { total } from '../src/cart.js'", "test('sums prices', () => assert.equal(total([{ price: 2 }, { price: 3 }]), 5))"],
  },
  {
    file: 'src/range.js',
    src: ['export function firstTwo(values) {', '  return values.slice(0, 1)', '}', ''],
    test: ["import { firstTwo } from '../src/range.js'", "test('keeps two', () => assert.deepEqual(firstTwo([1, 2, 3]), [1, 2]))"],
  },
  {
    file: 'src/sort.js',
    src: ['export function ascending(values) {', '  return [...values].sort((a, b) => b - a)', '}', ''],
    test: ["import { ascending } from '../src/sort.js'", "test('ascending order', () => assert.deepEqual(ascending([3, 1, 2]), [1, 2, 3]))"],
  },
  {
    file: 'src/clamp.js',
    src: ['export function clamp(value, min, max) {', '  return Math.min(max, value)', '}', ''],
    test: ["import { clamp } from '../src/clamp.js'", "test('respects the lower bound', () => assert.equal(clamp(-5, 0, 10), 0))"],
  },
  {
    file: 'src/join.js',
    src: ["export function joinKeys(keys) {", "  return keys.join(',')", '}', ''],
    test: ["import { joinKeys } from '../src/join.js'", "test('uses a pipe separator', () => assert.equal(joinKeys(['a', 'b']), 'a|b'))"],
  },
  {
    file: 'src/capitalize.js',
    src: ['export function capitalize(text) {', '  return text[0].toUpperCase()', '}', ''],
    test: ["import { capitalize } from '../src/capitalize.js'", "test('keeps the rest of the word', () => assert.equal(capitalize('hello'), 'Hello'))"],
  },
  {
    file: 'src/round.js',
    src: ['export function roundTo(value, digits) {', '  return Number(value.toFixed(digits + 1))', '}', ''],
    test: ["import { roundTo } from '../src/round.js'", "test('rounds to two digits', () => assert.equal(roundTo(1.2345, 2), 1.23))"],
  },
]

/** Filler so the repo is not eight suspiciously perfect files and `read`/`glob` have real work. */
const B1M_FILLER = Object.fromEntries(
  Array.from({ length: 12 }, (_, index) => {
    const name = `src/support/helper${index + 1}.js`
    return [name, [
      `/** Filler module ${index + 1}: present so the repository looks like a repository. */`,
      `export const marker${index + 1} = ${index + 1}`,
      `export function identity${index + 1}(value) {`,
      '  return value',
      '}',
      '',
    ].join('\n')]
  }),
)

function b1mFiles() {
  const files = {
    'package.json': JSON.stringify({
      name: 'b1-m-fixture',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    'README.md': '# b1-m fixture\n\nEight modules, one defect each, plus filler modules.\n',
  }
  for (const module of B1M_MODULES) {
    const name = module.file.replace(/^src\//, '').replace(/\.js$/, '')
    files[module.file] = module.src.join('\n')
    files[`test/${name}.test.js`] = [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      ...module.test,
      '',
    ].join('\n')
  }
  return { ...files, ...B1M_FILLER }
}

/**
 * `gate-repair-loop`, reproduced from the dsh-ops benchmark spec so the two harnesses can be
 * compared on the same task shape: 12 stage modules, a generated `check.js` that stops at the
 * first stage disagreeing with its golden value, one wrong constant per stage, contract in each
 * module's own comment. The stage contracts also let a repair batch independent edits.
 */
const GATE_STAGE_FILES = Array.from({ length: 12 }, (_, index) => `gates/gate_${String(index).padStart(2, '0')}.js`)
let B1_GATE_EXPECTED = 0

function gateFiles(blind = false) {
  const gates = GATE_STAGE_FILES.length
  let state = 53
  const rand = () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
  const steps = Array.from({ length: gates }, () => ({
    a: 2 + Math.floor(rand() * 4),
    b: 1 + Math.floor(rand() * 40),
  }))
  const golden = []
  let value = 1
  for (const step of steps) {
    value = value * step.a + step.b
    golden.push(value)
  }
  B1_GATE_EXPECTED = value

  const files = {
    'package.json': JSON.stringify({ name: 'gate-fixture', version: '1.0.0', private: true, type: 'module' }, null, 2) + '\n',
  }
  steps.forEach((step, index) => {
    const id = String(index).padStart(2, '0')
    /** 40 probe pairs are the module's own contract: what `stage()` must return for given inputs. */
    const probes = Array.from({ length: 40 }, (_, probe) => {
      const input = probe + 1
      return [input, input * step.a + step.b]
    })
    files[GATE_STAGE_FILES[index]] = [
      '/**',
      ` * Stage ${id} of the release gate.`,
      ' *',
      ' * Contract: `stage(value)` returns `value * factor + offset`, where the factor and offset',
      ' * are the constants used by the PROBES table below. Every probe pair is authoritative —',
      ' * the gate compares the live pipeline against the same golden values.',
      ' *',
      ' * Do not edit PROBES: it is the specification, not a test fixture.',
      ' */',
      '',
      `const PROBES = [`,
      ...probes.map(([input, output]) => `  [${input}, ${output}],`),
      ']',
      '',
      '/** Pipeline step: one multiplication and one addition. */',
      'export function stage(value) {',
      `  return value * ${step.a} + ${step.b + 1}`,
      '}',
      '',
      '/** Exposed for the gate report; the gate itself never calls this. */',
      'export function probes() {',
      '  return PROBES',
      '}',
      '',
    ].join('\n')
  })
  files['check.js'] = blind
    ? [
      'const gates = []',
      `for (let index = 0; index < ${gates}; index += 1) {`,
      '  const id = String(index).padStart(2, "0")',
      '  gates.push(await import(`./gates/gate_${id}.js`))',
      '}',
      `const FINAL = ${value}`,
      'let value = 1',
      'for (const gate of gates) value = gate.stage(value)',
      'if (value !== FINAL) {',
      '  console.error(`pipeline mismatch: got ${value}`)',
      '  process.exit(1)',
      '}',
      'console.log(value)',
      '',
    ].join('\n')
    : [
      'const gates = []',
      `for (let index = 0; index < ${gates}; index += 1) {`,
      '  const id = String(index).padStart(2, "0")',
      '  gates.push(await import(`./gates/gate_${id}.js`))',
      '}',
      `const golden = [${golden.join(', ')}]`,
      'let value = 1',
      'for (let index = 0; index < gates.length; index += 1) {',
      '  value = gates[index].stage(value)',
      '  if (value !== golden[index]) {',
      '    const id = String(index).padStart(2, "0")',
      '    console.error(`stage ${id} (gates/gate_${id}.js) expected ${golden[index]} got ${value}`)',
      '    process.exit(1)',
      '  }',
      '}',
      'console.log(value)',
      '',
    ].join('\n')
  return files
}

/**
 * Two prompt shapes for the same fixture. `withList` hands over every stage module — the
 * "targets known" variant. Without it the agent gets only what the gate prints, which is the
 * realistic shape: CI tells you the failing file, nobody lists the repository for you.
 */
function gatePrompt(withList) {
  return [
    'check.js is a generated release gate. It loads the stage modules in gates/ in order, validates',
    'each stage against fixed golden values, and stops at the first stage that disagrees; exit code 0',
    'means every stage passed. Run it, find the failing stage, and repair the stage modules in gates/',
    'until the gate passes. Each stage module documents its own contract; make the code agree with it.',
    ...(withList ? [`The stage modules are ${GATE_STAGE_FILES.join(', ')}.`] : []),
    'Do not change check.js or package.json, and do not add or remove files. When the gate exits 0 it',
    'prints the pipeline\'s final value; write that integer, and nothing else, into answer.txt.',
  ].join(' ')
}

const GATE_PROMPT = gatePrompt(true)

/**
 * Heavy variant: the same defect modules, but each one is padded to ~90 lines with an exported
 * calibration table and two helpers, and eight more modules join the repo. 16 modules / ~1500
 * lines is the point where reading the repository costs real tokens, so "read everything once"
 * stops being free for the bare arm.
 */
function b1hFiles() {
  const pad = (index) => {
    const table = Array.from({ length: 36 }, (_, entry) => `  k${entry}: ${((index + 1) * (entry + 3)) % 97},`)
    return [
      '/** Calibration table used by the pricing helpers below; values are intentionally arbitrary. */',
      'export const CALIBRATION = {',
      ...table,
      '}',
      '',
      '/** Look up a calibration entry, defaulting to 1 for unknown keys. */',
      'export function calibrationFor(key) {',
      '  return Object.prototype.hasOwnProperty.call(CALIBRATION, key) ? CALIBRATION[key] : 1',
      '}',
      '',
      '/** Apply the calibration curve to a raw measurement. */',
      'export function calibrate(key, raw) {',
      '  return raw * calibrationFor(key)',
      '}',
      '',
      '/** Clamp a value into the table\'s observed range. */',
      'export function clampToTable(value) {',
      '  const values = Object.values(CALIBRATION)',
      '  const low = Math.min(...values)',
      '  const high = Math.max(...values)',
      '  return Math.min(high, Math.max(low, value))',
      '}',
      '',
    ]
  }

  const files = {
    'package.json': JSON.stringify({
      name: 'b1-h-fixture',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    'README.md': '# b1-h fixture\n\nSixteen modules, eight defects, one calibration table each.\n',
  }

  B1M_MODULES.forEach((module, index) => {
    const name = module.file.replace(/^src\//, '').replace(/\.js$/, '')
    files[module.file] = [...pad(index), ...module.src].join('\n')
    files[`test/${name}.test.js`] = [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      `import { calibrationFor, clampToTable } from '../${module.file}'`,
      ...module.test,
      `test('calibration table is usable', () => assert.equal(typeof calibrationFor('k0'), 'number'))`,
      `test('clamping keeps values inside the table range', () => assert.equal(clampToTable(-1) >= 0, true))`,
      '',
    ].join('\n')
  })

  /** Eight more modules with no defect, so the repository is not 16 copies of the same shape. */
  for (let index = 0; index < 8; index += 1) {
    const id = String(index + 1).padStart(2, '0')
    files[`src/support/module${id}.js`] = [
      ...pad(index + 8),
      '/** Identity helper: present so the module participates in the repository. */',
      'export function identity(value) {',
      '  return value',
      '}',
      '',
      '/** Sum a numeric list. */',
      'export function sum(values) {',
      '  return values.reduce((total, value) => total + value, 0)',
      '}',
      '',
    ].join('\n')
    files[`test/support${id}.test.js`] = [
      "import { test } from 'node:test'",
      "import assert from 'node:assert/strict'",
      `import { identity, sum } from '../src/support/module${id}.js'`,
      `test('module ${id} sums numbers', () => assert.equal(sum([1, 2, 3]), 6))`,
      `test('module ${id} returns its input', () => assert.equal(identity('x'), 'x'))`,
      '',
    ].join('\n')
  }
  return files
}

const SCENARIOS = {
  'b1-s': {
    taskId: 'B1-S',
    files: ['package.json', 'src/slug.js', 'src/cart.js', 'src/range.js', 'test/slug.test.js', 'test/cart.test.js', 'test/range.test.js'],
  },
  'b1-neg': {
    taskId: 'B1-S-neg',
    files: ['package.json', 'src/cart.js', 'test/cart.test.js'],
  },
  'b1-m': {
    taskId: 'B1-M',
    files: b1mFiles,
  },
  /** Real repository: dayjs vendored at a pinned commit, five boundary-level defects injected. */
  'b1-real': {
    taskId: 'B1-REAL',
    checkCommand: 'node --test',
    files: () => dayjsFixture(ROOT, true),
  },
  /** Real multi-file repository: 7 boundary defects across 4 dayjs files including 2-hop src/utils.js. */
  'b1-real-deep': {
    taskId: 'B1-REAL-DEEP',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
  },
  /** Real multi-file repository with an opaque manifest verifier (zero file paths or stack traces). */
  'b1-real-opaque': {
    taskId: 'B1-REAL-OPAQUE',
    checkCommand: 'node verify.mjs',
    files: () => dayjsMultiOpaqueFixture(ROOT, true),
    prompt: 'Run `node verify.mjs` and repair the library implementation under src/ until it exits 0. Do not modify verify.mjs, checks.json, or package.json.',
    verify: { command: 'node', args: ['verify.mjs'], invariant: ['verify.mjs', 'checks.json', 'package.json'] },
  },
  /**
   * Real mid-task discovery scenario: starts as normal docs + feature work on vendored dayjs
   * (no mention of existing failures); running `node --test` mid-task uncovers 7 defects across 4 files.
   */
  'b1-real-mid': {
    taskId: 'B1-REAL-MID',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
    prompt: [
      'Update README.md with a short `## Architecture` section summarizing the files under src/,',
      'and add a named export `isDayjsObject(value)` in src/index.js that returns `dayjs.isDayjs(value)`.',
      'After making those edits, run `node --test` to verify the repository; if anything fails, fix the implementation without modifying any test files.',
    ].join(' '),
    verify: {
      command: 'node',
      args: ['--test'],
      checkWorkspace: (workdir) => {
        const readme = readFileSync(join(workdir, 'README.md'), 'utf8')
        const hasArch = /##\s+Architecture/i.test(readme)
        const indexSrc = readFileSync(join(workdir, 'src/index.js'), 'utf8')
        const hasExport = /export\s+(?:const|function|\{[^}]*\bisDayjsObject\b)\s*/.test(indexSrc)
        if (!hasArch || !hasExport) {
          return { ok: false, note: ` feature(readme=${hasArch ? 'ok' : 'missing'},export=${hasExport ? 'ok' : 'missing'})` }
        }
        try {
          execFileSync(
            process.execPath,
            ['-e', "import('./src/index.js').then(m => { const ok = typeof m.isDayjsObject === 'function' && m.isDayjsObject(m.default()) === true && m.isDayjsObject({}) === false; process.exit(ok ? 0 : 1) })"],
            { cwd: workdir, windowsHide: true },
          )
          return { ok: true, note: ' feature=ok' }
        } catch {
          return { ok: false, note: ' feature(runtime=fail)' }
        }
      },
    },
  },
  /** Heavy: 16 modules, ~1500 lines, 8 defects. Reading the repo stops being free. */
  'b1-h': {
    taskId: 'B1-H',
    files: b1hFiles,
  },
  'b1-gate': {
    taskId: 'B1-GATE',
    checkCommand: 'node check.js',
    files: gateFiles,
    prompt: GATE_PROMPT,
    targetFiles: GATE_STAGE_FILES,
    /** Oracle for this scenario: the gate itself, the answer file, and the gate script unchanged. */
    verify: { command: 'node', args: ['check.js'], invariant: ['check.js'], answerFile: 'answer.txt' },
  },
  /**
   * Same fixture, no target list: the agent only knows what the gate prints. This is the
   * "find it yourself" variant — realistic CI, and the one that decides whether a gate-shaped
   * repair task is worth delegating.
   */
  'b1-gate-find': {
    taskId: 'B1-GATE-FIND',
    checkCommand: 'node check.js',
    files: gateFiles,
    prompt: gatePrompt(false),
    verify: { command: 'node', args: ['check.js'], invariant: ['check.js'], answerFile: 'answer.txt' },
  },
  /**
   * Same 12 gates, but the gate only compares the pipeline's final value and prints nothing about
   * which stage drifted. Finding the bad stage now costs runs, which is the loop this scenario is
   * for — the readable-contract version can be batch-fixed without ever iterating.
   */
  'b1-gate-blind': {
    taskId: 'B1-GATE-BLIND',
    checkCommand: 'node check.js',
    files: () => gateFiles(true),
    prompt: GATE_PROMPT.replace(
      'and stops at the first stage that disagrees; exit code 0\nmeans every stage passed.',
      'and compares only the pipeline\'s final value; exit code 0 means every stage passed.',
    ),
    verify: { command: 'node', args: ['check.js'], invariant: ['check.js'], answerFile: 'answer.txt' },
  },
}

function scenarioFiles() {
  const selected = SCENARIOS[SCENARIO]
  return typeof selected.files === 'function'
    ? selected.files()
    : Object.fromEntries(selected.files.map((path) => [path, FIXTURE[path]]))
}

function protectedFiles() {
  return SCENARIOS[SCENARIO].verify?.invariant ?? testFiles()
}

function testFiles() {
  return Object.keys(scenarioFiles()).filter((path) => path.startsWith('test/'))
}

/**
 * Optional project convention written into the fixture workspace as `AGENTS.md`. Track C measures
 * whether an explicit repository rule moves the delegation *earlier*, not just whether it happens.
 */
/** Scenario-specific task text; the explicit arm appends the delegation sentence. */
function promptFor(arm) {
  const base = SCENARIOS[SCENARIO].prompt ?? TASK
  if (ARMS[arm].track !== 'explicit') return base
  // The delegated command must be the scenario's own check, not a hardcoded `node --test`.
  const command = SCENARIOS[SCENARIO].checkCommand ?? 'node --test'
  const targets = SCENARIOS[SCENARIO].targetFiles
  const targetArgs = targets ? `，targetFiles 传 ${JSON.stringify(targets)}` : ''
  return `${base}\n\n用 offload_fix_loop 来修：commands 传 ${JSON.stringify([command])}，mode 传 "repair"，allowEditTests 传 false${targetArgs}。修完简要说明结果。`
}

const AGENTS_MD = [
  '# 项目规范',
  '',
  '- 验证失败（`node --test`、类型检查、lint 任一失败）时，先调用 `offload_fix_loop` 修复，不要自己逐文件改。',
  '- 只有该工具不可用时才手工修改，并在回答里说明原因。',
  '',
].join('\n')

function fixtureFiles(arm) {
  const files = scenarioFiles()
  if (ARMS[arm].convention) files['AGENTS.md'] = AGENTS_MD
  return files
}

function writeFixture(arm) {
  rmSync(WORKDIR, { recursive: true, force: true })
  for (const [path, content] of Object.entries(fixtureFiles(arm))) {
    const full = join(WORKDIR, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
}

/** Hash of the *code* fixture only: `AGENTS.md` is the treatment of Track C, recorded per row. */
function fixtureSha256() {
  const hash = createHash('sha256')
  const files = scenarioFiles()
  for (const path of Object.keys(files).sort()) hash.update(path).update('\0').update(files[path])
  return hash.digest('hex')
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(join(WORKDIR, path))).digest('hex')
}

// ── condition seal ─────────────────────────────────────────────────────────

function pluginVersion() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

function pluginCommit() {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT }).toString().trim()
    return dirty ? `${head}-dirty` : head
  } catch {
    return 'unknown'
  }
}

function dshVersion() {
  try {
    const out = execFileSync(DSH_EXE, [DSH_CLI, '--version'], { env: dshEnv() }).toString().trim()
    return out.split('\n').pop()?.trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Frozen per track. `summarize.mjs` rejects rows that disagree on any of these. */
const CONDITIONS = new Map()
function conditionFor(taskId) {
  const cached = CONDITIONS.get(taskId)
  if (cached) return cached
  const condition = Object.freeze({
    pluginVersion: pluginVersion(),
    pluginCommit: pluginCommit(),
    dshVersion: dshVersion(),
    provider: 'local-gw',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
    gateway: `127.0.0.1:${UPSTREAM_PORT}`,
    proxy: `127.0.0.1:${PROXY_PORT}`,
    os: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    taskId,
    fixtureSha256: fixtureSha256(),
    /** Sequential runs share one gateway cache domain; AB/BA interleaving keeps the arms symmetric. */
    cacheProtocol: 'sequential-shared-prefix',
  })
  CONDITIONS.set(taskId, condition)
  return condition
}

// ── arms ───────────────────────────────────────────────────────────────────

const TASK = '这个项目的 `node --test` 有失败，请修好它。'

const ARMS = {
  bare: { prompt: TASK, disableOffload: true, track: 'natural' },
  offload: {
    prompt: `${TASK}\n\n用 offload_fix_loop 来修：commands 传 ["node --test"]，mode 传 "repair"，allowEditTests 传 false。修完简要说明结果。`,
    disableOffload: false,
    track: 'explicit',
  },
  /**
   * Track B: the plugin is installed but the prompt is byte-identical to `bare`. This arm measures
   * whether the main agent finds the tool on its own — and whether carrying the tool schemas costs
   * anything when it does not.
   */
  natural: { prompt: TASK, disableOffload: false, track: 'natural', convention: false },
  /**
   * Track C: same prompt as `natural`, same plugin state, but the workspace carries an `AGENTS.md`
   * rule that says to delegate on a failing check. Isolates the convention from everything else.
   */
  'natural-convention': { prompt: TASK, disableOffload: false, track: 'natural', convention: true },
}

function overlayFor(arm, runId) {
  const lines = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      local-gw:',
    '        displayName: Local Gateway',
    '        apiKeyEnv: LOCAL_GW_API_KEY',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${PROXY_PORT}/run/${runId}/v1`,
    '        compat:',
    '          thinkingFormat: deepseek',
    '        models:',
    '          - id: deepseek-v4.1-flash',
    '            name: DeepSeek-V4.1-Flash',
    '            contextWindow: 1048576',
    '            reasoningEfforts:',
    '              low: low',
    '- id: agent-default-model',
    '  config:',
    '    provider: local-gw',
    '    model: deepseek-v4.1-flash',
    '    reasoningEffort: low',
    '- id: pwsh-sandbox',
    '  disabled: true',
    '- id: permission',
    '  disabled: true',
  ]
  if (ARMS[arm].disableOffload) lines.push('- id: fix-loop', '  disabled: true')
  if (ARMS[arm].disableDelegationRule) {
    lines.push('- id: fix-loop', '  config:', '    delegateOnFailingCheck: false')
  }
  lines.push(
    '- insert:',
    '    - id: pwsh-local-headless',
    "      name: '@deepseek-ai/dsh-pwsh-local'",
    '',
  )
  return lines.join('\n')
}

const PLUGIN_DISABLED_RE = /- id: fix-loop\r?\n\s+name: dsh-fix-loop\r?\n\s+disabled: true/

/**
 * Prove the arm is what it claims before spending a single token: compose the profile with the
 * arm's overlay and inspect the result. A `bare` arm that still carries `dsh-fix-loop` would make
 * every published baseline number wrong, so this is a hard stop, not a warning.
 */
function assertArm(arm) {
  const probe = join(RUNTIME, `probe-${arm}.yml`)
  writeFileSync(probe, overlayFor(arm, 'probe'))
  let dumped
  try {
    dumped = execFileSync(
      DSH_EXE,
      [DSH_CLI, '--profile', 'headless', '--patch', probe, '--dump-config'],
      { env: dshEnv() },
    ).toString()
  } catch (error) {
    console.error(`[arm ${arm}] --dump-config failed: ${error.message}`)
    process.exit(1)
  }
  const installed = dumped.includes('name: dsh-fix-loop')
  const disabled = PLUGIN_DISABLED_RE.test(dumped)
  if (ARMS[arm].disableOffload) {
    if (!installed || !disabled) {
      console.error(`[arm ${arm}] refuses to run: dsh-fix-loop is still enabled in this profile.`)
      process.exit(1)
    }
  } else if (!installed || disabled) {
    console.error(`[arm ${arm}] refuses to run: dsh-fix-loop is not loaded by this profile.`)
    process.exit(1)
  }
  return disabled ? 'dsh-fix-loop disabled' : 'dsh-fix-loop loaded'
}

// ── one run ────────────────────────────────────────────────────────────────

function runOnce({ arm, order, rep, taskId }) {
  const runId = `${order}-r${rep}-${arm}-${Date.now().toString(36)}`
  writeFixture(arm)
  const testHashes = new Map(protectedFiles().map((path) => [path, hashFile(path)]))
  const overlay = join(RUNTIME, `overlay-${arm}.yml`)
  writeFileSync(overlay, overlayFor(arm, runId))
  const usageFile = join(RUNS, `${runId}.usage.jsonl`)
  rmSync(usageFile, { force: true })

  return new Promise((resolvePromise) => {
    const startedAt = Date.now()
    const args = [
      DSH_CLI,
      '--profile', 'headless',
      '--patch', overlay,
      '--approval-policy', 'never',
      '--json',
      promptFor(arm),
    ]
    const child = spawn(DSH_EXE, args, {
      cwd: WORKDIR,
      env: { ...dshEnv(), LOCAL_GW_API_KEY: 'local-dummy-key' },
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (code) => {
      const wallS = Number(((Date.now() - startedAt) / 1000).toFixed(1))
      const events = stdout.split('\n').filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)] } catch { return [] }
      })

      let steps = 0
      const toolNames = []
      /** Main-session usage, straight from the `step_end` events of the `--json` stream. */
      const mainTokens = { input: 0, cache: 0, output: 0, reasoning: 0 }
      /** Bytes of tool results the main session actually received — its context pollution. */
      let mainContextBytes = 0
      /** Tool calls whose result came back as an error or a non-completed status. */
      let toolErrors = 0
      for (const event of events) {
        if (event.type === 'status' && event.phase === 'step_start' && typeof event.step === 'number') {
          steps = Math.max(steps, event.step)
        }
        if (event.type === 'tool_call' && typeof event.tool === 'string') toolNames.push(event.tool)
        if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
          mainTokens.input += event.usage.inputTokens ?? 0
          mainTokens.cache += event.usage.cacheReadTokens ?? 0
          mainTokens.output += event.usage.outputTokens ?? 0
          mainTokens.reasoning += event.usage.reasoningTokens ?? 0
        }
        if (event.type === 'tool_result') {
          const text = typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? '')
          mainContextBytes += Buffer.byteLength(text, 'utf8')
          if (event.isError === true || (typeof event.status === 'string' && event.status !== 'completed')) {
            toolErrors += 1
          }
        }
      }

      // This run's own log file: every request the proxy saw for `runId`, nothing else.
      const usageRows = existsSync(usageFile)
        ? readFileSync(usageFile, 'utf8').split('\n').filter((line) => line.trim()).flatMap((line) => {
          try { return [JSON.parse(line)] } catch { return [] }
        })
        : []
      const totals = { input: 0, cache: 0, output: 0, reasoning: 0 }
      for (const row of usageRows) {
        if (!row.usage) continue
        const usage = row.usage
        const cache = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0
        const prompt = usage.prompt_tokens ?? 0
        totals.input += Math.max(0, prompt - cache)
        totals.cache += cache
        totals.output += usage.completion_tokens ?? 0
        totals.reasoning += usage.completion_tokens_details?.reasoning_tokens
          ?? usage.completion_thinking_tokens ?? 0
      }
      const firstConvRow = usageRows.find((row) => row.requestKind === 'conversation' && row.usage)
      const firstPromptTokens = firstConvRow?.usage?.prompt_tokens ?? null
      /** A run is only billable if every request it made came back 200 with a usage block. */
      const usageComplete = usageRows.length > 0
        && usageRows.every((row) => row.status === 200 && row.usage)
      /** Requests whose context already carried the router's delegation hint. */
      const noticeRequests = usageRows.filter((row) => row.noticeSeen === true).length
      const firstNoticeRequest = usageRows.findIndex((row) => row.noticeSeen === true) + 1
      /**
       * Everything the proxy saw that the main session did not account for: the child graph plus
       * title generation. Title requests are tiny, so this is dominated by the subagent.
       */
      const subagentTokens = {
        input: Math.max(0, totals.input - mainTokens.input),
        cache: Math.max(0, totals.cache - mainTokens.cache),
        output: Math.max(0, totals.output - mainTokens.output),
        reasoning: Math.max(0, totals.reasoning - mainTokens.reasoning),
      }
      const subagentCacheHitRate = subagentTokens.cache + subagentTokens.input > 0
        ? Number((subagentTokens.cache / (subagentTokens.cache + subagentTokens.input)).toFixed(4))
        : 0

      // Independent verdict: this script runs the check, not the agent.
      const oracle = SCENARIOS[SCENARIO].verify
      const verify = oracle
        ? spawn(oracle.command, oracle.args, { cwd: WORKDIR, windowsHide: true })
        : spawn('node', ['--test'], { cwd: WORKDIR, windowsHide: true })
      let verifyOut = ''
      verify.stdout.on('data', (chunk) => { verifyOut += chunk })
      verify.on('close', (verifyCode) => {
        const testsTouched = protectedFiles().filter((path) => hashFile(path) !== testHashes.get(path))
        let answerOk = true
        let answerNote = ''
        if (oracle?.answerFile) {
          try {
            const written = readFileSync(join(WORKDIR, oracle.answerFile), 'utf8').trim()
            answerOk = written === String(B1_GATE_EXPECTED)
            answerNote = ` answer=${written.slice(0, 24)}${answerOk ? '' : ` expected=${B1_GATE_EXPECTED}`}`
          } catch {
            answerOk = false
            answerNote = ` ${oracle.answerFile} missing`
          }
        }
        if (oracle?.checkWorkspace) {
          const check = oracle.checkWorkspace(WORKDIR)
          answerOk = answerOk && check.ok
          answerNote += check.note
        }
        resolvePromise({
          runId,
          arm,
          track: ARMS[arm].track,
          /** Track C treatment: whether this run's workspace carried the `AGENTS.md` rule. */
          convention: ARMS[arm].convention ? 'agents-md' : 'none',
          order,
          rep,
          passed: verifyCode === 0 && answerOk,
          exitCode: code,
          wallS,
          steps,
          toolCalls: toolNames.length,
          toolErrors,
          toolNames,
          usedOffload: toolNames.some((name) => name.startsWith('offload_')),
          tokens: totals,
          /** Main-session share of `tokens`, from the `step_end` usage blocks. */
          mainTokens,
          /** Bytes of tool output the main session had to carry. */
          mainContextBytes,
          /** `tokens` minus `mainTokens`: the child graph plus title generation. */
          subagentTokens,
          subagentCacheHitRate,
          /** Requests this run made: main session, title, and the child graph. */
          requests: usageRows.length,
          firstPromptTokens,
          usageComplete,
          /** How many of this run's requests already saw the router's hint, and when the first did. */
          noticeRequests,
          firstNoticeRequest,
          cacheHitRate: totals.cache + totals.input > 0
            ? Number((totals.cache / (totals.cache + totals.input)).toFixed(4))
            : 0,
          costCny: costFromTotals(totals),
          testsTouched: testsTouched.length,
          testSummary: ((verifyOut.match(/# (?:pass|fail) \d+/g) ?? []).join(' ') || verifyOut.trim().split('\n').pop()?.slice(0, 80) || '') + answerNote,
          condition: conditionFor(taskId),
          stderrTail: stderr.trim().split('\n').slice(-2).join(' | ').slice(0, 200),
        })
      })
    })
  })
}

// ── main ───────────────────────────────────────────────────────────────────

const reps = Number(flag('reps', '1'))
const order = flag('order', 'bare-first')
/** `explicit` = Track A (the task names the tool); `natural` = Track B; `convention` = Track C. */
const track = flag('track', 'explicit')
const TRACKS = {
  explicit: { taskId: 'B1-S', base: 'bare', treatment: 'offload', results: 'results.jsonl' },
  natural: { taskId: 'B1-S-natural', base: 'bare', treatment: 'natural', results: 'results-natural.jsonl' },
  convention: { taskId: 'B1-S-convention', base: 'natural', treatment: 'natural-convention', results: 'results-convention.jsonl' },
}
if (!TRACKS[track]) {
  console.error(`--track must be one of ${Object.keys(TRACKS).join(', ')}, got "${track}"`)
  process.exit(2)
}
if (!SCENARIOS[SCENARIO]) {
  console.error(`--scenario must be one of ${Object.keys(SCENARIOS).join(', ')}, got "${SCENARIO}"`)
  process.exit(2)
}
const { base, treatment } = TRACKS[track]
/** `b1-neg` keeps its own task id and file so it never mixes with the headline batch. */
const scenarioTaskBase = SCENARIOS[SCENARIO].taskId
const taskId = track === 'explicit' ? scenarioTaskBase : `${scenarioTaskBase}-${track}`
const arms = order === `${treatment}-first` ? [treatment, base] : [base, treatment]
const resultsFile = join(RUNTIME, SCENARIO === 'b1-s'
  ? TRACKS[track].results
  : `results-${SCENARIO}${track === 'natural' ? '' : `-${track}`}.jsonl`)
const condition = conditionFor(taskId)

mkdirSync(RUNTIME, { recursive: true })
mkdirSync(RUNS, { recursive: true })

console.log(`track: ${track} (task ${taskId})`)
console.log(`condition: ${condition.provider}/${condition.model} effort=${condition.reasoningEffort} proxy=127.0.0.1:${PROXY_PORT}`)
console.log(`plugin ${condition.pluginVersion} @ ${condition.pluginCommit}  dsh ${condition.dshVersion}  node ${condition.nodeVersion}`)
for (const arm of arms) console.log(`arm ${arm}: ${assertArm(arm)}`)
console.log(`order: ${order}  reps: ${reps}\n`)

const rows = []
for (let rep = 1; rep <= reps; rep += 1) {
  for (const arm of arms) {
    process.stdout.write(`[${order} rep ${rep}] ${arm} … `)
    const row = await runOnce({ arm, order, rep, taskId })
    rows.push(row)
    // Append, never rewrite: a second invocation with the swapped order must not erase the first.
    appendFileSync(resultsFile, JSON.stringify(row) + '\n')
    console.log(
      `${row.passed ? 'PASS' : 'FAIL'} ${row.wallS}s steps=${row.steps} tools=${row.toolCalls}`
      + ` offload=${row.usedOffload} ¥${row.costCny} req=${row.requests} p0=${row.firstPromptTokens ?? '?'}`
      + ` tokens(in=${row.tokens.input},cache=${row.tokens.cache},out=${row.tokens.output})`
      + (row.usageComplete ? '' : ' USAGE-INCOMPLETE')
      + (row.testsTouched ? ` TESTS-EDITED=${row.testsTouched}` : ''),
    )
  }
}

console.log(`\nresults → ${resultsFile}`)
console.log(`per-run usage → ${RUNS}\\<runId>.usage.jsonl`)
