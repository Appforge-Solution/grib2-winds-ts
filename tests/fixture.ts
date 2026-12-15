// Independent encoder. Inputs are integer samples before binary/decimal scaling.
// null omits a cell via the bitmap. Strings encode in-band missing values.
type Cell = number | null | 'primary' | 'secondary'
type Packed = Exclude<Cell, null>
export interface Fixture {
  data: Cell[]
  template?: 0 | 2 | 3
  order?: 1 | 2
  ref?: number
  binary?: number
  decimal?: number
  ni?: number
  lat?: number
  lon?: number
  di?: number
  dj?: number
  scan?: number
  variable?: 'U' | 'V' | 'T'
  height?: number
  reuse?: boolean
  rows?: boolean
  local?: boolean
  bits?: number
  descriptorBytes?: number
}

export function join(...parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const p of parts) {
    result.set(p, offset)
    offset += p.length
  }
  return result
}

export function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function section(number: number, size: number) {
  const data = new Uint8Array(size)
  view(data).setUint32(0, size)
  data[4] = number
  return data
}

function sm(n: number, width: number) {
  return n < 0 ? 2 ** (width - 1) - n : n
}

class Writer {
  private stream = ''
  write(value: number, width: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** width) throw Error('Fixture overflow')
    if (width) this.stream += value.toString(2).padStart(width, '0')
  }
  pad() {
    this.stream = this.stream.padEnd(Math.ceil(this.stream.length / 8) * 8, '0')
  }
  bytes() {
    this.pad()
    return Uint8Array.from(this.stream.match(/.{8}/g) ?? [], byte => parseInt(byte, 2))
  }
}

function widthOf(maximum: number) {
  return maximum === 0 ? 0 : maximum.toString(2).length
}

function geometry(f: Fixture) {
  const ni = f.ni ?? f.data.length
  const nj = f.data.length / ni
  const { lat = 48, lon = 19, di = 1, dj = 1, scan = 0 } = f
  const grid = section(3, 72)
  const g = view(grid)
  g.setUint32(6, f.data.length)
  grid[14] = 6
  grid.fill(255, 15, 30)
  g.setUint32(30, ni)
  g.setUint32(34, nj)
  g.setUint32(42, 0xffffffff)
  const coord = (offset: number, n: number) => g.setUint32(offset, sm(Math.round(n * 1e6), 32))
  coord(46, lat)
  coord(50, lon)
  grid[54] = 48
  const reverse = !!(scan & 16)
  const i = reverse && !(scan & 32) && ni > 1 && nj % 2 === 0 ? 0 : ni - 1
  const j = reverse && (scan & 32) && ni % 2 === 0 ? 0 : nj - 1
  coord(55, lat + j * dj * (scan & 64 ? 1 : -1))
  coord(59, (lon + i * di * (scan & 128 ? -1 : 1)) % 360)
  coord(63, di)
  coord(67, dj)
  grid[71] = scan
  return grid
}

function pack(f: Fixture, rep: Uint8Array) {
  const writer = new Writer()
  const r = view(rep)
  const values = f.data.filter((n): n is Packed => n !== null)
  const numeric = values.filter((x): x is number => typeof x === 'number')
  r.setUint32(5, values.length)
  r.setUint16(9, f.template ?? 0)
  r.setFloat32(11, f.ref ?? 0)
  r.setUint16(15, sm(f.binary ?? 0, 16))
  r.setUint16(17, sm(f.decimal ?? 0, 16))
  if (!f.template) {
    const width = f.bits ?? widthOf(Math.max(0, ...numeric))
    rep[19] = width
    for (const n of numeric) writer.write(n, width)
    return writer.bytes()
  }
  const missing = values.includes('secondary') ? 2 : values.includes('primary') ? 1 : 0
  rep[21] = f.rows ? 0 : 1
  rep[22] = missing
  rep.fill(255, 23, 31)
  if (f.template === 3) {
    const order = f.order ?? 1
    const bytes = f.descriptorBytes ?? 3
    rep[47] = order
    rep[48] = bytes
    const diffs = numeric.slice(order).map((value, i) => order === 1
      ? value - numeric[i]! : value - 2 * numeric[i + 1]! + numeric[i]!)
    const min = diffs.length ? Math.min(...diffs) : 0
    for (const n of [...numeric.slice(0, order), min]) writer.write(sm(n, bytes * 8), bytes * 8)
    let k = 0
    for (const [i, n] of values.entries()) {
      if (typeof n === 'number') values[i] = k++ < order ? 0 : diffs[k - order - 1]! - min
    }
  }
  const groups: Packed[][] = []
  if (f.rows) {
    const ni = f.ni ?? f.data.length
    let at = 0
    for (let i = 0; i < f.data.length; i += ni) {
      const length = f.data.slice(i, i + ni).filter(n => n !== null).length
      groups.push(values.slice(at, at + length))
      at += length
    }
  } else {
    for (let i = 0; i < values.length;) {
      const size = i === 0 ? 3 : 4
      groups.push(values.slice(i, i + size))
      i += size
    }
  }
  const descriptors = groups.map(group => {
    const valid = group.filter((v): v is number => typeof v === 'number')
    const ref = valid.length ? Math.min(...valid) : 0
    const constant = group.every(n => n === group[0])
    const width = constant ? 0 : widthOf(Math.max(ref, ...valid) - ref + missing)
    return { ref, width, group }
  })
  const refWidth = widthOf(Math.max(0, ...descriptors.map(d => d.ref)) + missing)
  const groupWidth = widthOf(Math.max(0, ...descriptors.map(d => d.width)))
  rep[19] = refWidth
  r.setUint32(31, groups.length)
  rep[36] = groupWidth
  r.setUint32(37, f.rows ? 0 : 1)
  rep[41] = 1
  r.setUint32(42, f.rows ? 0 : groups.at(-1)?.length ?? 0)
  rep[46] = f.rows ? 0 : 2
  const code = (n: Packed | undefined, width: number, value: number) =>
    n === 'primary' ? 2 ** width - 1 : n === 'secondary' ? 2 ** width - 2 : value
  for (const { ref, width, group } of descriptors) {
    writer.write(width ? ref : code(group[0], refWidth, ref), refWidth)
  }
  writer.pad()
  for (const { width } of descriptors) writer.write(width, groupWidth)
  writer.pad()
  if (!f.rows) for (const group of groups) writer.write(group.length - 1, 2)
  writer.pad()
  for (const { ref, width, group } of descriptors) {
    if (width) for (const n of group) writer.write(code(n, width, Number(n) - ref), width)
  }
  return writer.bytes()
}

function field(f: Fixture) {
  const product = section(4, 34)
  product[9] = f.variable === 'T' ? 0 : 2
  product[10] = f.variable === 'T' ? 0 : f.variable === 'V' ? 3 : 2
  product[11] = 2
  product[17] = 1
  view(product).setUint32(18, 6)
  product[22] = f.height === undefined ? 100 : 103
  view(product).setUint32(24, f.height ?? 50000)
  product.fill(255, 28)
  const rep = section(5, f.template === 3 ? 49 : f.template === 2 ? 47 : 21)
  const packed = pack(f, rep)
  const embedded = !f.reuse && f.data.includes(null)
  const map = section(6, 6 + (embedded ? Math.ceil(f.data.length / 8) : 0))
  map[5] = embedded ? 0 : f.reuse ? 254 : 255
  if (embedded) {
    const bits = new Writer()
    for (const n of f.data) bits.write(Number(n !== null), 1)
    map.set(bits.bytes(), 6)
  }
  const data = section(7, 5 + packed.length)
  data.set(packed, 5)
  return join(product, rep, map, data)
}

export function encode(first: Fixture, ...others: Fixture[]) {
  const header = new Uint8Array(16)
  header.set([71, 82, 73, 66, 0, 0, 0, 2])
  const id = section(1, 21)
  view(id).setUint16(5, 7)
  id.set([2, 0, 1, 7, 234, 1, 2, 12, 0, 0, 0, 1], 9)
  const result = join(header, id, first.local ? section(2, 9) : new Uint8Array(),
    geometry(first), field(first), ...others.map(field), new Uint8Array(4).fill(55))
  view(result).setBigUint64(8, BigInt(result.length))
  return result
}
