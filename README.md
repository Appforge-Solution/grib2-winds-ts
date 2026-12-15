# @appforge-solution/grib2-winds-ts

[![CI](https://github.com/Appforge-Solution/grib2-winds-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/Appforge-Solution/grib2-winds-ts/actions/workflows/ci.yml)
[![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)
[![Node 22+ | Bun | Workers](https://img.shields.io/badge/runtime-Node%2022%2B%20%7C%20Bun%20%7C%20Workers-287a50)](package.json)
[![Zero runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Decode regular latitude/longitude GRIB2 fields, request selected NOAA GFS byte ranges and sample the wind at a point. The ESM library uses typed arrays and Web APIs with zero runtime dependencies. It targets Node 22+, Bun, browsers and Cloudflare Workers. Only the CLI reads files through Node.

> **Not for operational flight use.** This software has no operational flight certification. Decoded winds, temperatures and contrail estimates are model data for planning, analysis and simulation only. Use official aviation weather briefings and approved flight-planning systems for operational decisions.

## Quickstart

```sh
npm install @appforge-solution/grib2-winds-ts
```

```ts
import { readFile } from 'node:fs/promises'
import { iterateGrib2, sampleGrid } from '@appforge-solution/grib2-winds-ts'

const bytes = await readFile('aloft.grib2')
for (const field of iterateGrib2(bytes)) {
  const value = sampleGrid(field.grid, 47.4369, 19.2556)
  console.log(field.parameter, field.level.pressureHpa, value)
}
```

In a browser or Worker, pass an `ArrayBuffer` or `Uint8Array` directly. Use `decodeGrib2(bytes)` for exactly one field, `decodeGrib2Messages(bytes)` for an array or `iterateGrib2(bytes)` to release grids as you go. One physical message can contain multiple fields. The iterator validates each field when consumed.

## Fetch a GFS wind pair and solve the wind triangle

Supply the URL of a GFS pressure-level GRIB2 object with a matching `.idx` inventory. Keep both requests on the same forecast cycle, lead time and object version.

```ts
import {
  parseGfsIdx, selectWindsAloftRanges, fetchGrib2Ranges,
  iterateGrib2, sampleGrid, uvToWind, solveWindTriangle,
} from '@appforge-solution/grib2-winds-ts'

export async function windAt500(url: string) {
  const signal = AbortSignal.timeout(30_000)
  const inventory = await fetch(url + '.idx', { signal })
  if (!inventory.ok) throw new Error('Inventory unavailable')
  const rows = parseGfsIdx(await inventory.text())
  const ranges = selectWindsAloftRanges(rows, {
    variables: ['UGRD', 'VGRD'], levels: [500],
  })
  const chunks = await fetchGrib2Ranges(url, ranges, { signal })
  const pair = new Map<string, number>()
  let time: string | undefined
  for (const chunk of chunks) {
    for (const field of iterateGrib2(chunk)) {
      if (field.level.pressureHpa !== 500 || field.secondLevel) continue
      if (field.parameter !== 'UGRD' && field.parameter !== 'VGRD') continue
      const key = [field.center, field.referenceTime, field.forecastTime, field.forecastUnit].join('/')
      if ((time && key !== time) || pair.has(field.parameter)) throw new Error('Ambiguous forecast')
      time = key
      pair.set(field.parameter, sampleGrid(field.grid, 47.4369, 19.2556))
    }
  }
  const u = pair.get('UGRD')
  const v = pair.get('VGRD')
  if (u === undefined || v === undefined || !Number.isFinite(u) || !Number.isFinite(v)) {
    throw new Error('Missing wind component')
  }
  const wind = uvToWind(u, v)
  return solveWindTriangle({
    trueCourseDeg: 270, trueAirspeedKt: 120,
    windFromDeg: wind.fromDirectionDeg, windSpeedKt: wind.speedKt,
  })
}
```

- `parseGfsIdx(text, fileSize?)` uses the next distinct offset to compute inclusive ends. Submessages such as `2.1` and `2.2` share a range. Without the file size the final end is `null`, meaning `bytes=start-`.
- The default selection includes UGRD, VGRD, TMP, RH and HGT at 925, 850, 700, 500, 300, 250 and 200 hPa. Numeric levels mean mb. String labels such as `"500 mb"` also work.
- Adjacent ranges merge automatically. A positive `maxGapBytes` also downloads intervening messages, which may use unsupported templates. Keep the default zero to avoid gaps. A range covers entire fields across the grid. Transfer size varies with packing and resolution.
- `fetchGrib2Ranges(url, ranges, { fetch, signal, maxBytes })` returns one byte array per range in order. It requires HTTP 206, matching `Content-Range` and an exact body size. Browsers need CORS permission to read that header. The cumulative default is 64 MiB with a configurable ceiling of 512 MiB. Custom adapters accept `(url, init)` and return a promise of a Web `Response`.

## Supported GRIB2 templates

| Section | Support | Details |
| --- | --- | --- |
| 0–2, 8 | Edition 2 | 64-bit framing, UTC reference time, center, optional local use skipped, end marker |
| 3.0 | Regular latitude/longitude | Either axis direction, adjacent rows or columns, alternating scans, longitude wrapping |
| 4.0 | Analysis or forecast | Category, parameter, lead time and unit, both surfaces, isobaric pressure and height above ground |
| 5.0 | Simple packing | IEEE reference, signed binary and decimal scales, zero-bit constants |
| 5.2 | Complex packing | General or row splitting, variable group widths and lengths, constant groups and both missing codes |
| 5.3 | Complex with spatial differencing | First and second orders, signed descriptors, reconstruction across valid points |
| 6, 7 | Bitmap and data | Embedded, previous within the same message or absent. Missing cells yield `NaN` |

The decoder expects contiguous GRIB2 messages and rejects unsupported products. It excludes reduced or staggered grids, center-defined bitmaps, JPEG 2000, PNG, CCSDS and time-interval products. Group values and references support up to 32 bits and spatial descriptors up to 6 bytes. Integer reconstruction must remain within JavaScript's safe integer range.

One field may contain up to 4 million cells. The array decoder allows 16 million cells in total. The iterator allows 128 million cells in total and up to 16,384 fields. A grid uses eight bytes per cell. Budget separately for the input bytes. Use smaller ranges on constrained runtimes. `Grib2Error.code` distinguishes `FORMAT`, `UNSUPPORTED`, `LIMIT`, `INPUT`, `HTTP` and `UNFLYABLE`.

## Coordinates, pressure and wind

`grid.values` is a `Float64Array` in original scan order. `sampleGrid(grid, lat, lon)` takes degrees, wraps longitudes on global grids and respects regional boundaries. It returns `NaN` outside coverage or when a positive-weight corner is missing. Samples keep source units. Typical GFS TMP is kelvin, wind components are m/s and pressure surfaces use Pa. `level.pressureHpa` converts Pa to hPa. `forecastTime` retains the encoded `forecastUnit` (1 means hours).

```ts
import {
  flightLevelToPressure, interpolateLogPressure, estimateContrailRisk,
} from '@appforge-solution/grib2-winds-ts'

const pressureHpa = flightLevelToPressure(240) // about 392.71 hPa
const temperatureK = interpolateLogPressure(
  { pressureHpa: 500, value: 254.8 },
  { pressureHpa: 300, value: 231.6 },
  pressureHpa,
)
const contrail = estimateContrailRisk(250, -55, 80)
```

Interpolate U and V separately before calling `uvToWind`. The pressure functions use ISA geopotential heights from −2 to 20 km. `pressureToFlightLevel` returns fractional hundreds of feet. Out-of-bracket interpolation throws. Calm winds use 0° by convention. Wind direction is **from** true north clockwise. Positive crosswind comes from the right and positive correction turns right. Headwind is positive. An overwhelming crosswind or no forward progress raises `UNFLYABLE`. A strong tailwind can still yield a solution.

`estimateContrailRisk(pressureHpa, temperatureC, relativeHumidityPct, { humidityReference })` returns `{ thresholdC, risk }`. By default (`humidityReference: 'water'`) humidity is measured relative to liquid water; pass `{ humidityReference: 'gfs' }` when feeding NOAA GFS upper-air `RH` directly (NCEP computes GFS RH against mixed-phase saturation pressure: liquid water ≥ 0 °C, ice ≤ −20 °C, linear blend in between), or `{ humidityReference: 'ice' }` for ice-relative humidity. The estimate uses the [Schmidt–Appleman mixing-line approximation](https://gmd.copernicus.org/articles/5/543/2012/), Buck saturation pressures and [kerosene assumptions](https://acp.copernicus.org/articles/26/10695/2026/) of 30% propulsion efficiency, 43.2 MJ/kg and 1.25 kg of water per kg of fuel. Below or at the calculated threshold, `possible` indicates formation conditions and `likely` additionally requires ice saturation. Warmer conditions return `none`. The labels are qualitative heuristics. This software has no operational flight certification.

See NOAA's [GRIB2 tables](https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/), [complex group descriptors](https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/grib2_temp7-2.shtml), [spatial differencing](https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/grib2_temp5-3.shtml) and [bitmap indicators](https://www.nco.ncep.noaa.gov/pmb/docs/grib2/grib2_doc/grib2_table6-0.shtml).

## CLI

```sh
npx @appforge-solution/grib2-winds-ts inspect aloft.grib2
npx @appforge-solution/grib2-winds-ts sample aloft.grib2 --lat 47.4369 --lon 19.2556
npx @appforge-solution/grib2-winds-ts idx forecast.idx --vars UGRD,VGRD,TMP --levels "700 mb,500 mb"
npx @appforge-solution/grib2-winds-ts triangle --course 270 --tas 120 --wind-dir 310 --wind-kt 25
```

Run these commands after local installation. Inspection and sampling automatically pass `{ unsupported: 'skip' }` so real full GFS files containing unsupported templates (such as template 4.8 precipitation accumulations) decode cleanly. Inspection prints tab-separated rows. Sampling prints JSON lines and adds a wind record for matching U/V fields. Missing samples appear as JSON `null`. The inventory command prints one HTTP range per line. The triangle command prints JSON. Failures exit with status 1.

## Companion packages

Other open-source aviation packages from AppForge:

- [osm-runway-kit](https://github.com/Appforge-Solution/osm-runway-kit): runway centerlines, pavement outlines and displaced thresholds from OpenStreetMap, gap-filled from OurAirports or openAIP.
- [notam-kit](https://github.com/Appforge-Solution/notam-kit): zero-dependency NOTAM parser for ICAO and US Domestic formats, Q-codes, `D)` schedules, replacement chains, AIXM 5.1 and GeoJSON.
- [aviation-weather-kit](https://github.com/Appforge-Solution/aviation-weather-kit): offline METAR/TAF decoding, runway wind components, density altitude and civil twilight, with provider failover.
- [czib-route-guard](https://github.com/Appforge-Solution/czib-route-guard): screens a route against EASA Conflict Zone Information Bulletins and custom advisories.

Need this built into a production system? See AppForge's [aviation software development](https://appforge.hu/en/aviation-software-development/).

## Development and agent integration

Use `npm ci`, `npm run typecheck`, `npm run build` and `npm test`. Tests build the CLI, generate synthetic binary fixtures and mock HTTP responses. The suite needs no live forecast service. See [SECURITY.md](SECURITY.md) for reporting and resource guidance.

Read [llms.txt](llms.txt) or install the [agent skill](skills/grib2-winds-ts/SKILL.md).

```sh
npx skills add Appforge-Solution/grib2-winds-ts
```

[MIT License](LICENSE)

Maintained by [AppForge Solution Kft.](https://appforge.hu) — custom enterprise ERP, aviation software, and production AI engineering in Budapest & the EU.
