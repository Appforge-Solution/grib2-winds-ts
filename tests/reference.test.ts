import { expect, it } from 'vitest'
import { decodeGrib2, Grib2Error } from '../src/index.js'
import { encode, join, view } from './fixture.js'

// Use the encoder only for Sections 0–4. The following literal payloads and
// representation descriptors are hand-calculated independently of its packer.
function literal(count: number, template: 2 | 3, payload: number[]) {
  const prefix = encode({ data: Array(count).fill(0) }).slice(0, 143)
  const rep = new Uint8Array(template === 2 ? 47 : 49)
  rep[3] = rep.length
  rep[4] = 5
  rep[8] = count
  rep[10] = template
  rep[21] = 1
  rep.fill(255, 23, 31)
  const end = Uint8Array.of(0, 0, 0, 6, 6, 255, 0, 0, 0, 5 + payload.length, 7, ...payload, 55, 55, 55, 55)
  view(prefix).setBigUint64(8, BigInt(prefix.length + rep.length + end.length))
  return { rep, decode: () => [...decodeGrib2(join(prefix, rep, end)).grid.values] }
}

it('decodes group width and length references, increments and the true final length', () => {
  // refs 01|11, width deltas 0|1, length codes 01|11, deviations 01|00|10|011|100.
  const { rep, decode } = literal(5, 2, [0x70, 0x40, 0x70, 0x49, 0xc0])
  rep[19] = 2
  rep[34] = 2
  rep[35] = 2
  rep[36] = 1
  rep[40] = 1
  rep[41] = 2
  rep[45] = 2
  rep[46] = 2
  expect(decode()).toEqual([2, 1, 3, 6, 7])
})

it('restores a hand-calculated second-order series from a 2-bit group', () => {
  // Initial values 5 and 3, minimum -1. Differences 2, -1, 1.
  // Stored values 00|00|11|00|10 include the two dummy positions.
  const { rep, decode } = literal(5, 3, [5, 3, 0x81, 0x0c, 0x80])
  rep[34] = 1
  rep[35] = 2
  rep[45] = 5
  rep[47] = 2
  rep[48] = 1
  expect(decode()).toEqual([5, 3, 3, 2, 2])
})

it('handles constant zero-group complex fields', () => {
  const { rep, decode } = literal(3, 2, [])
  view(rep).setFloat32(11, -9.5)
  expect(decode()).toEqual([-9.5, -9.5, -9.5])
})

it('rejects nonzero padding between group descriptors', () => {
  const { rep, decode } = literal(1, 2, [0xff])
  rep[19] = 1
  rep[34] = 1
  rep[45] = 1
  expect(decode).toThrow(Grib2Error)
})

it('rejects contradictory scan flags and grid endpoints', () => {
  const bytes = encode({ data: [1, 2, 3, 4], ni: 2 })
  bytes[37 + 71] = 64
  expect(() => decodeGrib2(bytes)).toThrow(/endpoints/)
})
