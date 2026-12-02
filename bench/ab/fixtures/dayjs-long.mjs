/**
 * Realistic 4-turn long-session fixture built from the pinned upstream dayjs clone.
 *
 * Session structure (same DSH session across 4 consecutive user turns):
 *   Turn 1 (Cold-start repair): Fix 7 boundary defects in core + utc + duration (`test/oracle.test.js`).
 *   Turn 2 (Feature A):         Build `src/window.js` + `test/window.test.js` and pass `node --test`.
 *   Turn 3 (Mid-session repair): QA drops `test/plugins.test.js` uncovering 6 defects across 5 real
 *                               upstream plugins (`quarterOfYear`, `dayOfYear`, `isLeapYear`,
 *                               `isoWeek`, `relativeTime`); repair without touching tests.
 *   Turn 4 (Feature B):         Build `src/report.js` integrating Wave 1, Turn 2 `window.js`, and
 *                               Wave 2 plugins + `test/report.test.js`; pass full `node --test`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DAYJS_PIN } from './dayjs.mjs'
import { DAYJS_MULTI_DEFECTS, dayjsMultiDeepFixture } from './dayjs-multi.mjs'

export const WAVE2_PLUGIN_FILES = [
  'src/plugin/quarterOfYear/index.js',
  'src/plugin/dayOfYear/index.js',
  'src/plugin/isLeapYear/index.js',
  'src/plugin/isoWeek/index.js',
  'src/plugin/relativeTime/index.js',
]

export const WAVE2_DEFECTS = [
  {
    file: 'src/plugin/quarterOfYear/index.js',
    find: 'return Math.ceil((this.month() + 1) / 3)',
    replace: 'return Math.floor((this.month() + 1) / 3)',
    why: 'quarter() returns 0 for Jan/Feb instead of 1.',
  },
  {
    file: 'src/plugin/quarterOfYear/index.js',
    find: 'return this.add(number * 3, M)',
    replace: 'return this.add(number * 4, M)',
    why: 'add(n, "quarter") adds 4 months per quarter instead of 3.',
  },
  {
    file: 'src/plugin/dayOfYear/index.js',
    find: "const dayOfYear = Math.round((d(this).startOf('day') - d(this).startOf('year')) / 864e5) + 1",
    replace: "const dayOfYear = Math.round((d(this).startOf('day') - d(this).startOf('year')) / 864e5)",
    why: 'dayOfYear() is 0-indexed instead of 1-indexed.',
  },
  {
    file: 'src/plugin/isLeapYear/index.js',
    find: 'return ((this.$y % 4 === 0) && (this.$y % 100 !== 0)) || (this.$y % 400 === 0)',
    replace: 'return ((this.$y % 4 === 0) && (this.$y % 100 !== 0)) && (this.$y % 400 === 0)',
    why: 'isLeapYear() requires divisibility by 400 even for ordinary leap years like 2024.',
  },
  {
    file: 'src/plugin/isoWeek/index.js',
    find: 'return this.day() || 7',
    replace: 'return this.day()',
    why: 'isoWeekday() returns 0 for Sunday instead of 7.',
  },
  {
    file: 'src/plugin/relativeTime/index.js',
    find: 'isFuture = result > 0',
    replace: 'isFuture = result < 0',
    why: 'from()/to() swaps past and future suffixes.',
  },
]

export const PLUGINS_TEST = [
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import dayjs from '../src/index.js'",
  "import utc from '../src/plugin/utc/index.js'",
  "import quarterOfYear from '../src/plugin/quarterOfYear/index.js'",
  "import dayOfYear from '../src/plugin/dayOfYear/index.js'",
  "import isLeapYear from '../src/plugin/isLeapYear/index.js'",
  "import isoWeek from '../src/plugin/isoWeek/index.js'",
  "import relativeTime from '../src/plugin/relativeTime/index.js'",
  '',
  'dayjs.extend(utc)',
  'dayjs.extend(quarterOfYear)',
  'dayjs.extend(dayOfYear)',
  'dayjs.extend(isLeapYear)',
  'dayjs.extend(isoWeek)',
  'dayjs.extend(relativeTime)',
  '',
  "test('quarterOfYear computes 1-based quarters and adds 3 months per quarter', () => {",
  "  assert.equal(dayjs.utc('2024-01-15').quarter(), 1)",
  "  assert.equal(dayjs.utc('2024-10-01').quarter(), 4)",
  "  assert.equal(dayjs.utc('2024-01-15').add(1, 'quarter').format('YYYY-MM-DD'), '2024-04-15')",
  '})',
  '',
  "test('dayOfYear is 1-based across leap and non-leap years', () => {",
  "  assert.equal(dayjs.utc('2024-01-01').dayOfYear(), 1)",
  "  assert.equal(dayjs.utc('2024-03-01').dayOfYear(), 61)",
  "  assert.equal(dayjs.utc('2023-03-01').dayOfYear(), 60)",
  '})',
  '',
  "test('isLeapYear classifies 2024, 2000, 1900, and 2023 accurately', () => {",
  "  assert.equal(dayjs.utc('2024-06-01').isLeapYear(), true)",
  "  assert.equal(dayjs.utc('2000-06-01').isLeapYear(), true)",
  "  assert.equal(dayjs.utc('1900-06-01').isLeapYear(), false)",
  "  assert.equal(dayjs.utc('2023-06-01').isLeapYear(), false)",
  '})',
  '',
  "test('isoWeekday maps Monday=1 and Sunday=7', () => {",
  "  assert.equal(dayjs.utc('2024-03-04').isoWeekday(), 1)",
  "  assert.equal(dayjs.utc('2024-03-10').isoWeekday(), 7)",
  '})',
  '',
  "test('relativeTime formats past and future intervals with correct direction', () => {",
  "  const anchor = dayjs.utc('2024-03-10T12:00:00Z')",
  "  assert.equal(dayjs.utc('2024-03-08T12:00:00Z').from(anchor), '2 days ago')",
  "  assert.equal(dayjs.utc('2024-03-13T12:00:00Z').from(anchor), 'in 3 days')",
  '})',
  '',
].join('\n')

export function dayjsLongSessionFixture(root, inject = true) {
  const source = join(root, 'bench', 'ab', '.runtime', 'repos', 'dayjs')
  if (!existsSync(join(source, 'src', 'index.js'))) {
    throw new Error(`dayjs clone missing at ${source}. Run: node bench/ab/fetch-repos.mjs`)
  }
  const files = dayjsMultiDeepFixture(root, inject)
  files['package.json'] = JSON.stringify({
    name: 'dayjs-long-session-fixture',
    version: '0.0.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  }, null, 2) + '\n'
  files['README.md'] = `# dayjs multi-stage fixture\n\nVendored from ${DAYJS_PIN.repo} at ${DAYJS_PIN.commit} with core + 7 plugins.\n`

  for (const path of WAVE2_PLUGIN_FILES) {
    let text = readFileSync(join(source, path), 'utf8')
    for (const [from, to] of DAYJS_PIN.importExtensions) text = text.split(from).join(to)
    files[path] = text
  }

  if (inject) {
    for (const defect of WAVE2_DEFECTS) {
      const text = files[defect.file]
      const occurrences = text.split(defect.find).length - 1
      if (occurrences !== 1) {
        throw new Error(`wave2 defect anchor not unique in ${defect.file} (${occurrences} matches): ${defect.find}`)
      }
      files[defect.file] = text.replace(defect.find, defect.replace)
    }
  }

  return {
    initialFiles: files,
    turn3AddedFiles: { 'test/plugins.test.js': PLUGINS_TEST },
    wave1DefectCount: DAYJS_MULTI_DEFECTS.length,
    wave2DefectCount: WAVE2_DEFECTS.length,
  }
}
