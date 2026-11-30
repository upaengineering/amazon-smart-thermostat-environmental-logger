# Development and verification

[Back to the README](../README.md)

Keep the Quick Start source link relative in the release candidate. Before approving the public release, verify that the release tag points to the reviewed commit and that the tagged README links to that tag's `logger.js`. Include a source link pinned to the reviewed commit in the release notes.

## Tests and benchmarks

From the repository folder, use Node.js for the logger tests and Python with [requirements.txt](../requirements.txt) installed for the analysis tests. The tests use synthetic data and do not require an Amazon account.

```sh
node --test tests/*.test.js
python -m unittest discover -s tests -v
```

Install the Playwright Node package for browser tests and point it to an installed Chromium binary with `CHROMIUM_EXECUTABLE`. Omit the variable to use Playwright's Chromium, installed with `npx playwright install chromium`. The tests intercept HTTP and serve synthetic responses.

```sh
npm install --no-save --no-package-lock playwright@1.62.1
node --test tests/*.browser.test.cjs
```

Run `node tests/storage.benchmark.cjs 1 30` to benchmark one and 30 days of synthetic one-minute records in temporary Chromium profiles. With no arguments, it also runs 365 days. The benchmark reports the medians of seven committed appends and six-hour reads, dashboard paint for six hours and All, CSV Blob creation, and storage estimates. Zoom and Pan measurements include Playwright mouse events and the subsequent dashboard update.

The one-shot thermostat diagnostic and the static GraphQL validator have separate instructions. [Browser diagnostic](../tools/thermostat-diagnostic.md), [offline query validation](../tools/graphql/README.md)

Screenshot contributors can use the [image filenames and capture checklist](images/README.md).

## Verification history

| Status | Coverage |
| --- | --- |
| Confirmed on a real thermostat with v0.4.0 | Discovery, overnight one-minute logging, and observed transitions between `OFF` and `STAGE_1`. |
| Confirmed on Alexa Web with v0.6.0 | Dashboard opening and display of saved readings and heating statistics. |
| Confirmed on Alexa Web with v0.7.0 | Basic operation of the updated dashboard. |
| Checked offline for v0.8.0 | Interrupted IndexedDB writes, backups and restore, deletion, cross-tab dashboard updates, dashboard interaction, mocked polling, and Python analysis. Seven read-only documents passed static validation against the fixed public snapshot. |
| Checked offline for v0.8.1 | Dashboard maximization, restoration, drag-to-restore, and preference persistence in Chromium. |
| Confirmed on Alexa Web with v0.8.1 | Window maximization, restoration, and dragging. |
| Checked offline for v0.8.2 | Dashboard tabs, local timestamps and daylight saving, coverage visibility, data operations and feedback, fresh IndexedDB startup, and continued recording in an existing database. |
| Checked offline for v0.8.3 | GUI start, stop and interval selection, passive discovery, the launcher, lock status across tabs, recording errors, and history after reload. |
| Checked offline for v0.8.4 | Cadence and session boundaries, same-page restart, status in each panel view, empty restore, and backup compatibility in Chromium. |
| Checked offline for v0.8.5 | Acquisition failure and recovery states, chart continuity at the left edge, and synthetic one-day and 30-day storage benchmarks in Chromium. |
| Confirmed on Alexa Web with v0.8.5 | Startup with saved data, starting through the GUI, Monitor, and Data Management. |
| Checked offline for v0.9.0 | Indexed long-range presets, pointer zoom and pan, view history, clipped heating statistics, and fixed historical windows while recording in Chromium. |
| Checked offline for v0.9.1 | Stable drag time axes while recording, incomplete previews, nonoverlapping time labels, responsive statistics, and compact, grouped help in Chromium. |
| Confirmed on Alexa Web with v0.9.1 | Basic operation on a real thermostat. |
| Discovery API verified on Alexa Web | The filtered request returned one enabled thermostat. The unpaginated result was complete and the returned ID retrieved a measurement without opening the controls. |
| Checked offline for v0.9.2 | Automatic selection, device chooser, fallback, cancellation, timeout, authorization and rate limits with synthetic responses. The eight read-only documents pass static validation. |
| Verified on Alexa Web | Cooling, heating, and fan reported `OFF` together. The configuration reported one heating stage, two cooling stages, one fan stage, and `HEAT`, `COOL`, `AUTO`, and `OFF` modes. |
| Checked offline for v0.9.3 | Cooling-only responses, independent heat and cool timelines and statistics, legacy and version 3 backup compatibility, and Python analysis with ten-column exports. |
| Confirmed on Alexa Web with v0.9.3 | Basic operation and the cooling `OFF` display on a real thermostat. |
| Checked offline for v0.9.4 | Grouped Backup / Restore actions, responsive Data Management, larger chart labels, and scrollable help in Chromium, including a 230 × 138 viewport. The README screenshots use synthetic observations. |
| Checked offline for v0.9.5 | Y-axis bounds and label spacing across chart heights from 218 to 500 px. Data Management controls respond to file selection, recording in either tab, and pending operations. CSV and JSON exports work during recording. |
| Confirmed on Alexa Web with v0.9.5 | Basic operation on a real thermostat. |
| Checked offline for v1.0.0 | The clean snapshot passed 39 Node.js tests, 62 Playwright tests in Chromium, 19 Python tests, and static validation of all nine read-only GraphQL documents. Browser tests used synthetic readings and intercepted Alexa requests. |
| v1.0.0 review fixes checked offline | Passed 45 Node.js tests, 68 Playwright tests in Chromium, 21 Python tests, and static validation of all nine read-only GraphQL documents. Added checks cover GraphQL authorization, retry timing and partial failures, spreadsheet formula protection and backup round trips, and temperature units and gaps in Python plots. Alexa requests were simulated. |
| v1.0.0 GraphQL follow-up checked offline | Passed 51 Node.js tests, 72 Playwright tests in Chromium, 21 Python tests, and static validation of all nine read-only GraphQL documents. Added cases cover HTTP 400 and 422 error bodies, mixed errors, and rate-limit deadlines across discovery, polling, and manual restarts. The former HTTP 400 retry case now verifies terminal query rejection. HTTP 409 verifies feedback and recovery for a retryable HTTP response. All responses were simulated. |
| v1.0.0 discovery error formats checked offline | Passed 77 Node.js tests, 72 Playwright tests in Chromium, 21 Python tests, and static validation of all nine read-only GraphQL documents. Synthetic cases cover both error formats at HTTP 200, 400, and 422, fallback and shared rate-limit deadlines, and rejection of unbatched success responses. |
| v1.0.0 public release preparation checked offline | Passed 78 Node.js tests, 73 Playwright tests in Chromium, 21 Python tests, and static validation of all nine read-only GraphQL documents. Added checks cover the 60-second minimum for new recordings and restoration, gap detection, statistics, and JSON round trips for older sub-minute recording sessions. Browser tests used synthetic responses. |
| v1.0.0 confirmed on one Amazon Smart Thermostat | About 18 hours and 38 minutes of recording, 1,097 saved observations, 99.46% gap-aware coverage, and successful CSV and version 3 JSON exports. [Final live verification](#v100-final-live-verification) |
| v1.1.0 exit confirmation checked on Alexa Web | The maintainer reported successful live verification of the page-exit warning on the development revision. An independent review also exercised 18 synthetic lifecycle cases, including registration, cleanup, retries and start failures. [Reviewed development revision](https://github.com/upaengineering/amazon-smart-thermostat-environmental-logger/tree/0cd6cb55953777f73cc0f47c52e78d53638d5481) |
| v1.1.0 release checks passed offline | Passed 81 Node.js tests, 74 Playwright tests in Chromium, 21 Python tests, and static validation of all nine read-only GraphQL documents. The browser tests used synthetic Alexa responses and exercised Chromium's native dialog, continued recording after dismissing it, and retention of saved measurements after reloading. [Tested release revision](https://github.com/upaengineering/amazon-smart-thermostat-environmental-logger/tree/3b1c43e1d26c4308389446fa3d1551ccc8475447) |

### v1.0.0 final live verification

The hardware test used one Amazon Smart Thermostat with one-minute polling configured for a single session of approximately 18 hours and 38 minutes. The installed revision was identified from the installation and the session start time. The backup contains recording-session metadata and has no source commit field. [Tested source revision](https://github.com/upaengineering/amazon-smart-thermostat-environmental-logger/tree/3c587a126b24f52d9b7fd0f77ddc471b9bbc2d98)

- The session saved 1,097 observations. The median collection interval was 61.00 seconds and the mean was 61.19 seconds. Two intervals exceeded 120 seconds, with a maximum of 181.98 seconds.
- Gap-aware coverage was 99.46%. The logger's continuity rule excludes the entire duration of intervals exceeding 120 seconds from covered time. The saved observation count was 98.12% of the count expected at an ideal 60-second cadence. This count ratio is a separate metric affected by the observed cadence of about 61 seconds.
- Collection timestamps were strictly increasing, with no duplicates. Every observation in the final session contained temperature, humidity, heating and cooling states, and both sensor report timestamps.
- Heating transitioned between `OFF` and `STAGE_1`. The existing gap-aware continuity rule counted 48 completed heating cycles. Cooling reported `OFF` throughout.
- CSV export and version 3 JSON backup both completed. Independent analysis matched all 2,664 exported observations, including legacy observations, across all ten CSV columns.

Hardware verification is limited to this device and session. Cooling ON stages and transitions, heating `STAGE_2` and `STAGE_3`, live restoration of this specific export, multi-week recording, and broader device or platform compatibility remain unverified. Extended diagnostic fields such as heater `timeOfLastChange` also remain unverified. The offline tests listed above used synthetic data and responses.
