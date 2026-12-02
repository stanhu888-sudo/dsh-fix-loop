import { stripVTControlCharacters } from 'node:util'

const MAX_DIFF_CHARS = 128 * 1024
const MAX_DIFF_FILES = 64

export interface DiffHunk {
  readonly line: number
  readonly newLines: readonly string[]
  readonly changedLines: readonly number[]
  readonly heading?: string
  readonly hints: readonly string[]
}

export interface DiffFile {
  readonly path?: string
  readonly oldPath?: string
  readonly hunks: DiffHunk[]
}

export interface UnifiedDiff {
  readonly files: readonly DiffFile[]
  readonly large: boolean
}

function patchPath(header: string, prefix: string): string | undefined {
  let path = header.split('\t', 1)[0]!
  if (path.startsWith('"')) {
    if (!path.endsWith('"')) return undefined
    const pieces = path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []
    const bytes = pieces.map((piece) => {
      if (/^\\[0-7]{3}$/.test(piece)) return Buffer.from([Number.parseInt(piece.slice(1), 8)])
      return Buffer.from(piece.startsWith('\\') ? piece.slice(1) : piece)
    })
    try { path = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes)) } catch { return undefined }
  }
  if (path.startsWith(prefix)) path = path.slice(prefix.length)
  if (!path || path === '/dev/null' || /^(?:[/\\]|[A-Za-z]:)/.test(path) || /[\x00-\x1f\x7f\\]/.test(path)
    || path.split('/').some((part) => !part || part === '.' || part === '..')) return undefined
  return path
}

/** Parse only complete unified hunks, with both old and new line counts accounted for. */
export function parseUnifiedDiff(output: string, truncated = false): UnifiedDiff {
  const clipped = truncated || output.length > MAX_DIFF_CHARS
  const lines = stripVTControlCharacters(output.slice(0, MAX_DIFF_CHARS)).replace(/\r\n/g, '\n').split('\n')
  if (output.length > MAX_DIFF_CHARS) lines.pop()
  const files: DiffFile[] = []
  let current: DiffFile | undefined
  let countedFiles = 0
  let gitHeaders = 0
  for (let index = 0; index < lines.length && countedFiles <= MAX_DIFF_FILES; index++) {
    const line = lines[index]!
    if (line.startsWith('diff --git ')) {
      gitHeaders++
      current = undefined
      continue
    }
    if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) {
      const oldPath = patchPath(line.slice(4), 'a/')
      const path = patchPath(lines[++index]!.slice(4), 'b/')
      countedFiles++
      current = countedFiles <= MAX_DIFF_FILES ? { path, oldPath, hunks: [] } : undefined
      if (current && (path || oldPath)) files.push(current)
      continue
    }
    if (!current) continue
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:[ \t]+(.*))?$/.exec(line)
    if (!header) continue
    const start = Number(header[3])
    let oldCount = Number(header[2] ?? 1)
    let newCount = Number(header[4] ?? 1)
    if (![start, oldCount, newCount].every(Number.isSafeInteger) || (start === 0 && newCount !== 0)) continue
    const newLines: string[] = []
    const changedLines: number[] = []
    const hints: string[] = []
    while (oldCount || newCount) {
      const row = lines[index + 1]
      if (row === '\\ No newline at end of file') {
        index++
        continue
      }
      const marker = row?.[0]
      if (!row || (marker !== ' ' && marker !== '+' && marker !== '-')) break
      const text = row.slice(1)
      if (marker !== ' ' && changedLines.length < 64) {
        changedLines.push(start + newLines.length)
        if (hints.length < 48) hints.push(text)
      }
      if (marker !== '+') oldCount--
      if (marker !== '-') {
        newCount--
        newLines.push(text)
      }
      index++
      if (oldCount < 0 || newCount < 0) break
    }
    if (!oldCount && !newCount && changedLines.length) {
      current.hunks.push({ line: start, newLines, changedLines, heading: header[5], hints })
    }
  }
  return { files: files.filter((file) => file.hunks.length), large: clipped || Math.max(countedFiles, gitHeaders) > 20 }
}
