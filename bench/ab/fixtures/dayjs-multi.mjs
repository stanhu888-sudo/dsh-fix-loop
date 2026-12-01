/**
 * Real multi-file repository fixtures built from the pinned upstream dayjs clone:
 *
 * 1. `dayjsMultiDeepFixture` (`b1-real-deep`):
 *    7 subtle boundary defects spread across 4 real upstream files (`src/index.js`,
 *    `src/utils.js`, `src/plugin/utc/index.js`, `src/plugin/duration/index.js`).
 *    `test/oracle.test.js` imports only `src/index.js` and the two plugins — never `src/utils.js`
 *    directly — exercising 2-hop dependency expansion on real library code.
 *
 * 2. `dayjsMultiOpaqueFixture` (`b1-real-opaque`):
 *    The exact same 6 upstream files and 7 defects, verified by `node verify.mjs` loading modules
 *    indirectly from `checks.json` via dynamic `import(spec)` and printing compact black-box
 *    assertion failures with zero file paths or stack traces — exercising `discover_targets`
 *    Layer 2 LLM scope discovery on a real codebase.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DAYJS_PIN } from './dayjs.mjs'

export const DAYJS_MULTI_DEFECTS = [
  {
    file: 'src/index.js',
    find: 'Math.floor(this.valueOf() / 1000)',
    replace: 'Math.round(this.valueOf() / 1000)',
    why: 'unix() rounds sub-second timestamps up instead of truncating.',
  },
  {
    file: 'src/utils.js',
    find: 'const absFloor = n => (n < 0 ? Math.ceil(n) || 0 : Math.floor(n))',
    replace: 'const absFloor = n => Math.floor(n)',
    why: 'negative sub-unit diff rounds away from zero instead of toward zero.',
  },
  {
    file: 'src/utils.js',
    find: "return `${negMinutes <= 0 ? '+' : '-'}${padStart(hourOffset, 2, '0')}:${padStart(minuteOffset, 2, '0')}`",
    replace: "return `${negMinutes < 0 ? '+' : '-'}${padStart(hourOffset, 2, '0')}:${padStart(minuteOffset, 2, '0')}`",
    why: 'UTC+0 offset formats as -00:00 instead of +00:00.',
  },
  {
    file: 'src/plugin/utc/index.js',
    find: 'const offset = Math.abs(input) <= 16 ? input * 60 : input',
    replace: 'const offset = Math.abs(input) < 16 ? input * 60 : input',
    why: 'utcOffset(16) treats 16 as minutes instead of +16 hours.',
  },
  {
    file: 'src/plugin/utc/index.js',
    find: "const UTC_FORMAT_DEFAULT = 'YYYY-MM-DDTHH:mm:ss[Z]'",
    replace: "const UTC_FORMAT_DEFAULT = 'YYYY-MM-DD HH:mm:ss[Z]'",
    why: 'default UTC ISO format drops the T separator.',
  },
  {
    file: 'src/plugin/duration/index.js',
    find: 'days += this.$d.weeks * 7',
    replace: 'days += this.$d.weeks * 6',
    why: 'duration weeks convert to 6 days instead of 7 in ISO output.',
  },
  {
    file: 'src/plugin/duration/index.js',
    find: "return result === 'P' || result === '-P' ? 'P0D' : result",
    replace: "return result === 'P' || result === '-P' ? 'PT0S' : result",
    why: 'zero duration formats as PT0S instead of P0D.',
  },
]

function buildBaseDayjsFiles(root, inject) {
  const source = join(root, 'bench', 'ab', '.runtime', 'repos', 'dayjs')
  if (!existsSync(join(source, 'src', 'index.js'))) {
    throw new Error(`dayjs clone missing at ${source}. Run: node bench/ab/fetch-repos.mjs`)
  }
  const files = {
    'package.json': JSON.stringify({
      name: 'dayjs-multi-fixture',
      version: '0.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    'README.md': `# dayjs multi-file fixture\n\nVendored from ${DAYJS_PIN.repo} at ${DAYJS_PIN.commit}.\n`,
  }
  for (const path of DAYJS_PIN.files) {
    let text = readFileSync(join(source, path), 'utf8')
    for (const [from, to] of DAYJS_PIN.importExtensions) text = text.split(from).join(to)
    files[path] = text
  }
  if (inject) {
    for (const defect of DAYJS_MULTI_DEFECTS) {
      const text = files[defect.file]
      const occurrences = text.split(defect.find).length - 1
      if (occurrences !== 1) {
        throw new Error(`defect anchor not unique in ${defect.file} (${occurrences} matches): ${defect.find}`)
      }
      files[defect.file] = text.replace(defect.find, defect.replace)
    }
  }
  return files
}

const ORACLE_TEST = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import dayjs from '../src/index.js'",
  "import utc from '../src/plugin/utc/index.js'",
  "import duration from '../src/plugin/duration/index.js'",
  '',
  'dayjs.extend(utc)',
  'dayjs.extend(duration)',
  '',
  "test('truncates sub-second unix timestamps', () => {",
  "  const at = dayjs.utc('2024-03-05T10:20:30.600Z')",
  '  assert.equal(at.unix(), Math.floor(at.valueOf() / 1000))',
  '})',
  '',
  "test('truncates negative sub-day diff toward zero', () => {",
  "  const a = dayjs.utc('2024-03-05T00:00:00Z')",
  "  const b = dayjs.utc('2024-03-05T12:00:00Z')",
  "  assert.equal(a.diff(b, 'day'), 0)",
  "  assert.equal(b.diff(a, 'day'), 0)",
  '})',
  '',
  "test('formats UTC+0 timezone offset with a leading plus sign', () => {",
  "  assert.equal(dayjs.utc('2024-03-05T10:20:30Z').format('Z'), '+00:00')",
  '})',
  '',
  "test('treats utcOffset(16) as hours and preserves ISO T in default UTC format', () => {",
  "  const d = dayjs.utc('2024-03-05T10:20:30Z')",
  '  assert.equal(d.utcOffset(16).utcOffset(), 960)',
  "  assert.equal(d.format(), '2024-03-05T10:20:30Z')",
  '})',
  '',
  "test('converts duration weeks to 7 days and formats zero duration as P0D', () => {",
  "  assert.equal(dayjs.duration({ weeks: 2 }).toISOString(), 'P14D')",
  "  assert.equal(dayjs.duration(0).toISOString(), 'P0D')",
  "  assert.equal(dayjs.duration({ hours: 1, minutes: 30 }).toISOString(), 'PT1H30M')",
  '})',
  '',
  "test('keeps baseline calendar arithmetic intact', () => {",
  "  assert.equal(dayjs.utc('2024-01-31').add(1, 'month').format('YYYY-MM-DD'), '2024-02-29')",
  "  assert.equal(dayjs.utc('2024-03-05').format('YYYY-MM'), '2024-03')",
  '})',
  '',
].join('\n')

const OPAQUE_MANIFEST = JSON.stringify({
  modules: {
    core: './src/index.js',
    utc: './src/plugin/utc/index.js',
    duration: './src/plugin/duration/index.js',
  },
  expected: {
    unix: 1709634030,
    negSubDayDiff: 0,
    utcZeroZone: '+00:00',
    utcOffset16: 960,
    utcDefaultFormat: '2024-03-05T10:20:30Z',
    twoWeeksIso: 'P14D',
    zeroDurationIso: 'P0D',
  },
}, null, 2) + '\n'

const OPAQUE_VERIFIER = [
  "import { readFileSync } from 'node:fs'",
  '',
  "const manifest = JSON.parse(readFileSync('checks.json', 'utf8'))",
  'const loaded = {}',
  'for (const [key, specifier] of Object.entries(manifest.modules)) {',
  '  loaded[key] = (await import(specifier)).default',
  '}',
  'const dayjs = loaded.core',
  'dayjs.extend(loaded.utc)',
  'dayjs.extend(loaded.duration)',
  '',
  'const exp = manifest.expected',
  "const sample = dayjs.utc('2024-03-05T10:20:30.600Z')",
  "const cleanSample = dayjs.utc('2024-03-05T10:20:30Z')",
  'const checks = [',
  "  ['unix-truncate', exp.unix, sample.unix()],",
  "  ['diff-neg-subday', exp.negSubDayDiff, dayjs.utc('2024-03-05T00:00:00Z').diff(dayjs.utc('2024-03-05T12:00:00Z'), 'day')],",
  "  ['utc-zone-zero', exp.utcZeroZone, cleanSample.format('Z')],",
  "  ['utc-offset-16', exp.utcOffset16, cleanSample.utcOffset(16).utcOffset()],",
  "  ['utc-default-format', exp.utcDefaultFormat, cleanSample.format()],",
  "  ['duration-weeks-iso', exp.twoWeeksIso, dayjs.duration({ weeks: 2 }).toISOString()],",
  "  ['duration-zero-iso', exp.zeroDurationIso, dayjs.duration(0).toISOString()],",
  ']',
  '',
  'let failed = 0',
  'for (const [name, expected, actual] of checks) {',
  '  if (actual !== expected) {',
  '    console.error(`FAIL [${name}]: expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`)',
  '    failed += 1',
  '  }',
  '}',
  'if (failed > 0) {',
  '  console.error(`Checks ${failed} failed | ${checks.length - failed} passed (${checks.length})`)',
  '  process.exit(1)',
  '}',
  'console.log(`Checks ${checks.length} passed (${checks.length})`)',
  '',
].join('\n')

export function dayjsMultiDeepFixture(root, inject) {
  const files = buildBaseDayjsFiles(root, inject)
  files['test/oracle.test.js'] = ORACLE_TEST
  return files
}

export function dayjsMultiOpaqueFixture(root, inject) {
  const files = buildBaseDayjsFiles(root, inject)
  files['checks.json'] = OPAQUE_MANIFEST
  files['verify.mjs'] = OPAQUE_VERIFIER
  return files
}
