# One-shot thermostat diagnostics

Use live diagnostics only if you can establish that the applicable terms or permission from Amazon allow the requests. Respect any rate limits and access restrictions. Review the DevTools security guidance before running code on a signed-in page. [Terms and live access](../README.md#before-using-alexa-web) · [DevTools guidance](../README.md#quick-start)

Leave the active logger tab open and running. Open a second signed-in Alexa Web tab at `https://alexa.amazon.com`, preferably in a separate window that lets you keep the logger visible. Open DevTools → Console in the second tab and paste the complete diagnostic script there. Pasting installs `thermostatDiagnostic`. Each command below sends a single diagnostic request when invoked. [Diagnostic script](thermostat-diagnostic.js)

```javascript
await thermostatDiagnostic.run("00")
```

After entering the command, open the intended thermostat's controls in the same tab within five minutes. The script uses the first matching existing Alexa Web thermostat control request for passive detection. Reopen the controls if they were already open. For a known endpoint ID, use a prompt so the ID stays out of the entered Console command.

```javascript
await thermostatDiagnostic.run("01", { endpointId: prompt("Thermostat endpoint ID") })
```

Keep diagnostic activity in the second tab. After each response, let the logging tab continue its ordinary cadence. Close the diagnostic tab when finished. Both tabs share the account's request limits, so stop the diagnostic if it receives a 429. Browser background throttling can affect measurements if the logging tab is hidden.

| ID | What to inspect |
| --- | --- |
| `00` | Temperature, relative humidity and primary heater code |
| `01` | The sensor and heater sample/last-change times, accuracy, retrieval type and property-error flag |
| `02` | The target, upper and lower setpoints and the thermostat mode |
| `03` | Auxiliary heater, fan and cooler stages |
| `04` | HVAC stage counts, supported modes and Adaptive Recovery |
| `10` | Candidate count, next-page presence and completion flag from the first filtered page |

Run other IDs individually by substituting the ID in the command. Use `await thermostatDiagnostic.run("10")` for the first filtered candidate page. The category filter was verified with paginated and unpaginated requests on one real account. Query 11 is a static type reference. The logger uses Query 12 for automatic device discovery. [Query pack](graphql/README.md)

`http_error` includes the status code. Each failure ends the invocation, including 401, 403 and 429. After an authentication failure, check your sign-in before running a new command. Respect the rate-limit wait before another invocation. The script applies a 30-second request timeout and has no automatic retries. `graphql_error` reports an error count and can include partial data. A matching error path marks its property or configuration. `propertyError` flags a property-level error, even when a value is present. `propertyErrorTypePresent` indicates that the response included an error type. A returned null, a missing field and an unrecognized value are distinguished. The script omits arbitrary server error strings and error codes, and displays only allowlisted thermostat values and metadata. Feature and property indices are positions within the response. Setpoints are labeled using the thermostat feature and known property names.

The diagnostic does not write browser storage or display IDs, device names, page tokens or authentication data. It uses the browser's existing sign-in and does not change settings or send device-control requests. Read `ThermostatMode` and the reported stage separately. Start with 01 to compare temperature and humidity `timeOfLastChange`, primary heater `timeOfSample` and `timeOfLastChange`, accuracy and property type. Follow with setpoints and mode (02), fan and cooler stages (03), and HVAC Configuration and Adaptive Recovery (04). Whether the heater's `timeOfLastChange` corresponds to a physical transition remains unverified. The browser test exercises diagnostics in a second tab with synthetic responses. Extended selections await live verification. [Query pack and validation](graphql/README.md)
