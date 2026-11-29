# Measurement fields and Python analysis

[Back to the README](../README.md)

## Understand the measurements

The logging interval is how often the browser **asks** Alexa for a reading. The thermostat reports on its own schedule, so a one-minute poll can return the same value and sample time as the preceding poll. The logger keeps those observations. An older sample age can be normal, especially if the room conditions are stable. If the timestamp is missing, the age is `unknown`. A negative age means the supplied sensor timestamp is ahead of the browser clock.

Each CSV row is one successful observation. Empty cells represent missing or unverified values. Request failures can leave gaps between rows.

| CSV column | Meaning |
| --- | --- |
| `timestamp` | Browser time recorded after receiving the successful HTTP response headers and before reading the response body. The CSV uses ISO 8601 UTC and the Console displays local time. |
| `temperature` | Thermostat temperature reading. |
| `temperature_scale` | `CELSIUS` or `FAHRENHEIT`. |
| `humidity` | Relative humidity from 0 to 100 percent. |
| `heater` | Interpreted primary heater state, `ON` or `OFF`. Empty represents an unknown state. |
| `temperature_sample` | Time Alexa reports for the temperature sample. |
| `humidity_sample` | Time Alexa reports for the humidity sample. |
| `heater_raw` | The original primary heater code when available. |
| `cooler` | Interpreted primary cooler state, `ON` or `OFF`. Empty means no usable state. |
| `cooler_raw` | The original primary cooler code when available. |

`OFF` and `STAGE_1` were observed switching on the tested thermostat. `STAGE_2` and `STAGE_3` are operating stages defined in the public GraphQL schema, and have yet to be observed on the tested thermostat. The logger treats each active stage as ON. Changes between active stages are counted separately from OFF-to-ON heating starts. Cooling `OFF` was confirmed on hardware. Cooling `STAGE_1`–`STAGE_3` use the public operating-stage interpretation and still need live ON and transition checks. The estimates describe reported primary HVAC activity. Combustion, relay output, power consumption, and the amount of heat delivered require independent measurements. Stage numbers describe reported operating stages. [Public operating-stage enum](https://github.com/portpowered/go-alexa/blob/422ceff00aae1a219bd4c8e172e4d86436184a11/pkg/schemas/graphql/snapshots/live-schema.graphql#L5141)

Python and the dashboard interpret existing readings using the raw value when present. This recovers ON from older rows that saved an active stage with an empty `heater` cell. Where a raw code is absent, they can use a valid recorded `ON` or `OFF` for binary analysis. That interval has no assigned stage. Python counts rows where a recorded ON/OFF disagrees with the raw interpretation. Original exports and saved rows are preserved. The current CSV appends two cooling columns after the eight existing columns. Empty cooling cells do not reveal whether the original property was absent or present with an empty value. JSON backups preserve that distinction. Python excludes unrecorded cooling from known time and reports a legacy-only cooling range as unavailable.

## How gap rules differ

| | Dashboard | `analyze.py` |
| --- | --- | --- |
| Time range | The selected display window, with continuous intervals clipped at its edges. | The first through last collection in the supplied CSV. |
| Gap limit | Each pair of samples with recording metadata must share a session and a polling interval. An elapsed time above the interval plus tolerance is a gap. | One threshold in minutes for the entire CSV. An elapsed time strictly above `--gap-minutes` is a gap. The default is 2 minutes. |
| Older data | Two samples without metadata use a 2-minute limit by default. A boundary between samples with and without metadata is a gap. | Current and older CSV files use the same configured threshold. |

For one continuous run, start with `--gap-minutes 2`, `--gap-minutes 6`, or `--gap-minutes 11` for one-, five-, or ten-minute recording respectively. Use wider thresholds such as 10 minutes or 20 minutes if you intend to bridge longer sample spacing. CSV omits the recording interval and session ID. A single threshold can bridge a short stop and restart or flag regular reads in the slower part of a mixed-interval export. It can also produce different coverage, duty cycle, estimated heating time, and cycle counts. For closer comparisons, export the same time window and analyze separate CSVs for each device, recording session, and polling interval. [Dashboard continuity rules](logger-reference.md#recording-continuity)

## Run the Python analysis

For automated charts and statistics, use Python 3.11 or later. Download the repository files (a ZIP is sufficient), extract them, and open a terminal in the extracted folder. The analysis runs locally and accepts current ten-column exports and older seven- and eight-column CSV files.

**macOS or Linux**

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python analyze.py examples/sample_data_v0.9.3.csv --gap-minutes 6
```

**Windows PowerShell**

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe analyze.py examples/sample_data_v0.9.3.csv --gap-minutes 6
```

Replace the sample path with your CSV path in quotes. Open the generated `thermostat_plot.png`. To choose an output path, add `--output "your-plot.png"`. The current ten-column sample uses synthetic five-minute polling over eight hours, with repeated sensor reports, a 20-minute gap, legacy cooling blanks, and `UNKNOWN` states. The commands above use a six-minute gap threshold. [Current sample CSV](../examples/sample_data_v0.9.3.csv) · [Eight-column sample](../examples/sample_data_v0.9.1.csv)

The temperature plot uses the latest valid reading's unit for the whole chart and leaves gaps where measurements are missing. Conversion is limited to the plot. The source CSV and the report's per-unit statistics retain the original measurements.

Create a `private/` directory and keep real CSVs, PNG plots, JSON analysis reports, sampling-phase outputs, and diagnostic logs there. Git ignores this directory and PNGs outside the reviewed image paths. For example, use `private/measurements.csv` with `--output private/temperature.png --json-output private/summary.json`, or use `private/phase_comparison` as the downsampling output directory.

The chart below comes from the seven-column compatibility sample at a 10-minute gap threshold. [Legacy sample CSV](../examples/sample_data.csv)

![Temperature, humidity, and heater-state charts using synthetic data](../examples/sample_plot.png)

The report includes observation timing, missing values, raw-code counts, temperature and humidity report intervals and freshness, and separate heating and cooling cycle statistics. Use `--json-output summary.json` for machine-readable results. Report interval statistics use forward changes between adjacent usable API report times. The report counts reversed and future timestamps, value changes sharing a report time, and timestamp advances where the value stays the same. Sample age summaries use nonnegative ages. These statistics describe timestamps returned by Alexa.

Heating and cooling statistics cover the first through last collection, with hourly buckets in UTC. Each channel has its own coverage, duty cycle, stage usage, and cycles, including when both report ON. The plot adds a cooling track when the CSV contains cooling observations. Duty Cycle divides estimated ON time by known-state time, and Coverage divides known-state time by elapsed time. The estimate uses the earlier observed state until the next nearby collection. Long gaps and intervals starting with an unknown state contribute no known time. Stage Duty Cycle uses time with a recognized raw `OFF` or active stage as its denominator. Stage Coverage shows how much of the window has that raw evidence.

Complete ON and OFF intervals require observations of both bounding transitions. A cycle spans two successive observed ON starts in a contiguous known-state run. Initial or final partial runs, unknown readings and acquisition gaps affect which intervals qualify. Observed cycles per hour is 3,600 divided by the mean completed cycle period in seconds. Transition estimates use the API collection timeline. Thermostat configuration and exact equipment transition times require other evidence.

### Optional vapor pressure, absolute humidity and dew point

```sh
python analyze.py thermostat_environment_log.csv --output plot.png --json-output summary.json --psychrometrics
```

The Magnus approximation over water uses temperature `T` in °C and relative humidity `RH` in percent. Set `γ = 17.62 T / (243.12 + T) + ln(RH/100)`. Vapor pressure is `6.112 exp(γ)` in hPa, absolute humidity is `216.7 × vapor pressure / (273.15 + T)` in g/m³, and dew point is `243.12 γ / (17.62 − γ)` in °C.

The estimate requires −40 to 50 °C, relative humidity above 0 and at most 100%, both reports between zero and 10 minutes old at collection, and at most five minutes of skew between report times. Change these analysis thresholds with `--max-sample-age-minutes` and `--max-report-skew-minutes`. The report gives the eligible fraction, and JSON contains per-collection values with nulls for ineligible rows. These are provisional analysis thresholds. Asynchronous temperature and humidity can create apparent changes even when conditions are stable.

### Compare five- and ten-minute sampling phases

Export one continuous, approximately one-minute run with the same logger version and thermostat settings. Split the CSV at cadence or settings changes before comparing. From the repository root, run the comparison with an output directory that does not yet exist.

```sh
python time_phase_downsample.py thermostat_environment_log.csv phase_comparison
```

Use `--start` and `--end` with inclusive ISO 8601 timestamps that include an offset to select the source observations. The manifest records the actual retained window. Intervals outside 45–75 seconds trigger a cadence warning. The tool also flags suspected mixed logging when spacings near one minute and spacings of 255–345 seconds both occur.

The tool writes five 5-minute phases, ten 10-minute phases and `analysis_manifest.json`. It selects the latest raw observation at or before each virtual `analysis_target_time` and marks the target missing if the observation is older than `--max-age-seconds` (90 by default). A selected row keeps its original `timestamp`. Missing targets have blank source fields. Use the manifest for these phase CSVs and use `analyze.py` on the original CSV. Phase exports preserve the cooling columns. Use `analyze.py` for cooling statistics.

The manifest reports acquisitions, missed target slots, distinct valid temperature and humidity report times, value changes and raw primary heater transitions. Retention divides each phase's report-time or value-change count by the count in the one-minute reference. A zero reference count leaves retention undefined. Value changes compare successive usable readings without crossing a missing value, a temperature-unit change or an acquisition gap over 120 seconds. Sensor timestamps ahead of their raw collection time are excluded from distinct report-time counts. Reference missed slots are estimated by rounding each raw gap to the nearest minute and counting the omitted intervals. Each cadence has a phase summary with minimum, maximum and mean over the defined values.

The heater comparison reports observed binary transitions and retention against the one-minute baseline. A phase transition matches a baseline transition when exactly one baseline transition lies between the two selected source observations in a contiguous known-state run. An ON or OFF interval is detected if both of its baseline transitions are matched. Raw transitions and active stage changes are reported separately.

Duty Cycle, the signed difference from the one-minute estimate, and Stage Duty Cycle use time eligible in both the reference and the phase. This comparison requires usable endpoints for both series, so intervals touching missing or unknown observations or crossing a source acquisition gap contribute no time. The signed difference in the manifest is a fraction, so 0.05 means an estimate five percentage points higher than the reference. With older seven-column CSVs the tool also reports raw transition and stage data as unavailable.

The original one-minute observations may have missed changes that this comparison cannot recover. Changing the actual poll interval may also affect upstream reporting in ways the comparison cannot measure.
