# Dashboard and logger reference

[Back to the README](../README.md)

## Dashboard window

The title bar shows the recording state and the age of the latest saved observation in both tabs and when minimized. Drag the title bar to move the panel. Drag an edge to resize one dimension or a corner to resize both. **−** minimizes the panel to readings and status, and **▴** restores the selected tab. **□** fills the browser's visible area, and the overlapping-squares button restores the normal position and size. Double-click the title bar to switch between normal and maximized sizes. Dragging a maximized title bar restores and moves the panel. **×** closes the panel while recording continues. Use the **Thermostat logger** launcher to see the recording status and reopen it.

On a first start, after reload, or after **Change thermostat**, the dashboard shows **Finding thermostat**. One eligible device in a complete list starts recording automatically. For multiple devices, choose one and select **Use thermostat**. If automatic lookup is unsupported or returns an empty, unusable, or incomplete list, **Action required** prompts you to open the controls in the same Alexa Web tab. A maximized dashboard temporarily switches to a compact view for that prompt. Success, cancellation, or a five-minute timeout ends the fallback prompt.

The dashboard stores its layout and selected range separately from the measurement history. It draws from saved measurements and local logger status. Hover over, click, or focus an information icon to see its definitions. Press **Escape** or click outside the tooltip to dismiss it.

## Page exit confirmation

Chrome can show its standard exit confirmation when you close, reload, or navigate away from the recording tab. The logger registers the warning after obtaining the Web Lock and checking storage. It stays registered while the first measurement is pending, between measurements, and during retries, including when the dashboard is minimized or closed. Canceling the exit keeps the same recording session. Stopping the logger or encountering an error that ends the session removes the warning.

Chrome requires prior interaction with the page to show the dialog. Selecting **Start logging** counts as interaction. A Console-only start may require a click in the Alexa Web page. The browser controls the text and may suppress the warning, including on forced shutdown or a crash. Leaving the page ends the session. Measurements already saved in IndexedDB remain available after reload.

## Waveform Viewer

The range presets are **1h**, **6h**, **12h**, **24h**, **3 days**, **7 days**, **30 days**, and **All**. The day presets use 72, 168, and 720 hours. Live view ends at the latest saved reading. Historical view keeps its time window fixed while the latest values, age, and saved count continue to update.

| Gesture | Result |
| --- | --- |
| Move the pointer | Shows the crosshair and the nearest actual observation, when available. |
| Left-drag in either direction | Zooms to the selected period. **Escape** cancels a drag. |
| **Shift** + left-drag | Pans within saved history while keeping the selected duration. |
| Mouse wheel | Zooms around the pointer, down to a ten-second window where the history permits. |
| **Zoom back** | Restores the previous window. The dashboard remembers up to 24 view changes while open. |
| Double-click, **Reset zoom**, or change **Range** | Returns to the live preset. |

A drag uses the time axis shown at pointer-down. Pan and wheel previews shade areas that are still loading. Once the drag ends or wheel input pauses, the final range loads and its selected HVAC statistics appear. Limited ranges read indexed observations and up to one neighboring observation on each side. Continuous intervals crossing a range edge can contribute to the plotted lines, hover, and HVAC estimates. **All** loads compact chart points for the full history and can take longer. The drawing groups dense data by pixel and retains local extremes. Heating and cooling statistics use the underlying observations for the selected time range.

Temperature and humidity share the time axis, and each has its own automatic Y-axis scale. The base minimum spans are **4 °F** or **2 °C** for temperature and **8 relative humidity percentage points** for humidity. The scale uses the valid readings in the visible period and can include the value carried into the left edge by a continuous interval. The scale adds space around the data and rounds the limits outward to readable tick marks, so the final span can be wider. The dashboard displays local dates and times, with a time-zone label on detailed timestamps. CSV and JSON retain their recorded timestamps.

### Heating statistics and conditional display

Use the statistics selector to show Heating or Cooling. Duty cycle divides estimated ON time by known state time for the chosen channel. Estimated runtime gives the ON time in the window. **Avg. ON duration** and **Avg. OFF duration** use fully observed intervals in a continuous session. Completed cycles count periods between successive observed ON starts in a continuous known-state run. Average cycle length averages those completed periods. Long runtime totals use days, hours, and minutes. Average durations and cycle lengths use minutes.

| Metric | When it appears |
| --- | --- |
| Heating or cooling data coverage | Appears beside the selected statistics when below 100%. Otherwise it is in **Measurement Details**. The denominator is the selected time window, and only known time for that channel contributes. A legacy-only cooling range shows **Cooling not recorded in this range**. |
| Known-stage coverage | Appears in **Measurement Details** when a time window exists and the exact known duration from recognized raw stages differs from the known state duration for that channel. Equal rounded percentages can both appear. |
| Stage duty and time by stage | If several active stages occur, the main panel lists the observed stages. A single observed stage appears in **Measurement Details** when its time or duty denominator differs from the main heating summary. Cooling shows the stage table only when multiple active stages are observed. Stage duty uses time with a recognized raw `OFF` or active stage as its denominator. |
| Active stage changes | Appears in **Measurement Details** when the window contains more than one active stage. |

Heat and Cool have separate tracks and share the tooltip timestamp. Orange and blue mark ON, gray marks OFF, dark dashes mark unknown state, and light dots mark unrecorded cooling. Blank gaps mark breaks in observation continuity. If Alexa reports both channels ON, both observations and their statistics are preserved independently. Electrical power, fuel use, heat delivered, and fan activity require other measurements. [HVAC codes and data fields](analysis.md#understand-the-measurements)

### Recording continuity

The chart, hover, coverage, and HVAC calculations use a common continuity rule. When both observations have recording metadata, they must share the same session and polling interval. The elapsed time can be at most that interval plus one minute. For older recordings with intervals below one minute, the extra tolerance equals the recorded interval. The resulting limits are **2, 6, and 11 minutes** for the GUI's one-, five-, and ten-minute settings. Stopping and starting creates a session boundary. Two observations without metadata use a two-minute limit by default. A pair with metadata on only one side forms a gap. Changing the interval for your next session leaves past continuity rules intact. [Comparison with CSV analysis](analysis.md#how-gap-rules-differ)

## Privacy and storage

The logger uses your existing Alexa Web sign-in to read the thermostat. Cookies, tokens, and credentials stay under browser control. The selected device ID is used in memory for requests and is omitted from the CSV, backups, and saved history. IndexedDB belongs to the browser profile and Alexa Web origin. On a shared computer, changing Amazon accounts in the same profile can leave earlier measurements accessible. Use separate browser profiles to keep account or household histories apart. Selecting a different thermostat still adds its readings to the same database in that profile. Use separate date exports or backups if you need a separate record of each device. Code running on Alexa Web can access that site's storage. Keep device IDs, household readings, account information, and request details private. [Screenshot capture and redaction](images/README.md)

**Storage Summary** refreshes when you open Data Management or select **Refresh**. **History span** is the time from the first to the last recorded measurement, including gaps. The estimated data size and daily growth use the serialized measurement rows and exclude recording metadata and browser disk usage. **Advanced / Recovery** shows browser-reported usage for the entire Alexa Web origin, including Alexa Web itself, and the browser's estimated limit, which can change.

- **Export CSV** can run while recording. The optional date bounds use browser-local time and are inclusive. The ten columns preserve the original eight in order and append `cooler` and `cooler_raw`. CSV omits the recording interval and session ID. An absent cooler property and a property with an empty value both export as empty cooling cells. If a spreadsheet imports one column, select a comma as the CSV delimiter. The file usually appears in your browser's downloads list or your computer's Downloads folder.
- Under **Backup / Restore**, **Download backup** saves a restorable version 3 JSON file. Each measurement entry contains `row` and may contain `recording` with `intervalMs` and an opaque `session` ID. **Restore from backup** replaces the history after confirmation and rolls back on failure. It reads version 1 rows and version 2 entries, preserving their original measurements and any interval and session metadata. The IndexedDB schema stays the same. In version 3, rows without a returned cooler property omit the cooling keys. If Alexa returns the property with a missing value, the keys contain null.
- **Review deletion** uses the chosen policy for that operation. Keep the last 7, 30, or 90 days relative to now, or delete records older than a date at local midnight. **Clear all measurements** removes the active history. The confirmation shows the affected count and how many remain. Restoring, deleting, and resetting require confirmation and acquire the logging lock. Stop recording in every tab first.

CSV export prefixes formula-like strings with an apostrophe before applying CSV quoting. This can change the exported text of an unexpected raw value. JSON backups retain the original value. Spreadsheet behavior varies, so review CSV files before opening them or import suspect columns as text. [OWASP guidance on CSV injection](https://owasp.org/www-community/attacks/CSV_Injection)

**Cannot read measurements** is a history display error. It can clear the view while the logger continues to save. Reopen the dashboard to retry the read and check the storage status in **Data Management**. **Cannot save measurements to IndexedDB** is a write error and stops recording. Check permissions and space, back up any readable measurements, and restart after addressing the problem.

## Advanced Console controls

Use the Console API for custom polling intervals or recovery. New recordings accept integer intervals from 60,000 to 2,147,483,647 milliseconds. The default is 60,000. An invalid interval is rejected before discovery or measurement requests. Older backups retain their original intervals, including intervals below one minute, and session IDs. Stop an active session before starting another. After its first successful save, `start()` can reuse the device on the same page. Otherwise it runs discovery, with a dashboard chooser if multiple devices qualify. Supply `endpointId` to choose explicitly. Data access methods return promises.

| Command | Result |
| --- | --- |
| `await roomLogger.start({intervalMs: 300000, verbose: false})` | Starts five-minute logging and suppresses individual measurement lines in the Console. The interval is in milliseconds. |
| `roomLogger.stop()` | Stops recording or cancels detection. |
| `roomLogger.status()` | Reports the phase, latest success, last error, and raw heater code. |
| `roomLogger.show()` / `roomLogger.hide()` | Opens or closes the dashboard while preserving the session. |
| `console.table(await roomLogger.recent(5))` | Lists the five newest saved rows, newest first. |
| `await roomLogger.count()` / `await roomLogger.data()` | Counts or returns saved measurements. |
| `await roomLogger.download({ from, to })` | Downloads an inclusive capture-time range. Use ISO 8601 with a time zone for the bounds, or omit them for the full history. |

For five-minute history where both records lack metadata, `roomLogger.show({ gapMinutes: 6 })` can override the two-minute limit. Records with metadata continue to use their own recording interval and session. Close the dashboard and reopen it with no options to restore the default legacy limit.

### Reset the dashboard layout

```javascript
roomLogger.hide()
localStorage.removeItem("thermostat_dashboard_layout")
roomLogger.show()
```

### Storage recovery from the Console

If the panel is unavailable, try these commands to inspect storage and back up readable history.

```javascript
await roomLogger.storageInfo()
await roomLogger.backup()
```

Verify the backup before resetting. Stop recording in all tabs and run `await roomLogger.resetStorage()` if recovery needs a fresh measurement store. The confirmation describes what will be cleared. The layout remains available. Open **Backup / Restore** and choose **Restore from backup**, or use `await roomLogger.restore(fileOrJson)` to import a versioned backup.

### Additional troubleshooting

| What you see | What to check |
| --- | --- |
| `roomLogger is not defined` | Check that the Console is on the Alexa Web tab and paste the whole logger file after a reload. |
| An earlier copy is running | Inspect `roomLogger.version`. Unversioned copies can return `undefined`. The Console warns about a different or unversioned copy. For same-version or newer updates, follow the stop, backup, reload, and paste sequence. |
| **Thermostat unavailable** | Stop logging if needed, select **Change thermostat**, and open the device controls. |
| Other JavaScript errors | Check `roomLogger.status()` and Console lines tagged `[roomLogger]`. If the page controls themselves fail, stop recording, reload, verify the thermostat controls, and paste the logger again. |
| Values stay the same or a sensor reading is old | Check the Alexa Web readings and compare the sensor report time with the advancing collection time. Alexa can return the same sensor sample across polls. Check the computer clock if the sensor age is negative. |
| The computer slept | Check for a new observation after waking. If needed, stop any remaining session and start again. |
| Rate limit, including HTTP 429 | Let the retry delay finish. |
| Authorization failure, including HTTP 401 or 403 | The logger stops. Sign in again and verify that the controls open. A sign-in redirection can also appear as a network or invalid-JSON warning. |
| **Measurement query rejected** | The logger stops on a GraphQL validation or syntax error or an HTTP 400 or 422 without an authorization or rate-limit classification. Check for a compatible logger update. |
| Heater is unknown | Check `raw` in the Console or `heater_raw` in the CSV. Unknown or unverified states have an empty `heater` field. |

See [Update the logger](../README.md#update-the-logger) for reloading a revision. Alexa Web navigation labels can vary.

## Technical details

The logger sends one read-only `DiscoverThermostats` request per discovery attempt. It filters `listEndpoints` to thermostats, excludes household devices, and asks for an unpaginated result. It requires a complete list with no continuation token, then filters for enabled thermostats with usable IDs and deduplicates them by ID. The chooser displays names as text. Device names and IDs stay in page memory. The first measurement uses `ReadEnvironment`, and the logger remembers the selected ID after successfully saving a usable temperature, humidity, heating, or cooling reading. [Discovery query](../tools/graphql/12-discover-thermostats.graphql)

Each existing `ReadEnvironment` poll also requests `HvacCoolerStage.coolerStageValue.value`. The logger accepts a cooling-only endpoint during initial measurement validation. [Measurement query](../tools/graphql/13-read-environment-hvac.graphql)

Automatic lookup times out after 30 seconds. If authorization fails, sign in again. Rate limits require a fresh start after the delay, honoring `Retry-After` with a minimum wait of two minutes. Cancellation aborts the lookup and discards late responses. The passive fallback observes matching requests the page already makes through Fetch or XMLHttpRequest. It takes the first endpoint ID from a `KoshuThermostatControlMolecule` operation and removes its observers after discovery, cancellation, or timeout. [Quick Start](../README.md#quick-start)

A browser Web Lock prevents simultaneous measurements or destructive storage operations in tabs of the same profile. Requests do not overlap and time out after 30 seconds. HTTP 401 and 403 stop logging for sign-in, and HTTP 404 marks the thermostat unavailable. Polling classifies GraphQL errors in other responses, including HTTP 400 and 422. Authorization takes priority over a permanent query error, then rate limiting and temporary failures. Visible error messages leave out the response body.

HTTP 429, HTTP 5xx without a more specific GraphQL outcome, network failures, timeouts, and temporary GraphQL errors trigger exponential backoff. The exponential delay is capped at 15 minutes. Polling waits longer if the configured interval or the server's `Retry-After` in seconds or HTTP-date form requires it. A saved measurement resets the polling backoff.

A rate limit sets a shared deadline for discovery and measurements in the current logger instance. It uses the page's monotonic clock and survives Stop, Start, changing thermostats or intervals, and closing or reopening the dashboard. The deadline still applies if a mixed authorization or query error stops logging. An active recording can retry when eligible. After stopping, select **Start logging** again once the wait ends. Reloads, browser restarts, and other tabs or browser profiles have separate state.

Background tabs, sleep, and connection failures can leave gaps. Polling cadence and sensor update frequency are independent. The log cannot capture changes between observations.

### Manual device ID

If discovery fails, stop pending discovery and temporarily switch to **Network** in Developer Tools. Open the thermostat controls to find the GraphQL request with the operation name `KoshuThermostatControlMolecule`. Its request payload has an `endpointId` under `variables`. Keep the value private. Switch to **Console** and replace the placeholder in the following command.

```javascript
await roomLogger.start({endpointId: "YOUR_DEVICE_ENDPOINT_ID"})
```

### Schema inspection

The schema inspection tool lists query field names and types in the Alexa Web Console and still needs live verification. Set `typeName` in the script to inspect a named return type. When sharing findings, include only relevant field names and types. [Read-only schema inspection tool](../tools/inspect-alexa-schema.js)
