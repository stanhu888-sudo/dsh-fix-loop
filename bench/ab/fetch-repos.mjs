/**
 * Fetch the pinned real repositories used as fixtures.
 *
 *   node bench/ab/fetch-repos.mjs
 *
 * Clones into `bench/ab/.runtime/repos/<name>` when missing and checks out the pinned commit, so a
 * benchmark run never depends on whatever `main` happens to be that day.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DAYJS_PIN } from './fixtures/dayjs.mjs'
import { HONO_PIN } from './fixtures/hono.mjs'
import { PACKAGING_PIN } from './fixtures/packaging.mjs'
import { PACKAGING_SNAPSHOT, snapshotArchivePath } from './fixtures/interstep.mjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const REPOS = join(ROOT, 'bench', 'ab', '.runtime', 'repos')

function ensure(pin, name) {
  const target = join(REPOS, name)
  if (existsSync(join(target, '.git'))) {
    console.log(`${name}: present`)
  } else {
    mkdirSync(REPOS, { recursive: true })
    console.log(`${name}: cloning ${pin.repo}`)
    const cloneArgs = pin.tag
      ? ['-c', 'http.version=HTTP/1.1', 'clone', '--depth', '1', '--branch', pin.tag, pin.repo, target]
      : ['-c', 'http.version=HTTP/1.1', 'clone', pin.repo, target]
    execFileSync('git', cloneArgs, { stdio: 'inherit' })
  }
  try {
    execFileSync('git', ['-C', target, '-c', 'http.version=HTTP/1.1', 'fetch', '--depth', '1', 'origin', pin.commit], { stdio: 'inherit' })
  } catch {
    // Already fetched, or the server refuses by-SHA fetches; the checkout below still verifies.
  }
  execFileSync('git', ['-C', target, 'checkout', pin.commit], { stdio: 'inherit' })
  const head = execFileSync('git', ['-C', target, 'rev-parse', 'HEAD']).toString().trim()
  if (head !== pin.commit) throw new Error(`${name}: HEAD ${head} does not match pin ${pin.commit}`)
  console.log(`${name}: at ${head.slice(0, 12)}`)
}

ensure(DAYJS_PIN, 'dayjs')
ensure(HONO_PIN, 'hono')
ensure(PACKAGING_PIN, 'packaging')

const runtime = join(ROOT, 'bench', 'ab', '.runtime')
const archive = snapshotArchivePath(runtime, PACKAGING_SNAPSHOT)
if (!existsSync(archive)) {
  mkdirSync(runtime, { recursive: true })
  execFileSync('curl', [
    '--fail', '--silent', '--show-error', '--location', '--retry', '2', '--max-time', '60', '--output', archive,
    'https://codeload.github.com/pypa/packaging/tar.gz/' + PACKAGING_SNAPSHOT,
  ], { stdio: 'inherit' })
}
