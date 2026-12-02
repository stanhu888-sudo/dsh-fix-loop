/**
 * Real TypeScript fixtures built from a pinned commit of `honojs/hono` (`v4.9.9`).
 *
 * Three engineering scenarios:
 * 1. `honoTsRefactorFixture`: breaking `HTTPException` signature migration (`tsc --noEmit` + `vitest run`)
 *    affecting 11 real call sites across 8 middleware/validator modules.
 * 2. `honoPrRegressionFixture`: realistic mid-PR branch regressions across 5 utility/middleware modules
 *    (checked with `vitest run`, designed for frozen pre-switch checkpoint forking).
 * 3. `honoCleanFeatureFixture`: zero-bug baseline for greenfield middleware implementation (negative control).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const HONO_PIN = Object.freeze({
  repo: 'https://github.com/honojs/hono.git',
  tag: 'v4.9.9',
  commit: '16eb88269ffb0ae68590ad55ac9ac58807850f26',
})

const INCLUDED_SUBDIRS = [
  'client',
  'request',
  'router',
  'utils',
  'validator',
  'helper/adapter',
  'helper/conninfo',
  'helper/cookie',
  'middleware/basic-auth',
  'middleware/bearer-auth',
  'middleware/body-limit',
  'middleware/cors',
  'middleware/csrf',
  'middleware/etag',
  'middleware/ip-restriction',
  'middleware/jwt',
  'middleware/logger',
  'middleware/powered-by',
  'middleware/pretty-json',
  'middleware/timeout',
]

function loadCleanHono(root) {
  const repoDir = join(root, 'bench', 'ab', '.runtime', 'repos', 'hono')
  const srcRoot = join(repoDir, 'src')
  if (!existsSync(join(srcRoot, 'hono.ts'))) {
    throw new Error(`hono checkout missing at ${repoDir}. Run: node bench/ab/fetch-repos.mjs`)
  }

  const files = {
    'package.json': JSON.stringify({
      name: 'hono-bench-workspace',
      version: '4.9.9',
      private: true,
      type: 'module',
      scripts: {
        typecheck: 'tsc --noEmit',
        test: 'vitest run',
      },
    }, null, 2) + '\n',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ['node'],
      },
      include: ['src/**/*.ts', 'test/**/*.ts'],
    }, null, 2) + '\n',
    'vitest.config.ts': [
      "import { defineConfig } from 'vitest/config'",
      'export default defineConfig({',
      '  test: {',
      "    include: ['test/**/*.test.ts'],",
      "    environment: 'node',",
      '  },',
      '})',
      '',
    ].join('\n'),
  }

  const collectTs = (absDir, relPrefix) => {
    for (const entry of readdirSync(absDir).sort()) {
      const full = join(absDir, entry)
      const rel = `${relPrefix}/${entry}`
      const st = statSync(full)
      if (st.isDirectory()) {
        collectTs(full, rel)
      } else if (st.isFile() && entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
        files[rel] = readFileSync(full, 'utf8').replace(/\r\n/g, '\n')
      }
    }
  }

  for (const entry of readdirSync(srcRoot).sort()) {
    const full = join(srcRoot, entry)
    if (statSync(full).isFile() && entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      files[`src/${entry}`] = readFileSync(full, 'utf8').replace(/\r\n/g, '\n')
    }
  }
  for (const sub of INCLUDED_SUBDIRS) {
    const abs = join(srcRoot, sub)
    if (existsSync(abs)) collectTs(abs, `src/${sub}`)
  }
  return files
}

function mutate(files, path, from, to, label) {
  const original = files[path]
  if (!original || !original.includes(from)) {
    throw new Error(`hono fixture defect "${label}" did not match ${path}`)
  }
  files[path] = original.replace(from, to)
}

const REFACTORED_HTTP_EXCEPTION = `/**
 * @module
 * This module provides the \`HTTPException\` class.
 */

import type { ContentfulStatusCode } from './utils/http-status'

export type HTTPExceptionOptions = {
  status?: ContentfulStatusCode
  response?: Response
  message?: string
  cause?: unknown
}

export class HTTPException extends Error {
  readonly response?: Response
  readonly status: ContentfulStatusCode

  constructor(options: HTTPExceptionOptions = {}) {
    super(options.message, { cause: options.cause })
    this.response = options.response
    this.status = options.status ?? 500
  }

  getResponse(): Response {
    if (this.response) {
      return new Response(this.response.body, {
        status: this.status,
        headers: this.response.headers,
      })
    }
    return new Response(this.message, {
      status: this.status,
    })
  }
}
`

const HTTP_EXCEPTION_MIGRATION_TEST = `import { describe, expect, it } from 'vitest'
import { Hono } from '../src/hono'
import { HTTPException } from '../src/http-exception'
import { basicAuth } from '../src/middleware/basic-auth'
import { bearerAuth } from '../src/middleware/bearer-auth'
import { bodyLimit } from '../src/middleware/body-limit'
import { csrf } from '../src/middleware/csrf'
import { ipRestriction } from '../src/middleware/ip-restriction'
import { jwt } from '../src/middleware/jwt'
import { timeout } from '../src/middleware/timeout'
import { validator } from '../src/validator'

describe('HTTPException options-object migration', () => {
  it('constructs HTTPException with single options object and response property', async () => {
    const custom = new Response('denied', { status: 403, headers: { 'X-Reason': 'policy' } })
    const err = new HTTPException({ status: 403, response: custom, message: 'denied' })
    expect(err.status).toBe(403)
    expect(err.response).toBe(custom)
    const out = err.getResponse()
    expect(out.status).toBe(403)
    expect(out.headers.get('X-Reason')).toBe('policy')
    expect(await out.text()).toBe('denied')
  })

  it('rejects unauthenticated requests across basicAuth, bearerAuth, and jwt middleware', async () => {
    const app = new Hono()
    app.use('/basic/*', basicAuth({ username: 'admin', password: 'secret' }))
    app.get('/basic/ok', (c) => c.text('ok'))
    app.use('/bearer/*', bearerAuth({ token: 'tok-123' }))
    app.get('/bearer/ok', (c) => c.text('ok'))
    app.use('/jwt/*', jwt({ secret: 'top-secret' }))
    app.get('/jwt/ok', (c) => c.text('ok'))

    const r1 = await app.request('/basic/ok')
    expect(r1.status).toBe(401)
    expect(r1.headers.get('WWW-Authenticate')).toContain('Basic')

    const r2 = await app.request('/bearer/ok')
    expect(r2.status).toBe(401)
    expect(r2.headers.get('WWW-Authenticate')).toContain('Bearer')

    const r3 = await app.request('/jwt/ok')
    expect(r3.status).toBe(401)
  })

  it('enforces bodyLimit, csrf, ipRestriction, timeout, and validator with migrated HTTPException', async () => {
    const app = new Hono()
    app.use('/limit/*', bodyLimit({ maxSize: 4 }))
    app.post('/limit/upload', async (c) => c.text(await c.req.text()))

    app.use('/csrf/*', csrf({ origin: 'https://app.example.com' }))
    app.post('/csrf/submit', (c) => c.text('ok'))

    app.use('/ip/*', ipRestriction(() => ({ remote: { address: '203.0.113.5' } }), { denyList: ['203.0.113.5'] }))
    app.get('/ip/check', (c) => c.text('ok'))

    app.use('/slow/*', timeout(10))
    app.get('/slow/work', async (c) => {
      await new Promise((r) => setTimeout(r, 40))
      return c.text('late')
    })

    app.post(
      '/validate',
      validator('json', (value) => {
        if (!value || typeof value.name !== 'string') {
          throw new HTTPException({ status: 400, message: 'invalid name' })
        }
        return value
      }),
      (c) => c.text('valid'),
    )

    const lim = await app.request('/limit/upload', { method: 'POST', body: '0123456789' })
    expect(lim.status).toBe(413)

    const cross = await app.request('/csrf/submit', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    })
    expect(cross.status).toBe(403)

    const blocked = await app.request('/ip/check')
    expect(blocked.status).toBe(403)

    const timedOut = await app.request('/slow/work')
    expect(timedOut.status).toBe(504)

    const badJson = await app.request('/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    })
    expect(badJson.status).toBe(400)
  })
})
`

/**
 * Scenario 1 (`ts-refactor`): `HTTPException` refactored to options-object constructor;
 * 8 real Hono middleware/validator files (11 call sites) fail `tsc --noEmit`.
 */
export function honoTsRefactorFixture(root) {
  const files = loadCleanHono(root)
  files['src/http-exception.ts'] = REFACTORED_HTTP_EXCEPTION
  files['test/http-exception-migration.test.ts'] = HTTP_EXCEPTION_MIGRATION_TEST
  return files
}

const HONO_PR_REGRESSION_TEST = `import { describe, expect, it } from 'vitest'
import { Hono } from '../src/hono'
import { cors } from '../src/middleware/cors'
import { parse, serialize } from '../src/utils/cookie'
import { getFilePath, getFilePathWithoutDefaultDocument } from '../src/utils/filepath'
import { convertIPv6BinaryToString, convertIPv6ToBinary } from '../src/utils/ipaddr'
import { getPathNoStrict, mergePath } from '../src/utils/url'

describe('Hono PR branch regression suite', () => {
  it('cors preflight preserves maxAge: 0 and explicit Vary header', async () => {
    const app = new Hono()
    app.use('/api/*', cors({ origin: 'https://example.com', maxAge: 0, allowHeaders: ['X-Token'] }))
    app.get('/api/data', (c) => c.text('ok'))

    const preflight = await app.request('/api/data', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Max-Age')).toBe('0')
    expect(preflight.headers.get('Vary')).toContain('Origin')
  })

  it('cookie parser strips quoted values and enforces __Host- path="/" rule', () => {
    expect(parse('session="abc123"; theme=dark')).toEqual({ session: 'abc123', theme: 'dark' })
    const hostCookie: string = '__Host-id'
    expect(() => serialize(hostCookie, '1', { secure: true })).toThrow(/Path/)
    expect(serialize('__Host-id', '1', { secure: true, path: '/' })).toContain('__Host-id=1')
  })

  it('url utilities preserve root path "/" in getPathNoStrict and avoid double slashes in mergePath', () => {
    expect(getPathNoStrict(new Request('https://example.com/'))).toBe('/')
    expect(getPathNoStrict(new Request('https://example.com/users/'))).toBe('/users')
    expect(mergePath('/api', '/')).toBe('/api')
    expect(mergePath('/api/', '/users')).toBe('/api/users')
  })

  it('ipaddr formats IPv6-mapped IPv4 addresses cleanly', () => {
    const bin = convertIPv6ToBinary('::ffff:192.0.2.128')
    expect(convertIPv6BinaryToString(bin)).toBe('::ffff:192.0.2.128')
  })

  it('filepath blocks parent directory traversal and appends default document for directory paths', () => {
    expect(getFilePathWithoutDefaultDocument({ root: 'public', filename: '../etc/passwd' })).toBeUndefined()
    expect(getFilePath({ root: 'public', filename: '/docs/' })).toBe('public/docs/index.html')
  })
})
`

/**
 * Scenario 3 (`pr-mid-regression`): 5 authentic boundary defects across 5 Hono modules
 * (`cors`, `cookie`, `url`, `ipaddr`, `filepath`), tested via `vitest run`.
 */
export function honoPrRegressionFixture(root) {
  const files = loadCleanHono(root)
  mutate(
    files,
    'src/middleware/cors/index.ts',
    'if (opts.maxAge != null) {',
    'if (opts.maxAge) {',
    'cors-maxage-zero',
  )
  mutate(
    files,
    'src/utils/cookie.ts',
    "    if (cookieValue.startsWith('\"') && cookieValue.endsWith('\"')) {\n      cookieValue = cookieValue.slice(1, -1)\n    }",
    "    if (cookieValue.startsWith('\"') && cookieValue.endsWith('\"')) {\n      cookieValue = cookieValue.slice(1)\n    }",
    'cookie-quoted-slice',
  )
  mutate(
    files,
    'src/utils/cookie.ts',
    "    if (opt.path !== '/') {",
    "    if (opt.path && opt.path !== '/') {",
    'cookie-host-path',
  )
  mutate(
    files,
    'src/utils/url.ts',
    "return result.length > 1 && result.at(-1) === '/' ? result.slice(0, -1) : result",
    "return result.at(-1) === '/' ? result.slice(0, -1) : result",
    'url-root-slash',
  )
  mutate(
    files,
    'src/utils/ipaddr.ts',
    'if (ipV6 >> 32n === 0xffffn) {',
    'if (ipV6 >> 32n === 0xffn) {',
    'ipaddr-v4-mapped',
  )
  mutate(
    files,
    'src/utils/filepath.ts',
    'if (/(?:^|[\\/\\\\])\\.\\.(?:$|[\\/\\\\])/.test(filename)) {',
    'if (/(?:^|[\\/\\\\])\\.\\.\\.(?:$|[\\/\\\\])/.test(filename)) {',
    'filepath-traversal',
  )
  files['test/pr-regression.test.ts'] = HONO_PR_REGRESSION_TEST
  return files
}

const HONO_CLEAN_SMOKE_TEST = `import { describe, expect, it } from 'vitest'
import { Hono } from '../src/hono'

describe('Hono baseline smoke', () => {
  it('handles basic GET routing', async () => {
    const app = new Hono()
    app.get('/health', (c) => c.json({ ok: true }))
    const res = await app.request('/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })
})
`

/**
 * Scenario 5a (`ctrl-clean-feature`): clean zero-defect Hono workspace for greenfield negative control.
 */
export function honoCleanFeatureFixture(root) {
  const files = loadCleanHono(root)
  files['test/smoke.test.ts'] = HONO_CLEAN_SMOKE_TEST
  return files
}
