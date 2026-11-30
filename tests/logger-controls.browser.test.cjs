"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chromium } = require("playwright");
const sample = require("./alexa-response.json");

const origin = "https://alexa.amazon.com";
const url = origin + "/offline-logger-controls";
const wrongPage = "https://dashboard.invalid/";
const script = require.resolve("../logger.js");
const dashboard = "[data-room-logger-dashboard]";
const launcher = "[data-room-logger-launcher]";
const layoutKey = "thermostat_dashboard_layout";
const endpointId = "synthetic-device";
const secondEndpointId = "second-synthetic-device";

async function withControls(run, responses = [], discoveries = []) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1050, height: 790 } });
    const unexpected = [];
    const errors = [];
    const measuredDevices = [];
    const discoveryRequests = [];
    const requests = { controls: 0, polls: 0 };
    await context.route("**/*", route => {
      const request = route.request();
      if (request.url() === wrongPage) return route.fulfill({ contentType: "text/html", body: "<title>Offline fixture</title>" });
      if (request.url() === url) return route.fulfill({ contentType: "text/html", body: `
        <!doctype html><title>Offline Alexa fixture</title>
        <button id="thermostat" type="button" style="position:fixed;left:20%;top:45%">Open thermostat</button>
        <script>
          document.getElementById("thermostat").onclick = () => fetch("/nexus/v1/graphql", {
            method: "POST", body: JSON.stringify([{ operationName: "KoshuThermostatControlMolecule",
              variables: { endpointId: window.testThermostat ?? ${JSON.stringify(endpointId)} } }]),
          });
        </script>` });
      if (request.url() === origin + "/nexus/v1/graphql" && request.method() === "POST") {
        const [operation] = request.postDataJSON();
        if (operation.operationName === "DiscoverThermostats") {
          const reply = discoveries[discoveryRequests.length] ?? { status: 404, json: [] };
          discoveryRequests.push(operation);
          return typeof reply === "function" ? reply(route) : route.fulfill(reply);
        }
        if (operation.operationName === "KoshuThermostatControlMolecule") {
          requests.controls++;
          return route.fulfill({ json: {} });
        }
        if (operation.operationName === "ReadEnvironment" && [endpointId, secondEndpointId].includes(operation.variables.endpointId)) {
          measuredDevices.push(operation.variables.endpointId);
          requests.polls++;
          const reply = responses[requests.polls - 1] ?? 200;
          if (typeof reply === "function") return reply(route);
          if (reply === "network") return route.abort("failed");
          return route.fulfill(typeof reply === "number" ? { status: reply, json: sample } : reply);
        }
      }
      unexpected.push(request.url());
      return route.abort();
    });
    const open = async ({ target = url, install = true } = {}) => {
      const page = await context.newPage();
      page.on("pageerror", error => errors.push(error.message));
      await page.clock.install();
      await page.goto(target);
      if (install) await page.addScriptTag({ path: script });
      return page;
    };
    await run(open, requests, measuredDevices, discoveryRequests);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

function controls(page) {
  const host = page.locator(dashboard);
  return { host, start: host.getByRole("button", { name: "Start logging" }), stop: host.locator("#stopLogging"),
    notice: host.getByRole("region", { name: "Open your thermostat controls" }),
    cancel: host.getByRole("button", { name: "Cancel", exact: true }),
    interval: host.locator("#pollingInterval"), launcher: page.locator(launcher).getByRole("button") };
}

async function waitForText(page, id, text) {
  await page.waitForFunction(({ selector, id, source }) => {
    const value = document.querySelector(selector)?.shadowRoot.getElementById(id)?.textContent;
    return value !== undefined && new RegExp(source).test(value);
  }, { selector: dashboard, id, source: text.source });
}

const startConsole = page => page.evaluate(id => roomLogger.start({ endpointId: id, intervalMs: 60_000 }), endpointId);

const hasUnloadGuard = page => page.evaluate(() => {
  const event = new Event("beforeunload", { cancelable: true });
  Object.defineProperty(event, "returnValue", { value: "", writable: true });
  return !window.dispatchEvent(event);
});

async function cancelTabClose(page) {
  const dismissWarning = async () => {
    const dialog = await page.waitForEvent("dialog", { timeout: 5_000 });
    assert.equal(dialog.type(), "beforeunload");
    await dialog.dismiss();
  };
  await Promise.all([dismissWarning(), page.close({ runBeforeUnload: true })]);
}

function completeList(...devices) {
  return { json: [{ data: { listEndpoints: {
    completeResult: true, paginationInfo: { nextToken: null },
    endpoints: devices.map(([id, friendlyName]) => ({ id, endpointId: id, friendlyName,
      enablement: "ENABLED", displayCategories: { all: [{ value: "THERMOSTAT" }] } })),
  } } }] };
}

test("auto-starts for a single thermostat and uses the chooser only for multiple devices", async () => {
  const first = [endpointId, "Upstairs synthetic thermostat"];
  const second = [secondEndpointId, '<img src="/unexpected" onerror="alert(1)">'];
  await withControls(async (open, requests, measuredDevices, discoveries) => {
    const page = await open();
    const view = controls(page);
    const choice = view.host.getByRole("combobox", { name: "Thermostat", exact: true });
    const use = view.host.getByRole("button", { name: "Use thermostat" });
    const change = view.host.getByRole("button", { name: "Change thermostat" });
    const messages = [];
    page.on("console", message => messages.push(message.text()));
    await view.start.click();
    await waitForText(page, "total", /^1$/);
    assert.equal(await view.notice.isVisible(), false);
    assert.equal(await choice.isVisible(), false);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    await view.start.click();
    await waitForText(page, "total", /^2$/);
    assert.equal(discoveries.length, 1);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);

    await change.click();
    await waitForText(page, "phase", /^Choose a thermostat$/);
    assert.deepEqual(await choice.getByRole("option").allTextContents(), ["Select a thermostat", first[1], second[1]]);
    assert.equal(await choice.locator("img").count(), 0);
    assert.equal(await use.isDisabled(), true);
    await page.clock.fastForward(600_000);
    assert.deepEqual(requests, { controls: 0, polls: 2 });
    assert.equal(discoveries.length, 2);
    await view.cancel.click();
    await waitForText(page, "phase", /^Stopped$/);

    await view.start.click();
    await choice.waitFor();
    await choice.selectOption({ label: second[1] });
    await use.click();
    await waitForText(page, "total", /^3$/);
    assert.equal(await choice.isVisible(), false);
    assert.equal(await view.host.locator("#thermostatChoice option").count(), 1);
    assert.deepEqual(measuredDevices, [endpointId, endpointId, secondEndpointId]);
    assert.deepEqual(requests, { controls: 0, polls: 3 });
    assert.equal(discoveries.length, 3);
    const browserData = await page.evaluate(async () => JSON.stringify([await roomLogger.data(), localStorage, roomLogger.status()]));
    for (const [id, name] of [first, second]) {
      assert.equal(browserData.includes(id) || browserData.includes(name), false);
      assert.equal(messages.some(message => message.includes(id) || message.includes(name)), false);
    }
    await view.stop.click();
  }, [], [completeList(first), completeList(first, second), completeList(first, second)]);
});

test("rejects an unsupported thermostat before recording and preserves missing readings for a supported thermostat", async () => {
  const response = (...properties) => ({ json: [{ data: { endpoint: { features: [{ properties }] } } }] });
  const missing = response({ __typename: "TemperatureSensor", temperature: null },
    { __typename: "HvacPrimaryHeaterStage", primaryHeaterStageValue: { value: "UNKNOWN" } });
  const partial = response({ __typename: "RelativeHumidity", relativeHumidityValue: { value: 45 } });
  let arrived;
  let release;
  const arrival = new Promise(resolve => { arrived = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const unsupported = async route => {
    arrived();
    await held;
    return route.fulfill(response({ __typename: "ThermostatMode" }));
  };

  await withControls(async (open, requests, measuredDevices, discoveries) => {
    const page = await open();
    const view = controls(page);
    const messages = [];
    page.on("console", message => messages.push(message.text()));
    try {
      await view.start.click();
      await arrival;
      await waitForText(page, "phase", /^Starting…$/);
      assert.equal(await view.stop.isVisible(), true);
      assert.equal(await page.evaluate(() => roomLogger.count()), 0);
    } finally {
      release();
    }
    await waitForText(page, "phase", /^Thermostat unsupported$/);
    await waitForText(page, "loggerFeedback", /Use Change thermostat to select another device/);
    assert.equal(await page.evaluate(() => roomLogger.count()), 0);
    assert.equal(messages.some(message => /Logging started/.test(message)), false);
    await page.clock.fastForward(61_000);
    assert.deepEqual(requests, { controls: 0, polls: 1 });

    await view.host.getByRole("button", { name: "Change thermostat" }).click();
    await view.notice.waitFor();
    await page.evaluate(id => { window.testThermostat = id; }, secondEndpointId);
    await page.locator("#thermostat").click();
    await waitForText(page, "total", /^1$/);
    await waitForText(page, "phase", /^Recording$/);
    const values = () => page.evaluate(async () => (await roomLogger.recent(1)).map(row =>
      [row.temperature, row.humidity, row.heater, row.heater_raw]));
    assert.deepEqual(await values(), [[null, null, null, "UNKNOWN"]]);

    await page.clock.fastForward(61_000);
    await waitForText(page, "total", /^2$/);
    assert.deepEqual(await values(), [[null, 45, null, null]]);
    await page.clock.fastForward(61_000);
    await waitForText(page, "total", /^3$/);
    assert.deepEqual(await values(), [[null, null, null, null]]);
    await waitForText(page, "phase", /^Recording$/);
    assert.deepEqual(measuredDevices, [endpointId, secondEndpointId, secondEndpointId, secondEndpointId]);
    assert.equal(discoveries.length, 1);
    await view.stop.click();
  }, [unsupported, missing, partial, response()], [completeList([endpointId, "Synthetic unsupported thermostat"])]);
});

test("shows finding, cancellation, authorization and rate-limit outcomes separately", async () => {
  const first = completeList([endpointId, "Synthetic thermostat"]);
  let finish;
  let reached;
  const handling = new Promise(resolve => { reached = resolve; });
  const delayed = route => new Promise(resolve => {
    finish = async () => { await route.fulfill(first).catch(() => {}); resolve(); };
    reached();
  });
  await withControls(async (open, requests, _devices, discoveries) => {
    const page = await open();
    const view = controls(page);
    await view.start.click();
    await handling;
    await waitForText(page, "phase", /^Finding thermostat$/);
    await view.cancel.click();
    await waitForText(page, "phase", /^Stopped$/);
    await finish();
    assert.equal(await view.notice.isVisible(), false);
    assert.equal(requests.polls, 0);
    await view.start.click();
    await waitForText(page, "phase", /^Sign-in required$/);
    assert.equal(await view.notice.isVisible(), false);
    await view.start.click();
    await waitForText(page, "phase", /^Alexa rate limited$/);
    await waitForText(page, "loggerFeedback", /240 s/);
    await view.start.click();
    assert.equal(await startConsole(page), false);
    assert.equal(discoveries.length, 3);
    assert.equal(requests.polls, 0);
    await page.clock.fastForward(241_000);
    assert.equal(discoveries.length, 3);
    assert.deepEqual(requests, { controls: 0, polls: 0 });
    await view.start.click();
    await waitForText(page, "total", /^1$/);
    assert.equal(discoveries.length, 4);
    await view.stop.click();
  }, [], [delayed, { status: 403, json: [] }, { status: 429, headers: { "Retry-After": "240" }, json: [] }, first]);
});

test("holds the Live axis during a drag while new captures update the latest readings", async () => {
  const next = structuredClone(sample);
  next[0].data.endpoint.features[0].properties[1].temperature.value = 78;
  await withControls(async (open, requests) => {
    const page = await open();
    const { host } = controls(page);
    await page.evaluate(async () => {
      window.confirm = () => true;
      const now = Date.now();
      await roomLogger.restore(JSON.stringify({
        format: "amazon-smart-thermostat-logger", version: 1,
        measurements: Array.from({ length: 61 }, (_, index) => ({
          timestamp: new Date(now - (61 - index) * 60_000).toISOString(),
          temperature: 68, temperature_scale: "FAHRENHEIT", humidity: 42, heater_raw: "OFF",
        })),
      }));
    });
    assert.equal(await startConsole(page), true);
    await waitForText(page, "total", /^62$/);
    const previous = await page.evaluate(async () => {
      const [row] = await roomLogger.recent(1);
      window.axis = { frame: 0, labels: [] };
      const context = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (...args) {
        window.axis.frame++;
        window.axis.labels = [];
        return context.apply(this, args);
      };
      const fill = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (value, x, y) {
        if (y === this.canvas.clientHeight - 6) window.axis.labels.push([value, x]);
        return fill.call(this, value, x, y);
      };
      roomLogger.show({ gapMinutes: 2 });
      return Date.parse(row.timestamp);
    });
    await page.waitForFunction(() => window.axis.labels.length > 0);
    const chart = host.locator("canvas");
    await chart.scrollIntoViewIfNeeded();
    const box = await chart.boundingBox();
    const x = fraction => box.x + 58 + (box.width - 71) * fraction;
    const y = box.y + 50;
    await page.mouse.move(x(0.25), y);
    await page.mouse.down();
    await page.mouse.move(x(0.75), y, { steps: 4 });
    await host.locator("#zoomSelection").waitFor();
    const drawn = await page.evaluate(() => window.axis);
    await page.clock.fastForward(61_000);
    await waitForText(page, "total", /^63$/);
    await waitForText(page, "temp", /^78°F$/);
    const after = await page.evaluate(() => window.axis);
    assert.ok(after.frame > drawn.frame);
    assert.deepEqual(after.labels, drawn.labels);
    await page.mouse.up();
    await host.locator("#zoomControls").waitFor();
    await host.locator('#heatingResults[aria-busy="false"]').waitFor();
    const end = Date.parse(await host.locator("#viewEnd").getAttribute("datetime"));
    assert.ok(Math.abs(end - (previous - 15 * 60_000)) < 10_000);
    assert.equal(await host.locator("#phase").textContent(), "Recording");
    assert.deepEqual(requests, { controls: 0, polls: 2 });
  }, [200, { json: next }]);
});

test("stops on GraphQL authorization or query rejection without saving error responses to IndexedDB", async t => {
  const authorization = { extensions: { code: "UNAUTHENTICATED" }, message: "Synthetic private error" };
  const throttled = { errorType: "THROTTLED" };
  const validation = { extensions: { code: "GRAPHQL_VALIDATION_FAILED" } };
  for (const [name, priorRows, errors, phase, status = 200] of [
    ["authorization at startup", 0, [authorization], /^Sign-in required$/],
    ["authorization takes priority during logging", 1, [throttled, authorization], /^Sign-in required$/],
    ["validation failure during logging", 1, [validation], /^Measurement query rejected$/],
    ["HTTP 400 authorization during logging", 1, [authorization], /^Sign-in required$/, 400],
    ["HTTP 422 validation and throttling during logging", 1, [throttled, validation], /^Measurement query rejected$/, 422],
    ["HTTP 400 without GraphQL errors during logging", 1, undefined, /^Measurement query rejected$/, 400],
  ]) {
    await t.test(name, () => withControls(async (open, requests) => {
      const page = await open();
      assert.equal(await startConsole(page), true);
      if (priorRows) {
        await waitForText(page, "total", /^1$/);
        await page.clock.fastForward(61_000);
      }
      await waitForText(page, "phase", phase);
      assert.doesNotMatch(await controls(page).host.locator("#loggerFeedback").textContent(), /Synthetic private error/);
      await page.clock.fastForward(601_000);
      assert.equal(requests.polls, priorRows + 1);
      assert.equal(await page.evaluate(() => roomLogger.count()), priorRows);
    }, [...Array(priorRows).fill(200), {
      status, json: [{ ...sample[0], errors }], headers: { "Retry-After": "600" },
    }]));
  }
});

test("respects Retry-After on HTTP 200 GraphQL throttling before saving the next valid response", async () => {
  await withControls(async (open, requests) => {
    const page = await open();
    assert.equal(await startConsole(page), true);
    await waitForText(page, "phase", /^Waiting to retry$/);
    await waitForText(page, "loggerFeedback", /600 s/);
    await page.clock.fastForward(590_000);
    assert.equal(requests.polls, 1);
    assert.equal(await page.evaluate(() => roomLogger.count()), 0);
    await page.clock.fastForward(11_000);
    await waitForText(page, "phase", /^Recording$/);
    assert.equal(requests.polls, 2);
    assert.equal(await page.evaluate(() => roomLogger.count()), 1);
  }, [{
    json: [{ ...sample[0], errors: [{ extensions: { http: { status: 429 } } }] }],
    headers: { "Retry-After": "600" },
  }, 200]);
});

test("retains the measurement deadline through Stop, dashboard reopen, interval changes and device selection", async () => {
  await withControls(async (open, requests, devices, discoveries) => {
    const page = await open();
    const view = controls(page);
    assert.equal(await startConsole(page), true);
    await waitForText(page, "total", /^1$/);
    await page.clock.fastForward(61_000);
    await waitForText(page, "phase", /^Waiting to retry$/);
    await waitForText(page, "loggerFeedback", /600 s/);
    await view.stop.click();
    await page.waitForFunction(() => roomLogger.status().phase === "idle");

    await view.start.click();
    await waitForText(page, "phase", /^Alexa rate limited$/);
    await waitForText(page, "loggerFeedback", /Wait \d+ s before starting again/);
    await view.interval.selectOption("300000");
    await page.evaluate(() => roomLogger.hide());
    assert.match(await view.launcher.textContent(), /Alexa rate limited/);
    await view.launcher.click();
    await view.host.getByRole("button", { name: "Change thermostat" }).click();
    assert.equal(await startConsole(page), false);
    assert.deepEqual(requests, { controls: 0, polls: 2 });
    assert.equal(discoveries.length, 0);

    await page.clock.fastForward(550_000);
    await view.start.click();
    await view.start.click();
    await waitForText(page, "phase", /^Alexa rate limited$/);
    assert.deepEqual(requests, { controls: 0, polls: 2 });
    assert.equal(await page.evaluate(() => roomLogger.count()), 1);

    await page.clock.fastForward(51_000);
    assert.deepEqual(requests, { controls: 0, polls: 2 });
    await view.host.getByRole("button", { name: "Change thermostat" }).click();
    await waitForText(page, "total", /^2$/);
    await waitForText(page, "phase", /^Recording$/);
    assert.equal(discoveries.length, 1);
    assert.deepEqual(devices, [endpointId, endpointId, secondEndpointId]);
    assert.deepEqual(requests, { controls: 0, polls: 3 });
  }, [200, {
    status: 400, json: [{ ...sample[0], errors: [{ errorType: "THROTTLED" }] }],
    headers: { "Retry-After": "600" },
  }], [completeList([secondEndpointId, "Second synthetic thermostat"])]);
});

test("shows acquisition failures in every view until a retry saves a measurement", async t => {
  const status = /^Acquisition failed · Retrying$/;
  for (const [name, reply, message, backoff] of [
    ["GraphQL errors", { json: [{ errors: [{ message: "Synthetic failure" }] }] }, /GraphQL returned errors/, true],
    ["invalid JSON", { contentType: "application/json", body: "{" }, /Alexa returned invalid JSON/],
    // HTTP 400 is now terminal and covered by the query rejection test above.
    ["HTTP 409", 409, /Alexa HTTP error 409/],
  ]) {
    await t.test(name, async () => {
      const waiting = backoff ? /^Waiting to retry$/ : status;
      let arrived;
      let release;
      const arrival = new Promise(resolve => { arrived = resolve; });
      const heldResponse = new Promise(resolve => { release = resolve; });
      const recovery = async route => {
        arrived();
        await heldResponse;
        return route.fulfill({ json: sample });
      };
      await withControls(async (open, requests) => {
        const page = await open();
        const view = controls(page);
        assert.equal(await startConsole(page), true);
        await waitForText(page, "total", /^1$/);
        await page.clock.fastForward(61_000);
        await waitForText(page, "loggerFeedback", message);
        await waitForText(page, "phase", waiting);
        assert.equal(await page.evaluate(() => roomLogger.count()), 1);
        await page.clock.fastForward(30_000);
        assert.equal(requests.polls, 2);

        await view.host.getByRole("button", { name: "Minimize dashboard" }).click();
        assert.equal(await view.host.locator("#phase").isVisible(), true);
        assert.match(await view.host.locator("#phase").textContent(), waiting);
        await page.evaluate(() => roomLogger.hide());
        assert.match(await view.launcher.textContent(), backoff ? /Waiting to retry/ : /Acquisition failed · Retrying/);
        await Promise.all([
          page.waitForResponse(origin + "/nexus/v1/graphql"),
          page.clock.fastForward(backoff ? 91_000 : 31_000),
        ]);
        assert.equal(requests.polls, 3);
        if (backoff) {
          await page.waitForFunction(() => roomLogger.status().lastError?.includes("240 s"));
        }
        assert.match(await view.launcher.textContent(), backoff ? /Waiting to retry/ : /Acquisition failed · Retrying/);
        await view.launcher.click();
        await view.host.getByRole("button", { name: "Restore dashboard" }).click();
        await waitForText(page, "phase", waiting);
        try {
          await page.clock.fastForward(backoff ? 241_000 : 61_000);
          await arrival;
          await waitForText(page, "phase", status);
          assert.equal(await page.evaluate(() => roomLogger.count()), 1);
        } finally {
          release();
        }
        await waitForText(page, "total", /^2$/);
        await waitForText(page, "phase", /^Recording$/);
        await waitForText(page, "loggerFeedback", /^$/);
        assert.deepEqual(requests, { controls: 0, polls: 4 });
      }, [200, reply, reply, recovery]);
    });
  }
});

test("opens idle on paste, records at the GUI interval, and keeps recording when closed", async () => {
  await withControls(async (open, requests) => {
    const page = await open();
    const view = controls(page);
    await view.start.waitFor();
    assert.equal(await view.interval.inputValue(), "60000");
    assert.deepEqual(await view.interval.getByRole("option").allTextContents(), ["1 minute", "5 minutes", "10 minutes"]);
    assert.equal(await view.host.locator("#phase").textContent(), "Stopped");
    assert.equal(await view.launcher.count(), 0);
    assert.equal(await page.evaluate(() => (window.installedLogger = roomLogger).status().phase), "idle");
    await page.addScriptTag({ path: script });
    assert.equal(await view.host.count(), 1);
    assert.equal(await page.evaluate(() => roomLogger === window.installedLogger), true);
    assert.deepEqual(requests, { controls: 0, polls: 0 });

    await view.interval.selectOption("300000");
    await view.start.click();
    await waitForText(page, "phase", /^Detecting thermostat$/);
    const heading = view.notice.getByRole("heading", { name: "Open your thermostat controls" });
    assert.equal(await heading.isVisible(), true);
    assert.equal(await view.notice.getByText("Action required", { exact: true }).isVisible(), true);
    assert.match(await view.notice.textContent(), /in this same Alexa Web tab.*go back and reopen it/);
    assert.equal(await view.cancel.isVisible(), true);
    assert.equal(await view.interval.isDisabled(), true);
    assert.equal(requests.polls, 0);

    await view.host.getByRole("button", { name: "Minimize dashboard" }).click();
    for (const element of [heading, view.cancel]) {
      const box = await element.boundingBox();
      const panel = await view.host.boundingBox();
      assert.ok(box && box.x >= panel.x && box.y >= panel.y
        && box.x + box.width <= panel.x + panel.width && box.y + box.height <= panel.y + panel.height);
    }
    await view.host.getByRole("button", { name: "Restore dashboard" }).click();
    await page.locator("#thermostat").click();
    await waitForText(page, "phase", /^Recording$/);
    await waitForText(page, "total", /^1$/);
    assert.equal(await view.notice.isVisible(), false);
    assert.equal(await view.cancel.isVisible(), false);
    assert.equal(await view.host.locator("#runningInterval").textContent(), " · Every 5 minutes");
    assert.equal(await view.host.locator("#loggerFeedback").textContent(), "");
    assert.equal(await view.interval.isVisible(), false);
    await page.clock.fastForward(60_000);
    assert.equal(requests.polls, 1);

    await view.host.getByRole("button", { name: "Close dashboard" }).click();
    assert.equal(await view.host.count(), 0);
    assert.match(await view.launcher.textContent(), /Recording/);
    await page.addScriptTag({ path: script });
    assert.equal(await view.launcher.count(), 1);
    assert.equal(await view.host.count(), 0);
    await page.clock.fastForward(300_000);
    await page.waitForFunction(async () => await roomLogger.count() === 2);
    await view.launcher.click();
    await waitForText(page, "total", /^2$/);
    await waitForText(page, "phase", /^Recording$/);
    assert.equal(await view.launcher.count(), 0);
    assert.equal(await page.evaluate(() => roomLogger === window.installedLogger), true);
    assert.equal(await page.evaluate(() => roomLogger.show()), false);
    assert.equal(requests.polls, 2);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    assert.equal(await view.interval.inputValue(), "300000");
    await page.clock.fastForward(600_000);
    assert.deepEqual(requests, { controls: 1, polls: 2 });
    await view.interval.selectOption("600000");
    await view.start.click();
    await waitForText(page, "total", /^3$/);
    assert.equal(await view.host.locator("#runningInterval").textContent(), " · Every 10 minutes");
    assert.deepEqual(requests, { controls: 1, polls: 3 });
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    assert.equal(await view.interval.inputValue(), "600000");
  });
});

test("temporarily compacts a maximized window for discovery and restores it after cancel, timeout and detection", async () => {
  await withControls(async (open, requests) => {
    const page = await open();
    const view = controls(page);
    await page.evaluate(() => { window.originalFetch = window.fetch; });
    await view.host.getByRole("button", { name: "Maximize dashboard" }).click();
    const layout = await page.evaluate(key => localStorage.getItem(key), layoutKey);
    const maximized = await view.host.boundingBox();

    await view.start.click();
    await view.notice.waitFor();
    assert.equal(await view.host.getAttribute("data-minimized"), "");
    assert.ok((await view.host.boundingBox()).width < maximized.width);
    assert.equal(await view.notice.isVisible(), true);
    assert.equal(await page.evaluate(() => roomLogger.start()), false);
    await view.cancel.click();
    await waitForText(page, "loggerFeedback", /detection canceled/);
    assert.equal(await view.notice.isVisible(), false);
    assert.deepEqual(await view.host.boundingBox(), maximized);
    assert.equal(await page.evaluate(() => window.fetch === window.originalFetch), true);

    await view.start.click();
    await view.notice.waitFor();
    await page.clock.fastForward(300_000);
    await waitForText(page, "loggerFeedback", /timed out after five minutes/);
    assert.equal(await view.notice.isVisible(), false);
    assert.deepEqual(await view.host.boundingBox(), maximized);
    assert.equal(await page.evaluate(() => window.fetch === window.originalFetch), true);
    assert.deepEqual(requests, { controls: 0, polls: 0 });

    await view.start.click();
    await view.notice.waitFor();
    await page.locator("#thermostat").click();
    await waitForText(page, "phase", /^Recording$/);
    await waitForText(page, "total", /^1$/);
    assert.equal(await view.notice.isVisible(), false);
    assert.deepEqual(await view.host.boundingBox(), maximized);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), layoutKey), layout);
    assert.equal(await page.evaluate(() => window.fetch === window.originalFetch), true);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    assert.deepEqual(requests, { controls: 1, polls: 1 });
  });
});

test("reflects Console controls and rechecks exclusive ownership after another tab closes", async () => {
  await withControls(async (open, requests) => {
    const owner = await open();
    const observer = await open();
    const other = controls(observer);
    assert.equal(await startConsole(owner), true);
    await waitForText(owner, "phase", /^Recording$/);
    await waitForText(observer, "phase", /^In use in another tab$/);
    await waitForText(observer, "total", /^1$/);
    assert.equal(await other.start.isDisabled(), true);
    assert.equal(await startConsole(observer), false);
    await waitForText(observer, "loggerFeedback", /storage is in use in another tab/);
    assert.equal(await hasUnloadGuard(observer), false);
    assert.equal(await hasUnloadGuard(owner), true);
    await observer.evaluate(() => roomLogger.hide());
    assert.match(await other.launcher.textContent(), /In use in another tab/);

    assert.equal(await owner.evaluate(() => roomLogger.stop()), true);
    await waitForText(owner, "phase", /^Stopped$/);
    await observer.waitForFunction(selector => document.querySelector(selector)?.shadowRoot
      .querySelector("strong").textContent === "Stopped", launcher);
    await other.launcher.click();
    await waitForText(observer, "phase", /^Stopped$/);

    assert.equal(await startConsole(owner), true);
    await waitForText(observer, "phase", /^In use in another tab$/);
    await waitForText(observer, "total", /^2$/);
    await owner.close();
    await observer.clock.fastForward(5_100);
    await waitForText(observer, "phase", /^Stopped$/);
    assert.equal(await other.start.isEnabled(), true);
    await observer.evaluate(() => {
      window.confirm = () => false;
      window.pendingRestore = roomLogger.restore({
        text: () => new Promise(resolve => {
          window.finishRestore = () => resolve('{"format":"amazon-smart-thermostat-logger","version":1,"measurements":[]}');
        }),
      });
    });
    const viewer = await open();
    await waitForText(viewer, "phase", /^In use in another tab$/);
    assert.equal(await controls(viewer).start.isDisabled(), true);
    assert.equal(await observer.evaluate(() => { window.finishRestore(); return window.pendingRestore; }), false);
    await waitForText(viewer, "phase", /^Stopped$/);
    assert.deepEqual(requests, { controls: 0, polls: 2 });
  });
});

test("shows backoff, authorization errors and persistent IndexedDB write errors", async () => {
  await withControls(async (open, requests) => {
    const page = await open();
    const view = controls(page);
    assert.equal(await startConsole(page), true);
    await waitForText(page, "phase", /^Waiting to retry$/);
    await waitForText(page, "loggerFeedback", /429.*rate limit.*120 s/);
    await page.evaluate(() => roomLogger.hide());
    assert.match(await view.launcher.textContent(), /Waiting to retry/);
    await view.launcher.click();
    await page.clock.fastForward(121_000);
    await waitForText(page, "loggerFeedback", /Network request failed.*240 s/);
    const management = view.host.getByRole("tab", { name: "Data Management" });
    await management.click();
    await page.clock.fastForward(241_000);
    await waitForText(page, "phase", /^Sign-in required$/);
    await waitForText(page, "loggerFeedback", /authorization failed .*401/);
    assert.equal(await hasUnloadGuard(page), false);
    assert.equal(await view.host.locator("#phase").isVisible(), true);
    assert.equal(await view.host.locator("#loggerFeedback").isVisible(), true);
    await view.host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await view.host.locator("#phase").isVisible(), true);
    assert.equal(await view.host.locator("#loggerFeedback").isVisible(), false);
    assert.equal(await view.host.locator("#savedAge").isVisible(), true);
    await page.evaluate(() => roomLogger.hide());
    assert.match(await view.launcher.textContent(), /Sign-in required/);
    await view.launcher.click();
    await view.host.getByRole("button", { name: "Restore dashboard" }).click();

    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === "readings") throw new Error("Synthetic write failure");
        return add.apply(this, args);
      };
    });
    await management.click();
    assert.equal(await startConsole(page), true);
    await waitForText(page, "phase", /^Storage error$/);
    await waitForText(page, "loggerFeedback", /Cannot save measurements to IndexedDB/);
    assert.equal(await hasUnloadGuard(page), false);
    assert.equal(await view.host.locator("#phase").isVisible(), true);
    await view.host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await view.host.locator("#phase").isVisible(), true);
    await page.evaluate(() => roomLogger.hide());
    assert.match(await view.launcher.textContent(), /Storage error/);
    await page.clock.fastForward(600_000);
    await view.launcher.click();
    await view.host.getByRole("button", { name: "Restore dashboard" }).click();
    await waitForText(page, "loggerFeedback", /Cannot save measurements to IndexedDB/);
    assert.equal(await page.evaluate(() => roomLogger.count()), 0);
    assert.deepEqual(requests, { controls: 0, polls: 4 });
  }, [429, "network", 401, 200]);
});

test("retains a successful selection after authorization fails and rediscovers only after explicit change or device loss", async () => {
  await withControls(async (open, requests, measuredDevices) => {
    const page = await open();
    const view = controls(page);
    assert.equal(await startConsole(page), true);
    await waitForText(page, "total", /^1$/);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    await view.start.click();
    await waitForText(page, "phase", /^Sign-in required$/);
    await view.start.click();
    await waitForText(page, "total", /^2$/);
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);

    await view.host.getByRole("button", { name: "Change thermostat" }).click();
    await waitForText(page, "phase", /^Detecting thermostat$/);
    assert.deepEqual(requests, { controls: 0, polls: 3 });
    await page.evaluate(id => { window.testThermostat = id; }, secondEndpointId);
    await page.locator("#thermostat").click();
    await waitForText(page, "phase", /^Thermostat unavailable$/);
    await page.clock.fastForward(600_000);
    assert.deepEqual(requests, { controls: 1, polls: 4 });
    await view.start.click();
    await waitForText(page, "phase", /^Detecting thermostat$/);
    await page.locator("#thermostat").click();
    await waitForText(page, "total", /^3$/);
    assert.deepEqual(measuredDevices, [endpointId, endpointId, endpointId, secondEndpointId, secondEndpointId]);
  }, [200, 401, 200, 404, 200]);
});

test("Chrome warns before the first reading and during backoff even with the dashboard closed", async () => {
  let replyToFirstPoll;
  const firstPoll = new Promise(resolve => { replyToFirstPoll = resolve; });
  await withControls(async (open, requests) => {
    const page = await open();
    const view = controls(page);
    assert.equal(await hasUnloadGuard(page), false);
    await Promise.all([
      page.waitForRequest(request => request.method() === "POST"
        && request.postDataJSON()?.[0]?.operationName === "ReadEnvironment"),
      view.start.click(),
    ]);
    await waitForText(page, "phase", /^Starting…$/);
    await cancelTabClose(page);
    assert.equal(await page.evaluate(() => roomLogger.count()), 0);
    replyToFirstPoll();
    await waitForText(page, "total", /^1$/);
    await view.host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await hasUnloadGuard(page), true);
    await view.host.getByRole("button", { name: "Close dashboard" }).click();
    await view.launcher.waitFor();

    await page.clock.fastForward(61_000);
    await page.waitForFunction(selector => /Waiting to retry/.test(document.querySelector(selector)?.shadowRoot.textContent), launcher);
    await cancelTabClose(page);
    assert.equal(requests.polls, 2);
    await page.clock.fastForward(121_000);
    await page.waitForFunction(async () => await roomLogger.count() === 2);
    assert.equal(requests.polls, 3);
    await view.launcher.click();
    await view.host.getByRole("button", { name: "Restore dashboard" }).click();
    await view.stop.click();
    await waitForText(page, "phase", /^Stopped$/);
    assert.equal(await hasUnloadGuard(page), false);
    const unexpectedDialogs = [];
    page.on("dialog", async dialog => {
      unexpectedDialogs.push(dialog.type());
      await dialog.accept();
    });
    await page.reload();
    assert.deepEqual(unexpectedDialogs, []);
  }, [async route => { await firstPoll; return route.fulfill({ json: sample }); }, 503],
  [completeList([endpointId, "Synthetic thermostat"])]);
});

test("accepting Chrome's reload warning ends recording and preserves saved measurements", async () => {
  await withControls(async (open, requests) => {
    const page = await open();
    await controls(page).start.click();
    await waitForText(page, "total", /^1$/);
    const saved = await page.evaluate(() => roomLogger.data());
    const acceptWarning = async () => {
      const dialog = await page.waitForEvent("dialog", { timeout: 5_000 });
      assert.equal(dialog.type(), "beforeunload");
      await dialog.accept();
    };
    await Promise.all([acceptWarning(), page.reload()]);
    assert.equal(await page.locator(dashboard).count(), 0);
    await page.addScriptTag({ path: script });
    await waitForText(page, "phase", /^Stopped$/);
    await waitForText(page, "total", /^1$/);
    await page.clock.fastForward(600_000);
    assert.deepEqual(await page.evaluate(() => roomLogger.data()), saved);
    assert.deepEqual(requests, { controls: 0, polls: 1 });
  }, [], [completeList([endpointId, "Synthetic thermostat"])]);
});

test("pasting on another origin gives guidance and leaves the page idle", async () => {
  await withControls(async (open, requests) => {
    const page = await open({ target: wrongPage, install: false });
    const warning = page.waitForEvent("console", message => message.type() === "warning");
    await page.addScriptTag({ path: script });
    assert.match((await warning).text(), /Open https:\/\/alexa\.amazon\.com and paste the logger there/);
    assert.equal(await page.locator(dashboard).count(), 0);
    assert.equal(await page.locator(launcher).count(), 0);
    assert.equal(await page.evaluate(() => roomLogger.status().phase), "idle");
    await assert.rejects(startConsole(page), /Run this logger on https:\/\/alexa\.amazon\.com/);
    assert.deepEqual(requests, { controls: 0, polls: 0 });
  });
});
