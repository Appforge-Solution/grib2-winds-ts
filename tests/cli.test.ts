import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { beforeAll, expect, it } from 'vitest'
import { encode } from './fixture.js'

const input = '.test-data/aloft.grib2'
const idx = '.test-data/aloft.idx'

beforeAll(() => {
  mkdirSync('.test-data', { recursive: true })
  writeFileSync(input, encode(
    { data: [1, 2, 3, 4], ni: 2, template: 3, order: 2, lon: -10, lat: -20 },
    { data: [4, 3, 2, 1], template: 2, variable: 'V' },
  ))
  writeFileSync(idx, '1:0:d=2026010212:UGRD:500 mb:anl:\n2:100:d=2026010212:RH:925 mb:anl:\n')
})

function run(...args: string[]) {
  return spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8' })
}

it('prints an inspection table with both submessages', () => {
  const result = run('inspect', input)
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('UGRD\t500 hPa\t2×2\t5.3\t2026-01-02T12:00:00.000Z')
  expect(result.stdout).toContain('VGRD\t500 hPa\t2×2\t5.2')
})

it('accepts separate negative coordinates and combines matching winds', () => {
  const result = run('sample', input, '--lat', '-20.5', '--lon', '-9.5')
  expect(result.status).toBe(0)
  const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(lines).toMatchObject([{ value: 2.5 }, { value: 2.5 }, { wind: { fromDirectionDeg: 225 } }])
})

it('formats inclusive ranges', () => {
  const result = run('idx', idx, '--vars', 'UGRD,VGRD,TMP', '--levels', '700 mb,500 mb')
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('bytes=0-99')
})

it('solves a wind triangle with the packaged command', () => {
  const result = run('triangle', '--course', '270', '--tas', '120', '--wind-dir', '310', '--wind-kt', '25')
  expect(result.status).toBe(0)
  const output = JSON.parse(result.stdout)
  expect(output.trueHeadingDeg).toBeCloseTo(277.696, 3)
  expect(output.groundSpeedKt).toBeCloseTo(99.768, 3)
})

it('reports malformed input without a stack trace', () => {
  const result = run('inspect', idx)
  expect(result.status).toBe(1)
  expect(result.stderr.trim()).toBe('Expected GRIB header')
})
