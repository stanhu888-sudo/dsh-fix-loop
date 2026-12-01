/**
 * Fetch the pinned real repositories used as fixtures.
 *
 *   node bench/ab/fetch-repos.mjs
 *
 * Clones into `bench/ab/.runtime/repos/<name>` when missing and checks out the pinned commit, so a
 * benchmark run never depends on whatever `main` happens to be that day. The clone is gitignored;
 * the pin lives in `bench/ab/fixtures/dayjs.mjs`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DAYJS_PIN } from './fixtures/dayjs.mjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const REPOS = join(ROOT, 'bench', 'ab', '.runtime', 'repos')

function ensure(pin, name) {
  const target = join(REPOS, name)
  if (existsSync(join(target, '.git'))) {
    console.log(`${name}: present`)
  } else {
    mkdirSync(REPOS, { recursive: true })
    console.log(`${name}: cloning ${pin.repo}`)
    execFileSync('git', ['clone', pin.repo, target], { stdio: 'inherit' })
  }
  try {
    execFileSync('git', ['-C', target, 'fetch', '--depth', '1', 'origin', pin.commit], { stdio: 'inherit' })
  } catch {
    // Already fetched, or the server refuses by-SHA fetches; the checkout below still reports.
  }
  execFileSync('git', ['-C', target, 'checkout', pin.commit], { stdio: 'inherit' })
  const head = execFileSync('git', ['-C', target, 'rev-parse', 'HEAD']).toString().trim()
  if (head !== pin.commit) throw new Error(`${name}: HEAD ${head} does not match pin ${pin.commit}`)
  console.log(`${name}: at ${head.slice(0, 12)}`)
}

ensure(DAYJS_PIN, 'dayjs')
