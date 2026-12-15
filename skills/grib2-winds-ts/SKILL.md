---
name: grib2-winds-ts
description: Decode GRIB2 regular latitude/longitude fields, select NOAA GFS byte ranges, sample wind and temperature at coordinates or flight levels, and calculate wind triangles in TypeScript.
license: MIT
---

# Read winds aloft

Use `@appforge-solution/grib2-winds-ts` for GRIB2 templates 3.0, 4.0 and 5.0, 5.2 or 5.3. See the [package guide](https://github.com/Appforge-Solution/grib2-winds-ts/blob/main/README.md) for executable examples.

1. Establish the forecast run, lead time, pressure level or flight level, latitude and longitude. Keep the forecast and inventory on the same object version.
2. For a local file, run `grib2-winds-ts inspect file.grib2`. For a remote forecast, use `parseGfsIdx` and `selectWindsAloftRanges` with the requested levels and variables. Keep zero gap when intervening products might be unsupported.
3. Call `fetchGrib2Ranges` with an HTTPS URL, a timeout signal and a byte budget. Decode each returned chunk with `iterateGrib2(chunk, { unsupported: 'skip' })` when scanning files that may include unsupported templates (e.g. template 4.8). Shared offsets can contain multiple fields. Check center, time, parameter and surfaces before pairing them.
4. Sample `sampleGrid(field.grid, lat, lon)`. Report missing data explicitly. For flight levels, use `flightLevelToPressure` and bracket the resulting hPa value with two pressure surfaces. Interpolate each wind component or temperature using `interpolateLogPressure`.
5. Convert m/s components with `uvToWind`. Supply true bearings and knots to `solveWindTriangle`. Report heading, correction, ground speed and signed wind components. Explain `UNFLYABLE` when the course cannot be maintained.
6. For contrail screening convert kelvin to Celsius and pass `{ humidityReference: 'gfs' }` when feeding NOAA GFS upper-air `RH` (which is ice-relative at <= -20 °C) or `'water'` for liquid-water RH. Label `estimateContrailRisk` as an estimate and include the input assumptions.

Preserve original units when reporting raw samples. Keep signed URLs and credentials out of output. Never present these calculations as certified flight guidance.
