import { check } from './errors.js'

const radians = Math.PI / 180
const normalize = (degrees: number) => ((degrees % 360) + 360) % 360

export function uvToWind(uMs: number, vMs: number) {
  const speedMs = Math.hypot(uMs, vMs)
  const speedKt = speedMs * (3600 / 1852)
  check(Number.isFinite(speedKt), 'Invalid wind components', 'INPUT')
  return {
    speedMs, speedKt,
    fromDirectionDeg: speedMs === 0 ? 0 : normalize(Math.atan2(-uMs, -vMs) / radians),
  }
}

export interface WindTriangleInput {
  trueCourseDeg: number
  trueAirspeedKt: number
  windFromDeg: number
  windSpeedKt: number
}

/** Positive crosswind comes from the right. Positive correction turns right. */
export function solveWindTriangle(input: WindTriangleInput) {
  const { trueCourseDeg, trueAirspeedKt: tas, windFromDeg, windSpeedKt } = input
  check([trueCourseDeg, tas, windFromDeg, windSpeedKt].every(Number.isFinite)
    && tas > 0 && windSpeedKt >= 0, 'Invalid course or speed', 'INPUT')
  const course = normalize(trueCourseDeg)
  const angle = (normalize(windFromDeg) - course) * radians
  const headwindKt = windSpeedKt * Math.cos(angle)
  const crosswindKt = windSpeedKt * Math.sin(angle)
  check(Math.abs(crosswindKt) < tas, 'Cannot overcome crosswind', 'UNFLYABLE')
  const correction = Math.asin(crosswindKt / tas)
  const groundSpeedKt = tas * Math.cos(correction) - headwindKt
  check(Number.isFinite(groundSpeedKt) && groundSpeedKt > tas * 1e-14,
    'No positive progress on course', 'UNFLYABLE')
  const windCorrectionAngleDeg = correction / radians
  return {
    windCorrectionAngleDeg, trueHeadingDeg: normalize(course + windCorrectionAngleDeg),
    groundSpeedKt, headwindKt, crosswindKt,
  }
}

// ISA geopotential height in metres. The lower stratosphere is isothermal.
const lapse = 0.0065
const exponent = 9.80665 / (287.05287 * lapse)
const tropopause = 1013.25 * (216.65 / 288.15) ** exponent
const scaleHeight = 216.65 / (lapse * exponent)

export function flightLevelToPressure(flightLevel: number): number {
  const height = flightLevel * 30.48
  check(height >= -2000 && height <= 20000, 'Outside ISA layer range', 'INPUT')
  return height <= 11000
    ? 1013.25 * (1 - lapse * height / 288.15) ** exponent
    : tropopause * Math.exp((11000 - height) / scaleHeight)
}

export function pressureToFlightLevel(pressureHpa: number): number {
  const height = pressureHpa >= tropopause
    ? (1 - (pressureHpa / 1013.25) ** (1 / exponent)) * 288.15 / lapse
    : 11000 - scaleHeight * Math.log(pressureHpa / tropopause)
  check(height >= -2000 && height <= 20000, 'Outside ISA layer range', 'INPUT')
  return height / 30.48
}

export interface PressureSample { pressureHpa: number; value: number }

/** Interpolate a scalar or a single vector component. Never extrapolate. */
export function interpolateLogPressure(a: PressureSample, b: PressureSample, pressureHpa: number): number {
  const p = a.pressureHpa
  const q = b.pressureHpa
  check([p, q, pressureHpa].every(n => Number.isFinite(n) && n > 0)
    && p !== q && pressureHpa >= Math.min(p, q) && pressureHpa <= Math.max(p, q),
  'Expected two distinct levels bracketing the pressure', 'INPUT')
  if (pressureHpa === p) return a.value
  if (pressureHpa === q) return b.value
  const fraction = (Math.log(pressureHpa) - Math.log(p)) / (Math.log(q) - Math.log(p))
  check(Number.isFinite(fraction), 'Indistinguishable pressure levels', 'INPUT')
  return a.value * (1 - fraction) + b.value * fraction
}

// Buck saturation vapour pressures in Pa for temperature in °C.
const water = (t: number) => 611.21 * Math.exp((18.678 - t / 234.5) * t / (257.14 + t))
const ice = (t: number) => 611.15 * Math.exp((23.036 - t / 333.7) * t / (279.82 + t))

export type ContrailRisk = 'none' | 'possible' | 'likely'
export type HumidityReference = 'water' | 'ice' | 'gfs'
export interface ContrailOptions {
  /** Reference saturation vapour pressure used by `relativeHumidityPct`.
   * - `'water'` (default): liquid water at all temperatures.
   * - `'ice'`: ice below freezing (converted to water-relative for the mixing line).
   * - `'gfs'`: NCEP GFS mixed-phase convention (water ≥ 0 °C, ice ≤ −20 °C, linear blend between).
   */
  humidityReference?: HumidityReference
}

/** Approximate Schmidt–Appleman formation threshold for conventional kerosene.
 * Set `{ humidityReference: 'gfs' }` when passing NOAA GFS upper-air RH directly.
 */
export function estimateContrailRisk(
  pressureHpa: number,
  temperatureC: number,
  relativeHumidityPct: number,
  options: ContrailOptions = {},
) {
  const reference = options.humidityReference ?? 'water'
  const maxRh = reference === 'water' ? 100 : 200
  check(pressureHpa >= 50 && pressureHpa <= 1100 && temperatureC >= -100 && temperatureC <= 60
    && relativeHumidityPct >= 0 && relativeHumidityPct <= maxRh, 'Outside contrail model domain', 'INPUT')
  const rawHumidity = relativeHumidityPct / 100
  const eWater = water(temperatureC)
  const eIce = ice(temperatureC)
  let eRef = eWater
  if (reference === 'ice' && temperatureC < 0) {
    eRef = eIce
  } else if (reference === 'gfs' && temperatureC < 0) {
    if (temperatureC <= -20) eRef = eIce
    else {
      const weight = (temperatureC + 20) / 20
      eRef = weight * eWater + (1 - weight) * eIce
    }
  }
  const vapourPressure = rawHumidity * eRef
  const humidity = Math.min(1, vapourPressure / eWater)
  const slope = 1.25 * 1005 * pressureHpa * 100 / (0.622 * 43.2e6 * (1 - 0.3))
  const log = Math.log(slope - 0.053)
  const tangent = -46.46 + 9.43 * log + 0.72 * log ** 2
  // Solve the implicit fixed-RH equation on the cold branch by bisection.
  const dry = tangent - water(tangent) / slope
  let low = dry
  let high = tangent
  for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2
    if (mid < dry + humidity * water(mid) / slope) low = mid
    else high = mid
  }
  const thresholdC = humidity === 1 ? tangent : high
  const iceSaturated = vapourPressure >= eIce
  const risk: ContrailRisk = temperatureC > thresholdC ? 'none' : iceSaturated ? 'likely' : 'possible'
  return { thresholdC, risk }
}
