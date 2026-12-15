import { check, Grib2Error } from './errors.js'

/** Inclusive byte offsets. null means through the end of the object. */
export interface ByteRange { start: number; end: number | null }
export interface GfsRecord extends ByteRange {
  message: string
  reference: string
  variable: string
  level: string
  forecast: string
}

export function parseGfsIdx(text: string, fileSize?: number): GfsRecord[] {
  check(fileSize === undefined || (Number.isSafeInteger(fileSize) && fileSize > 0),
    'Invalid object size', 'INPUT')
  const rows: GfsRecord[] = []
  let previousOffset = -1
  let pending = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [message, offset, date, variable, level, forecast] = line.trim().split(':').map(s => s.trim())
    check(message && /^\d+(?:\.\d+)?$/.test(message) && offset && /^\d+$/.test(offset)
      && date && /^d=\d{10}(?:\d{2}){0,2}$/.test(date) && variable && level && forecast !== undefined,
    'Malformed inventory record')
    const start = Number(offset)
    check(Number.isSafeInteger(start) && start >= previousOffset && (fileSize === undefined || start < fileSize),
      'Invalid inventory offset')
    // U and V can be submessages with distinct identifiers at the same byte.
    if (start !== previousOffset) {
      while (pending < rows.length) rows[pending++]!.end = start - 1
      previousOffset = start
    }
    rows.push({ message, start, end: fileSize === undefined ? null : fileSize - 1,
      reference: date.slice(2), variable, level, forecast })
  }
  return rows
}

export interface Selection {
  variables?: readonly string[]
  levels?: readonly (string | number)[]
  maxGapBytes?: number
}

function validateRange({ start, end }: ByteRange) {
  check(Number.isSafeInteger(start) && start >= 0 && (end === null ||
    (Number.isSafeInteger(end) && end >= start)), 'Invalid byte range', 'INPUT')
}

export function selectWindsAloftRanges(records: readonly GfsRecord[], options: Selection = {}): ByteRange[] {
  const variables = new Set((options.variables ?? ['UGRD', 'VGRD', 'TMP', 'RH', 'HGT'])
    .map(v => v.trim().toUpperCase()))
  const levels = new Set((options.levels ?? [925, 850, 700, 500, 300, 250, 200])
    .map(v => typeof v === 'number' ? v + ' mb' : v.trim().toLowerCase()))
  const gap = options.maxGapBytes ?? 0
  check(Number.isSafeInteger(gap) && gap >= 0, 'Invalid byte gap', 'INPUT')
  const ranges: ByteRange[] = []
  const selected = records.filter(r => variables.has(r.variable.toUpperCase()) && levels.has(r.level.toLowerCase()))
  for (const record of selected.sort((a, b) => a.start - b.start)) {
    validateRange(record)
    const last = ranges.at(-1)
    if (!last || (last.end !== null && record.start - last.end - 1 > gap)) {
      ranges.push({ start: record.start, end: record.end })
    } else if (last.end !== null) {
      last.end = record.end === null ? null : Math.max(last.end, record.end)
    }
  }
  return ranges
}

export interface FetchOptions {
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  signal?: AbortSignal
  /** Cumulative limit across the request, in bytes. */
  maxBytes?: number
  /** Allow plain `http://` remote URLs (loopback hosts are always allowed). Default: `false`. */
  allowInsecureHttp?: boolean
  /** Redirect handling policy. Default: `'error'`. */
  redirect?: RequestRedirect
}

function validateFetchUrl(raw: string, allowInsecureHttp: boolean) {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    check(false, 'Invalid GRIB2 URL', 'INPUT')
  }
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  check(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (allowInsecureHttp || isLoopback)),
    'Expected an https:// URL (set allowInsecureHttp to override)', 'INPUT')
}

async function readSlice(response: Response, range: ByteRange, remaining: number) {
  const reader = response.body?.getReader()
  try {
    check(response.status === 206 && reader, 'Expected HTTP 206 with a body', 'HTTP')
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') ?? '')
    check(match, 'Missing or invalid Content-Range', 'HTTP')
    const start = Number(match[1])
    const end = Number(match[2])
    const total = match[3] === '*' ? null : Number(match[3])
    check(start === range.start && Number.isSafeInteger(end) && end >= start
      && (total === null || (Number.isSafeInteger(total) && total > end))
      && (range.end === null ? total === end + 1 : end === range.end),
    'Mismatched Content-Range', 'HTTP')
    const size = end - start + 1
    check(size <= remaining, 'Download budget exceeded', 'LIMIT')
    const result = new Uint8Array(size)
    let offset = 0
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      check(offset + chunk.value.length <= size, 'Oversized range body', 'HTTP')
      result.set(chunk.value, offset)
      offset += chunk.value.length
    }
    check(offset === size, 'Short range body', 'HTTP')
    return result
  } catch (error) {
    await reader?.cancel().catch(() => undefined)
    throw error
  } finally {
    reader?.releaseLock()
  }
}

/** Preserves request order. Each array contains one complete requested range. */
export async function fetchGrib2Ranges(url: string, ranges: readonly ByteRange[], options: FetchOptions = {}) {
  validateFetchUrl(url, options.allowInsecureHttp ?? false)
  let remaining = options.maxBytes ?? 64 * 1024 * 1024
  check(Number.isSafeInteger(remaining) && remaining > 0 && remaining <= 512 * 1024 * 1024,
    'Invalid byte budget', 'INPUT')
  const request = options.fetch ?? globalThis.fetch
  const result: Uint8Array[] = []
  for (const range of ranges) {
    validateRange(range)
    check(range.end === null || range.end - range.start + 1 <= remaining, 'Download budget exceeded', 'LIMIT')
    const init: RequestInit = {
      headers: { Range: 'bytes=' + range.start + '-' + (range.end ?? '') },
      redirect: options.redirect ?? 'error',
    }
    if (options.signal) init.signal = options.signal
    try {
      const bytes = await readSlice(await request(url, init), range, remaining)
      remaining -= bytes.length
      result.push(bytes)
    } catch (error) {
      if (error instanceof Grib2Error) throw error
      throw new Grib2Error('HTTP', options.signal?.aborted ? 'Request aborted' : 'Range request failed', { cause: error })
    }
  }
  return result
}
