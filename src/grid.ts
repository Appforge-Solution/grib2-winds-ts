import { check, signed } from './errors.js'

export interface GridGeometry {
  ni: number
  nj: number
  lat1: number
  lon1: number
  di: number
  dj: number
  scanningMode: number
}

export interface Grid extends GridGeometry {
  /** Flat in the encoded scan order. Missing cells contain NaN. */
  values: Float64Array
}

export const MAX_GRID_POINTS = 4_000_000

export function readGeometry(section: DataView): GridGeometry {
  check(section.byteLength >= 14, 'Short grid definition')
  check(section.getUint8(5) === 0 && section.getUint8(10) === 0 && section.getUint16(12) === 0,
    'Expected regular grid template 3.0', 'UNSUPPORTED')
  check(section.byteLength === 72, 'Invalid length for template 3.0')
  const ni = section.getUint32(30)
  const nj = section.getUint32(34)
  check(ni > 0 && nj > 0 && ni * nj <= MAX_GRID_POINTS, 'Invalid grid dimensions', 'LIMIT')
  check(ni * nj === section.getUint32(6), 'Grid point count mismatch')
  const angle = section.getUint32(38)
  const divisions = section.getUint32(42)
  check(angle === 0 || (angle !== 0xffffffff && divisions > 0 && divisions !== 0xffffffff),
    'Invalid grid angle')
  const unit = angle === 0 ? 1e-6 : angle / divisions
  const coord = (offset: number) => {
    const raw = section.getUint32(offset)
    check(raw !== 0xffffffff, 'Missing grid coordinate')
    return signed(raw, 32) * unit
  }
  const lat1 = coord(46)
  const lon1 = coord(50)
  const lat2 = coord(55)
  const lon2 = coord(59)
  check((ni === 1 || section.getUint32(63) !== 0xffffffff)
    && (nj === 1 || section.getUint32(67) !== 0xffffffff), 'Missing grid increment')
  const di = ni === 1 ? 0 : section.getUint32(63) * unit
  const dj = nj === 1 ? 0 : section.getUint32(67) * unit
  const scanningMode = section.getUint8(71)
  check(!(scanningMode & 15), 'Staggered grid', 'UNSUPPORTED')
  check(Math.abs(lat1) <= 90 && Math.abs(lat2) <= 90 && Math.abs(lon1) <= 360 && Math.abs(lon2) <= 360,
    'Invalid grid coordinates')
  const lastLat = lat1 + (scanningMode & 64 ? 1 : -1) * (nj - 1) * dj
  const lonTolerance = Math.min(0.01, unit * ni) + 1e-9
  const latTolerance = Math.min(0.01, unit * nj) + 1e-9
  check((ni === 1 || di > 0) && (nj === 1 || dj > 0)
    && (ni - 1) * di <= 360 + lonTolerance && Math.abs(lastLat) <= 90 + latTolerance,
    'Invalid grid spacing')
  const lastLon = lon1 + (scanningMode & 128 ? -1 : 1) * (ni - 1) * di
  const lonError = (a: number) => Math.abs((a - lon2 + 1080 + 180) % 360 - 180)
  // Alternating scans may terminate at the beginning of the last line.
  const reverseI = (scanningMode & 48) === 16 && nj % 2 === 0
  const reverseJ = (scanningMode & 48) === 48 && ni % 2 === 0
  check((lonError(lastLon) <= lonTolerance || (reverseI && lonError(lon1) <= lonTolerance))
    && (Math.abs(lastLat - lat2) <= latTolerance || (reverseJ && Math.abs(lat1 - lat2) <= latTolerance)),
    'Grid endpoints disagree with scanning mode or increments')
  return { ni, nj, lat1, lon1, di, dj, scanningMode }
}

function at(grid: Grid, i: number, j: number): number {
  const columnMajor = grid.scanningMode & 32
  const line = columnMajor ? i : j
  const width = columnMajor ? grid.nj : grid.ni
  let position = columnMajor ? j : i
  if ((grid.scanningMode & 16) && line % 2) position = width - 1 - position
  return grid.values[line * width + position]!
}

function mix(a: number, b: number, t: number) {
  // A missing neighbour with zero weight must not poison an exact sample.
  return t === 0 ? a : t === 1 ? b : (1 - t) * a + t * b
}

function snap(n: number) {
  return Math.abs(n - Math.round(n)) < 1e-8 ? Math.round(n) : n
}

/** Returns NaN outside the domain or if a contributing corner is missing. */
export function sampleGrid(grid: Grid, lat: number, lon: number): number {
  check(Number.isFinite(lon) && Math.abs(lat) <= 90, 'Invalid coordinate', 'INPUT')
  const { ni, nj, lat1, lon1, di, dj, scanningMode } = grid
  check(ni * nj === grid.values.length && ni > 0 && nj > 0 && (ni === 1 || di > 0)
    && (nj === 1 || dj > 0), 'Invalid grid', 'INPUT')
  const delta = ((lon - lon1) * (scanningMode & 128 ? -1 : 1) % 360 + 360) % 360
  const cyclic = ni > 1 && Math.abs(di * ni - 360) < 1e-6 * ni
  const dx = cyclic ? 360 / ni : di
  let x = ni === 1 ? (Math.min(delta, 360 - delta) < 1e-8 ? 0 : NaN) : snap(delta / dx)
  if (cyclic && x === ni) x = 0
  const y = nj === 1 ? (Math.abs(lat - lat1) < 1e-8 ? 0 : NaN)
    : snap((lat - lat1) * (scanningMode & 64 ? 1 : -1) / dj)
  if (!(x >= 0 && x <= (cyclic ? ni : ni - 1) && y >= 0 && y <= nj - 1)) return NaN
  const i = Math.floor(x)
  const j = Math.floor(y)
  const row = (index: number) => mix(at(grid, i, index), at(grid, (i + 1) % ni, index), x - i)
  return mix(row(j), row(Math.min(nj - 1, j + 1)), y - j)
}
