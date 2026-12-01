/**
 * Unit-test network gate.
 *
 * These tests exercise graphs, HTTP probes and LLM clients, but they must never reach the public
 * network: an outbound request makes a test depend on someone else's uptime, can silently spend
 * money on a real model, and turns a green run into a false positive. Loopback stays allowed
 * because the live-server graph really boots and probes local services.
 *
 * Loaded through `setupFiles` in `vitest.config.ts`, so it applies to every test file.
 */

const realFetch = globalThis.fetch.bind(globalThis)

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

type FetchInput = Parameters<typeof globalThis.fetch>[0]

function urlOf(input: FetchInput): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return (input as { url?: string }).url ?? String(input)
}

globalThis.fetch = ((...args: Parameters<typeof globalThis.fetch>) => {
  const url = urlOf(args[0])
  let hostname: string
  try {
    hostname = new URL(url).hostname
  } catch {
    throw new Error(
      `[test/net] refusing to fetch a value that is not a URL: ${String(url)}\n`
      + 'Stub the client instead of calling fetch with a placeholder.',
    )
  }
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `[test/net] outbound request blocked by test/setup.ts: ${url}\n`
      + 'Unit tests must not reach the network — inject a fake LLM/HTTP client instead.',
    )
  }
  return realFetch(...args)
}) as typeof globalThis.fetch
