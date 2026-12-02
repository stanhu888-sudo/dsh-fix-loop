function buildWindowedExcerpt(
  lines: readonly string[],
  targetLines: readonly number[],
  radius: number,
  maxWindows = 4,
  options?: { readonly numberLines?: boolean; readonly includeHeaderLines?: number },
): string {
  if (lines.length === 0) return ''
  const targetSet = new Set(targetLines.map((l) => Math.max(1, Math.min(lines.length, l))))
  const sorted = [...targetSet].sort((a, b) => a - b)
  const seeds = sorted.length > 0 ? sorted : [1]

  const windows: Array<{ start: number; end: number }> = []
  const headerMax = options?.includeHeaderLines ?? 0
  if (headerMax > 0 && lines.length > 0) {
    windows.push({ start: 1, end: Math.min(lines.length, headerMax) })
  }

  for (const ln of seeds) {
    const start = Math.max(1, ln - radius)
    const end = Math.min(lines.length, ln + radius)
    const prev = windows[windows.length - 1]
    if (prev && start <= prev.end + 3) {
      prev.end = Math.max(prev.end, end)
    } else if (windows.length < maxWindows + (headerMax > 0 ? 1 : 0)) {
      windows.push({ start, end })
    }
  }

  const numberLines = options?.numberLines === true
  return windows
    .map((w) => {
      const header = `// --- Lines ${w.start}-${w.end} of ${lines.length} ---`
      const slice = lines.slice(w.start - 1, w.end)
      const body = numberLines
        ? slice
            .map((text, idx) => {
              const ln = w.start + idx
              const marker = targetSet.has(ln) ? '>' : ' '
              return `${marker} ${String(ln).padStart(4)} | ${text}`
            })
            .join('\n')
        : slice.join('\n')
      return `${header}\n${body}`
    })
    .join('\n\n')
}

export function fitWindowedExcerpt(
  lines: readonly string[],
  targetLines: readonly number[],
  radius: number,
  maxWindows: number,
  maxChars: number,
  options?: { readonly numberLines?: boolean; readonly includeHeaderLines?: number },
): string {
  const full = buildWindowedExcerpt(lines, targetLines, radius, maxWindows, options)
  if (full.length <= maxChars) return full

  // Keep the failure anchors before spending space on surrounding lines or setup.
  const lineNumbers = { numberLines: options?.numberLines }
  for (let span = radius; span > 0; span = Math.floor(span / 2)) {
    const excerpt = buildWindowedExcerpt(lines, targetLines, span, maxWindows, lineNumbers)
    if (excerpt.length <= maxChars) return excerpt
  }

  const excerpts: string[] = []
  let remaining = maxChars
  for (const line of new Set(targetLines.length ? targetLines : [1])) {
    const excerpt = buildWindowedExcerpt(lines, [line], 0, 1, lineNumbers)
    if (excerpt.length > remaining) continue
    excerpts.push(excerpt)
    remaining -= excerpt.length + 2
    if (excerpts.length >= maxWindows) break
  }
  return excerpts.join('\n\n')
}

/** Allocate complete files first, then share the remaining space among windowed files. */
export function allocateCharBudgets(demands: readonly number[], totalBudget: number): number[] {
  const grants = demands.map(() => 0)
  let remaining = totalBudget
  const windowed: number[] = []
  for (const [index, demand] of demands.entries()) {
    if (demand <= remaining) {
      grants[index] = demand
      remaining -= demand
    } else {
      windowed.push(index)
    }
  }
  for (const index of windowed) grants[index] = Math.floor(remaining / windowed.length)
  return grants
}
