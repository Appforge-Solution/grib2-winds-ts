import { describe, expect, it, vi } from 'vitest'
import { decodeGrib2Messages, fetchGrib2Ranges, Grib2Error, parseGfsIdx, selectWindsAloftRanges } from '../src/index.js'
import { encode } from './fixture.js'

const idx = `1:0:d=2026010212:PRMSL:mean sea level:anl:
2.1:100:d=2026010212:UGRD:500 mb:6 hour fcst:
2.2:100:d=2026010212:VGRD:500 mb:6 hour fcst:
3:300:d=2026010212:TMP:700 mb:6 hour fcst:
4:400:d=2026010212:RH:2 m above ground:6 hour fcst:
5:450:d=2026010212:HGT:250 mb:6 hour fcst:
6:600:d=2026010212:RH:925 mb:6 hour fcst:`

describe('GFS inventory', () => {
  it('keeps duplicate offsets, skips blank lines and uses inclusive endpoints', () => {
    const rows = parseGfsIdx(idx.replaceAll('\n', '\r\n\r\n'))
    expect(rows[1]).toMatchObject({ message: '2.1', start: 100, end: 299, reference: '2026010212' })
    expect(rows[2]?.end).toBe(299)
    expect(selectWindsAloftRanges(rows)).toEqual([{ start: 100, end: 399 }, { start: 450, end: null }])
    expect(selectWindsAloftRanges(rows, { variables: ['VGRD'], levels: ['500 mb'] }))
      .toEqual([{ start: 100, end: 299 }])
    expect(selectWindsAloftRanges(rows, { levels: [200] })).toEqual([])
  })
  it('coalesces gaps only within tolerance and supports known file size', () => {
    const rows = parseGfsIdx(idx, 800)
    expect(selectWindsAloftRanges(rows, { maxGapBytes: 49 })).toHaveLength(2)
    expect(selectWindsAloftRanges(rows, { maxGapBytes: 50 })).toEqual([{ start: 100, end: 799 }])
  })
  it('rejects malformed, decreasing, unsafe and out-of-file offsets', () => {
    for (const bad of ['bad', idx.replace(':300:', ':99:'), idx.replace(':600:', ':9007199254740992:')]) {
      expect(() => parseGfsIdx(bad)).toThrow(Grib2Error)
    }
    expect(() => parseGfsIdx(idx, 600)).toThrow(Grib2Error)
  })
})

describe('range fetching', () => {
  const url = 'https://example.org/forecast'
  const response = (bytes: Uint8Array<ArrayBuffer>, range: string) =>
    new Response(bytes, { status: 206, headers: { 'Content-Range': range } })
  it('fetches a shared U/V message once and decodes the returned bytes', async () => {
    const message = encode({ data: [1, null] }, { data: [3, null], reuse: true, variable: 'V' })
    const inventory = idx.split('\n').slice(0, 3).join('\n')
    const ranges = selectWindsAloftRanges(parseGfsIdx(inventory, message.length + 100))
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('range')).toBe('bytes=100-' + (message.length + 99))
      return response(message, 'bytes 100-' + (99 + message.length) + '/' + (100 + message.length))
    })
    const result = await fetchGrib2Ranges(url, ranges, { fetch: request })
    expect(request).toHaveBeenCalledOnce()
    expect(decodeGrib2Messages(result[0]!).map(f => f.parameter)).toEqual(['UGRD', 'VGRD'])
  })
  it('preserves order and verifies the open final range', async () => {
    const request = vi.fn().mockResolvedValueOnce(response(Uint8Array.of(9), 'bytes 3-3/8'))
      .mockResolvedValueOnce(response(Uint8Array.of(2, 1), 'bytes 6-7/8'))
    const result = await fetchGrib2Ranges(url, [{ start: 3, end: 3 }, { start: 6, end: null }], { fetch: request })
    expect(request.mock.calls[1]?.[1].headers.Range).toBe('bytes=6-')
    expect(result.map(a => [...a])).toEqual([[9], [2, 1]])
  })
  it('rejects ignored, forged, truncated, oversized and over-budget responses', async () => {
    for (const reply of [new Response('full'), new Response(null, { status: 416 }),
      response(Uint8Array.of(1), 'bytes 0-0/2'), response(Uint8Array.of(1, 2), 'bytes 1-2/3'),
      response(Uint8Array.of(1), 'bytes 0-1/2'), response(Uint8Array.of(1, 2, 3), 'bytes 0-1/2'),
      response(Uint8Array.of(1), 'bytes 0-999999999/1000000000')]) {
      await expect(fetchGrib2Ranges(url, [{ start: 0, end: null }], { fetch: async () => reply }))
        .rejects.toBeInstanceOf(Grib2Error)
    }
    const request = vi.fn()
    await expect(fetchGrib2Ranges(url, [{ start: 0, end: 20 }], { fetch: request, maxBytes: 20 }))
      .rejects.toMatchObject({ code: 'LIMIT' })
    expect(request).not.toHaveBeenCalled()
  })
  it('does not echo adapter errors while preserving cause and enforces HTTPS by default', async () => {
    const inner = Error(url)
    try {
      await fetchGrib2Ranges(url, [{ start: 0, end: 0 }], { fetch: async () => { throw inner } })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(Grib2Error)
      expect((error as Grib2Error).message).toBe('Range request failed')
      expect((error as Grib2Error).cause).toBe(inner)
    }
    await expect(fetchGrib2Ranges('http://example.org/gfs', [{ start: 0, end: 0 }], {
      fetch: async () => response(Uint8Array.of(1), 'bytes 0-0/1'),
    })).rejects.toMatchObject({ code: 'INPUT' })
    const allowed = await fetchGrib2Ranges('http://example.org/gfs', [{ start: 0, end: 0 }], {
      allowInsecureHttp: true,
      fetch: async (_u, init) => {
        expect(init.redirect).toBe('error')
        return response(Uint8Array.of(7), 'bytes 0-0/1')
      },
    })
    expect([...allowed[0]!]).toEqual([7])
  })
})
