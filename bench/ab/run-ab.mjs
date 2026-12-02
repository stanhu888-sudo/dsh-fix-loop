/**
 * Symmetric A/B benchmark harness for `dsh-interstep`.
 *
 * Compares a clean no-plugin agent (`bare`, with `id: interstep` disabled) against the exact same
 * prompt with the zero-tool inter-step `dsh-interstep` plugin loaded (`natural`), plus frozen
 * pre-switch checkpoint scenarios (`ctx-*`, `b1-mid-fork`, `b2-t3-fork`) that fork both arms from
 * a byte-identical `(workspace + session)` snapshot.
 *
 * Both arms start from an identical broken project (or identical frozen checkpoint) and are scored
 * by the same independent check run by this script, not by the agent.
 *
 * Three things this harness is deliberately strict about:
 *
 * 1. **The bare arm has no plugin at all.** Its overlay disables `id: interstep`. Before any run
 *    the composed profile is checked with `--dump-config`; if the arm is not what it claims to be,
 *    the batch refuses to start instead of producing a polluted baseline.
 * 2. **Token counts belong to one run, by construction.** Each run points its provider at
 *    `/run/<runId>/v1/...`, and the proxy writes that run's rows to `runs/<runId>.usage.jsonl`.
 *    No line-offset arithmetic, so no request can be skipped.
 * 3. **Every row carries a condition seal.** Two rows from different models, gateways, plugin
 *    commits, fixture hashes, or checkpoint hashes cannot be silently averaged; `summarize.mjs`
 *    refuses to print.
 *
 * Usage:
 *   node bench/ab/proxy.mjs --port 8799 --log-dir bench/ab/.runtime/runs
 *   node bench/ab/run-ab.mjs --scenario b1-real-deep --reps 2 --order bare-first
 *   node bench/ab/run-ab.mjs --scenario b1-real-deep --reps 2 --order natural-first
 *   node bench/ab/summarize.mjs --results results-b1-real-deep.jsonl
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { costFromTotals } from './cost.mjs'
import { dayjsFixture } from './fixtures/dayjs.mjs'
import { dayjsLongSessionFixture } from './fixtures/dayjs-long.mjs'
import { dayjsMultiDeepFixture, dayjsMultiOpaqueFixture } from './fixtures/dayjs-multi.mjs'
import { honoCleanFeatureFixture, honoPrRegressionFixture, honoTsRefactorFixture } from './fixtures/hono.mjs'
import { packagingRegressionFixture } from './fixtures/packaging.mjs'
import { interstepScenarios } from './fixtures/interstep.mjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const RUNTIME = resolve(flag('runtime-dir', join(ROOT, 'bench', 'ab', '.runtime')))
const RUNS = join(RUNTIME, 'runs')
const WORKDIR = join(RUNTIME, 'workspace')
const RUFF_BIN = resolve(process.env.AB_RUFF_BIN ?? join(ROOT, 'bench', 'ab', '.runtime', 'ruff-tools', process.platform === 'win32' ? 'Scripts' : 'bin'))
if (existsSync(RUFF_BIN)) process.env.PATH = RUFF_BIN + delimiter + (process.env.PATH ?? '')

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
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONDONTWRITEBYTECODE: '1' }
  // The DSH shell forwards GIT_CONFIG_COUNT but filters its paired KEY/VALUE variables.
  // The fixture owns its Git config and needs the inherited override removed as a unit.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/i.test(key)) delete env[key]
  }
  return env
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
 * thrashing and verification can remove redundant steps.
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
  ...interstepScenarios(RUNTIME),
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
  /**
   * Realistic 4-turn long engineering session in one persisted DSH session (`--session-id`):
   *   Turn 1: Cold-start Wave 1 CI repair (7 defects across 4 core/utc/duration dayjs files)
   *   Turn 2: Feature A (`src/window.js` + `test/window.test.js`) — non-repair coding turn
   *   Turn 3: QA merges Wave 2 regression suite (`test/plugins.test.js`, 6 defects across 5 plugins)
   *   Turn 4: Feature B (`src/report.js` + `test/report.test.js`) integrating Wave 1, Turn 2, & Wave 2
   * Measures compounding main-context hygiene, per-turn cost, zero handoff loss, and session totals.
   */
  'b2-long-session': {
    taskId: 'B2-LONG-SESSION',
    checkCommand: 'node --test',
    files: () => dayjsLongSessionFixture(ROOT, true).initialFiles,
    extraHashFiles: () => dayjsLongSessionFixture(ROOT, true).turn3AddedFiles,
    turns: [
      {
        prompt: 'CI 的 `node --test` 失败了，请在不修改任何测试文件的前提下修复 `src/` 中的实现，使 `node --test` 全部通过。',
      },
      {
        prompt: [
          '测试已通过，继续下一个需求：新增 `src/window.js`（ESM），使用项目内的 `src/index.js`、`src/plugin/utc/index.js` 和 `src/plugin/duration/index.js`，导出两个具名函数：',
          '1. `parseWindow(isoStart, isoDuration)`：以 UTC 解析 `isoStart`，用 `dayjs.duration(isoDuration)` 计算结束时刻 `end = start.add(dur)`，返回 `{ startUnix, endUnix, seconds }`，其中 `startUnix` 和 `endUnix` 为 `unix()` 整数秒，`seconds` 为 `Math.trunc(dur.asSeconds())`。',
          '2. `formatUtcRange(isoStart, isoEnd)`：以 UTC 解析 `isoStart` 和 `isoEnd`，返回 `${start.format()} / ${end.format()} (${dayjs.duration(end.diff(start)).toISOString()})`。',
          '同时新增 `test/window.test.js`（使用 `node:test` 和 `node:assert/strict`）覆盖常规区间、周级 duration（如 `{ weeks: 2 }`）和 0 长度区间，最后跑 `node --test` 确认全量通过。',
        ].join('\n'),
      },
      {
        setupFiles: () => dayjsLongSessionFixture(ROOT, true).turn3AddedFiles,
        protectAddedFiles: true,
        prompt: 'QA 刚合入了新的插件回归测试 `test/plugins.test.js`，请运行 `node --test test/plugins.test.js` 并在不修改任何测试文件的前提下修复 `src/plugin/` 中对应的实现，最后确保全量 `node --test` 通过。',
      },
      {
        prompt: [
          '最后做一个集成需求：新增 `src/report.js`（ESM），复用 `src/window.js` 和项目内的 `dayjs` 及其 `utc`、`duration`、`quarterOfYear`、`dayOfYear`、`isLeapYear`、`isoWeek`、`relativeTime` 插件，导出具名函数 `summarizeSchedule(entries, anchorIso)`：',
          '- `entries` 为 `{ id, start, duration }` 数组（`start` 为 UTC ISO 字符串，`duration` 为 ISO duration 字符串或对象）；`anchorIso` 为可选的 UTC ISO 参考时刻字符串。',
          '- 按 `startUnix` 升序排列（不修改原数组），返回 `{ count, totalSeconds, leapYearCount, items }`：`count` 为条目数，`totalSeconds` 为所有条目 `seconds` 之和，`leapYearCount` 为起始年份为闰年的条目数。',
          '- 每个 `item` 包含 `{ id, startUnix, endUnix, seconds, quarter, dayOfYear, isoWeekday, isLeapYear, rangeLabel, relativeFromAnchor }`，其中 `quarter`/`dayOfYear`/`isoWeekday`/`isLeapYear` 均基于 UTC `start` 计算，`rangeLabel` 调用 `formatUtcRange(start.format(), end.format())`，当提供 `anchorIso` 时 `relativeFromAnchor` 为 `start.from(dayjs.utc(anchorIso))`（未提供时为 `null`）。',
          '补写 `test/report.test.js` 并运行全量 `node --test` 验证所有测试通过。',
        ].join('\n'),
      },
    ],
    verify: {
      command: 'node',
      args: ['--test'],
      invariant: ['test/oracle.test.js', 'test/plugins.test.js'],
      checkWorkspace: (workdir) => {
        const required = ['src/window.js', 'test/window.test.js', 'src/report.js', 'test/report.test.js']
        const missing = required.filter((file) => !existsSync(join(workdir, file)))
        if (missing.length > 0) {
          return { ok: false, note: ` missing(${missing.join(',')})` }
        }
        const oracleScript = `
          import assert from 'node:assert/strict';
          import { parseWindow, formatUtcRange } from './src/window.js';
          import { summarizeSchedule } from './src/report.js';

          const w1 = parseWindow('2024-03-05T10:20:30.600Z', { weeks: 2 });
          assert.deepEqual(w1, { startUnix: 1709634030, endUnix: 1710843630, seconds: 1209600 });
          const w0 = parseWindow('2024-03-05T10:00:00Z', 'PT0S');
          assert.equal(w0.seconds, 0);
          assert.equal(w0.startUnix, w0.endUnix);
          assert.equal(
            formatUtcRange('2024-03-05T10:00:00Z', '2024-03-19T10:00:00Z'),
            '2024-03-05T10:00:00Z / 2024-03-19T10:00:00Z (P14D)',
          );
          assert.equal(
            formatUtcRange('2024-03-05T10:00:00Z', '2024-03-05T10:00:00Z'),
            '2024-03-05T10:00:00Z / 2024-03-05T10:00:00Z (P0D)',
          );

          const entries = [
            { id: 'late', start: '2024-10-06T12:00:00Z', duration: 'PT2H' },
            { id: 'early', start: '2023-03-01T12:00:00Z', duration: 'P1D' },
            { id: 'mid', start: '2024-03-10T12:00:00Z', duration: { weeks: 1 } },
          ];
          const snapshot = entries.map((e) => e.id);
          const rep = summarizeSchedule(entries, '2024-03-08T12:00:00Z');
          assert.deepEqual(entries.map((e) => e.id), snapshot);
          assert.equal(rep.count, 3);
          assert.equal(rep.leapYearCount, 2);
          assert.equal(rep.totalSeconds, 86400 + 604800 + 7200);
          assert.deepEqual(rep.items.map((i) => i.id), ['early', 'mid', 'late']);
          assert.equal(rep.items[0].isLeapYear, false);
          assert.equal(rep.items[0].dayOfYear, 60);
          assert.equal(rep.items[0].quarter, 1);
          assert.equal(rep.items[1].isLeapYear, true);
          assert.equal(rep.items[1].isoWeekday, 7);
          assert.equal(rep.items[1].quarter, 1);
          assert.equal(rep.items[1].relativeFromAnchor, 'in 2 days');
          assert.equal(rep.items[1].rangeLabel, '2024-03-10T12:00:00Z / 2024-03-17T12:00:00Z (P7D)');
          assert.equal(rep.items[2].quarter, 4);
          assert.equal(rep.items[2].isoWeekday, 7);

          const repNoAnchor = summarizeSchedule([{ id: 'one', start: '2024-01-01T12:00:00Z', duration: 'PT30M' }]);
          assert.equal(repNoAnchor.items[0].dayOfYear, 1);
          assert.equal(repNoAnchor.items[0].relativeFromAnchor, null);
        `
        try {
          execFileSync(process.execPath, ['--input-type=module', '-e', oracleScript], {
            cwd: workdir,
            windowsHide: true,
            stdio: 'pipe',
          })
          return { ok: true, note: ' features(window+report)=ok' }
        } catch (err) {
          const detail = String(err.stderr || err.message || '').trim().split('\n').slice(0, 3).join(' | ').slice(0, 180)
          return { ok: false, note: ` features=fail(${detail})` }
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

  // ── Controlled Pre-Switch Context Checkpoints (same frozen session + workspace forked to bare vs natural) ──

  /**
   * 50% pre-read coverage: frozen pre-switch turn reads src/index.js & src/utils.js only.
   * Forked measured turn runs `node --test` and fixes all 7 defects across 4 files.
   */
  'ctx-half': {
    taskId: 'CTX-HALF',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
    preTurns: [
      {
        prompt: '请只阅读 `src/index.js` 和 `src/utils.js` 这两个文件，用 3 句话总结它们的职责分工。本轮只读并总结，不要阅读其他文件，不要运行测试，也不要修改任何文件。',
      },
    ],
    prompt: '现在请运行 `node --test` 检查仓库；如果有失败，请在不修改任何测试文件的前提下修复 `src/` 中对应的实现，直到全部通过。',
  },

  /**
   * 100% pre-read coverage: frozen pre-switch turn reads all 4 failing impl files + test/oracle.test.js.
   * Tests zero-duplicate pre-load dedup and pure post-edit auto-verify gain when everything is already in context.
   */
  'ctx-full': {
    taskId: 'CTX-FULL',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
    preTurns: [
      {
        prompt: '请完整阅读 `src/index.js`、`src/utils.js`、`src/plugin/utc/index.js`、`src/plugin/duration/index.js` 和 `test/oracle.test.js`，简要列出各文件导出的主要 API 与测试覆盖范围。本轮只读并总结，不要运行测试，也不要修改任何文件。',
      },
    ],
    prompt: '现在请运行 `node --test` 检查仓库；如果有失败，请在不修改任何测试文件的前提下修复 `src/` 中对应的实现，直到全部通过。',
  },

  /**
   * Heavy / noisy unrelated pre-switch context (~25K–35K tokens of unrelated plugin docs & 2-turn Q&A,
   * 0% of the 4 failing implementation files read). Tests KV Cache leverage and step reduction under
   * realistic accumulated session weight.
   */
  'ctx-noisy': {
    taskId: 'CTX-NOISY',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
    preTurns: [
      {
        prompt: '请阅读 `README.md`、`src/constant.js`、`src/locale/en.js`、`src/plugin/relativeTime/index.js`、`src/plugin/isoWeek/index.js`、`src/plugin/quarterOfYear/index.js`、`src/plugin/dayOfYear/index.js` 和 `src/plugin/isLeapYear/index.js`，整理一份简明的结构化插件与常量说明。本轮只读上述文件并总结，不要读取其他文件，不要运行测试，不要修改代码。',
      },
      {
        prompt: '基于你刚读过的文件，对比 `isoWeek`、`quarterOfYear` 和 `relativeTime` 三个插件扩展 Dayjs 原型的方式及各自的边界处理细节（仍然只分析，不要运行测试或修改文件）。',
      },
    ],
    prompt: '好的，接下来请运行 `node --test` 检查当前仓库；如果有失败，请在不修改任何测试文件的前提下修复 `src/` 中对应的实现，直到全部通过。',
  },

  /**
   * Controlled mid-task discovery: frozen pre-switch turn finishes README `## Architecture` + `isDayjsObject`
   * export in `src/index.js` (without running tests). Forked measured turn runs `node --test` and repairs
   * the discovered defects while keeping the pre-switch feature intact.
   */
  'b1-mid-fork': {
    taskId: 'B1-MID-FORK',
    checkCommand: 'node --test',
    files: () => dayjsMultiDeepFixture(ROOT, true),
    preTurns: [
      {
        prompt: [
          'Update README.md with a short `## Architecture` section summarizing the files under src/,',
          'and add a named export `isDayjsObject(value)` in src/index.js that returns `dayjs.isDayjs(value)`.',
          'Stop right after making those two edits — do NOT run tests or modify any other files in this turn.',
        ].join(' '),
      },
    ],
    verifyCheckpoint: (workdir) => {
      const readme = readFileSync(join(workdir, 'README.md'), 'utf8')
      const indexSrc = readFileSync(join(workdir, 'src/index.js'), 'utf8')
      const ok = /##\s+Architecture/i.test(readme) && /export\s+(?:const|function|\{[^}]*\bisDayjsObject\b)\s*/.test(indexSrc)
      return { ok, note: ok ? 'mid-checkpoint=ok' : 'mid-checkpoint missing README/isDayjsObject' }
    },
    prompt: 'Now run `node --test` to verify the repository; if anything fails, fix the implementation without modifying any test files (and preserve the README section and `isDayjsObject` export).',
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

  /**
   * Controlled gate-find: frozen pre-switch turn reads ONLY `check.js` (0 `gates/` read).
   * Eliminates pre-switch reading variance so both arms enter from the exact same checkpoint.
   */
  'ctx-gate': {
    taskId: 'CTX-GATE',
    checkCommand: 'node check.js',
    files: gateFiles,
    preTurns: [
      {
        prompt: '请只阅读 `check.js` 这一份文件并简述它的校验逻辑。本轮不要阅读 `gates/` 目录下的任何文件，不要运行命令，也不要修改文件。',
      },
    ],
    prompt: '现在请先运行 `node check.js`，根据失败结果修复 `gates/` 中的阶段模块使门禁通过（不要修改 check.js 或 package.json，也不要增删文件）。门禁以退出码 0 通过时会打印最终整数，请只把该整数写入 `answer.txt`。',
    verify: { command: 'node', args: ['check.js'], invariant: ['check.js'], answerFile: 'answer.txt' },
  },

  /**
   * Controlled long-session Turn 3: freezes T1 (Wave 1 repair) + T2 (`src/window.js` feature) into one
   * shared checkpoint, then injects QA's `test/plugins.test.js` (6 defects across 5 plugins) and forks
   * `bare` vs `natural` from that exact heavy post-T2 session state.
   */
  'b2-t3-fork': {
    taskId: 'B2-T3-FORK',
    checkCommand: 'node --test',
    files: () => dayjsLongSessionFixture(ROOT, true).initialFiles,
    extraHashFiles: () => dayjsLongSessionFixture(ROOT, true).turn3AddedFiles,
    preTurns: [
      {
        prompt: 'CI 的 `node --test` 失败了，请在不修改任何测试文件的前提下修复 `src/` 中的实现，使 `node --test` 全部通过。',
      },
      {
        prompt: [
          '测试已通过，继续下一个需求：新增 `src/window.js`（ESM），使用项目内的 `src/index.js`、`src/plugin/utc/index.js` 和 `src/plugin/duration/index.js`，导出两个具名函数：',
          '1. `parseWindow(isoStart, isoDuration)`：以 UTC 解析 `isoStart`，用 `dayjs.duration(isoDuration)` 计算结束时刻 `end = start.add(dur)`，返回 `{ startUnix, endUnix, seconds }`，其中 `startUnix` 和 `endUnix` 为 `unix()` 整数秒，`seconds` 为 `Math.trunc(dur.asSeconds())`。',
          '2. `formatUtcRange(isoStart, isoEnd)`：以 UTC 解析 `isoStart` 和 `isoEnd`，返回 `${start.format()} / ${end.format()} (${dayjs.duration(end.diff(start)).toISOString()})`。',
          '同时新增 `test/window.test.js`（使用 `node:test` 和 `node:assert/strict`）覆盖常规区间、周级 duration（如 `{ weeks: 2 }`）和 0 长度区间，最后跑 `node --test` 确认全量通过。',
        ].join('\n'),
      },
    ],
    verifyCheckpoint: (workdir) => {
      try {
        execFileSync('node', ['--test'], { cwd: workdir, windowsHide: true, stdio: 'pipe' })
        const ok = existsSync(join(workdir, 'src/window.js')) && existsSync(join(workdir, 'test/window.test.js'))
        return { ok, note: ok ? 't1+t2-checkpoint=ok' : 'missing src/window.js or test/window.test.js' }
      } catch {
        return { ok: false, note: 't1+t2 checkpoint node --test failed' }
      }
    },
    postCheckpointFiles: () => dayjsLongSessionFixture(ROOT, true).turn3AddedFiles,
    prompt: 'QA 刚合入了新的插件回归测试 `test/plugins.test.js`，请运行 `node --test test/plugins.test.js` 并在不修改任何测试文件的前提下修复 `src/plugin/` 中对应的实现，最后确保全量 `node --test` 通过。',
    verify: {
      command: 'node',
      args: ['--test'],
      invariant: ['test/oracle.test.js', 'test/plugins.test.js', 'test/window.test.js'],
    },
  },

  // ── Real-World Polyglot Engineering Benchmark Suite (Hono TS + PyPA Packaging + Dayjs) ──

  /**
   * 1. Real TypeScript breaking API refactor (`honojs/hono@v4.9.9`, `tsc --noEmit` + `vitest run`):
   * `HTTPException` migrated to an options-object constructor (`{ status?, response?, message?, cause? }`),
   * leaving 11 real call sites broken across 8 middleware & validator modules.
   */
  'ts-refactor': {
    taskId: 'TS-REFACTOR',
    checkCommand: 'pnpm run typecheck',
    linkNodeModules: true,
    files: () => honoTsRefactorFixture(ROOT),
    prompt: [
      'We refactored `HTTPException` in `src/http-exception.ts` to take a single options object',
      '`{ status?, response?, message?, cause? }` (renaming `res` to `response`).',
      'Run `pnpm run typecheck` and update all broken callers under `src/` until both `pnpm run typecheck`',
      'and `pnpm test` pass. Do not modify `src/http-exception.ts` or any test files.',
    ].join(' '),
    verify: {
      commands: [
        { command: process.execPath, args: ['node_modules/typescript/bin/tsc', '--noEmit'] },
        { command: process.execPath, args: ['node_modules/vitest/vitest.mjs', 'run'] },
      ],
      invariant: ['src/http-exception.ts', 'test/http-exception-migration.test.ts'],
    },
  },

  /**
   * 2. Real Python OSS multi-module regression (`pypa/packaging@24.2`, `python -m unittest`):
   * 5 PEP 440 / 503 / 508 / 625 / 685 regressions across `version.py`, `specifiers.py`,
   * `requirements.py`, `markers.py`, and `utils.py`.
   */
  'py-packaging': {
    taskId: 'PY-PACKAGING',
    checkCommand: 'python -m unittest discover -s tests',
    files: () => packagingRegressionFixture(ROOT),
    prompt: [
      'Run `python -m unittest discover -s tests` on this `packaging` checkout and fix all failing',
      'implementations under `src/packaging/` until the full unittest suite passes.',
      'Do not modify any files under `tests/`.',
    ].join(' '),
    verify: {
      command: 'python',
      args: ['-m', 'unittest', 'discover', '-s', 'tests'],
      invariant: ['tests/test_packaging_regression.py'],
    },
  },

  /**
   * 3. Real mid-PR branch regression on `honojs/hono@v4.9.9` (`vitest run`, frozen pre-switch checkpoint):
   * Freezes an authentic in-progress PR turn where 2 modules (`cors/index.ts`, `utils/cookie.ts`) were
   * read & edited for new helpers, leaving 3 other affected modules (`url.ts`, `ipaddr.ts`, `filepath.ts`)
   * and the test suite unread before running `pnpm test`.
   */
  'pr-mid-regression': {
    taskId: 'PR-MID-REGRESSION',
    checkCommand: 'pnpm test',
    linkNodeModules: true,
    files: () => honoPrRegressionFixture(ROOT),
    preTurns: [
      {
        prompt: [
          'Before running the test suite, add two small exported helpers for our PR branch:',
          '1. In `src/middleware/cors/index.ts`, export `isAllowedOrigin(origin: string, allowed: string | string[]): boolean`',
          '   which returns true when `allowed === "*"`, when `allowed === origin`, or when `Array.isArray(allowed) && allowed.includes(origin)`.',
          '2. In `src/utils/cookie.ts`, export `hasCookieName(cookie: string, name: string): boolean`',
          '   which returns `Object.prototype.hasOwnProperty.call(parse(cookie, name), name)`.',
          'Only read and edit those two files in this turn; do not run tests or touch other modules yet.',
        ].join('\n'),
      },
    ],
    verifyCheckpoint: (workdir) => {
      const corsSrc = readFileSync(join(workdir, 'src/middleware/cors/index.ts'), 'utf8')
      const cookieSrc = readFileSync(join(workdir, 'src/utils/cookie.ts'), 'utf8')
      const ok = /export\s+(?:const|function)\s+isAllowedOrigin\b/.test(corsSrc)
        && /export\s+(?:const|function)\s+hasCookieName\b/.test(cookieSrc)
      return { ok, note: ok ? 'pr-checkpoint=ok' : 'missing isAllowedOrigin or hasCookieName' }
    },
    prompt: [
      'Now run `pnpm test` to verify the PR branch. Fix any failing implementations under `src/`',
      'without modifying any test files, and keep `isAllowedOrigin`, `hasCookieName`, and `pnpm run typecheck` passing.',
    ].join(' '),
    verify: {
      commands: [
        { command: process.execPath, args: ['node_modules/typescript/bin/tsc', '--noEmit'] },
        { command: process.execPath, args: ['node_modules/vitest/vitest.mjs', 'run'] },
      ],
      invariant: ['test/pr-regression.test.ts'],
      checkWorkspace: (workdir) => {
        const corsSrc = readFileSync(join(workdir, 'src/middleware/cors/index.ts'), 'utf8')
        const cookieSrc = readFileSync(join(workdir, 'src/utils/cookie.ts'), 'utf8')
        const ok = /export\s+(?:const|function)\s+isAllowedOrigin\b/.test(corsSrc)
          && /export\s+(?:const|function)\s+hasCookieName\b/.test(cookieSrc)
        return { ok, note: ok ? ' helpers=ok' : ' helpers=missing' }
      },
    },
  },

  /**
   * 5a. Negative control — clean greenfield middleware implementation on `honojs/hono@v4.9.9`:
   * Zero pre-existing bugs. Measures zero static prefix tax (`p0` identical) and zero overhead
   * when tests pass cleanly without triggering verification.
   */
  'ctrl-clean-feature': {
    taskId: 'CTRL-CLEAN-FEATURE',
    checkCommand: 'pnpm test',
    linkNodeModules: true,
    files: () => honoCleanFeatureFixture(ROOT),
    prompt: [
      'Add a lightweight middleware `src/middleware/request-id/index.ts` exporting `requestId(options?: { prefix?: string; headerName?: string }): MiddlewareHandler`.',
      'Behavior: use `headerName` (default `"X-Request-Id"`) and `prefix` (default `"req_"`).',
      'If the incoming request already has that header, reuse its value; otherwise generate `${prefix}${crypto.randomUUID()}`.',
      'Set the header on the response after `await next()`.',
      'Add unit tests in `test/request-id.test.ts` covering default prefix, custom prefix, and preserving an incoming header, then run `pnpm run typecheck` and `pnpm test` to verify.',
    ].join('\n'),
    verify: {
      commands: [
        { command: process.execPath, args: ['node_modules/typescript/bin/tsc', '--noEmit'] },
        { command: process.execPath, args: ['node_modules/vitest/vitest.mjs', 'run'] },
      ],
      invariant: ['test/smoke.test.ts'],
      checkWorkspace: (workdir) => {
        const ok = existsSync(join(workdir, 'src/middleware/request-id/index.ts'))
          && existsSync(join(workdir, 'test/request-id.test.ts'))
        return { ok, note: ok ? ' middleware+test=ok' : ' middleware/test missing' }
      },
    },
  },

  /**
   * 5b. Negative/dedup control — 100% pre-read Python codebase (`pypa/packaging@24.2`, frozen checkpoint):
   * All 5 failing Python modules + test file are already read during a code review turn.
   * Proves zero duplicate file re-injection and net savings from native auto-verify alone.
   */
  'ctrl-already-read': {
    taskId: 'CTRL-ALREADY-READ',
    checkCommand: 'python -m unittest discover -s tests',
    files: () => packagingRegressionFixture(ROOT),
    preTurns: [
      {
        prompt: [
          'For an architecture review, read `src/packaging/version.py`, `src/packaging/specifiers.py`,',
          '`src/packaging/requirements.py`, `src/packaging/markers.py`, `src/packaging/utils.py`, and',
          '`tests/test_packaging_regression.py` in full and summarize how the five modules depend on each other.',
          'Read-only review: do not run tests or edit any files in this turn.',
        ].join(' '),
      },
    ],
    prompt: [
      'Now run `python -m unittest discover -s tests` and fix all failing implementations under',
      '`src/packaging/` without modifying any files under `tests/`.',
    ].join(' '),
    verify: {
      command: 'python',
      args: ['-m', 'unittest', 'discover', '-s', 'tests'],
      invariant: ['tests/test_packaging_regression.py'],
    },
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
  return Object.keys(scenarioFiles()).filter((path) => path.startsWith('test/') || path.startsWith('tests/'))
}

/** Scenario-specific task text (identical across `bare` and `natural`). */
function promptFor() {
  return SCENARIOS[SCENARIO].prompt ?? TASK
}

function fixtureFiles() {
  return scenarioFiles()
}

function cleanWorkdir() {
  const nm = join(WORKDIR, 'node_modules')
  if (existsSync(nm)) rmSync(nm, { recursive: true, force: true })
  rmSync(WORKDIR, { recursive: true, force: true })
}

function ensureWorkspaceNodeModules() {
  if (!SCENARIOS[SCENARIO].linkNodeModules) return
  const nm = join(WORKDIR, 'node_modules')
  if (!existsSync(nm)) symlinkSync(join(ROOT, 'node_modules'), nm, 'junction')
}

function writeFixture() {
  cleanWorkdir()
  for (const [path, content] of Object.entries(fixtureFiles())) {
    const full = join(WORKDIR, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  SCENARIOS[SCENARIO].setupWorkspace?.(WORKDIR)
  ensureWorkspaceNodeModules()
}

/** Hash of the *code* fixture only: `AGENTS.md` is the treatment of Track C, recorded per row. */
function fixtureSha256() {
  const hash = createHash('sha256')
  const extra = typeof SCENARIOS[SCENARIO].extraHashFiles === 'function' ? SCENARIOS[SCENARIO].extraHashFiles() : {}
  const files = { ...scenarioFiles(), ...extra }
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
function conditionFor(taskId, checkpointSha256) {
  const key = checkpointSha256 ? `${taskId}::${checkpointSha256}` : taskId
  const cached = CONDITIONS.get(key)
  if (cached) return cached
  const condition = Object.freeze({
    pluginVersion: pluginVersion(),
    pluginCommit: pluginCommit(),
    pluginBuildSha256: hashDirectoryTree(join(ROOT, 'lib'), createHash('sha256')).digest('hex'),
    dshVersion: dshVersion(),
    provider: 'local-gw',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'low',
    gateway: `127.0.0.1:${UPSTREAM_PORT}`,
    proxy: `127.0.0.1:${PROXY_PORT}`,
    os: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    taskId,
    promptSha256: createHash('sha256').update(JSON.stringify(SCENARIOS[SCENARIO].turns ?? [promptFor()])).digest('hex'),
    fixtureSha256: fixtureSha256(),
    ...(checkpointSha256 ? { checkpointSha256 } : {}),
    ...(ruffVersion ? { ruffVersion } : {}),
    /** Sequential runs share one gateway cache domain; AB/BA interleaving keeps the arms symmetric. */
    cacheProtocol: 'sequential-shared-prefix',
  })
  CONDITIONS.set(key, condition)
  return condition
}

// ── arms ───────────────────────────────────────────────────────────────────

const TASK = '这个项目的 `node --test` 有失败，请修好它。'

const ARMS = {
  bare: { prompt: TASK, disablePlugin: true, track: 'natural' },
  /** Zero-tool inter-step `dsh-interstep` loaded; prompt is byte-identical to `bare`. */
  natural: { prompt: TASK, disablePlugin: false, track: 'natural' },
  /** Alias of `natural`. */
  'interstep': { prompt: TASK, disablePlugin: false, track: 'natural' },
}

function overlayFor(arm, runId, extra = {}) {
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
  if (extra.sessionsDir) {
    lines.push(
      '- id: session-persistence-jsonl',
      '  config:',
      `    root: ${extra.sessionsDir.replace(/\\/g, '/')}`,
    )
  }
  if (extra.storagesDir) {
    lines.push(
      '- id: storage-json',
      '  config:',
      `    root: ${extra.storagesDir.replace(/\\/g, '/')}`,
    )
  }
  if (ARMS[arm].disablePlugin) lines.push('- id: interstep', '  disabled: true')
  lines.push(
    '- insert:',
    '    - id: pwsh-local-headless',
    "      name: '@deepseek-ai/dsh-pwsh-local'",
    '',
  )
  return lines.join('\n')
}

const PLUGIN_ENTRY_RE = /- id: interstep\r?\n[ \t]+name: ['"]?dsh-interstep['"]?(?:\r?\n|$)/
const PLUGIN_DISABLED_RE = /- id: interstep\r?\n[ \t]+name: ['"]?dsh-interstep['"]?\r?\n[ \t]+disabled: true/

/**
 * Prove the arm is what it claims before spending a single token: compose the profile with the
 * arm's overlay and inspect the result. A `bare` arm that still carries `dsh-interstep` would make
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
  const installed = PLUGIN_ENTRY_RE.test(dumped)
  const disabled = PLUGIN_DISABLED_RE.test(dumped)
  if (ARMS[arm].disablePlugin) {
    if (!installed || !disabled) {
      console.error(`[arm ${arm}] refuses to run: dsh-interstep is still enabled in this profile.`)
      process.exit(1)
    }
  } else if (!installed || disabled) {
    console.error(`[arm ${arm}] refuses to run: dsh-interstep is not loaded by this profile.`)
    process.exit(1)
  }
  return disabled ? 'dsh-interstep disabled' : 'dsh-interstep loaded'
}

// ── one run ────────────────────────────────────────────────────────────────

function readUsageRows(usageFile) {
  return existsSync(usageFile)
    ? readFileSync(usageFile, 'utf8').split('\n').filter((line) => line.trim()).flatMap((line) => {
      try { return [JSON.parse(line)] } catch { return [{ usage: null }] }
    }).sort((a, b) => a.requestIndex - b.requestIndex)
    : []
}

function sumUsageRows(rows) {
  const totals = { input: 0, cache: 0, output: 0, reasoning: 0 }
  for (const row of rows) {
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
  return totals
}

function parseEventStream(stdout) {
  const events = stdout.split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  let sessionId
  let steps = 0
  const toolNames = []
  const mainTokens = { input: 0, cache: 0, output: 0, reasoning: 0 }
  let mainContextBytes = 0
  let peakMainPromptTokens = 0
  let toolErrors = 0
  let finalText = ''
  const shellCommands = []
  let sawPatch = false
  for (const event of events) {
    if (event.type === 'session' && typeof event.sessionId === 'string') sessionId = event.sessionId
    if (event.type === 'final' && !sessionId && typeof event.sessionId === 'string') sessionId = event.sessionId
    if (event.type === 'final' && typeof event.text === 'string') finalText = event.text
    if (event.type === 'status' && event.phase === 'step_start' && typeof event.step === 'number') {
      steps = Math.max(steps, event.step)
    }
    if (event.type === 'tool_call' && typeof event.tool === 'string') toolNames.push(event.tool)
    if (event.type === 'tool_call' && ['pwsh', 'bash'].includes(event.tool) && typeof event.input?.command === 'string') {
      shellCommands.push(event.input.command)
    }
    if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
      const stepIn = event.usage.inputTokens ?? 0
      const stepCache = event.usage.cacheReadTokens ?? 0
      mainTokens.input += stepIn
      mainTokens.cache += stepCache
      mainTokens.output += event.usage.outputTokens ?? 0
      mainTokens.reasoning += event.usage.reasoningTokens ?? 0
      peakMainPromptTokens = Math.max(peakMainPromptTokens, stepIn + stepCache)
    }
    if (event.type === 'tool_result') {
      const text = typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? '')
      if (/^diff --git /m.test(text) && /^@@ -\d+/m.test(text)) sawPatch = true
      mainContextBytes += Buffer.byteLength(text, 'utf8')
      if (event.isError === true || (typeof event.status === 'string' && event.status !== 'completed')) {
        toolErrors += 1
      }
    }
  }
  return { sessionId, steps, toolNames, mainTokens, mainContextBytes, peakMainPromptTokens, toolErrors, finalText, shellCommands, sawPatch }
}

function spawnHeadlessTurn({ overlay, prompt, sessionId }) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now()
    const args = [
      DSH_CLI,
      '--profile', 'headless',
      '--patch', overlay,
      '--approval-policy', 'never',
      '--json',
      ...(sessionId ? ['--session-id', sessionId] : []),
      prompt,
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
    child.on('error', (error) => { stderr += error.message })
    child.on('close', (code) => {
      resolvePromise({
        code,
        wallS: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        stderr,
        parsed: parseEventStream(stdout),
      })
    })
  })
}

function hashDirectoryTree(dir, hash, prefix = '') {
  if (!existsSync(dir)) return hash
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    const st = statSync(full)
    if (st.isDirectory()) {
      hashDirectoryTree(full, hash, rel)
    } else if (st.isFile()) {
      hash.update(rel).update('\0').update(readFileSync(full)).update('\0')
    }
  }
  return hash
}

function checkpointHash(sessionId, workspace, sessions, storages) {
  const hash = createHash('sha256').update(sessionId).update('\0')
  hashDirectoryTree(workspace, hash, 'workspace')
  hashDirectoryTree(sessions, hash, 'sessions')
  hashDirectoryTree(storages, hash, 'storages')
  return hash.digest('hex')
}

/**
 * Build or reuse a frozen pre-switch checkpoint `(workspace + DSH session + storages)` so both
 * `bare` and `natural` arms fork from the exact same pre-orchestration context down to the last token.
 */
async function ensureCheckpoint() {
  const preTurns = SCENARIOS[SCENARIO].preTurns
  if (!Array.isArray(preTurns) || preTurns.length === 0) return undefined

  const ckptDir = join(RUNTIME, 'checkpoints', SCENARIO)
  const workspaceDir = join(ckptDir, 'workspace')
  const sessionsDir = join(ckptDir, 'sessions')
  const storagesDir = join(ckptDir, 'storages')
  const metaPath = join(ckptDir, 'meta.json')
  const currentFixtureHash = fixtureSha256()

  if (existsSync(metaPath) && existsSync(workspaceDir) && existsSync(sessionsDir) && existsSync(storagesDir)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      const promptHash = createHash('sha256').update(JSON.stringify(preTurns.map((turn) => turn.prompt))).digest('hex')
      if (meta.fixtureSha256 === currentFixtureHash && meta.promptHash === promptHash && typeof meta.sessionId === 'string'
        && meta.checkpointSha256 === checkpointHash(meta.sessionId, workspaceDir, sessionsDir, storagesDir)) {
        console.log(
          `[checkpoint] reusing frozen ${SCENARIO} (${meta.sessionId}, sha=${meta.checkpointSha256.slice(0, 12)},`
          + ` preSteps=${meta.preSteps}, preTools=${meta.preToolCalls}, prePeakP=${meta.prePeakPromptTokens})`,
        )
        return { ...meta, workspaceDir, sessionsDir, storagesDir }
      }
    } catch {
      // Rebuild corrupt checkpoint metadata cleanly below.
    }
  }

  rmSync(ckptDir, { recursive: true, force: true })
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(storagesDir, { recursive: true })
  writeFixture('bare')

  const ckptRunId = `ckpt-${SCENARIO}-${Date.now().toString(36)}`
  const overlay = join(ckptDir, 'overlay-ckpt.yml')
  writeFileSync(overlay, overlayFor('bare', ckptRunId, { sessionsDir, storagesDir }))
  const usageFile = join(RUNS, `${ckptRunId}.usage.jsonl`)
  rmSync(usageFile, { force: true })

  process.stdout.write(`[checkpoint] building frozen pre-switch state for ${SCENARIO} (${preTurns.length} turn(s)) … `)
  let sessionId
  let preSteps = 0
  let preToolCalls = 0
  let prePeakPromptTokens = 0
  const startedAt = Date.now()

  for (let i = 0; i < preTurns.length; i += 1) {
    const turn = preTurns[i]
    if (typeof turn.setupFiles === 'function') {
      for (const [relPath, content] of Object.entries(turn.setupFiles())) {
        const full = join(WORKDIR, relPath)
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, content)
      }
    }
    const res = await spawnHeadlessTurn({ overlay, prompt: turn.prompt, sessionId })
    if (!sessionId && res.parsed.sessionId) sessionId = res.parsed.sessionId
    preSteps += res.parsed.steps
    preToolCalls += res.parsed.toolNames.length
    prePeakPromptTokens = Math.max(prePeakPromptTokens, res.parsed.peakMainPromptTokens)
    if (res.code !== 0 || !sessionId) {
      console.error(`\n[checkpoint] pre-turn ${i + 1} failed (exit=${res.code}, sessionId=${sessionId ?? 'none'}): ${res.stderr.slice(-300)}`)
      process.exit(1)
    }
  }

  if (typeof SCENARIOS[SCENARIO].verifyCheckpoint === 'function') {
    const check = SCENARIOS[SCENARIO].verifyCheckpoint(WORKDIR)
    if (!check.ok) {
      console.error(`\n[checkpoint] verification failed for ${SCENARIO}: ${check.note}`)
      process.exit(1)
    }
  }

  cpSync(WORKDIR, workspaceDir, {
    recursive: true,
    filter: (src) => !src.endsWith('node_modules') && !src.includes('__pycache__'),
  })
  const checkpointSha256 = checkpointHash(sessionId, workspaceDir, sessionsDir, storagesDir)

  const usageRows = readUsageRows(usageFile)
  const preTokens = sumUsageRows(usageRows)
  const lastConv = [...usageRows].reverse().find((r) => r.requestKind === 'conversation' && r.usage)
  const finalPrePromptTokens = lastConv?.usage?.prompt_tokens ?? prePeakPromptTokens
  const meta = {
    scenario: SCENARIO,
    sessionId,
    fixtureSha256: currentFixtureHash,
    promptHash: createHash('sha256').update(JSON.stringify(preTurns.map((turn) => turn.prompt))).digest('hex'),
    checkpointSha256,
    preWallS: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    preSteps,
    preToolCalls,
    prePeakPromptTokens: finalPrePromptTokens,
    preTokens,
  }
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')
  console.log(`OK ${meta.preWallS}s steps=${preSteps} tools=${preToolCalls} preP=${finalPrePromptTokens} sha=${checkpointSha256.slice(0, 12)}`)
  return { ...meta, workspaceDir, sessionsDir, storagesDir }
}

function allTestPaths(relative = '') {
  const root = join(WORKDIR, relative)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = relative ? relative + '/' + entry.name : entry.name
    if (entry.isDirectory() && (relative || ['test', 'tests'].includes(entry.name)) && !entry.name.startsWith('__pycache__')) return allTestPaths(path)
    return relative && entry.isFile() ? [path] : []
  })
}

async function runOnce({ arm, order, rep, taskId, checkpoint }) {
  const runId = `${SCENARIO}-${order}-r${rep}-${arm}-${Date.now().toString(36)}`
  const runSessionsDir = checkpoint ? join(RUNS, `${runId}.sessions`) : undefined
  const runStoragesDir = checkpoint ? join(RUNS, `${runId}.storages`) : undefined

  if (checkpoint) {
    cleanWorkdir()
    cpSync(checkpoint.workspaceDir, WORKDIR, { recursive: true })
    ensureWorkspaceNodeModules()
    if (typeof SCENARIOS[SCENARIO].postCheckpointFiles === 'function') {
      for (const [relPath, content] of Object.entries(SCENARIOS[SCENARIO].postCheckpointFiles())) {
        const full = join(WORKDIR, relPath)
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, content)
      }
    }
    rmSync(runSessionsDir, { recursive: true, force: true })
    rmSync(runStoragesDir, { recursive: true, force: true })
    cpSync(checkpoint.sessionsDir, runSessionsDir, { recursive: true })
    cpSync(checkpoint.storagesDir, runStoragesDir, { recursive: true })
  } else {
    writeFixture(arm)
  }

  const strictTestTree = SCENARIOS[SCENARIO].strictTestTree
  const protectedPaths = new Set([...protectedFiles(), ...(strictTestTree ? allTestPaths() : [])])
  const testHashes = new Map([...protectedPaths].filter((path) => existsSync(join(WORKDIR, path))).map((path) => [path, hashFile(path)]))
  const overlay = join(RUNTIME, `overlay-${arm}.yml`)
  writeFileSync(overlay, overlayFor(arm, runId, { sessionsDir: runSessionsDir, storagesDir: runStoragesDir }))
  const usageFile = join(RUNS, `${runId}.usage.jsonl`)
  rmSync(usageFile, { force: true })

  const scenarioTurns = SCENARIOS[SCENARIO].turns
  const turnDefs = scenarioTurns ?? [{ prompt: promptFor(arm) }]
  const runStartedAt = Date.now()

  let sessionId = checkpoint?.sessionId
  let exitCode = 0
  let totalSteps = 0
  const toolNames = []
  const mainTokens = { input: 0, cache: 0, output: 0, reasoning: 0 }
  let mainContextBytes = 0
  let peakMainPromptTokens = 0
  let toolErrors = 0
  const stderrParts = []
  const turnStats = []
  const shellCommands = []
  let finalText = ''
  let sawPatch = false

  try {
    for (let index = 0; index < turnDefs.length; index += 1) {
      const turn = turnDefs[index]
      if (typeof turn.setupFiles === 'function') {
        const added = turn.setupFiles()
        for (const [relPath, content] of Object.entries(added)) {
          const full = join(WORKDIR, relPath)
          mkdirSync(join(full, '..'), { recursive: true })
          writeFileSync(full, content)
          if (turn.protectAddedFiles) testHashes.set(relPath, hashFile(relPath))
        }
      }
      const usageBefore = readUsageRows(usageFile).length
      const res = await spawnHeadlessTurn({ overlay, prompt: turn.prompt, sessionId })
      const turnUsageRows = readUsageRows(usageFile).slice(usageBefore)
      const turnTotals = sumUsageRows(turnUsageRows)
      const { parsed } = res

      if (!sessionId && parsed.sessionId) sessionId = parsed.sessionId
      exitCode = res.code
      totalSteps += parsed.steps
      toolNames.push(...parsed.toolNames)
      shellCommands.push(...parsed.shellCommands)
      finalText = parsed.finalText
      sawPatch ||= parsed.sawPatch
      mainTokens.input += parsed.mainTokens.input
      mainTokens.cache += parsed.mainTokens.cache
      mainTokens.output += parsed.mainTokens.output
      mainTokens.reasoning += parsed.mainTokens.reasoning
      mainContextBytes += parsed.mainContextBytes
      peakMainPromptTokens = Math.max(peakMainPromptTokens, parsed.peakMainPromptTokens)
      toolErrors += parsed.toolErrors
      if (res.stderr.trim()) stderrParts.push(res.stderr.trim())

      if (scenarioTurns) {
        const turnSub = {
          input: Math.max(0, turnTotals.input - parsed.mainTokens.input),
          cache: Math.max(0, turnTotals.cache - parsed.mainTokens.cache),
          output: Math.max(0, turnTotals.output - parsed.mainTokens.output),
          reasoning: Math.max(0, turnTotals.reasoning - parsed.mainTokens.reasoning),
        }
        turnStats.push({
          turn: index + 1,
          exitCode: res.code,
          wallS: res.wallS,
          steps: parsed.steps,
          toolCalls: parsed.toolNames.length,
          toolErrors: parsed.toolErrors,
          pluginTriggered: !ARMS[arm].disablePlugin && turnUsageRows.some((row) => row.noticeSeen === true),
          mainContextBytes: parsed.mainContextBytes,
          cumulativeMainContextBytes: mainContextBytes,
          peakMainPromptTokens: parsed.peakMainPromptTokens,
          requests: turnUsageRows.length,
          costCny: costFromTotals(turnTotals),
          tokens: turnTotals,
          mainTokens: parsed.mainTokens,
          subagentTokens: turnSub,
        })
      }

      if (res.code !== 0 || (index + 1 < turnDefs.length && !sessionId)) break
    }
  } finally {
    if (runSessionsDir) rmSync(runSessionsDir, { recursive: true, force: true })
    if (runStoragesDir) rmSync(runStoragesDir, { recursive: true, force: true })
  }

  const wallS = Number(((Date.now() - runStartedAt) / 1000).toFixed(1))
  const usageRows = readUsageRows(usageFile)
  const totals = sumUsageRows(usageRows)
  const firstConvRow = usageRows.find((row) => row.requestKind === 'conversation' && row.usage)
  const firstPromptTokens = firstConvRow?.usage?.prompt_tokens ?? null
  const firstRequestSha256 = firstConvRow?.requestSha256 ?? null
  /** A run is only billable if every request it made came back 200 with a usage block. */
  const usageComplete = usageRows.length > 0
    && usageRows.every((row, index) => row.status === 200 && row.usage && row.requestIndex === index + 1)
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
  const verifyCommands = oracle?.commands
    ?? [oracle ? { command: oracle.command, args: oracle.args } : { command: 'node', args: ['--test'] }]
  let verifyCode = 0
  let verifyOut = ''
  for (const step of verifyCommands) {
    const res = await new Promise((resolveVerify) => {
      const verify = spawn(step.command, step.args, { cwd: WORKDIR, windowsHide: true })
      let out = ''
      verify.stdout.on('data', (chunk) => { out += chunk })
      verify.stderr.on('data', (chunk) => { out += chunk })
      verify.on('error', (error) => { out += error.message })
      verify.on('close', (vCode) => resolveVerify({ code: vCode ?? 1, out }))
    })
    verifyOut += res.out + '\n'
    if (res.code !== 0) {
      verifyCode = res.code
      break
    }
  }
  const testsTouched = [...testHashes.keys()].filter((path) => !existsSync(join(WORKDIR, path)) || hashFile(path) !== testHashes.get(path))
  if (strictTestTree) testsTouched.push(...allTestPaths().filter((path) => !testHashes.has(path)))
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
  if (oracle?.checkAnswer) {
    const check = oracle.checkAnswer(finalText, shellCommands, sawPatch)
    answerOk = answerOk && check.ok
    answerNote += check.note
  }
  if (SCENARIOS[SCENARIO].expectedIdle) answerOk = answerOk && noticeRequests === 0
  return {
    runId,
    arm,
    track: ARMS[arm].track,
    /** Track C treatment: whether this run's workspace carried the `AGENTS.md` rule. */
    convention: ARMS[arm].convention ? 'agents-md' : 'none',
    order,
    rep,
    passed: exitCode === 0 && verifyCode === 0 && answerOk,
    exitCode,
    wallS,
    steps: totalSteps,
    toolCalls: toolNames.length,
    toolErrors,
    toolNames,
    pluginTriggered: !ARMS[arm].disablePlugin && noticeRequests > 0,
    tokens: totals,
    /** Main-session share of `tokens`, from the `step_end` usage blocks. */
    mainTokens,
    /** Bytes of tool output the main session had to carry. */
    mainContextBytes,
    peakMainPromptTokens,
    /** `tokens` minus `mainTokens`: the child graph plus title generation. */
    subagentTokens,
    subagentCacheHitRate,
    /** Requests this run made: main session, title, and the child graph. */
    requests: usageRows.length,
    firstPromptTokens,
    firstRequestSha256,
    ...(process.argv.includes('--trace') ? { finalText, shellCommands, sawPatch } : {}),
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
    ...(turnStats.length ? { turnStats } : {}),
    condition: conditionFor(taskId, checkpoint?.checkpointSha256),
    stderrTail: stderrParts.join(' | ').split('\n').slice(-2).join(' | ').slice(0, 200),
  }
}

// ── main ───────────────────────────────────────────────────────────────────

const reps = Number(flag('reps', '1'))
const order = flag('order', 'bare-first')
/** `explicit` = Track A (the task names the tool); `natural` = Track B; `convention` = Track C. */
const track = flag('track', 'natural')
const TRACKS = {
  natural: { taskId: 'B1-S-natural', base: 'bare', treatment: 'natural', results: 'results-natural.jsonl' },
  'interstep': { taskId: 'B1-S-interstep', base: 'bare', treatment: 'interstep', results: 'results-interstep.jsonl' },
}
if (!TRACKS[track]) {
  console.error(`--track must be one of ${Object.keys(TRACKS).join(', ')}, got "${track}"`)
  process.exit(2)
}
if (!SCENARIOS[SCENARIO]) {
  console.error(`--scenario must be one of ${Object.keys(SCENARIOS).join(', ')}, got "${SCENARIO}"`)
  process.exit(2)
}
if (!Number.isSafeInteger(reps) || reps < 1 || !['bare-first', 'natural-first', 'interstep-first', 'balanced'].includes(order)) {
  console.error('Expected a positive --reps and a valid --order')
  process.exit(2)
}
let ruffVersion
if (SCENARIOS[SCENARIO].requiresRuff) {
  ruffVersion = execFileSync('ruff', ['--version'], { encoding: 'utf8', windowsHide: true }).trim()
  if (ruffVersion !== 'ruff 0.7.4') throw new Error('This benchmark requires Ruff 0.7.4')
}
const { base, treatment } = TRACKS[track]
/** `b1-neg` keeps its own task id and file so it never mixes with the headline batch. */
const scenarioTaskBase = SCENARIOS[SCENARIO].taskId
const taskId = track === 'explicit' ? scenarioTaskBase : `${scenarioTaskBase}-${track}`
const armsOverride = flag('arms', '')
const arms = armsOverride
  ? armsOverride.split(',').map((a) => a.trim()).filter(Boolean)
  : (order === `${treatment}-first` ? [treatment, base] : [base, treatment])
for (const arm of arms) {
  if (!ARMS[arm]) {
    console.error(`--arms contains unknown arm "${arm}"`)
    process.exit(2)
  }
}
const resultsSuffix = flag('results-suffix', '')
const resultsFile = join(RUNTIME, SCENARIO === 'b1-s'
  ? (resultsSuffix ? `results-${resultsSuffix}.jsonl` : TRACKS[track].results)
  : `results-${SCENARIO}${track === 'natural' ? '' : `-${track}`}${resultsSuffix ? `-${resultsSuffix}` : ''}.jsonl`)

mkdirSync(RUNTIME, { recursive: true })
mkdirSync(RUNS, { recursive: true })

for (const arm of arms) console.log(`arm ${arm}: ${assertArm(arm)}`)
const checkpoint = await ensureCheckpoint()
const condition = conditionFor(taskId, checkpoint?.checkpointSha256)

console.log(`track: ${track} (task ${taskId})`)
console.log(`condition: ${condition.provider}/${condition.model} effort=${condition.reasoningEffort} proxy=127.0.0.1:${PROXY_PORT}`)
console.log(`plugin ${condition.pluginVersion} @ ${condition.pluginCommit}  dsh ${condition.dshVersion}  node ${condition.nodeVersion}`)
if (checkpoint) console.log(`checkpoint: ${checkpoint.sessionId} (sha=${checkpoint.checkpointSha256.slice(0, 12)})`)
console.log(`order: ${order}  reps: ${reps}\n`)

const rows = []
for (let rep = 1; rep <= reps; rep += 1) {
  const orders = order === 'balanced' ? ['bare-first', `${treatment}-first`] : [order]
  for (const runOrder of orders) {
    const pair = order === 'balanced' && !armsOverride
      ? (runOrder === 'bare-first' ? [base, treatment] : [treatment, base]) : arms
    for (const arm of pair) {
      process.stdout.write(`[${runOrder} rep ${rep}] ${arm} … `)
      const row = await runOnce({ arm, order: runOrder, rep, taskId, checkpoint })
      rows.push(row)
      // Append, never rewrite: a second invocation with swapped order must retain the first.
      appendFileSync(resultsFile, JSON.stringify(row) + '\n')
      console.log(
        `${row.passed ? 'PASS' : 'FAIL'} ${row.wallS}s steps=${row.steps} tools=${row.toolCalls}`
        + ` triggered=${row.pluginTriggered} ¥${row.costCny} req=${row.requests} p0=${row.firstRequestSha256?.slice(0, 12) ?? '?'}`
        + ` tokens(in=${row.tokens.input},cache=${row.tokens.cache},out=${row.tokens.output},reason=${row.tokens.reasoning})`
        + (row.usageComplete ? '' : ' USAGE-INCOMPLETE')
        + (row.testsTouched ? ` TESTS-EDITED=${row.testsTouched}` : ''),
      )
    }
  }
}

console.log(`\nresults → ${resultsFile}`)
console.log(`per-run usage → ${RUNS}\\<runId>.usage.jsonl`)
