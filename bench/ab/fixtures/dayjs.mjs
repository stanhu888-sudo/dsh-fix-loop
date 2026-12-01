/**
 * Real-repository fixture: dayjs, pinned at one commit.
 *
 * The source is vendored from a local clone (`.runtime/repos/dayjs`, fetched by
 * `bench/ab/fetch-repos.mjs`) instead of being embedded here, so the fixture stays a faithful copy
 * of upstream rather than a paraphrase of it. Two mechanical transformations are applied and
 * recorded:
 *
 * 1. extensionless relative imports gain `.js`, because upstream is bundled at publish time and
 *    Node's ESM resolver will not guess the extension;
 * 2. a `package.json` with `"type": "module"` is added so the vendored tree runs as ESM.
 *
 * The defects are injected afterwards by exact, unique string replacement. Each one is a plausible
 * slip that a boundary case catches and ordinary usage does not — no obviously broken syntax, no
 * renamed identifiers.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DAYJS_PIN = {
  repo: 'https://github.com/iamkun/dayjs.git',
  commit: 'd3e43be0489ff1d010aca42b3115b6059215ed60',
  /** Upstream paths, vendored as-is apart from the import-extension rewrite. */
  files: [
    'src/index.js',
    'src/constant.js',
    'src/utils.js',
    'src/locale/en.js',
    'src/plugin/duration/index.js',
    'src/plugin/utc/index.js',
  ],
  /** Import specifiers that need `.js` for Node ESM. */
  importExtensions: [
    ["./constant'", "./constant.js'"],
    ["./locale/en'", "./locale/en.js'"],
    ["./utils'", "./utils.js'"],
    ["'../../constant'", "'../../constant.js'"],
    ["'../../utils'", "'../../utils.js'"],
    ["'../constant'", "'../constant.js'"],
    ["'../utils'", "'../utils.js'"],
  ],
}

/**
 * Injected defects. `find` must occur exactly once in the vendored file; the builder throws
 * otherwise, so a drifting upstream commit fails loudly instead of silently injecting nothing.
 */
export const DAYJS_DEFECTS = [
  {
    file: 'src/index.js',
    find: '[23, 59, 59, 999]',
    replace: '[23, 59, 59, 998]',
    why: 'endOf(unit) stops one millisecond short; only millisecond-precision comparisons notice.',
  },
  {
    file: 'src/index.js',
    find: 'return this.endOf(units) < dayjs(that)',
    replace: 'return this.endOf(units) <= dayjs(that)',
    why: 'isBefore becomes true for two identical instants.',
  },
  {
    file: 'src/index.js',
    find: 'return dayjs(that) < this.startOf(units)',
    replace: 'return dayjs(that) <= this.startOf(units)',
    why: 'isAfter becomes true for two identical instants.',
  },
  {
    file: 'src/index.js',
    find: 'Math.floor(this.valueOf() / 1000)',
    replace: 'Math.round(this.valueOf() / 1000)',
    why: 'unix() rounds up from .5s instead of truncating; only sub-second timestamps notice.',
  },
  {
    file: 'src/index.js',
    find: 'return Utils.s($M + 1, 2, \'0\')',
    replace: 'return String($M + 1)',
    why: 'MM loses zero padding, so January–September render as 1–9.',
  },
]

/**
 * Build the fixture workspace in memory.
 * @param {string} root repository root, used to locate the vendored clone
 * @param {boolean} inject apply the defects (false yields the pristine baseline)
 */
export function dayjsFixture(root, inject) {
  const source = join(root, 'bench', 'ab', '.runtime', 'repos', 'dayjs')
  if (!existsSync(join(source, 'src', 'index.js'))) {
    throw new Error(
      `dayjs clone missing at ${source}. Run: node bench/ab/fetch-repos.mjs`,
    )
  }

  const files = {
    'package.json': JSON.stringify({
      name: 'dayjs-fixture',
      version: '0.0.0',
      private: true,
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    'README.md': `# dayjs fixture\n\nVendored from ${DAYJS_PIN.repo} at ${DAYJS_PIN.commit}.\n`,
  }

  for (const path of DAYJS_PIN.files) {
    let text = readFileSync(join(source, path), 'utf8')
    for (const [from, to] of DAYJS_PIN.importExtensions) text = text.split(from).join(to)
    files[path] = text
  }

  if (inject) {
    for (const defect of DAYJS_DEFECTS) {
      const text = files[defect.file]
      const occurrences = text.split(defect.find).length - 1
      if (occurrences !== 1) {
        throw new Error(
          `defect anchor not unique in ${defect.file} (${occurrences} matches): ${defect.find}`,
        )
      }
      files[defect.file] = text.replace(defect.find, defect.replace)
    }
  }

  files['test/oracle.test.js'] = readFileSync(
    join(root, 'bench', 'ab', 'fixtures', 'dayjs-oracle.test.js'),
    'utf8',
  )
  return files
}
