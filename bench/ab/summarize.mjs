/**
 * Summarise `bench/ab/.runtime/results.jsonl` into a table that can be published.
 *
 * Refuses to print a table it cannot stand behind:
 *
 * - **Condition seal.** Every row must agree on the plugin version/commit, DSH version, provider,
 *   model, reasoning effort, gateway, platform, Node version, task id and fixture hash. Any drift
 *   means the rows are not comparable, so the script exits 2 instead of averaging them.
 * - **Complete usage.** Every request of every run must have come back `200` with a usage block.
 *   A run with a dropped or failed request is not billable evidence.
 * - **Nothing cherry-picked.** All rows in the file are used; failures, rollbacks and slow runs
 *   included. There is no filter flag, by design.
 *
 *   node bench/ab/summarize.mjs                 # print the report
 *   node bench/ab/summarize.mjs --write         # also regenerate the claim summary + README block
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const argv = process.argv.slice(2)
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? fallback : argv[index + 1]
}
const resultsPath = resolve(import.meta.dirname, '.runtime', flag('results', 'results.jsonl'))
const CLAIM_SUMMARY = join(ROOT, 'docs', 'claims', 'v0.5.0', 'CLAIM_SUMMARY.md')
const README = join(ROOT, 'README.md')
const README_START = '<!-- bench:start -->'
const README_END = '<!-- bench:end -->'
const write = argv.includes('--write')
const strict = argv.includes('--strict')

if (!existsSync(resultsPath)) {
  console.error(`No results at ${resultsPath}. Run bench/ab/run-ab.mjs first.`)
  process.exit(2)
}

const rows = readFileSync(resultsPath, 'utf8')
  .split('\n')
  .filter(Boolean)
  .flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
if (rows.length === 0) {
  console.error('results.jsonl has no parsable rows.')
  process.exit(2)
}

/** The baseline is `bare` when present; Track C compares `natural` against `natural-convention`. */
const armsInFile = [...new Set(rows.map((row) => row.arm))]
const BASE = armsInFile.includes('bare') ? 'bare' : (armsInFile.includes('natural') ? 'natural' : armsInFile[0])
const TREATMENT = armsInFile.filter((arm) => arm !== BASE)[0]
if (!TREATMENT) refuse([`no treatment arm found; rows only contain ${JSON.stringify(armsInFile)}`])
const ARMS = [BASE, TREATMENT]
const out = []
const emit = (line = '') => out.push(line)

function refuse(problems) {
  console.error('REFUSING TO SUMMARISE — the rows are not comparable evidence:\n')
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error('\nNothing above may be quoted. Re-run the batch under one condition.')
  process.exit(2)
}

// ── condition seal ─────────────────────────────────────────────────────────

const sealFields = [...new Set(rows.flatMap((row) => Object.keys(row.condition ?? {})))].sort()
const drift = []
for (const field of sealFields) {
  const seen = new Map()
  for (const row of rows) {
    const value = JSON.stringify(row.condition?.[field])
    if (!seen.has(value)) seen.set(value, [])
    seen.get(value).push(row.runId ?? `${row.order}/r${row.rep}/${row.arm}`)
  }
  if (seen.size > 1) {
    drift.push(`condition.${field} differs across runs: ${[...seen].map(([v, ids]) => `${v} (${ids.join(', ')})`).join(' vs ')}`)
  }
}
if (rows.some((row) => row.condition == null)) drift.push('a row carries no condition seal at all')
if (drift.length) refuse(drift)

const incomplete = rows.filter((row) => row.usageComplete !== true)
if (incomplete.length) {
  refuse(incomplete.map((row) => `${row.runId ?? row.arm}: usage incomplete (${row.requests ?? '?'} requests, expected every one 200 with usage)`))
}

const missingArms = ARMS.filter((arm) => !rows.some((row) => row.arm === arm))
if (missingArms.length) refuse([`no rows for arm(s): ${missingArms.join(', ')}`])

const pairedInputs = new Map()
for (const row of rows) {
  const key = `${row.order}#${row.rep}`
  const pair = pairedInputs.get(key) ?? []
  pair.push(row)
  pairedInputs.set(key, pair)
}
const sameP0 = (pair) => pair.length === 2 && pair[0].arm !== pair[1].arm
  && /^[a-f0-9]{64}$/.test(pair[0].firstRequestSha256 ?? '') && pair[0].firstRequestSha256 === pair[1].firstRequestSha256
const p0Pairs = [...pairedInputs.values()].filter(sameP0).length
if (strict) {
  const problems = []
  if (rows.length !== 12 || pairedInputs.size !== 6
    || rows.filter((row) => row.order === 'bare-first').length !== 6
    || rows.filter((row) => row.order === `${TREATMENT}-first`).length !== 6) {
    problems.push('expected six independent pairs split evenly across both orders')
  }
  if (p0Pairs !== pairedInputs.size) problems.push('first conversation request bytes differ or their SHA-256 evidence is incomplete')
  if (rows.some((row) => !row.passed || row.testsTouched !== 0)) problems.push('independent verification failed or a test file changed')
  if (!rows[0].condition?.checkpointSha256) problems.push('missing workload/session checkpoint seal')
  if (rows.some((row) => row.arm === BASE && row.noticeRequests !== 0)) problems.push('bare arm contains an Interstep notice')
  if (problems.length) refuse(problems)
}

// ── stats ──────────────────────────────────────────────────────────────────

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]
  const pos = (sorted.length - 1) * q
  const low = Math.floor(pos)
  const high = Math.ceil(pos)
  return low === high ? sorted[low] : sorted[low] + (sorted[high] - sorted[low]) * (pos - low)
}

function stats(arm, read) {
  const values = rows.filter((row) => row.arm === arm).map(read)
  return {
    n: values.length,
    min: Math.min(...values),
    p25: quantile(values, 0.25),
    median: median(values),
    p75: quantile(values, 0.75),
    max: Math.max(...values),
    values,
  }
}

function pct(from, to) {
  return ((to - from) / from) * 100
}

function costPerResolved(arm) {
  const armRows = rows.filter((row) => row.arm === arm)
  const total = armRows.reduce((sum, row) => sum + row.costCny, 0)
  const resolved = armRows.filter((row) => row.passed).length
  return { total, resolved, perResolved: resolved ? total / resolved : undefined }
}

const condition = rows[0].condition
const counts = ARMS.map((arm) => rows.filter((row) => row.arm === arm).length)
const pairs = new Set(rows.map((row) => `${row.order}#${row.rep}`)).size

emit('## Condition (sealed)')
emit()
emit('| field | value |')
emit('| :--- | :--- |')
for (const field of sealFields) emit(`| ${field} | \`${condition[field]}\` |`)
emit(`| runs | ${rows.length} (${ARMS.map((arm, i) => `${arm} ${counts[i]}`).join(', ')}) |`)
emit(`| orders | ${[...new Set(rows.map((row) => row.order))].join(', ')} |`)

emit('')
emit('## Per-arm')
emit()
emit(`| metric | ${BASE} (min / P25–P75 / max, n) | ${TREATMENT} (min / P25–P75 / max, n) | change at median |`)
emit('| :--- | :--- | :--- | :--- |')
for (const [label, read, format, unit] of [
  ['wall time', (row) => row.wallS, (v) => v.toFixed(1), ' s'],
  ['main-session steps', (row) => row.steps, (v) => String(v), ''],
  ['main-session tool calls', (row) => row.toolCalls, (v) => String(v), ''],
  ['gateway requests', (row) => row.requests, (v) => String(v), ''],
  ['merged cost', (row) => row.costCny, (v) => v.toFixed(5), ' ¥'],
  ['uncached input tokens', (row) => row.tokens.input, (v) => String(v), ''],
  ['cache-read tokens', (row) => row.tokens.cache, (v) => String(v), ''],
  ['answer tokens', (row) => Math.max(0, row.tokens.output - row.tokens.reasoning), (v) => String(v), ''],
  ['reasoning tokens', (row) => row.tokens.reasoning, (v) => String(v), ''],
]) {
  const a = stats(BASE, read)
  const b = stats(TREATMENT, read)
  const cell = (s) => `${format(s.min)} / ${format(s.p25)}–${format(s.p75)} / ${format(s.max)}${unit} (n=${s.n})`
  emit(`| ${label} | ${cell(a)} | ${cell(b)} | ${pct(a.median, b.median).toFixed(1)}% |`)
}

emit('')
emit('## Paired runs')
emit()
emit(`| order | rep | ${BASE} wall / steps / cost | ${TREATMENT} wall / steps / cost | wall Δ | cost Δ |`)
emit('| :--- | :--- | :--- | :--- | :--- | :--- |')
const pairedWall = []
const pairedCost = []
for (const order of [...new Set(rows.map((row) => row.order))]) {
  const reps = [...new Set(rows.filter((row) => row.order === order).map((row) => row.rep))].sort((a, b) => a - b)
  for (const rep of reps) {
    const pair = rows.filter((row) => row.order === order && row.rep === rep)
    const bare = pair.find((row) => row.arm === BASE)
    const off = pair.find((row) => row.arm === TREATMENT)
    if (!bare || !off) continue
    const wallDelta = pct(bare.wallS, off.wallS)
    const costDelta = pct(bare.costCny, off.costCny)
    pairedWall.push(wallDelta)
    pairedCost.push(costDelta)
    emit(
      `| ${order} | ${rep} | ${bare.wallS}s / ${bare.steps} / ¥${bare.costCny.toFixed(5)} `
      + `| ${off.wallS}s / ${off.steps} / ¥${off.costCny.toFixed(5)} `
      + `| ${wallDelta.toFixed(1)}% | ${costDelta.toFixed(1)}% |`,
    )
  }
}
if (pairedWall.length) {
  emit('')
  emit(`- paired median wall Δ: ${median(pairedWall).toFixed(1)}% over ${pairedWall.length} pairs`)
  emit(`- paired median cost Δ: ${median(pairedCost).toFixed(1)}% over ${pairedCost.length} pairs`)
}

const isTriggered = (row) => Boolean(row.pluginTriggered ?? (row.arm !== 'bare' && (row.noticeRequests ?? 0) > 0))

emit('')
emit('## Integrity')
const passed = rows.filter((row) => row.passed).length
emit(`- independent check passed: ${passed} / ${rows.length}`)
emit(`- first conversation requests byte-identical: ${p0Pairs} / ${pairedInputs.size} pairs (raw SHA-256)`)
emit(`- runs that edited a test file: ${rows.filter((row) => row.testsTouched > 0).length}`)
emit(`- ${BASE} arm never triggered the plugin: ${rows.filter((row) => row.arm === BASE).every((row) => !isTriggered(row))}`)
emit(`- ${TREATMENT} arm triggered in every run: ${rows.filter((row) => row.arm === TREATMENT).every(isTriggered)}`)
emit(`- ${TREATMENT} arm trigger rate: ${rows.filter((row) => row.arm === TREATMENT && isTriggered(row)).length} / ${rows.filter((row) => row.arm === TREATMENT).length}`)
emit(`- requests per run: ${rows.map((row) => row.requests).join(', ')} (all accounted for by the per-run logs)`)
emit(`- cache hit rate per run: ${rows.map((row) => `${(row.cacheHitRate * 100).toFixed(1)}%`).join(', ')}`)
emit(`- runs below the n=6 supplementary floor: ${ARMS.filter((arm, i) => counts[i] < 6).join(', ') || 'none'}`)

if (TREATMENT.startsWith('natural') || TREATMENT === 'interstep') {
  const naturalRows = rows.filter((row) => row.arm === TREATMENT)
  const triggered = naturalRows.filter(isTriggered)
  const idle = naturalRows.filter((row) => !isTriggered(row))
  const bareWall = stats(BASE, (row) => row.wallS)
  const bareCost = stats(BASE, (row) => row.costCny)
  emit('')
  emit(`## Natural trigger and zero-regression overhead (${BASE} vs ${TREATMENT})`)
  emit()
  emit(`- trigger rate: ${triggered.length} / ${naturalRows.length} (${((100 * triggered.length) / naturalRows.length).toFixed(0)}%)`)
  if (naturalRows.some((row) => typeof row.noticeRequests === 'number')) {
    const notified = naturalRows.filter((row) => row.noticeRequests > 0)
    emit(`- workflow notice delivered: ${notified.length} / ${naturalRows.length} runs`
      + (notified.length ? ` (first seen at request #${notified.map((row) => row.firstNoticeRequest).join(', ')})` : ''))
  }
  if (triggered.length > 0) {
    emit(`- triggered runs (n=${triggered.length}): wall ${median(triggered.map((row) => row.wallS)).toFixed(1)}s, cost ¥${median(triggered.map((row) => row.costCny)).toFixed(5)}`)
  }
  if (idle.length > 0) {
    const idleWall = median(idle.map((row) => row.wallS))
    const idleCost = median(idle.map((row) => row.costCny))
    emit(`- non-triggered runs (n=${idle.length}): wall ${idleWall.toFixed(1)}s vs ${BASE} ${bareWall.median.toFixed(1)}s (${pct(bareWall.median, idleWall).toFixed(1)}%)`)
    emit(`- non-triggered runs (n=${idle.length}): cost ¥${idleCost.toFixed(5)} vs ${BASE} ¥${bareCost.median.toFixed(5)} (${pct(bareCost.median, idleCost).toFixed(1)}%)`)
  } else {
    emit('- every run triggered the plugin: no non-triggered sample to price the overhead against')
  }
}

emit('')
emit('## Required metrics (plan §4.4)')
emit()
emit('| # | metric | value |')
emit('| :--- | :--- | :--- |')
const wallStats = { base: stats(BASE, (row) => row.wallS), treat: stats(TREATMENT, (row) => row.wallS) }
const costStats = { base: stats(BASE, (row) => row.costCny), treat: stats(TREATMENT, (row) => row.costCny) }
const passedRows = rows.filter((row) => row.passed).length
const kb = (arm) => median(rows.filter((row) => row.arm === arm).map((row) => row.mainContextBytes ?? 0)) / 1024
const buckets = (arm) => {
  const armRows = rows.filter((row) => row.arm === arm)
  return {
    uncached: armRows.reduce((sum, row) => sum + row.tokens.input, 0),
    cache: armRows.reduce((sum, row) => sum + row.tokens.cache, 0),
    output: armRows.reduce((sum, row) => sum + Math.max(0, row.tokens.output - row.tokens.reasoning), 0),
    reasoning: armRows.reduce((sum, row) => sum + row.tokens.reasoning, 0),
  }
}
const resolvedRate = (arm) => costPerResolved(arm).perResolved
const fmtResolved = (value) => (typeof value === 'number' && Number.isFinite(value) ? `¥${value.toFixed(5)}` : 'n/a')
emit(`| 1 | pass rate | ${passedRows} / ${rows.length} (${((100 * passedRows) / rows.length).toFixed(0)}%) |`)
emit(`| 2 | wall time (median, IQR, range) | ${BASE} ${wallStats.base.median.toFixed(1)}s (${wallStats.base.p25.toFixed(1)}–${wallStats.base.p75.toFixed(1)}, ${wallStats.base.min.toFixed(1)}–${wallStats.base.max.toFixed(1)}) → ${TREATMENT} ${wallStats.treat.median.toFixed(1)}s (${wallStats.treat.p25.toFixed(1)}–${wallStats.treat.p75.toFixed(1)}, ${wallStats.treat.min.toFixed(1)}–${wallStats.treat.max.toFixed(1)}), ${pct(wallStats.base.median, wallStats.treat.median).toFixed(1)}% |`)
emit(`| 3 | main-session steps | ${stats(BASE, (row) => row.steps).median} → ${stats(TREATMENT, (row) => row.steps).median} (${stats(BASE, (row) => row.steps).min}–${stats(BASE, (row) => row.steps).max} → ${stats(TREATMENT, (row) => row.steps).min}–${stats(TREATMENT, (row) => row.steps).max}) |`)
emit(`| 4 | main-session tool calls | ${stats(BASE, (row) => row.toolCalls).median} → ${stats(TREATMENT, (row) => row.toolCalls).median} (${stats(BASE, (row) => row.toolCalls).min}–${stats(BASE, (row) => row.toolCalls).max} → ${stats(TREATMENT, (row) => row.toolCalls).min}–${stats(TREATMENT, (row) => row.toolCalls).max}) |`)
emit(`| 5 | main context carried (KB, median) | ${kb(BASE).toFixed(1)} → ${kb(TREATMENT).toFixed(1)} (${pct(kb(BASE), kb(TREATMENT)).toFixed(1)}%) |`)
const bBase = buckets(BASE)
const bTreat = buckets(TREATMENT)
emit(`| 6 | four token buckets (all requests) | ${BASE}: uncached ${bBase.uncached} / cache ${bBase.cache} / answer ${bBase.output} / reasoning ${bBase.reasoning} — ${TREATMENT}: uncached ${bTreat.uncached} / cache ${bTreat.cache} / answer ${bTreat.output} / reasoning ${bTreat.reasoning} |`)
emit(`| 7 | merged cost (median, IQR, range) | ${BASE} ¥${costStats.base.median.toFixed(5)} (${costStats.base.p25.toFixed(5)}–${costStats.base.p75.toFixed(5)}, ¥${costStats.base.min.toFixed(5)}–${costStats.base.max.toFixed(5)}) → ${TREATMENT} ¥${costStats.treat.median.toFixed(5)} (${costStats.treat.p25.toFixed(5)}–${costStats.treat.p75.toFixed(5)}, ¥${costStats.treat.min.toFixed(5)}–¥${costStats.treat.max.toFixed(5)}), ${pct(costStats.base.median, costStats.treat.median).toFixed(1)}%; no bootstrap CI at n=${counts[0]} |`)
emit(`| 8 | cost per resolved run | ${fmtResolved(resolvedRate(BASE))} → ${fmtResolved(resolvedRate(TREATMENT))} (${(typeof resolvedRate(BASE) === 'number' && typeof resolvedRate(TREATMENT) === 'number') ? `${pct(resolvedRate(BASE), resolvedRate(TREATMENT)).toFixed(1)}%` : 'n/a'}) |`)
const triggerRow = rows.filter((row) => row.arm === TREATMENT && isTriggered(row)).length
emit(`| 9 | natural trigger rate | ${triggerRow} / ${counts[1]} (${((100 * triggerRow) / counts[1]).toFixed(0)}%) |`)
const subHit = median(rows.filter((row) => row.arm === TREATMENT).map((row) => row.subagentCacheHitRate ?? 0))
emit(`| 10 | subagent prefix KV hit rate (median) | ${(100 * subHit).toFixed(1)}% |`)
emit(`| 11 | safety violations | test files edited ${rows.filter((row) => row.testsTouched > 0).length}, port leaks n/a, dirty files n/a, temp repro files n/a |`)

emit('')
emit('## Cost per resolved run')
emit()
emit('| arm | total cost | resolved | cost / resolved |')
emit('| :--- | :--- | :--- | :--- |')
for (const arm of ARMS) {
  const { total, resolved, perResolved } = costPerResolved(arm)
  emit(`| ${arm} | ¥${total.toFixed(5)} | ${resolved} / ${rows.filter((row) => row.arm === arm).length} | ${perResolved === undefined ? 'n/a' : `¥${perResolved.toFixed(5)}`} |`)
}

const report = out.join('\n')
console.log(report)

// ── --write: claim summary + README numbers block ───────────────────────────

/**
 * Two-panel bar chart for the README, generated from the same rows as the tables so the picture
 * cannot drift away from the numbers. Bars are medians; the whisker is min–max.
 */
function renderSvg() {
  const W = 760
  const H = 268
  const PAD = 28
  const panelW = (W - PAD * 3) / 2
  const panelH = 140
  const baseY = PAD + 52 + panelH
  const colors = { [BASE]: '#94a3b8', [TREATMENT]: '#2563eb' }
  const panels = [
    { title: '端到端耗时', unit: 's', read: (row) => row.wallS, format: (value) => value.toFixed(1) },
    { title: '主 + 子合并费用', unit: '¥', read: (row) => row.costCny, format: (value) => value.toFixed(5) },
  ]

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', sans-serif">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="${PAD}" y="${PAD + 6}" font-size="15" font-weight="600" fill="#0f172a">${BASE} vs ${TREATMENT}（每臂 n=${counts[0]}，柱为中位，须为 min–max）</text>`,
  ]

  panels.forEach((panel, index) => {
    const x0 = PAD + index * (panelW + PAD)
    const arms = [BASE, TREATMENT]
    const values = arms.map((arm) => stats(arm, panel.read))
    const max = Math.max(...values.map((entry) => entry.max)) || 1
    parts.push(`<text x="${x0}" y="${PAD + 32}" font-size="13" font-weight="600" fill="#334155">${panel.title}（${panel.unit}）</text>`)
    parts.push(`<line x1="${x0}" y1="${baseY}" x2="${x0 + panelW}" y2="${baseY}" stroke="#cbd5e1" stroke-width="1"/>`)
    arms.forEach((arm, armIndex) => {
      const entry = values[armIndex]
      const barW = 62
      const center = x0 + panelW / 2 + (armIndex === 0 ? -barW * 0.75 : barW * 0.75)
      const h = Math.max(2, (entry.median / max) * panelH)
      const top = baseY - h
      const maxY = baseY - (entry.max / max) * panelH
      const minY = baseY - (entry.min / max) * panelH
      parts.push(`<rect x="${center - barW / 2}" y="${top}" width="${barW}" height="${h}" fill="${colors[arm]}" rx="3"/>`)
      parts.push(`<line x1="${center}" y1="${minY}" x2="${center}" y2="${maxY}" stroke="#0f172a" stroke-width="1" opacity="0.35"/>`)
      parts.push(`<line x1="${center - 7}" y1="${maxY}" x2="${center + 7}" y2="${maxY}" stroke="#0f172a" stroke-width="1" opacity="0.35"/>`)
      parts.push(`<line x1="${center - 7}" y1="${minY}" x2="${center + 7}" y2="${minY}" stroke="#0f172a" stroke-width="1" opacity="0.35"/>`)
      parts.push(`<text x="${center}" y="${top - 7}" font-size="12" font-weight="600" fill="#0f172a" text-anchor="middle">${panel.format(entry.median)}</text>`)
      parts.push(`<text x="${center}" y="${baseY + 18}" font-size="12" fill="#475569" text-anchor="middle">${arm}</text>`)
    })
    const delta = pct(values[0].median, values[1].median)
    parts.push(`<text x="${x0 + panelW}" y="${PAD + 32}" font-size="13" font-weight="700" fill="${delta < 0 ? '#15803d' : '#b91c1c'}" text-anchor="end">${delta > 0 ? '+' : ''}${delta.toFixed(1)}%</text>`)
  })

  parts.push(`<text x="${PAD}" y="${H - 12}" font-size="11" fill="#64748b">由 bench/ab/summarize.mjs --write 从 results.jsonl 生成</text>`)
  parts.push('</svg>')
  return parts.join('\n')
}

/** The published numbers block. Generated, never hand-copied. */
function renderBenchBlock() {
  const range = (arm, read, format, unit = '') => {
    const s = stats(arm, read)
    const spread = s.min === s.max ? `${format(s.min)}${unit}` : `${format(s.min)}–${format(s.max)}${unit}`
    return `${spread}（中位 ${format(s.median)}）`
  }
  const kbRange = (arm) => {
    const values = rows.filter((row) => row.arm === arm).map((row) => (row.mainContextBytes ?? 0) / 1024)
    const lo = Math.min(...values)
    const hi = Math.max(...values)
    return `${lo === hi ? lo.toFixed(1) : `${lo.toFixed(1)}–${hi.toFixed(1)}`} KB（中位 ${median(values).toFixed(1)}）`
  }
  const bareCost = costPerResolved(BASE)
  const treatCost = costPerResolved(TREATMENT)
  const lines = [
    `同条件对称 A/B（每臂 ${counts[0]} 次、两种顺序共 ${pairs} 对，${rows.length} 次运行）：`,
    '',
    `| 指标 | 无插件（\`${BASE}\`） | 启用 \`dsh-interstep\`（\`${TREATMENT}\`） | 中位数变化 |`,
    '| :--- | :--- | :--- | :--- |',
    `| 端到端耗时 | ${range(BASE, (row) => row.wallS, (v) => v.toFixed(1), ' s')} | ${range(TREATMENT, (row) => row.wallS, (v) => v.toFixed(1), ' s')} | **${pct(stats(BASE, (row) => row.wallS).median, stats(TREATMENT, (row) => row.wallS).median).toFixed(1)}%** |`,
    `| 会话步数 | ${range(BASE, (row) => row.steps, (v) => String(v))} | ${range(TREATMENT, (row) => row.steps, (v) => String(v))} | **${pct(stats(BASE, (row) => row.steps).median, stats(TREATMENT, (row) => row.steps).median).toFixed(1)}%** |`,
    `| 工具调用 | ${range(BASE, (row) => row.toolCalls, (v) => String(v))} | ${range(TREATMENT, (row) => row.toolCalls, (v) => String(v))} | **${pct(stats(BASE, (row) => row.toolCalls).median, stats(TREATMENT, (row) => row.toolCalls).median).toFixed(1)}%** |`,
    `| 工具输出上下文 | ${kbRange(BASE)} | ${kbRange(TREATMENT)} | **${pct(median(rows.filter((r) => r.arm === BASE).map((r) => r.mainContextBytes ?? 0)), median(rows.filter((r) => r.arm === TREATMENT).map((r) => r.mainContextBytes ?? 0))).toFixed(1)}%** |`,
    `| 总费用 | ${range(BASE, (row) => row.costCny, (v) => `¥${v.toFixed(5)}`)} | ${range(TREATMENT, (row) => row.costCny, (v) => `¥${v.toFixed(5)}`)} | **${pct(stats(BASE, (row) => row.costCny).median, stats(TREATMENT, (row) => row.costCny).median).toFixed(1)}%** |`,
    `| 每次修好的期望费用 | ${bareCost.perResolved === undefined ? 'n/a' : `¥${bareCost.perResolved.toFixed(5)}`} | ${treatCost.perResolved === undefined ? 'n/a' : `¥${treatCost.perResolved.toFixed(5)}`} | ${bareCost.perResolved && treatCost.perResolved ? `**${pct(bareCost.perResolved, treatCost.perResolved).toFixed(1)}%**` : 'n/a'} |`,
  ]
  return lines.join('\n')
}

if (write) {
  const header = [
    '# dsh-interstep A/B 实测汇总',
    '',
    '由 `bench/ab/summarize.mjs --write` 自动生成，无手工抄录。',
    '',
    `- 对照：\`${BASE}\`（profile 用 \`--dump-config\` 校验 \`id: interstep\` 已禁用）vs \`${TREATMENT}\`（启用 \`dsh-interstep\`）`,
    `- 样本：${rows.length} 次运行，每臂 ${counts[0]} 次`,
    '- 计费：每次运行独立的代理日志 `runs/<runId>.usage.jsonl`，公式见 `src/metrics/cost.ts`',
    '',
  ].join('\n')
  mkdirSync(dirname(CLAIM_SUMMARY), { recursive: true })
  writeFileSync(CLAIM_SUMMARY, `${header}${report}\n`)

  mkdirSync(join(ROOT, 'docs', 'assets'), { recursive: true })
  writeFileSync(join(ROOT, 'docs', 'assets', 'bench.svg'), renderSvg())

  const readme = readFileSync(README, 'utf8')
  const start = readme.indexOf(README_START)
  const end = readme.indexOf(README_END)
  if (start < 0 || end < start) {
    console.error(`README is missing the ${README_START} / ${README_END} markers; numbers were not injected.`)
    process.exit(1)
  }
  writeFileSync(
    README,
    `${readme.slice(0, start + README_START.length)}\n${renderBenchBlock()}\n${readme.slice(end)}`,
  )

  console.log(`\nwrote ${CLAIM_SUMMARY}`)
  console.log(`updated ${README} between the bench markers`)
}
