import { describe, expect, it } from 'vitest'
import { decodeGrib2, decodeGrib2Messages, Grib2Error, iterateGrib2, sampleGrid } from '../src/index.js'
import { encode, join, view, type Fixture } from './fixture.js'

const packed = (f: Fixture) => [...decodeGrib2(encode(f)).grid.values]
const simple = encode({ data: [1, 2, 3, 4], ni: 2 })
const spatial = encode({ data: [8, 3, 7, 10, 4, 20, 1, 3, 8], template: 3, order: 2 })

describe('section framing and simple packing', () => {
  it('reads a subarray, local use, product and UTC metadata', () => {
    const input = join(new Uint8Array(3), encode({ data: [1], local: true }), new Uint8Array(2))
    const result = decodeGrib2(input.subarray(3, -2))
    expect(result).toMatchObject({ discipline: 0, center: 7, referenceTime: '2026-01-02T12:00:00.000Z',
      category: 2, parameterNumber: 2, parameter: 'UGRD', forecastUnit: 1, forecastTime: 6,
      level: { type: 100, value: 50000, pressureHpa: 500 }, secondLevel: null, template: 0 })
    expect(result.level.flightLevel).toBeCloseTo(182.9, 0)
  })
  it('reads heights and concatenated ArrayBuffer messages', () => {
    const other = encode({ data: [1], variable: 'T', height: 2 })
    const both = join(simple, other)
    expect(decodeGrib2Messages(both.buffer)[1]).toMatchObject({
      messageOffset: simple.length, messageLength: other.length, parameter: 'TMP', level: { type: 103, heightM: 2 },
    })
    expect([...iterateGrib2(both)]).toHaveLength(2)
    expect(() => decodeGrib2(both)).toThrow(Grib2Error)
  })
  it('uses the literal MSB-first bytes for 3-bit integers', () => {
    expect([...simple.slice(-6, -4)]).toEqual([0x29, 0xc0])
    expect([...decodeGrib2(simple).grid.values]).toEqual([1, 2, 3, 4])
  })
  it('handles constant, entirely masked and unsigned 32-bit values', () => {
    expect(packed({ data: [0, 0, null], ref: -5.25 })).toEqual([-5.25, -5.25, NaN])
    expect(packed({ data: [null, null] })).toEqual([NaN, NaN])
    expect(packed({ data: [0xffffffff, 2 ** 31, 0] })).toEqual([0xffffffff, 2 ** 31, 0])
  })
  it('scales with signed binary and decimal exponents', () => {
    expect(packed({ data: [0, 1, 7], ref: -1.5, binary: -1, decimal: -1 })).toEqual([-15, -10, 20])
  })
  it('reuses the most recent embedded bitmap only within its message', () => {
    const f = { data: [null, 8, 4, null] }
    const v = { data: [null, 2, 5, null], variable: 'V', reuse: true } as const
    const second: Fixture = { ...v, data: [...v.data] }
    const input = encode(f, { data: [1, 2, 3, 4] }, second)
    const fields = decodeGrib2Messages(input)
    expect(fields.map(f => f.bitmapIndicator)).toEqual([0, 255, 254])
    expect([...fields[2]!.grid.values]).toEqual([NaN, 2, 5, NaN])
    expect(() => decodeGrib2Messages(join(input, encode(second)))).toThrow(/bitmap/)
  })
})

describe('complex packing', () => {
  const cases = [
    { template: 2 }, { template: 3, order: 1 }, { template: 3, order: 2 },
  ] as const
  for (const opts of cases) {
    for (const mask of [true, false]) {
      it('round trips ' + JSON.stringify(opts) + ' bitmap=' + mask, () => {
        const data = [4, 7, 7, 9, 5, 6, 8, 0, 2, 11, 12, 4, 12, 3].map((n, i) => mask && i % 4 === 1 ? null : n)
        const result = packed({ ...opts, data, ref: -9.25, binary: 1, decimal: 1 })
        data.forEach((value, i) => {
          if (value === null) expect(result[i]).toBeNaN()
          else expect(result[i]).toBeCloseTo((-9.25 + value * 2) / 10, 12)
        })
      })
    }
    it('handles constant groups for ' + JSON.stringify(opts), () => {
      expect(packed({ ...opts, data: [5, 5, 5, 5, 5] })).toEqual([5, 5, 5, 5, 5])
    })
    it('skips missing values in the predictor for ' + JSON.stringify(opts), () => {
      const data: Fixture['data'] = ['primary', 9, 1, 6, 'secondary', 0, 5, 2]
      expect(packed({ ...opts, data })).toEqual([NaN, 9, 1, 6, NaN, 0, 5, 2])
    })
  }
  it('recognises primary and secondary missing constant groups', () => {
    expect(packed({ template: 2, data: ['primary', 'primary', 'primary',
      'secondary', 'secondary', 'secondary', 'secondary', 3] })).toEqual([...Array(7).fill(NaN), 3])
  })
  it('handles row splitting including a fully masked line', () => {
    expect(packed({ template: 2, rows: true, ni: 3, data: [1, null, 2, null, null, null, 4, 8, 12] }))
      .toEqual([1, NaN, 2, NaN, NaN, NaN, 4, 8, 12])
  })
  it('reads negative sign-magnitude initial values and minimum', () => {
    const data = [-90, -70, -68, -99, -42, -7, -100]
    expect(packed({ template: 3, order: 2, data })).toEqual(data)
    expect(packed({ template: 3, order: 1, data })).toEqual(data)
  })
})

describe('sampling in scan order', () => {
  for (const [scan, data] of [
    [0, [1, 2, 3, 4]], [16, [1, 2, 4, 3]], [32, [1, 3, 2, 4]], [48, [1, 3, 4, 2]],
    [64, [3, 4, 1, 2]], [128, [2, 1, 4, 3]], [192, [4, 3, 2, 1]],
  ] as const) {
    it('maps scanning mode ' + scan, () => {
      const grid = decodeGrib2(encode({ data: [...data], ni: 2, scan, lat: scan & 64 ? 47 : 48,
        lon: scan & 128 ? 20 : 19 })).grid
      expect(sampleGrid(grid, 47.75, 19.25)).toBeCloseTo(1.75)
      expect(sampleGrid(grid, 47, 20)).toBe(4)
    })
  }
  it('crosses the dateline on a regional grid without extrapolating', () => {
    const grid = decodeGrib2(encode({ data: [0, 10, 10, 20], ni: 2, lon: 179, di: 2 })).grid
    expect(sampleGrid(grid, 47.5, -180)).toBe(10)
    expect(sampleGrid(grid, 48, -179)).toBe(10)
    expect(sampleGrid(grid, 48, 0)).toBeNaN()
    expect(sampleGrid(grid, 45, 179)).toBeNaN()
  })
  it('interpolates the cyclic seam and accepts signed longitudes', () => {
    for (const lon of [0, -180]) {
      const grid = decodeGrib2(encode({ data: [0, 10, 20, 30], lon, di: 90 })).grid
      expect(sampleGrid(grid, 48, lon - 45)).toBe(15)
      expect(sampleGrid(grid, 48, lon + 360)).toBe(0)
    }
  })
  it('ignores only zero-weight missing corners', () => {
    const grid = decodeGrib2(encode({ data: [2, 4, null, null], ni: 2 })).grid
    expect(sampleGrid(grid, 48, 19.5)).toBe(3)
    expect(sampleGrid(grid, 47.5, 19.5)).toBeNaN()
  })
})

describe('defensive decoding', () => {
  it('rejects every truncation and all section length overflows', () => {
    const input = encode({ template: 3, data: [1, null, 5, 6], local: true })
    for (let i = 0; i < input.length; i++) expect(() => decodeGrib2(input.slice(0, i))).toThrow(Grib2Error)
    for (let i = 16; i < input.length - 4; i += view(input).getUint32(i)) {
      for (const length of [0, 4, 0xffffffff]) {
        const altered = input.slice()
        view(altered).setUint32(i, length)
        expect(() => decodeGrib2(altered)).toThrow(Grib2Error)
      }
    }
  })
  it('rejects crafted counts, malformed templates, timestamps, markers and bit widths', () => {
    const rep = 16 + 21 + 72 + 34
    for (const [offset, byte] of [[0, 0], [6, 255], [7, 1], [8, 1], [16 + 14, 13],
      [37 + 13, 1], [37 + 30, 255], [37 + 34, 128], [37 + 71, 8], [109 + 8, 9],
      [rep + 10, 40], [rep + 19, 255], [rep + 31, 127], [rep + 42, 127], [rep + 47, 3],
      [rep + 48, 255], [rep + 49 + 5, 1], [spatial.length - 1, 0]] as const) {
      const input = spatial.slice()
      input[offset] = byte
      expect(() => decodeGrib2(input)).toThrow(Grib2Error)
    }
  })
  it('rejects an oversized grid even with matching point count and constant packing', () => {
    const data = encode({ data: [0] })
    for (const offset of [37 + 6, 37 + 30, 143 + 5]) view(data).setUint32(offset, 0xffffffff)
    expect(() => decodeGrib2(data)).toThrow(/dimensions/)
  })
  it('fails on integer predictor overflow', () => {
    const data = encode({ data: Array(30).fill(0), template: 3, order: 2, descriptorBytes: 6 })
    const minimum = 143 + 49 + 6 + 5 + 12
    data.fill(255, minimum, minimum + 6)
    expect(() => decodeGrib2(data)).toThrow(/overflow/)
  })
  it('rejects truncated bits with a valid outer frame', () => {
    const shortened = join(spatial.slice(0, -5), spatial.slice(-4))
    view(shortened).setBigUint64(8, BigInt(shortened.length))
    const offset = 143 + 49 + 6
    view(shortened).setUint32(offset, view(spatial).getUint32(offset) - 1)
    expect(() => decodeGrib2(shortened)).toThrow(/Truncated/)
  })
  it('only yields valid fields or typed errors under seeded byte mutation', () => {
    let seed = 449
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
    let failures = 0
    for (let i = 0; i < 1800; i++) {
      const data = (i % 2 ? spatial : simple).slice()
      data[random() % data.length] = random() >>> 24
      try {
        const { grid } = decodeGrib2(data)
        expect(grid.values.length).toBe(grid.ni * grid.nj)
      } catch (error) {
        expect(error).toBeInstanceOf(Grib2Error)
        failures++
      }
    }
    expect(failures).toBeGreaterThan(500)
  })
  it('skips unsupported product templates (e.g. template 4.8) when unsupported="skip" is set', () => {
    const unsupportedMsg = encode({ data: [1, 2], variable: 'U' })
    // Change Section 4 product definition template number from 0 to 8 (template 4.8 accumulation).
    const sec4Offset = 16 + 21 + 72
    view(unsupportedMsg).setUint16(sec4Offset + 7, 8)
    const validMsg = encode({ data: [3, 4], variable: 'V' })
    const combined = join(unsupportedMsg, validMsg)
    expect(() => decodeGrib2Messages(combined)).toThrow(/Expected product template 4.0/)
    const decoded = decodeGrib2Messages(combined, { unsupported: 'skip' })
    expect(decoded).toHaveLength(1)
    expect(decoded[0]?.parameter).toBe('VGRD')
  })
})
