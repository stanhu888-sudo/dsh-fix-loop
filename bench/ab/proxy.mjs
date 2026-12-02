/**
 * Logging reverse proxy for A/B runs.
 *
 * Forwards `127.0.0.1:<PROXY_PORT>` to the real OpenAI-compatible gateway and appends one JSON
 * line per request with the `usage` block the gateway returned. That is how the arms get their
 * token counts: DSH's `--json` event stream carries no usage, and the gateway keeps no
 * per-request log of its own.
 *
 * Every run gets its own log file, selected by the request path instead of by a line offset:
 * the harness points its provider at `/run/<runId>/v1/...`, this proxy strips that prefix before
 * forwarding and appends the row to `runs/<runId>.usage.jsonl`. A run's file therefore holds
 * exactly that run's requests — there is no offset arithmetic to get wrong, and a crashed or
 * concurrent run cannot leak rows into another run's tally.
 *
 * Both transports are handled. A streaming response is piped through untouched while its SSE
 * body is buffered, so `usage` in the final chunk is still recorded.
 *
 *   node bench/ab/proxy.mjs --port 8799 --log-dir bench/ab/.runtime/runs
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const PORT = Number(flag('port', '8799'))
const UPSTREAM = new URL(flag('upstream', 'http://127.0.0.1:8788'))
const LOG_DIR = resolve(flag('log-dir', '.runtime/runs'))
const DUMP_DIR = flag('dump-bodies', '')
mkdirSync(LOG_DIR, { recursive: true })
if (DUMP_DIR) mkdirSync(resolve(DUMP_DIR), { recursive: true })

/** Per-run order belongs to the request, even if responses finish out of order. */
const requestCounts = new Map()

/** `/run/<runId>/v1/chat/completions` → `{ runId, path: '/v1/chat/completions' }`. */
const RUN_PREFIX = /^\/run\/([A-Za-z0-9._-]+)(\/.*)$/

function route(url) {
  const match = RUN_PREFIX.exec(url ?? '/')
  if (!match) return { runId: 'unscoped', path: url ?? '/' }
  return { runId: match[1], path: match[2] }
}

/** Pull the usage object out of a non-streaming body or out of the last SSE `data:` line. */
function extractUsage(text, streamed) {
  if (!streamed) {
    try {
      return JSON.parse(text)?.usage
    } catch {
      return undefined
    }
  }
  let found
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload)
      if (parsed?.usage) found = parsed.usage
    } catch {
      // Partial frame; the final chunk is what carries usage.
    }
  }
  return found
}

const server = createServer((req, res) => {
  const startedAt = Date.now()
  const { runId, path } = route(req.url)
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    let requestBody
    try {
      requestBody = body.length ? JSON.parse(body.toString('utf8')) : undefined
    } catch {
      requestBody = undefined
    }

    const requestIndex = (requestCounts.get(runId) ?? 0) + 1
    requestCounts.set(runId, requestIndex)
    const messages = requestBody?.messages ?? []
    const noticeSeen = messages.some((message) => {
      const content = typeof message.content === 'string' ? message.content
        : message.content?.map?.((block) => block.text ?? '').join('\n') ?? ''
      return message.role === 'user' && /^\[dsh-interstep\]/m.test(content)
    })
    const evidence = {
      ts: startedAt,
      runId,
      requestIndex,
      requestSha256: createHash('sha256').update(body).digest('hex'),
      path,
      model: requestBody?.model,
      requestedUsage: requestBody?.stream_options?.include_usage ?? null,
      requestKind: Array.isArray(requestBody?.tools) && requestBody.tools.length > 0 ? 'conversation' : 'side',
      noticeSeen,
    }
    const logUsage = (result) => appendFileSync(join(LOG_DIR, `${runId}.usage.jsonl`), JSON.stringify({
      ...evidence,
      ms: Date.now() - startedAt,
      ...result,
    }) + '\n')

    if (DUMP_DIR && requestBody) {
      const dir = resolve(DUMP_DIR, runId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${String(requestIndex).padStart(3, '0')}.json`), JSON.stringify(requestBody, null, 2))
    }

    const upstream = httpRequest({
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port,
      path,
      method: req.method,
        headers: { ...req.headers, host: UPSTREAM.host },
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        const streamed = String(upstreamRes.headers['content-type'] ?? '').includes('event-stream')
        const received = []
        upstreamRes.on('data', (chunk) => {
          received.push(chunk)
          res.write(chunk)
        })
        upstreamRes.on('end', () => {
          res.end()
          const text = Buffer.concat(received).toString('utf8')
          const usage = extractUsage(text, streamed)
          logUsage({
            stream: streamed,
            status: upstreamRes.statusCode,
            usage: usage ?? null,
          })
        })
      },
    )

    upstream.on('error', (error) => {
      logUsage({ status: 502, usage: null })
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `proxy upstream error: ${error.message}` } }))
    })

    if (body.length) upstream.write(body)
    upstream.end()
  })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[proxy] 127.0.0.1:${PORT} -> ${UPSTREAM.origin}  logs=${LOG_DIR}`)
})
