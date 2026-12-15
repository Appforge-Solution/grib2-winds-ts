import { pressureToFlightLevel } from './aviation.js'
import { check, Grib2Error, signed } from './errors.js'
import { MAX_GRID_POINTS, readGeometry, type GridGeometry, type Grid } from './grid.js'
import { unpack } from './packing.js'

type Input = Uint8Array | ArrayBuffer

export interface Surface {
  type: number
  value: number | null
  pressureHpa?: number
  flightLevel?: number
  heightM?: number
}

export interface Grib2Field {
  messageOffset: number
  messageLength: number
  discipline: number
  center: number
  referenceTime: string
  category: number
  parameterNumber: number
  parameter: string
  forecastTime: number
  forecastUnit: number
  level: Surface
  secondLevel: Surface | null
  template: 0 | 2 | 3
  bitmapIndicator: 0 | 254 | 255
  grid: Grid
}

const names: Record<string, string> = {
  '0.0.0': 'TMP', '0.1.1': 'RH', '0.2.2': 'UGRD', '0.2.3': 'VGRD', '0.3.5': 'HGT',
}

function surface(s: DataView, offset: number): Surface {
  const type = s.getUint8(offset)
  const scale = s.getUint8(offset + 1)
  const raw = s.getUint32(offset + 2)
  if (scale === 255 || raw === 0xffffffff) return { type, value: null }
  const value = signed(raw, 32) * 10 ** -signed(scale, 8)
  const level: Surface = { type, value }
  if (type === 100) {
    check(value > 0, 'Nonpositive isobaric level')
    level.pressureHpa = value / 100
    if (level.pressureHpa >= 55 && level.pressureHpa <= 1277) {
      level.flightLevel = pressureToFlightLevel(level.pressureHpa)
    }
  }
  if (type === 103) level.heightM = value
  return level
}

function product(s: DataView, discipline: number) {
  check(s.byteLength >= 9, 'Short product definition')
  check(s.getUint16(7) === 0, 'Expected product template 4.0', 'UNSUPPORTED')
  check(s.byteLength === 34 + s.getUint16(5) * 4, 'Invalid product definition length')
  const category = s.getUint8(9)
  const parameterNumber = s.getUint8(10)
  const id = [discipline, category, parameterNumber].join('.')
  return {
    category, parameterNumber, parameter: names[id] ?? id,
    forecastUnit: s.getUint8(17), forecastTime: signed(s.getUint32(18), 32),
    level: surface(s, 22), secondLevel: s.getUint8(28) === 255 ? null : surface(s, 28),
  }
}

function identification(s: DataView) {
  check(s.byteLength >= 21, 'Short identification')
  const year = s.getUint16(12)
  const month = s.getUint8(14)
  const day = s.getUint8(15)
  const hour = s.getUint8(16)
  const minute = s.getUint8(17)
  const second = s.getUint8(18)
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  check(year >= 100 && year <= 9999 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60, 'Invalid reference time')
  return { center: s.getUint16(5), referenceTime: date.toISOString() }
}

function bytes(s: DataView, offset: number) {
  return new Uint8Array(s.buffer, s.byteOffset + offset, s.byteLength - offset)
}

export interface DecodeOptions {
  /** Whether to throw or skip unsupported GRIB2 templates (e.g. template 4.8 accumulations). Default: `'throw'`. */
  unsupported?: 'throw' | 'skip'
  /** Override decoded grid point budget across all yielded fields. */
  maxPoints?: number
}

function* fields(input: Input, budget: number, unsupported: 'throw' | 'skip' = 'throw'): Generator<Grib2Field> {
  const data = input instanceof Uint8Array
    ? new DataView(input.buffer, input.byteOffset, input.byteLength) : new DataView(input)
  check(data.byteLength > 0, 'Empty GRIB2 input')
  let remainingFields = 16384
  let cursor = 0
  while (cursor < data.byteLength) {
    const messageOffset = cursor
    check(cursor + 16 <= data.byteLength && data.getUint32(cursor) === 0x47524942, 'Expected GRIB header')
    const edition = data.getUint8(cursor + 7)
    const length = data.getBigUint64(cursor + 8)
    if (edition !== 2) {
      check(false, 'Expected GRIB edition 2', 'UNSUPPORTED')
    }
    const discipline = data.getUint8(cursor + 6)
    check(discipline <= 4 || discipline === 10 || discipline === 20 || (discipline >= 192 && discipline < 255),
      'Invalid discipline')
    check(length >= 20n && length <= BigInt(data.byteLength - cursor), 'Invalid message length')
    const messageLength = Number(length)
    const end = cursor + messageLength - 4
    check(data.getUint32(end) === 0x37373737, 'Missing 7777 terminator')
    cursor += 16

    function section(id: number) {
      check(cursor + 5 <= end && data.getUint8(cursor + 4) === id, 'Expected section ' + id)
      const length = data.getUint32(cursor)
      check(length >= 5 && length <= end - cursor, 'Invalid length for section ' + id)
      const view = new DataView(data.buffer, data.byteOffset + cursor, length)
      cursor += length
      return view
    }
    const nextIs = (id: number) => cursor + 5 <= end && data.getUint8(cursor + 4) === id
    const info = identification(section(1))
    let grid: GridGeometry | undefined
    let previous: { size: number; bitmap: Uint8Array } | undefined
    do {
      check(--remainingFields >= 0, 'Too many fields', 'LIMIT')
      const local = nextIs(2)
      if (local) section(2)
      let unsupportedField = false
      let meta: ReturnType<typeof product> | undefined
      try {
        if (!grid || local || nextIs(3)) grid = readGeometry(section(3))
      } catch (error) {
        if (unsupported === 'skip' && error instanceof Grib2Error && error.code === 'UNSUPPORTED') {
          grid = undefined
          unsupportedField = true
        } else {
          throw error
        }
      }
      const sec4 = section(4)
      if (!unsupportedField) {
        try {
          meta = product(sec4, discipline)
        } catch (error) {
          if (unsupported === 'skip' && error instanceof Grib2Error && error.code === 'UNSUPPORTED') {
            unsupportedField = true
          } else {
            throw error
          }
        }
      }
      const rep = section(5)
      const map = section(6)
      const sec7 = section(7)
      if (unsupportedField || !grid || !meta) continue
      const size = grid.ni * grid.nj
      budget -= size
      check(budget >= 0, 'Decoded point budget exceeded. Process smaller ranges.', 'LIMIT')
      check(map.byteLength >= 6, 'Short bitmap section')
      const bitmapIndicator = map.getUint8(5)
      if (bitmapIndicator !== 0 && bitmapIndicator !== 254 && bitmapIndicator !== 255) {
        if (unsupported === 'skip') continue
        check(false, 'Predefined bitmap', 'UNSUPPORTED')
      }
      check(map.byteLength === 6 + (bitmapIndicator === 0 ? Math.ceil(size / 8) : 0), 'Invalid bitmap size')
      let bitmap: Uint8Array | undefined
      if (bitmapIndicator === 0) {
        bitmap = bytes(map, 6)
        const unused = (8 - size % 8) % 8
        check((bitmap[bitmap.length - 1]! & ((1 << unused) - 1)) === 0, 'Invalid bitmap padding')
        previous = { size, bitmap }
      } else if (bitmapIndicator === 254) {
        check(previous?.size === size, 'No matching previous bitmap in message')
        bitmap = previous.bitmap
      }
      let unpacked: ReturnType<typeof unpack>
      try {
        unpacked = unpack(rep, bytes(sec7, 5), grid, bitmap)
      } catch (error) {
        if (unsupported === 'skip' && error instanceof Grib2Error && error.code === 'UNSUPPORTED') continue
        throw error
      }
      yield {
        messageOffset, messageLength, discipline, ...info, ...meta, template: unpacked.template, bitmapIndicator,
        grid: { ...grid, values: unpacked.values },
      }
    } while (cursor < end)
    cursor = end + 4
  }
}

/** Decode exactly one field, rejecting additional fields or messages. */
export function decodeGrib2(input: Input): Grib2Field {
  const iterator = fields(input, MAX_GRID_POINTS)
  const first = iterator.next()
  check(!first.done && iterator.next().done, 'Expected exactly one field')
  return first.value
}

/** Expand multi-field messages in wire order, with bounded total output. */
export function decodeGrib2Messages(input: Input, options: DecodeOptions = {}): Grib2Field[] {
  const budget = options.maxPoints ?? 16_000_000
  check(Number.isSafeInteger(budget) && budget > 0, 'Invalid point budget', 'INPUT')
  return Array.from(fields(input, budget, options.unsupported ?? 'throw'))
}

/** Consume fields one at a time for larger inventories. Validation is lazy. */
export function iterateGrib2(input: Input, options: DecodeOptions = {}): Generator<Grib2Field> {
  const budget = options.maxPoints ?? 128_000_000
  check(Number.isSafeInteger(budget) && budget > 0, 'Invalid point budget', 'INPUT')
  return fields(input, budget, options.unsupported ?? 'throw')
}
