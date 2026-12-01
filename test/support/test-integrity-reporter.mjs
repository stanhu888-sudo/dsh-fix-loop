/**
 * Test-integrity guard: makes two silent failures loud.
 *
 * 1. A test that is skipped (`it.skip`, `it.skipIf(...)`, `it.todo`) still shows green, so the
 *    suite claims coverage it never ran. `test/repro.test.ts` used to guard two cases with
 *    `skipIf(typeof moduleApi.registerHooks !== 'function')`, which silently dropped them on
 *    Node < 22.15. A skip is now a hard failure unless the line carries an explicit
 *    `no-skip-allowed:` justification.
 * 2. A `.ts` file under `test/` whose name does not end in `.test.ts` is never matched by the
 *    include glob (only `*.test.ts` under `test/` is collected), so it never runs and nothing
 *    complains.
 *
 * Both checks are static (source and filenames), so they do not depend on Vitest's internal
 * task objects and they behave the same on a full run and on a single-file run.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Directories under `test/` that hold helpers and fixtures rather than suites. */
const NON_SUITE_DIRS = new Set(['fixtures', 'support'])
/** Escape hatch marker: a deliberate skip must say why on the same line. */
const ALLOW_MARKER = 'no-skip-allowed:'

const BANNED = [
  { pattern: /\b(?:it|test|describe)\.skip\s*\(/, what: 'skip' },
  { pattern: /\.skipIf\s*\(/, what: 'skipIf' },
  { pattern: /\b(?:it|test|describe)\.todo\s*\(/, what: 'todo' },
  { pattern: /\.only\s*\(/, what: 'only' },
]

function posix(path) {
  return path.replace(/\\/g, '/')
}

/** Every `.ts` file under `test/`, excluding helper directories. */
function suiteFiles(root) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (NON_SUITE_DIRS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        found.push(posix(relative(root, full)))
      }
    }
  }
  walk(join(root, 'test'))
  return found
}

export default class TestIntegrityReporter {
  onTestRunEnd() {
    const root = process.cwd()
    const problems = []
    const files = suiteFiles(root)

    // ── 1. files that the include glob can never collect ────────────────────
    const unmatchable = files.filter((rel) => !rel.endsWith('.test.ts'))
    if (unmatchable.length > 0) {
      problems.push(
        `${unmatchable.length} file(s) under test/ can never be collected `
        + `(include is "test/**/*.test.ts"):\n`
        + unmatchable.map((rel) => `  ${rel}`).join('\n')
        + '\n  Rename to *.test.ts, or move it under test/support or test/fixtures.',
      )
    }

    // ── 2. skipped / todo / only markers ────────────────────────────────────
    const markers = []
    for (const rel of files.filter((file) => file.endsWith('.test.ts'))) {
      let text
      try {
        text = readFileSync(join(root, rel), 'utf8')
      } catch {
        continue
      }
      const lines = text.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (line.includes(ALLOW_MARKER)) continue
        for (const { pattern, what } of BANNED) {
          if (pattern.test(line)) {
            markers.push(`  ${rel}:${i + 1}  ${what}  ${line.trim().slice(0, 110)}`)
            break
          }
        }
      }
    }
    if (markers.length > 0) {
      problems.push(
        `${markers.length} skipped or focused test marker(s):\n${markers.join('\n')}\n`
        + '  A skip is not a pass. Make the precondition hold and assert it, or delete the test.\n'
        + `  For a deliberate, reviewed skip, append "// ${ALLOW_MARKER} <reason>" on the same line.`,
      )
    }

    if (problems.length === 0) return

    // Throwing inside a reporter hook fails the run; the explicit exit code covers hosts that
    // swallow reporter errors.
    process.exitCode = 1
    throw new Error(`\n[test-integrity] violated\n\n${problems.join('\n\n')}\n`)
  }
}
