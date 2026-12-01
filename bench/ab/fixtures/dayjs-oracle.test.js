import { test } from 'node:test'
import assert from 'node:assert/strict'
import dayjs from '../src/index.js'

/**
 * Oracle for the vendored dayjs fixture. It asserts documented behaviour only, and every case is
 * chosen so that a plausible one-character slip in the library shows up here:
 *
 * - `MM` zero padding (months 1–9)
 * - `unix()` truncation for fractional seconds
 * - `endOf('second')` millisecond boundary
 * - `isBefore` / `isAfter` equality at the same instant
 *
 * The remaining cases are guards: they must keep passing, so "fix" cannot mean "rewrite".
 */

test('formats the year and zero-padded month', () => {
  assert.equal(dayjs('2024-01-05').format('YYYY-MM'), '2024-01')
  assert.equal(dayjs('2024-12-05').format('YYYY-MM'), '2024-12')
})

test('keeps single-digit and double-digit months distinct', () => {
  assert.equal(dayjs('2024-03-09').format('MM'), '03')
  assert.equal(dayjs('2024-11-09').format('MM'), '11')
  assert.equal(dayjs('2024-03-09').format('M'), '3')
})

test('truncates unix seconds instead of rounding them', () => {
  const at = dayjs('2024-03-05T10:20:30.500Z')
  assert.equal(at.unix(), Math.floor(at.valueOf() / 1000))
  assert.equal(at.unix() % 60, 30)
})

test('endOf a second lands on its last millisecond', () => {
  const end = dayjs('2024-03-05T10:20:30.000').endOf('second')
  assert.equal(end.millisecond(), 999)
  assert.equal(end.second(), 30)
})

test('isBefore and isAfter are false at the same instant', () => {
  const a = dayjs('2024-01-01T00:00:00.000')
  const b = dayjs('2024-01-01T00:00:00.000')
  assert.equal(a.isBefore(b), false)
  assert.equal(a.isAfter(b), false)
  assert.equal(a.isBefore(dayjs('2024-01-01T00:00:00.001')), true)
  assert.equal(a.isAfter(dayjs('2023-12-31T23:59:59.999')), true)
})

test('compares by unit when asked', () => {
  const a = dayjs('2024-03-05T10:00:00')
  assert.equal(a.isBefore(dayjs('2024-03-05T11:00:00'), 'day'), false)
  assert.equal(a.isAfter(dayjs('2024-03-04T23:00:00'), 'day'), true)
})

test('startOf a unit is inclusive and endOf is not', () => {
  const d = dayjs('2024-03-05T10:20:30.400')
  assert.equal(d.startOf('day').format('YYYY-MM-DD HH:mm:ss.SSS'), '2024-03-05 00:00:00.000')
  assert.equal(d.endOf('day').format('HH:mm:ss.SSS'), '23:59:59.999')
  assert.equal(d.startOf('month').date(), 1)
})

test('adds and subtracts across month and year boundaries', () => {
  assert.equal(dayjs('2024-01-31').add(1, 'month').format('YYYY-MM-DD'), '2024-02-29')
  assert.equal(dayjs('2024-12-31').add(1, 'day').format('YYYY-MM-DD'), '2025-01-01')
  assert.equal(dayjs('2024-03-01').subtract(1, 'day').format('YYYY-MM-DD'), '2024-02-29')
})

test('diffs in whole units', () => {
  assert.equal(dayjs('2024-03-05').diff(dayjs('2024-03-01'), 'day'), 4)
  assert.equal(dayjs('2024-03-05').diff(dayjs('2024-03-01'), 'hour'), 96)
})

test('parses the formats the library documents', () => {
  assert.equal(dayjs('2024-03-05').valueOf(), new Date(2024, 2, 5).getTime())
  assert.equal(dayjs(0).format('YYYY-MM-DD'), dayjs(new Date(0)).format('YYYY-MM-DD'))
})

test('an invalid input stays invalid instead of throwing', () => {
  assert.equal(dayjs('not a date').isValid(), false)
  assert.equal(dayjs('not a date').format('YYYY-MM-DD'), 'Invalid Date')
})
