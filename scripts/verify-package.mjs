/**
 * Packaging gate: prove the published tarball matches what the README claims.
 *
 * Four assertions:
 * 1. `dependencies` is empty — the package has zero runtime dependencies.
 * 2. The tarball contains only `lib/`, `cordis.patch.yml`, `README.md`, `package.json` — no
 *    `bench/`, no `.runtime/`, no local overlay, no stray secrets.
 * 3. `publint --strict` reports no errors or warnings.
 * 4. All three public subpaths import successfully from the packed artifact and expose exports.
 *
 *   node scripts/verify-package.mjs
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PUBLIC_SUBPATHS = [
  'dsh-fix-loop',
  'dsh-fix-loop/engine',
  'dsh-fix-loop/fix-loop',
]

const problems = []
const checks = []

function check(name, passed, detail) {
  checks.push({ name, passed, detail })
  if (!passed) problems.push(`${name}: ${detail}`)
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...options }).toString()
}

// 1. zero runtime dependencies -------------------------------------------------

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const runtimeDeps = Object.keys(pkg.dependencies ?? {})
check('zero runtime dependencies', runtimeDeps.length === 0, `dependencies = ${JSON.stringify(runtimeDeps)}`)

// 2. tarball whitelist ---------------------------------------------------------

const packDir = mkdtempSync(join(tmpdir(), 'dsh-fix-loop-pack-'))
let tarball
try {
  run('pnpm', ['pack', '--pack-destination', packDir], { shell: true })
  const packed = readdirSync(packDir).find((name) => name.endsWith('.tgz'))
  if (!packed) throw new Error(`pnpm pack produced no .tgz in ${packDir}`)
  tarball = join(packDir, packed)
} catch (error) {
  console.error(`pnpm pack failed: ${error.message}`)
  process.exit(1)
}

const entries = run('tar', ['-tzf', tarball]).split('\n').map((line) => line.trim()).filter(Boolean)
const files = entries.filter((entry) => !entry.endsWith('/'))
const allowed = (entry) => entry === 'package/package.json'
  || entry === 'package/README.md'
  || entry === 'package/cordis.patch.yml'
  || entry.startsWith('package/lib/')
const unexpected = files.filter((entry) => !allowed(entry))
check('tarball file whitelist', unexpected.length === 0, `unexpected entries: ${unexpected.join(', ') || 'none'}`)

const FORBIDDEN = ['bench/', '.runtime/', 'cordis.patch.local.yml', 'node_modules/', '.env']
const leaked = files.filter((entry) => FORBIDDEN.some((pattern) => entry.includes(pattern)))
check('no bench / runtime / local overlay in tarball', leaked.length === 0, leaked.join(', ') || 'none')

const declaredEntryPoints = [pkg.main, pkg.types].filter((value) => typeof value === 'string')
const missingEntryPoints = declaredEntryPoints.filter((entry) => !files.includes(`package/${entry.replace(/^\.\//, '')}`))
check('declared main/types are packed', missingEntryPoints.length === 0, missingEntryPoints.join(', ') || 'none')

// 3. publint -------------------------------------------------------------------

let publintOutput
try {
  publintOutput = run('pnpm', ['exec', 'publint', '--pack', 'pnpm', '--strict'], { shell: true })
  check('publint --strict', true, publintOutput.trim().split('\n').pop() ?? 'ok')
} catch (error) {
  const stdout = String(error.stdout ?? '')
  check('publint --strict', false, stdout.trim() || error.message)
}

// 4. every public subpath imports ----------------------------------------------

const unpacked = join(ROOT, '.tmp-package-verify')
rmSync(unpacked, { recursive: true, force: true })
mkdirSync(unpacked, { recursive: true })
try {
  run('tar', ['-xzf', tarball, '-C', unpacked])
  const installed = join(unpacked, 'node_modules', 'dsh-fix-loop')
  mkdirSync(join(unpacked, 'node_modules'), { recursive: true })
  symlinkSync(join(unpacked, 'package'), installed, 'junction')

  const probe = `
    const subpaths = ${JSON.stringify(PUBLIC_SUBPATHS)}
    const out = []
    for (const subpath of subpaths) {
      try {
        const mod = await import(subpath)
        out.push({ subpath, ok: true, exports: Object.keys(mod).length })
      } catch (error) {
        out.push({ subpath, ok: false, error: error.message })
      }
    }
    console.log(JSON.stringify(out))
  `
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: unpacked,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString().trim()
  const results = JSON.parse(raw)
  const failed = results.filter((result) => !result.ok)
  check(
    'all 3 public subpaths import',
    failed.length === 0,
    failed.length ? failed.map((result) => `${result.subpath}: ${result.error}`).join('; ') : `${results.length} subpaths ok`,
  )
  const empty = results.filter((result) => result.ok && result.exports === 0)
  check('every subpath exposes an export', empty.length === 0, empty.map((result) => result.subpath).join(', ') || 'none')

  // 5. no obvious secret material inside the packed sources ---------------------

  const secretPattern = /(?:sk-[A-Za-z0-9]{16,}|api[_-]?key\s*[:=]\s*['"][^'"]{12,}['"])/i
  const libDir = join(unpacked, 'package', 'lib')
  const offenders = existsSync(libDir)
    ? readdirSync(libDir, { recursive: true })
      .map((entry) => String(entry))
      .filter((entry) => entry.endsWith('.js') || entry.endsWith('.d.ts'))
      .filter((entry) => secretPattern.test(readFileSync(join(libDir, entry), 'utf8')))
    : []
  check('no secret material in packed sources', offenders.length === 0, offenders.join(', ') || 'none')
} finally {
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(packDir, { recursive: true, force: true })
}

// ── report ─────────────────────────────────────────────────────────────────

for (const entry of checks) {
  console.log(`${entry.passed ? 'ok  ' : 'FAIL'}  ${entry.name} — ${entry.detail}`)
}
if (problems.length > 0) {
  console.error(`\npackaging gate FAILED (${problems.length} problem(s))`)
  process.exit(1)
}
console.log('\npackaging gate OK — zero runtime dependencies, whitelisted tarball, 3 subpaths importable')
