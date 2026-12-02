import { isAbsolute, resolve } from 'node:path'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import { pathKey, sourceFingerprint } from '../graphs/scoped-files.js'

function normalizeLogicalText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '')
}

function resolveSessionPath(rawPath: string, cwd?: string): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed) return undefined
  if (isAbsolute(trimmed)) return resolve(trimmed)
  return cwd ? resolve(cwd, trimmed) : undefined
}

/**
 * Reconstruct the exact current text of files already completely visible in the live
 * conversation across native `read` results, earlier pre-loaded `<file complete="true">`
 * messages, and cleanly applied native `write`/`edit` calls. Always verified byte-for-byte
 * against current disk content (fail-closed).
 */
export function matchSessionKnownSources(
  messages: readonly Message[],
  cwd?: string,
): {
  readonly hasKnownPath: (absPath: string) => boolean
  readonly matchesSource: (absPath: string, current: string) => boolean
  readonly matchesWindow: (absPath: string, digest: string, excerpt: string) => boolean
  readonly hasCompleteTestFile: (relOrAbsPath: string) => boolean
} {
  const pendingCalls = new Map<ToolCallId, { readonly name: string; readonly args: Record<string, unknown> | undefined }>()
  const sources = new Map<string, string>()
  const windows = new Map<string, Map<string, Set<string>>>()
  const shownTests = new Set<string>()

  const parseEmbeddedFileTags = (text: string): void => {
    const fileRe = /<(file|reference_file|test_file)\s+([^>\r\n]+)>\n/g
    for (let m = fileRe.exec(text); m; m = fileRe.exec(text)) {
      const tag = m[1]!
      const attrs = m[2] ?? ''
      const length = /\bchars="(\d+)"/.exec(attrs)?.[1]
      const close = `\n</${tag}>`
      const start = fileRe.lastIndex
      const end = length === undefined ? text.indexOf(close, start) : start + Number(length)
      if (end < start || !text.startsWith(close, end)) continue
      fileRe.lastIndex = end + close.length
      const body = text.slice(start, end)
      const pathMatch = /\bpath="([^"]+)"/.exec(attrs)
      if (!pathMatch?.[1]) continue
      const abs = resolveSessionPath(pathMatch[1], cwd)
      if (!abs) continue
      const key = pathKey(abs)
      if (!/\bcomplete="true"/.test(attrs)) {
        const digest = /\bdigest="([a-f0-9]{64})"/.exec(attrs)?.[1]
        if (!digest) continue
        const revisions = windows.get(key) ?? new Map<string, Set<string>>()
        const excerpts = revisions.get(digest) ?? new Set<string>()
        excerpts.add(sourceFingerprint(body))
        revisions.set(digest, excerpts)
        windows.set(key, revisions)
      } else if (tag === 'test_file' || tag === 'reference_file') {
        const lines = body.split('\n').map((line) => /^(?:[ >]\s+(\d+) \| |(\d+): )(.*)$/.exec(line))
        if (lines.every((match, index) => match && Number(match[1] ?? match[2]) === index + 1)) {
          if (tag === 'test_file') shownTests.add(key)
          sources.set(key, normalizeLogicalText(lines.map((match) => match?.[3] ?? '').join('\n')))
        } else if (tag === 'reference_file') {
          sources.set(key, normalizeLogicalText(body))
        }
      } else {
        sources.set(key, normalizeLogicalText(body))
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'user') {
      const kind = (message.source as { readonly kind?: string } | undefined)?.kind
      // Migration alias for previously persisted notices.
      if (kind === 'dsh-interstep' || kind === 'dsh-fix-loop-router') {
        const text = message.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        parseEmbeddedFileTags(text)
      }
      continue
    }

    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        let args: Record<string, unknown> | undefined
        try {
          args = JSON.parse(block.arguments) as Record<string, unknown>
        } catch {
          args = undefined
        }
        pendingCalls.set(block.id, { name: block.name, args })
      }
      continue
    }

    if (message.role !== 'tool') continue
    const call = pendingCalls.get(message.toolCallId)
    pendingCalls.delete(message.toolCallId)
    if (!call || message.isError) continue

    const text = message.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n')

    if (call.name === 'read') {
      const match = /^<path>([^\r\n]+)<\/path>\n<type>file<\/type>\n<content>\n(?:([\s\S]+)\n\n)?\(End of file - total (\d+) lines\)\n<\/content>$/.exec(text)
      const file = match?.[1]
      if (!file || !isAbsolute(file)) continue
      const lines = match[2]?.split('\n') ?? []
      if (lines.length !== Number(match[3])) continue
      const source: string[] = []
      for (const [index, line] of lines.entries()) {
        const label = `${index + 1}: `
        if (!line.startsWith(label) || /\.\.\. \(line truncated to \d+ chars\)$/.test(line)) break
        source.push(line.slice(label.length))
      }
      if (source.length === lines.length) {
        const key = pathKey(resolve(file))
        sources.set(key, source.join('\n'))
        shownTests.add(key)
      }
      continue
    }

    if (call.name === 'write' && call.args) {
      const rawPath = typeof call.args['file_path'] === 'string'
        ? call.args['file_path']
        : typeof call.args['path'] === 'string'
          ? call.args['path']
          : ''
      const content = typeof call.args['content'] === 'string' ? call.args['content'] : undefined
      const abs = resolveSessionPath(rawPath, cwd)
      if (abs && content !== undefined) {
        const key = pathKey(abs)
        sources.set(key, normalizeLogicalText(content))
        shownTests.add(key)
      }
      continue
    }

    if (call.name === 'edit' && call.args) {
      const rawPath = typeof call.args['file_path'] === 'string'
        ? call.args['file_path']
        : typeof call.args['file'] === 'string'
          ? call.args['file']
          : ''
      const oldStr = typeof call.args['old_string'] === 'string' ? call.args['old_string'] : ''
      const newStr = typeof call.args['new_string'] === 'string' ? call.args['new_string'] : ''
      const replaceAll = call.args['replace_all'] === true
      const abs = resolveSessionPath(rawPath, cwd)
      if (!abs || !oldStr) continue
      const key = pathKey(abs)
      const existing = sources.get(key)
      if (existing === undefined) continue
      let oldNorm = oldStr.replace(/\r\n/g, '\n')
      let newNorm = newStr.replace(/\r\n/g, '\n')
      let firstIdx = existing.indexOf(oldNorm)
      if (firstIdx === -1 && oldNorm.endsWith('\n')) {
        oldNorm = oldNorm.slice(0, -1)
        newNorm = newNorm.endsWith('\n') ? newNorm.slice(0, -1) : newNorm
        firstIdx = existing.indexOf(oldNorm)
      }
      if (firstIdx === -1) {
        sources.delete(key)
        continue
      }
      const secondIdx = existing.indexOf(oldNorm, firstIdx + oldNorm.length)
      if (secondIdx !== -1 && !replaceAll) {
        sources.delete(key)
        continue
      }
      const updated = replaceAll
        ? existing.split(oldNorm).join(newNorm)
        : existing.slice(0, firstIdx) + newNorm + existing.slice(firstIdx + oldNorm.length)
      sources.set(key, normalizeLogicalText(updated))
    }
  }

  return {
    hasKnownPath: (absPath: string): boolean => sources.has(pathKey(resolve(absPath))) || windows.has(pathKey(resolve(absPath))),
    matchesSource: (absPath: string, current: string): boolean =>
      sources.get(pathKey(resolve(absPath))) === normalizeLogicalText(current),
    matchesWindow: (absPath: string, digest: string, excerpt: string): boolean =>
      windows.get(pathKey(resolve(absPath)))?.get(digest)?.has(sourceFingerprint(excerpt)) === true,
    hasCompleteTestFile: (relOrAbsPath: string): boolean => {
      const abs = resolveSessionPath(relOrAbsPath, cwd)
      return abs ? shownTests.has(pathKey(abs)) : false
    },
  }
}
