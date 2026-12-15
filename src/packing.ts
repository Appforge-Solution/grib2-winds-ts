import { check, signed } from './errors.js'
import type { GridGeometry } from './grid.js'

/** MSB first. Arithmetic accumulation avoids JavaScript's signed 32-bit shifts. */
class Bits {
  constructor(private readonly data: Uint8Array, private position = 0) {}

  read(width: number): number {
    check(this.position + width <= this.data.length * 8, 'Truncated packed data')
    let value = 0
    while (width > 0) {
      const room = 8 - this.position % 8
      const take = Math.min(width, room)
      const byte = this.data[Math.floor(this.position / 8)]!
      value = value * 2 ** take + ((byte >> (room - take)) & ((1 << take) - 1))
      width -= take
      this.position += take
    }
    return value
  }

  /** Give a descriptor array its own cursor, without materialising groups. */
  descriptors(count: number, width: number): Bits {
    const start = this.position
    this.position += count * width
    check(this.position <= this.data.length * 8, 'Truncated descriptors')
    this.align()
    return new Bits(this.data, start)
  }

  private align() {
    check(this.read((8 - this.position % 8) % 8) === 0, 'Nonzero padding')
  }

  finish() {
    this.align()
    check(this.position === this.data.length * 8, 'Extra packed data')
  }
}

export function present(bitmap: Uint8Array, index: number): boolean {
  return !!(bitmap[index >> 3]! & (128 >> (index % 8)))
}

function safe(n: number) {
  check(Number.isSafeInteger(n), 'Packed integer overflow', 'LIMIT')
  return n
}

function complex(rep: DataView, bits: Bits, grid: GridGeometry, bitmap: Uint8Array | undefined,
  emit: (n: number) => void) {
  const count = rep.getUint32(5)
  const groups = rep.getUint32(31)
  const method = rep.getUint8(21)
  const missing = rep.getUint8(22)
  const refBits = rep.getUint8(19)
  const baseWidth = rep.getUint8(35)
  const widthBits = rep.getUint8(36)
  const baseLength = rep.getUint32(37)
  const increment = rep.getUint8(41)
  const lastLength = rep.getUint32(42)
  const lengthBits = rep.getUint8(46)
  const rowLength = grid.scanningMode & 32 ? grid.nj : grid.ni
  const lines = grid.scanningMode & 32 ? grid.ni : grid.nj
  check(method <= 1 && missing <= 2, 'Unsupported group or missing mode', 'UNSUPPORTED')
  check(method === 0 ? groups === lines && lengthBits === 0 : groups <= count, 'Invalid group count')
  check(widthBits <= 32 && lengthBits <= 32 && baseWidth <= 32, 'Oversized group descriptor', 'LIMIT')

  const order = rep.byteLength === 49 ? rep.getUint8(47) : 0
  const initial: number[] = []
  let minimum = 0
  if (rep.byteLength === 49) {
    const width = rep.getUint8(48) * 8
    check((order === 1 || order === 2) && width > 0 && width <= 48,
      'Unsupported spatial descriptors', 'UNSUPPORTED')
    for (let i = 0; i < order; i++) initial.push(signed(bits.read(width), width))
    minimum = signed(bits.read(width), width)
  }
  const refs = bits.descriptors(groups, refBits)
  const widths = bits.descriptors(groups, widthBits)
  const lengths = bits.descriptors(groups, lengthBits)
  let produced = 0
  let valid = 0
  let previous = 0
  let penultimate = 0
  for (let group = 0; group < groups; group++) {
    const ref = refs.read(refBits)
    const width = baseWidth + widths.read(widthBits)
    check(width <= 32, 'Oversized group value', 'LIMIT')
    const scaled = lengths.read(lengthBits)
    let length = group === groups - 1 ? lastLength : baseLength + increment * scaled
    if (method === 0) {
      length = rowLength
      if (bitmap) {
        for (let j = 0; j < rowLength; j++) if (!present(bitmap, group * rowLength + j)) length--
      }
    }
    check((method === 0 || length > 0) && length <= count - produced, 'Invalid group length')
    produced += length
    // Zero-width groups carry missing codes in their reference instead.
    const codeWidth = width || refBits
    const firstMissing = 2 ** codeWidth - missing
    for (let j = 0; j < length; j++) {
      const deviation = bits.read(width)
      if (missing && codeWidth && (width ? deviation : ref) >= firstMissing) {
        emit(NaN)
        continue
      }
      let value = ref + deviation
      if (order) {
        if (valid < order) value = initial[valid]!
        else {
          const delta = safe(value + minimum)
          const prediction = order === 1 ? previous : safe(safe(2 * previous) - penultimate)
          value = safe(prediction + delta)
        }
        penultimate = previous
        previous = value
      }
      valid++
      emit(value)
    }
  }
  check(produced === count && valid >= order, 'Inconsistent group totals')
}

export function unpack(rep: DataView, payload: Uint8Array, grid: GridGeometry, bitmap?: Uint8Array) {
  check(rep.byteLength >= 11, 'Short representation section')
  const template = rep.getUint16(9)
  check(template === 0 || template === 2 || template === 3, 'Unsupported packing template', 'UNSUPPORTED')
  check(rep.byteLength === (template === 0 ? 21 : template === 2 ? 47 : 49), 'Invalid representation length')
  const count = rep.getUint32(5)
  const size = grid.ni * grid.nj
  let expected = size
  if (bitmap) {
    for (let i = 0; i < size; i++) if (!present(bitmap, i)) expected--
  }
  check(count === expected, 'Bitmap or represented value count mismatch')
  const reference = rep.getFloat32(11)
  const binary = 2 ** signed(rep.getUint16(15), 16)
  const decimal = 10 ** -signed(rep.getUint16(17), 16)
  const width = rep.getUint8(19)
  check(width <= 32, 'Unsupported packed width', 'UNSUPPORTED')
  check(Number.isFinite(reference) && Number.isFinite(binary) && binary > 0
    && Number.isFinite(decimal) && decimal > 0, 'Invalid scale or reference')
  const bits = new Bits(payload)
  const constant = template !== 0 && rep.getUint32(31) === 0
  if (template === 0 || constant) {
    check(payload.length === (constant ? 0 : Math.ceil(count * width / 8)), 'Incorrect packed size')
  }
  const values = new Float64Array(size)
  if (bitmap) values.fill(NaN)
  let index = 0
  function emit(value: number) {
    if (bitmap) while (index < size && !present(bitmap, index)) index++
    check(index < size, 'Too many decoded values')
    const scaled = (reference + value * binary) * decimal
    check(Number.isNaN(value) || Number.isFinite(scaled), 'Scaled value overflow', 'LIMIT')
    values[index++] = scaled
  }
  if (template === 0 || constant) {
    for (let i = 0; i < count; i++) emit(constant ? 0 : bits.read(width))
  } else {
    complex(rep, bits, grid, bitmap, emit)
  }
  bits.finish()
  return { template, values } as const
}
