# Amazon Smart Thermostat Environmental Logger

Record and review temperature, relative humidity, and primary heating and cooling activity from an Amazon Smart Thermostat in Alexa Web using Chrome or Edge.

![Monitor showing recent temperature, humidity, heating, and cooling using synthetic readings](docs/images/dashboard-monitor.png)

This independent, experimental open-source project uses an unofficial internal Alexa Web API. The logger is read-only and leaves thermostat settings and device controls untouched. In the v1.0.0 live test, one Amazon Smart Thermostat recorded 1,097 observations over about 18 hours and 38 minutes with 99.46% gap-aware coverage. Heating transitioned between `OFF` and `STAGE_1`, and cooling reported `OFF` throughout. Cooling ON stages and transitions and heating `STAGE_2` and `STAGE_3` remain unverified on hardware. [Final live verification](docs/development.md#v100-final-live-verification)

## Why use this logger?

Turn your existing Amazon Smart Thermostat into an environmental data logger. The logger uses your existing Alexa Web sign-in, leaves credentials under browser control, and saves measurements in your browser. Recording requires no extra sensors, dedicated hardware, separate server, or software installation.

Compare temperature, relative humidity, heating, and cooling on a shared timeline. Review days or weeks of history, zoom into an individual cycle, and switch between heating and cooling duty cycle, estimated runtime, and average ON and OFF durations. The dashboard handles daily use without programming or Python. Measurements stay in your browser and you can export them as CSV for your own analysis.

## Try the analysis offline

Use the synthetic CSV and local Python tools to make charts and inspect the statistics without connecting to an Amazon account. The screenshots in this README also use synthetic data. [Analysis guide](docs/analysis.md#run-the-python-analysis) · [Synthetic CSV](examples/sample_data_v0.9.3.csv) · [Sample plot](examples/sample_plot.png)

## Before using Alexa Web

This project is unaffiliated with Amazon. Read-only, noncommercial use alone does not establish permission to collect data automatically. Amazon's restrictions on automated data collection and its terms for agents may apply. Run live logging only if you can establish that the applicable terms or permission from Amazon allow it. Respect access restrictions and rate limits. Changes to the internal API may interrupt logging. The code is provided as is, without warranty, under the MIT License. The license grants no access rights to Amazon services. [Amazon Conditions of Use](https://digprjsurvey.amazon.com/csad/help/node/GLSBYFE9MGKKQXXM) · [Alexa Terms of Use](https://digprjsurvey.amazon.com/csad/help/node/201809740) · [MIT License](LICENSE)

### Requirements for live logging

- An Amazon Smart Thermostat and an Amazon account that can open its controls in Alexa Web.
- Desktop Chrome or Edge on Windows or macOS. Compatibility with other devices, browsers, and operating systems is unverified.
- An internet connection throughout recording.

### Browser and power settings for permitted recordings

- Keep the browser running and the Alexa Web tab open. You can close Developer Tools and minimize or close the logger dashboard.
- Keep the computer awake. Disable automatic sleep and hibernation during recording. The display can turn off.
- You can use other tabs. Browser tab suspension or throttling of background activity can leave gaps in the measurements.
- During recording, Chrome can ask for confirmation before closing or reloading the Alexa Web tab or navigating away. Cancel to keep recording. Chrome requires an interaction with the page, such as selecting **Start logging**, and controls when the warning appears. Confirming the exit ends the session. Saved measurements remain in the same browser profile. [Recording lifecycle and browser limits](docs/logger-reference.md#page-exit-confirmation)

**Windows** — In **Settings → System → Power & battery** (or **Power & sleep**), set sleep to **Never** while plugged in. If a hibernate timer is enabled, turn it off in **Power Options**.

**macOS** — On a laptop, plug in the power adapter, leave the lid open, and enable **Prevent automatic sleeping on power adapter when the display is off** under **System Settings → Battery → Options**. On a desktop Mac, look under **Energy Saver**.

## Quick Start

Code run in Developer Tools has the permissions of the signed-in page. Verify the source and distribution before running it. Stop if you cannot establish what the code does or trust where it came from. Treat browser security warnings as a reason to pause and review. [Chrome DevTools guidance on self-XSS](https://developer.chrome.com/blog/self-xss)

When installing from a published release, open this guide at that release's tag. The source link below then opens the reviewed version at the same tag.

1. Sign in to Alexa Web with the account that has your thermostat. [Alexa Web](https://alexa.amazon.com/)
2. In a separate tab, open the logger source and review it. Use GitHub's copy button, or open **Raw** and copy the entire file with **Ctrl+A**, then **Ctrl+C** on Windows, or **Command+A**, then **Command+C** on Mac. [logger.js](logger.js)
3. Return to the Alexa Web tab. Open Developer Tools with **Ctrl+Shift+I** on Windows or **Command+Option+I** on Mac, then select **Console**. Paste the complete, reviewed logger code and press **Enter**. Stop if the browser warns against pasting. The dashboard opens and shows any saved history.
4. In **Monitor**, choose **1 minute**, **5 minutes**, or **10 minutes** under **Polling interval**, then select **Start logging**. One minute is the default and the shortest interval allowed for a new recording.
5. Wait for **Finding thermostat**. If Alexa returns a complete list with one eligible thermostat, recording starts automatically. If there are several, choose one and select **Use thermostat**. **Cancel** ends detection or selection.
6. Look for **Recording** in the title bar. Check that **Saved readings** increases and **Last recorded** updates. Select **Stop logging** when finished. Once a reading has been saved, **Start logging** on the same page can reuse the thermostat until you reload the page.

Use the **Thermostat logger** button to reopen the dashboard after closing it.

If you see **Action required**, open your thermostat's controls in the same Alexa Web tab. If they are already open, go back and reopen them. The fallback detects the device from that action and waits up to five minutes. [Action required screen](docs/images/dashboard-action-required.png)

To switch devices, stop logging and select **Change thermostat** to run detection again. **Both thermostats' measurements share the same saved history.** Records and exports carry no device identifier. Export or back up the current history before switching if you plan to keep separate records.

### Update the logger

Follow these steps whenever you want to load revised code, including a revision that still shows the same version number. The page keeps its loaded copy until it reloads.

1. Select **Stop logging** and wait for the session to end.
2. Open **Data Management → Backup / Restore**, select **Download backup**, and keep the JSON file.
3. Reload the Alexa Web page.
4. Copy the current `logger.js` and paste the entire file into the Console again. Select **Start logging** when ready and follow any detection prompt. [Current logger source](logger.js)

## View your measurements

**Latest readings** shows the latest saved observation. **Measurement history** shows temperature, humidity, and separate Heat and Cool tracks on a shared time axis. **Last recorded** tells you how long ago the logger saved a reading. The sensor ages under temperature and humidity tell you how old each sensor report was at capture. Alexa can return the same sensor report across several polls.

Select a **Range** to follow new readings in Live view. Drag or scroll over the chart to zoom, and hold **Shift** while dragging to pan. **Historical view** keeps the start and end times fixed. **Zoom back** restores the previous view, and double-click or **Reset zoom** returns to Live view. The information icon beside **Range** lists the gestures. [Historical view screen](docs/images/dashboard-historical.png)

**Y-axis Auto Scale** adjusts temperature and humidity independently using the visible period. The base minimum spans are **4 °F or 2 °C** for temperature and **8 relative humidity percentage points** for humidity. The displayed span may be wider to fit the readings and tick marks.

In **HVAC status**, Heat and Cool show the state and reported stage of the latest saved reading. Orange and blue mark activity in the history. Gray marks **OFF**, dark dashes mark **UNKNOWN**, light dots mark unrecorded cooling, and blank gaps indicate interrupted observations. Use the **Heating / Cooling** selector to view a single set of statistics. Each channel uses its own known time. Legacy cooling history displays **Not recorded**. [Dashboard display rules](docs/logger-reference.md#heating-statistics-and-conditional-display)

The dashboard checks stored recording intervals and session boundaries when identifying gaps. CSV has no interval or session metadata. Optional Python analysis uses a configurable time-gap threshold, so coverage, runtime, and cycle counts may differ from the dashboard. [Compare dashboard and Python rules](docs/analysis.md#how-gap-rules-differ)

## Example use cases

1. **Review overnight temperature and humidity.** With an overnight recording, choose **12h** and drag over the overnight hours. Use **24h** if you need an earlier start, and hover over the traces to check readings at specific times.
2. **Investigate humidity changes during heating cycles.** Use **6h** or **24h** and zoom into several heating cycles. Use the heating track to find reported ON and OFF periods, then hover over nearby humidity and temperature readings to see how they changed.
3. **Evaluate indoor humidity before and after using a humidifier.** Note when you switch it on. In **24h** or a longer range, drag over equal-length periods before and after that time. Use **Zoom back** between selections. Compare relative humidity and check the temperature over the same windows.
4. **Compare heating before and after changing thermostat settings.** Note the change time and keep the polling interval consistent. Use **24h** or **7 days** and zoom into equal-length windows on either side. Compare **Heating duty cycle**, **Estimated heating time**, **Avg. ON duration**, **Avg. OFF duration**, and **Completed heating cycles**. Check **Heating data coverage** for both windows, under **Measurement Details** if it is absent from the main summary.
5. **Export measurements for a spreadsheet, Python, or AI-assisted analysis.** In **Data Management → Export CSV**, set the date bounds for the period you want and download the file. Open it in a spreadsheet or run the optional Python analysis. For AI-assisted analysis, try the prompts below. [Python analysis guide](docs/analysis.md#run-the-python-analysis)

## AI-assisted analysis

Attach a CSV to ChatGPT or another analysis tool. Start with the synthetic example, which shows five-minute polling, repeated sensor reports, a gap, legacy cooling blanks, and `UNKNOWN` states. Only share real exports you are comfortable uploading. [Synthetic ten-column CSV](examples/sample_data_v0.9.3.csv)

Give the tool the polling interval and any known stop and restart times. CSV exports omit session boundaries and polling interval metadata. Include this instruction with your question. [CSV columns and gap rules](docs/analysis.md)

> Use `timestamp` for collection time and `temperature_sample` and `humidity_sample` for sensor report times. Leave gaps unfilled, treat Heat and Cool as separate states, and exclude unrecorded and `UNKNOWN` intervals from known-state time. Use the polling interval and session boundaries I provide, state your gap rule, and flag any uncertainty about boundaries.

- **Charts** — “Plot temperature and relative humidity on a shared collection-time axis. Label units and mark data gaps.”
- **Heating** — “Estimate duty cycle over known-state time, runtime, and mean complete ON and OFF durations. Report coverage and completed cycle count.”
- **Humidity and heating** — “Compare relative humidity before, during, and after known ON periods. Include temperature as context and describe the association.”
- **Sensor updates** — “Compare polling intervals with the time between distinct temperature and humidity reports. Count repeated report timestamps.”

## Limitations

Reported HVAC states support estimates of heating and cooling activity. Electrical consumption, fuel use, and heat delivered require separate measurements. Correlation among temperature, humidity, and HVAC activity alone leaves the cause uncertain.

The logger reads primary heating and cooling. Fan activity, auxiliary heat, and setpoints are outside these measurements. Use the dashboard in the desktop browser profile running the logger, with Alexa Web open and the computer awake. [Logger reference](docs/logger-reference.md)

## Export, back up, or delete data

Open **Data Management** to view your saved count and estimated data size. You can download CSV exports and JSON backups during recording. [Data Management screen](docs/images/dashboard-data.png)

- **Export CSV** downloads `thermostat_environment_log.csv` for Excel, Numbers, LibreOffice, or other tools. Leave the date bounds blank to export all measurements. CSV keeps the original eight columns first and adds `cooler` and `cooler_raw`. Formula-like strings may be prefixed to reduce spreadsheet risk. Use a JSON backup to inspect the original values. [CSV export details](docs/logger-reference.md#privacy-and-storage)
- **Backup / Restore** contains **Download backup**, which saves all measurements and their recording metadata in a version 3 JSON file. The restore button becomes available when logging has stopped in every tab and a JSON file is selected. Select **Restore from backup** and confirm to replace the current history. Restore also accepts version 1 and 2 backups.
- **Delete measurements** contains **Review deletion**, which previews the number of readings to remove before you confirm. Stop logging in every tab before deleting or resetting data. Clearing Alexa Web site data also removes the logger's saved history.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| **Action required** | Open or reopen the thermostat controls within the Alexa Web tab that has the dashboard. |
| Discovery timed out | Select **Start logging** to retry. If the **Action required** fallback appears, open the thermostat controls in that tab. |
| **In use in another tab** | Stop recording there, or wait for its storage operation to finish. |
| **Sign-in required** | Sign in again and confirm you can open the thermostat controls. If Alexa Web reloaded, paste the logger again before you start. |
| **Measurement query rejected** | Check for a compatible logger update. |
| **Alexa rate limited** | Wait for the time shown, then select **Start logging** again. The wait applies to discovery and measurement requests on the current page, even after stopping. |
| **Waiting to retry** or **Acquisition failed · Retrying** | Let the logger retry. **Recording** returns after a successful save. |
| **Cannot read measurements** | The dashboard could not load history. Recording can continue if saves still work. Reopen the dashboard to retry, and check **Data Management** for storage status. |
| **Cannot save measurements to IndexedDB** | The logger stops when a write fails. Check storage permissions and available space, back up readable data, then restart after fixing the problem. |

### Privacy and bug reports

CSV exports, JSON backups, screenshots, and diagnostic output can reveal household readings and activity. Review what you share and use synthetic examples when possible. Measurements stay in the Alexa Web site storage of the current browser profile, where code running on that site can access them. Changing Amazon accounts in the same profile, including on a shared computer, can leave the previous account's history visible. Use separate browser profiles to keep household or account histories apart. [Privacy and recovery details](docs/logger-reference.md#privacy-and-storage)

Use [GitHub Issues](https://github.com/upaengineering/amazon-smart-thermostat-environmental-logger/issues) for questions and bug reports.

For a bug report, include the logger version, browser and OS, steps to reproduce, and a short sanitized error message. Leave out account details, credentials, cookies, tokens, device names and IDs, raw network captures, and household measurements.

## Further reading

- [Dashboard behavior, storage recovery, and Console reference](docs/logger-reference.md)
- [CSV fields and optional Python analysis](docs/analysis.md)
- [Development, tests, and verification history](docs/development.md)
- [Synthetic screenshot capture guide](docs/images/README.md)
- [MIT License](LICENSE)
