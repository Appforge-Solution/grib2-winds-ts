import { describe, expect, it } from 'vitest'
import { estimateContrailRisk, flightLevelToPressure, Grib2Error, interpolateLogPressure,
  pressureToFlightLevel, solveWindTriangle, uvToWind } from '../src/index.js'

describe('meteorological wind', () => {
  it.each([
    [0, -1, 0], [-1, -1, 45], [-1, 0, 90], [-1, 1, 135],
    [0, 1, 180], [1, 1, 225], [1, 0, 270], [1, -1, 315],
  ])('converts u=%i v=%i to %i degrees from', (u, v, angle) => {
    const wind = uvToWind(u, v)
    expect(wind.fromDirectionDeg).toBeCloseTo(angle)
    expect(wind.speedKt).toBeCloseTo(Math.sqrt(u * u + v * v) * 1.94384449)
  })
  it('uses zero for calm', () => {
    expect(uvToWind(0, 0)).toEqual({ speedMs: 0, speedKt: 0, fromDirectionDeg: 0 })
    expect(() => uvToWind(NaN, 0)).toThrow(Grib2Error)
  })
})

describe('ISA and pressure interpolation', () => {
  it('matches sea level, FL240, tropopause and lower stratosphere', () => {
    expect(flightLevelToPressure(0)).toBeCloseTo(1013.25)
    expect(flightLevelToPressure(240)).toBeCloseTo(392.71)
    expect(flightLevelToPressure(11000 / 30.48)).toBeCloseTo(226.32)
    expect(flightLevelToPressure(450)).toBeCloseTo(147.48, 0)
    for (const p of [1000, 850, 500, 300, 180, 100]) {
      expect(flightLevelToPressure(pressureToFlightLevel(p))).toBeCloseTo(p, 9)
    }
  })
  it('uses the geometric midpoint and refuses extrapolation', () => {
    const a = { pressureHpa: 500, value: -10 }
    const b = { pressureHpa: 300, value: 10 }
    expect(interpolateLogPressure(a, b, Math.sqrt(500 * 300))).toBeCloseTo(0)
    expect(interpolateLogPressure(b, a, flightLevelToPressure(240))).toBeCloseTo(-0.54, 2)
    expect(interpolateLogPressure(a, b, 300)).toBe(10)
    expect(() => interpolateLogPressure(a, b, 700)).toThrow(Grib2Error)
    expect(() => interpolateLogPressure(a, a, 500)).toThrow(Grib2Error)
  })
})

describe('wind triangle', () => {
  const solve = (windFromDeg: number, windSpeedKt: number, trueCourseDeg = 0) =>
    solveWindTriangle({ trueCourseDeg, trueAirspeedKt: 100, windFromDeg, windSpeedKt })
  it('handles direct headwinds, tailwinds and a strong following wind', () => {
    expect(solve(0, 30).groundSpeedKt).toBe(70)
    expect(solve(180, 130).groundSpeedKt).toBe(230)
    expect(solve(90, 0, 360).trueHeadingDeg).toBe(0)
  })
  it('resolves crosswind on both sides and wraps the heading', () => {
    expect(solve(90, 50).windCorrectionAngleDeg).toBeCloseTo(30)
    expect(solve(90, 50).crosswindKt).toBeCloseTo(50)
    expect(solve(270, 50).trueHeadingDeg).toBeCloseTo(330)
    expect(solve(270, 50).groundSpeedKt).toBeCloseTo(Math.sqrt(7500))
  })
  it('rejects impossible courses, including equal-speed oblique headwind', () => {
    for (const dir of [0, 45, 90]) expect(() => solve(dir, 100)).toThrow(Grib2Error)
    expect(() => solve(0, 110)).toThrow(Grib2Error)
    expect(() => solve(0, -1)).toThrow(Grib2Error)
  })
})

describe('Schmidt–Appleman', () => {
  it('matches saturated and dry threshold limits at 250 hPa', () => {
    expect(estimateContrailRisk(250, -50, 100).thresholdC).toBeCloseTo(-41.76, 2)
    expect(estimateContrailRisk(250, -50, 0).thresholdC).toBeCloseTo(-51.22, 2)
  })
  it('distinguishes formation from potential persistence', () => {
    expect(estimateContrailRisk(250, -35, 90).risk).toBe('none')
    expect(estimateContrailRisk(250, -55, 30).risk).toBe('possible')
    expect(estimateContrailRisk(250, -55, 80).risk).toBe('likely')
    expect(estimateContrailRisk(250, -55, 50).thresholdC).toBeCloseTo(-49.09, 2)
    expect(() => estimateContrailRisk(250, -55, 101)).toThrow(Grib2Error)
  })
  it('converts GFS mixed-phase and ice-relative humidity accurately at cruise temperatures', () => {
    // At -55 C, GFS RH is ice-relative (~0.58x water-relative). 80% RH over ice is NOT ice-saturated!
    const gfsSubIce = estimateContrailRisk(250, -55, 80, { humidityReference: 'gfs' })
    expect(gfsSubIce.risk).toBe('possible')
    expect(gfsSubIce.thresholdC).toBeLessThan(estimateContrailRisk(250, -55, 80, { humidityReference: 'water' }).thresholdC)
    const gfsSuperIce = estimateContrailRisk(250, -55, 105, { humidityReference: 'gfs' })
    expect(gfsSuperIce.risk).toBe('likely')
    expect(estimateContrailRisk(250, -55, 80, { humidityReference: 'ice' }).thresholdC).toBeCloseTo(gfsSubIce.thresholdC, 6)
  })
})
