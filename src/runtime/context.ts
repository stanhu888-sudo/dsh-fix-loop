import { relativeFile, pathKey, sourceFingerprint } from '../graphs/scoped-files.js'
import { fitWindowedExcerpt } from '../graphs/source-context.js'
import { isTestFilePath } from '../graphs/verify-loop/localize.js'
import type { LocalizedSourceFile } from '../graphs/verify-loop/types.js'
import type { StepContext } from './index.js'

type FileTag = 'file' | 'reference_file' | 'test_file'

export function renderSourceFile(root: string, source: LocalizedSourceFile, tag: FileTag): string {
  const path = relativeFile(root, source.resolvedPath)
  const reason = source.reason.replace(/["<>\r\n]/g, ' ').slice(0, 240)
  const digest = !source.isComplete && source.sourceDigest ? ` digest="${source.sourceDigest}"` : ''
  return `<${tag} path="${path}" totalLines="${source.totalLines}" complete="${source.isComplete}" chars="${source.content.length}"${digest} reason="${reason}">\n${source.content}\n</${tag}>`
}

export async function unseenFiles(sources: readonly LocalizedSourceFile[], step: StepContext): Promise<LocalizedSourceFile[]> {
  if (!sources.length) return []
  const known = step.known()
  const unseen: LocalizedSourceFile[] = []
  for (const source of sources) {
    const { resolvedPath, sourceDigest, content } = source
    const current = await step.files.read(resolvedPath, step.signal)
    if (current === undefined) continue
    const digest = sourceFingerprint(current)
    if (sourceDigest !== undefined && sourceDigest !== digest) continue
    if (known.matchesSource(resolvedPath, current) || known.matchesWindow(resolvedPath, digest, content)) continue
    unseen.push(source)
  }
  return unseen
}

export interface ContextCandidate {
  readonly path: string
  readonly reason: string
  readonly lines?: readonly number[]
  readonly source?: string
  readonly editable?: boolean
}

/** Candidates arrive in priority order. Charge the exact rendered size and only window anchored files. */
export async function collectSourceContext(
  candidates: readonly ContextCandidate[],
  step: StepContext,
  maxFiles: number,
  maxChars: number,
): Promise<{ blocks: string[]; editable: LocalizedSourceFile[]; included: ReadonlySet<string> }> {
  const blocks: string[] = []
  const editable: LocalizedSourceFile[] = []
  const included = new Set<string>()
  const seen = new Set<string>()
  const known = candidates.length ? step.known() : undefined
  let remaining = maxChars
  for (const candidate of candidates) {
    if (step.signal.aborted || blocks.length >= maxFiles || remaining < 300) break
    const path = candidate.path
    const key = pathKey(path)
    if (seen.has(key)) continue
    seen.add(key)
    const raw = candidate.source === undefined ? await step.files.read(path, step.signal)
      : await step.files.file(path) ? candidate.source : undefined
    if (!raw) continue
    const source = raw.replace(/\r\n/g, '\n')
    if (known?.matchesSource(path, source)) continue
    const lines = source.split('\n')
    const digest = sourceFingerprint(source)
    const isTestFile = isTestFilePath(relativeFile(step.files.root, path))
    const canEdit = candidate.editable && step.editing && !isTestFile
    const tag = canEdit ? 'file' : 'reference_file'
    const base = {
      file: relativeFile(step.files.root, path), resolvedPath: path, isTestFile,
      totalLines: lines.length, sourceDigest: digest, reason: candidate.reason,
    }
    const completeContent = canEdit
      ? source
      : lines.map((line, index) => `${index + 1}: ${line}`).join('\n')
    let file: LocalizedSourceFile = { ...base, content: completeContent, isComplete: true }
    let block = renderSourceFile(step.files.root, file, tag)
    if (block.length > remaining) {
      if (!candidate.lines?.length) continue
      const overhead = renderSourceFile(step.files.root, { ...file, content: '', isComplete: false }, tag).length + 8
      const content = fitWindowedExcerpt(lines, candidate.lines, canEdit ? 12 : 10, 4, remaining - overhead, { numberLines: !canEdit })
      if (!content || known?.matchesWindow(path, digest, content)) continue
      file = { ...file, content, isComplete: false }
      block = renderSourceFile(step.files.root, file, tag)
    }
    if (block.length > remaining) continue
    blocks.push(block)
    included.add(key)
    remaining -= block.length + 2
    if (canEdit) editable.push(file)
  }
  return { blocks, editable, included }
}
