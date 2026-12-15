export type Grib2ErrorCode = 'FORMAT' | 'UNSUPPORTED' | 'LIMIT' | 'INPUT' | 'HTTP' | 'UNFLYABLE'

export class Grib2Error extends Error {
  override readonly name = 'Grib2Error'
  constructor(readonly code: Grib2ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export function check(condition: unknown, message: string, code: Grib2ErrorCode = 'FORMAT'): asserts condition {
  if (!condition) throw new Grib2Error(code, message)
}

export function signed(raw: number, bits: number): number {
  const sign = 2 ** (bits - 1)
  return raw >= sign ? sign - raw : raw
}
