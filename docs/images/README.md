# Capture dashboard screenshots

Capture the current dashboard in a temporary Chromium profile with synthetic data. Keep the real Alexa Web session and its saved measurements out of the capture. [Back to Quick Start](../../README.md#quick-start)

## Prepare an offline fixture

1. Open a fresh Playwright context and intercept all requests before opening the fixture page. Serve a blank page at a test URL on the Alexa Web origin. Respond locally to any mock requests needed for the screenshots and abort the rest. Load the current `logger.js` in that page using `page.addScriptTag`. The browser tests use this approach to exercise the actual GUI. [Dashboard fixture](../../tests/dashboard.browser.test.cjs) · [Logger-controls fixture](../../tests/logger-controls.browser.test.cjs)
2. Prepare a synthetic version 3 JSON backup. Put about three days of five-minute observations in one synthetic session with a fixed clock. Use plausible temperature and humidity changes, report timestamps a few minutes before capture, and heating and cooling activity across several stages. Include older rows without cooling. The backup uses the usual `row` and `recording` fields. [Backup format](../logger-reference.md#privacy-and-storage)
3. In the dashboard, open **Data Management → Backup / Restore**. Select the synthetic file, choose **Restore from backup**, and accept the confirmation in the disposable fixture. Wait for **Saved readings** to update. Use the dashboard controls for the rest of the capture.

## Capture the four views

| Filename | What to show |
| --- | --- |
| `dashboard-monitor.png` | Open **Monitor** at its default size, select **3 days**, and wait for the summary to render. Frame the title bar, Latest readings, Measurement history, both activity tracks, and Heating statistics. Keep the current section-level information icons visible. |
| `dashboard-historical.png` | Drag over part of the chart and wait for its data and statistics to load. Select Cooling. Show **Historical view**, its start and end times, and the zoom controls. |
| `dashboard-data.png` | Open **Data Management** and expand **Backup / Restore**. Clear the file selection so the restore button and its file-selection hint are visible. Include Storage Summary, the other data operations, and **Advanced / Recovery**. |
| `dashboard-action-required.png` | In a fresh fixture, respond to `DiscoverThermostats` with a batch containing an empty, complete `listEndpoints` result. From **Monitor**, select **Start logging**, then capture **Action required**, the same-tab instructions, and **Cancel**. To show the compact prompt, maximize the panel first. Select **Cancel** after capture. |

Move the pointer away before saving so hover controls do not cover the text. Crop around the whole panel, with a height that fits the content. Save as PNG, open each final image at full size, and check the edges, overlays, and text. Update the README image or link if a filename changes. Use alt text that describes what the picture shows.

Use synthetic numbers and timestamps throughout. Omit the browser chrome, Console, sign-in screens, and request payloads. Keep account names, profile images, device names and IDs, credentials, cookies, tokens, local paths, and household readings out of images and metadata. Keep raw capture files out of the repository.
