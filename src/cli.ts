#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { check } from './errors.js'
import { iterateGrib2, parseGfsIdx, sampleGrid, selectWindsAloftRanges, solveWindTriangle, uvToWind,
  type Surface } from './index.js'

const help = `grib2-winds-ts inspect <file.grib2>
grib2-winds-ts sample <file.grib2> --lat 47.4369 --lon 19.2556
grib2-winds-ts idx <file.idx> [--vars UGRD,VGRD,TMP] [--levels "700 mb,500 mb"]
grib2-winds-ts triangle --course 270 --tas 120 --wind-dir 310 --wind-kt 25`

function levelName(level: Surface) {
  if (level.pressureHpa !== undefined) return level.pressureHpa + ' hPa'
  if (level.heightM !== undefined) return level.heightM + ' m AGL'
  return 'type ' + level.type + ' (' + (level.value ?? '-') + ')'
}

function run([command, ...args]: string[]) {
  if (!command || command === '--help' || command === '-h') return console.log(help)
  const flags = {
    inspect: [], sample: ['lat', 'lon'], idx: ['vars', 'levels'],
    triangle: ['course', 'tas', 'wind-dir', 'wind-kt'],
  }
  check(command === 'inspect' || command === 'sample' || command === 'idx' || command === 'triangle',
    help, 'INPUT')
  const options = Object.fromEntries(flags[command].map(key => [key, { type: 'string' as const }]))
  // parseArgs treats a separate negative numeric value as another option.
  const normalized: string[] = []
  for (const arg of args) {
    if (/^-[.0-9]/.test(arg) && normalized.at(-1)?.startsWith('--')) {
      normalized.push(normalized.pop() + '=' + arg)
    } else normalized.push(arg)
  }
  const { values, positionals } = parseArgs({ args: normalized, options, allowPositionals: true })
  function num(name: string) {
    const raw = values[name]
    check(typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw)), 'Expected --' + name, 'INPUT')
    return Number(raw)
  }
  check(positionals.length === (command === 'triangle' ? 0 : 1), help, 'INPUT')
  if (command === 'triangle') {
    return console.log(JSON.stringify(solveWindTriangle({
      trueCourseDeg: num('course'), trueAirspeedKt: num('tas'),
      windFromDeg: num('wind-dir'), windSpeedKt: num('wind-kt'),
    }), null, 2))
  }
  const file = positionals[0]!
  if (command === 'idx') {
    const ranges = selectWindsAloftRanges(parseGfsIdx(readFileSync(file, 'utf8')), {
      ...(values.vars ? { variables: values.vars.split(',') } : {}),
      ...(values.levels ? { levels: values.levels.split(',') } : {}),
    })
    for (const { start, end } of ranges) console.log('bytes=' + start + '-' + (end ?? ''))
    return
  }
  const inspect = command === 'inspect'
  const lat = inspect ? 0 : num('lat')
  const lon = inspect ? 0 : num('lon')
  if (inspect) console.log('discipline\tparameter\tlevel\tgrid\ttemplate\trefTime\tforecast(unit)')
  const vectors = new Map<string, { u?: number; v?: number }>()
  for (const field of iterateGrib2(readFileSync(file), { unsupported: 'skip' })) {
    const { parameter, level, grid, referenceTime, forecastTime, forecastUnit, secondLevel, center } = field
    const label = levelName(level) + (secondLevel ? ' to ' + levelName(secondLevel) : '')
    if (inspect) {
      console.log([field.discipline, parameter, label, grid.ni + '×' + grid.nj,
        '5.' + field.template, referenceTime, forecastTime + '(' + forecastUnit + ')'].join('\t'))
      continue
    }
    const value = sampleGrid(grid, lat, lon)
    const meta = { level: label, center, referenceTime, forecastTime, forecastUnit }
    console.log(JSON.stringify({ ...meta, parameter, value }))
    if (parameter !== 'UGRD' && parameter !== 'VGRD') continue
    const key = JSON.stringify(meta)
    const pair = vectors.get(key) ?? {}
    if (parameter === 'UGRD') pair.u = value
    else pair.v = value
    if (pair.u !== undefined && pair.v !== undefined) {
      const wind = Number.isFinite(pair.u) && Number.isFinite(pair.v) ? uvToWind(pair.u, pair.v) : null
      console.log(JSON.stringify({ ...meta, wind }))
      vectors.delete(key)
    } else vectors.set(key, pair)
  }
}

try {
  run(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid input')
  process.exitCode = 1
}
