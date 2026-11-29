"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chromium } = require("playwright");
const sample = require("./alexa-response.json");

test("shows, updates and tears down the dashboard without its own requests", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1000, height: 900 } });
    const page = await context.newPage();
    await page.clock.install();
    const messages = [];
    page.on("pageerror", error => messages.push(error.message));
    const origin = "https://alexa.amazon.com";
    const documentUrl = origin + "/offline-dashboard-test";
    let polls = 0;
    let diagnostics = 0;
    const unexpected = [];
    await context.route("**/*", route => {
      const url = route.request().url();
      if (url === documentUrl) {
        return route.fulfill({ contentType: "text/html", body: '<button id="page-control">Page control</button>' });
      }
      if (url === origin + "/nexus/v1/graphql" && route.request().method() === "POST") {
        const [{ operationName }] = route.request().postDataJSON();
        if (operationName === "ReadEnvironmentMetadata") {
          diagnostics++;
          return route.fulfill({ json: sample });
        }
        assert.equal(operationName, "ReadEnvironment");
        const batch = structuredClone(sample);
        batch[0].data.endpoint.features[1].properties[0].primaryHeaterStageValue.value = "STAGE_3";
        batch[0].data.endpoint.features[0].properties[1].temperature.value = 73 + polls;
        polls++;
        return route.fulfill({ json: batch });
      }
      unexpected.push(url);
      return route.abort();
    });
    await page.goto(documentUrl);
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    await page.evaluate(async () => {
      const now = Date.now();
      const rows = [
        [-7_600_000, null], [-300_000, "STAGE_1"], [-240_000, "STAGE_2"], [-180_000, "OFF"],
        [-120_000, '<img src="https://invalid.test/synthetic">'],
      ].map(([offset, heater_raw], index) => {
        const timestamp = new Date(now + offset).toISOString();
        return { timestamp, heater_raw, temperature: 68 + index, temperature_scale: "FAHRENHEIT",
          temperature_sample: timestamp, humidity: 40 + index, humidity_sample: timestamp };
      });
      window.confirm = () => true;
      await roomLogger.restore(JSON.stringify({ format: "amazon-smart-thermostat-logger", version: 1, measurements: rows }));
      document.getElementById("page-control").addEventListener("click", () => { window.pageClicked = true; });
    });
    const host = page.locator("[data-room-logger-dashboard]");
    assert.deepEqual(await page.evaluate(() => [roomLogger.show(), roomLogger.show()]), [false, false]);
    await host.locator("#heater").waitFor();
    await page.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("total").textContent === "5");
    assert.equal(await host.count(), 1);
    assert.equal(await host.locator("#heater").textContent(), "UNKNOWN");
    assert.equal(await host.locator("img").count(), 0);
    assert.match(await host.locator("#raw").textContent(), /^<img/);
    assert.equal(await host.locator("#visible-STAGE_1-time").textContent(), "1.0 min");
    assert.equal(await host.locator("#visible-STAGE_2-duty").textContent(), "33.3%");
    assert.equal(await host.locator("#stageChanges").textContent(), "1");
    assert.equal(await host.locator("#coverage").textContent(), "5.0%");
    assert.equal(await host.locator("#total").textContent(), "5");
    assert.ok(await host.locator("canvas").evaluate(canvas => canvas.width > 100));
    await host.getByRole("combobox", { name: "Display range" }).selectOption("all");
    await page.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("coverage").textContent === "2.4%");
    await page.locator("#page-control").click();
    assert.equal(await page.evaluate(() => window.pageClicked), true);
    assert.equal(polls, 0);
    assert.deepEqual(unexpected, []);

    await page.evaluate(() => roomLogger.start({ endpointId: "synthetic-device", intervalMs: 60_000, verbose: false }));
    await page.waitForFunction(() => Number(document.querySelector("aside").shadowRoot.getElementById("total").textContent) >= 6);
    assert.equal(await host.locator("#phase").textContent(), "Recording");
    assert.equal(await host.locator("#heater").textContent(), "ON · Stage 3");
    assert.equal(await host.locator("#raw").textContent(), "STAGE_3");
    await selectChartRange(page, host, 0.90, 0.985);
    await host.locator("#zoomControls").waitFor();
    const zoom = await host.locator("#viewBounds time").evaluateAll(elements => elements.map(node => node.dateTime));
    const previousCount = await page.evaluate(() => roomLogger.count());
    await page.clock.fastForward(61_000);
    await page.waitForFunction(async before => await roomLogger.count() > before, previousCount);
    await page.waitForFunction(before => Number(document.querySelector("aside").shadowRoot
      .getElementById("total").textContent) > before, previousCount);
    assert.deepEqual(await host.locator("#viewBounds time").evaluateAll(elements => elements.map(node => node.dateTime)), zoom);
    assert.equal(await host.locator("#latestLabel").isVisible(), true);
    assert.equal(await host.locator("#phase").textContent(), "Recording");
    assert.match(await host.locator("#savedAge").textContent(), /^Last recorded /);
    assert.equal(await host.locator("#heater").textContent(), "ON · Stage 3");
    await page.waitForFunction(async selector => {
      const [latest] = await roomLogger.recent(1);
      return document.querySelector(selector).shadowRoot.getElementById("temp").textContent === latest.temperature + "°F";
    }, dashboardSelector);
    await host.getByRole("button", { name: "Reset zoom" }).click();
    await host.locator("#zoomControls").waitFor({ state: "hidden" });

    await page.evaluate(() => {
      window.chartDraws = 0;
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (...args) {
        window.chartDraws++;
        return getContext.apply(this, args);
      };
    });
    await host.getByRole("tab", { name: "Data Management" }).click();
    assert.equal(await host.locator("canvas").isVisible(), false);
    const beforeTabPolling = await page.evaluate(() => roomLogger.count());
    const draws = await page.evaluate(() => window.chartDraws);
    await page.clock.fastForward(61_000);
    await page.waitForFunction(async before => await roomLogger.count() > before, beforeTabPolling);
    assert.equal(await page.evaluate(() => window.chartDraws), draws);
    await host.getByRole("tab", { name: "Monitor" }).click();
    await page.waitForFunction(before =>
      Number(document.querySelector("aside").shadowRoot.getElementById("total").textContent) > before,
    beforeTabPolling);

    const diagnosticTab = await context.newPage();
    await diagnosticTab.goto(documentUrl);
    await diagnosticTab.addScriptTag({ path: require.resolve("../tools/thermostat-diagnostic.js") });
    const outcome = await diagnosticTab.evaluate(() => thermostatDiagnostic.run("01", { endpointId: "synthetic-device" }));
    assert.equal(outcome.status, "ok");
    assert.equal(diagnostics, 1);
    await diagnosticTab.close();
    assert.equal(await page.evaluate(() => roomLogger.status().phase), "running");

    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "thermostat_dashboard_layout") throw new Error("Synthetic layout quota error");
        return save.call(this, key, value);
      };
    });
    const countBeforeMinimize = await page.evaluate(() => roomLogger.count());
    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await host.locator("#observedStages").isVisible(), false);
    await page.clock.fastForward(61_000);
    await page.waitForFunction(async count => await roomLogger.count() > count, countBeforeMinimize);
    await host.getByRole("button", { name: "Restore dashboard" }).click();
    assert.equal(await page.evaluate(() => roomLogger.status().phase), "running");

    await host.getByRole("button", { name: "Close dashboard" }).click();
    assert.equal(await host.count(), 0);
    const countOnClose = await page.evaluate(() => roomLogger.count());
    await page.clock.fastForward(61_000);
    await page.waitForFunction(async count => await roomLogger.count() > count, countOnClose);
    await page.evaluate(() => roomLogger.stop());
    await page.waitForFunction(() => roomLogger.status().phase === "idle");
    const saved = await page.evaluate(() => roomLogger.count());
    assert.equal(saved, polls + 5);
    const callsAtStop = polls;
    assert.equal(await page.evaluate(() => roomLogger.show()), true);
    await page.waitForFunction(count => document.querySelector("aside").shadowRoot.getElementById("total").textContent === count, String(saved));
    assert.match(await host.locator("#phase").textContent(), /Stopped/);
    assert.deepEqual(await page.evaluate(() => [roomLogger.hide(), roomLogger.hide()]), [true, false]);
    assert.equal(await host.count(), 0);
    assert.equal(polls, callsAtStop);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(messages, []);
  } finally {
    await browser.close();
  }
});

const layoutKey = "thermostat_dashboard_layout";
const dashboardSelector = "[data-room-logger-dashboard]";
const fixedTime = new Date("2025-01-01T12:30:00Z");

async function withOfflineDashboard(run, { timezoneId = "UTC", time = fixedTime } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({
      serviceWorkers: "block", viewport: { width: 1190, height: 880 }, locale: "en-US", timezoneId,
    });
    const page = await context.newPage();
    const errors = [];
    const unexpected = [];
    page.on("pageerror", error => errors.push(error.message));
    await context.route("**/*", route => {
      if (route.request().url() === "https://dashboard.invalid/") {
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Offline dashboard fixture</title>" });
      }
      unexpected.push(route.request().url());
      return route.abort();
    });
    await page.clock.setFixedTime(time);
    await page.goto("https://dashboard.invalid/");
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    const host = page.locator(dashboardSelector);
    await run(page, host);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function waitForDashboard(page, id, text) {
  await page.waitForFunction(({ selector, id, text }) => {
    return document.querySelector(selector)?.shadowRoot.getElementById(id).textContent === text;
  }, { selector: dashboardSelector, id, text });
}

async function seedHistory(page, measurements, temperature = 72, temperatureScale = "FAHRENHEIT") {
  await page.evaluate(async ({ measurements, temperature, temperatureScale }) => {
    const end = Date.now() - 12_000;
    const entries = measurements.map(([minutes, heater_raw, humidity, heater, recording, cooler_raw], index) => {
      const capture = end + minutes * 60_000;
      const row = { timestamp: new Date(capture).toISOString(), heater_raw, heater,
        temperature: Array.isArray(temperature) ? temperature[index] : temperature,
        temperature_scale: temperatureScale, temperature_sample: new Date(capture - 600_000).toISOString(),
        humidity, humidity_sample: new Date(capture - 9_780_000).toISOString() };
      if (cooler_raw !== undefined) row.cooler_raw = cooler_raw;
      return recording ? { row, recording } : { row };
    });
    const version = entries.some(entry => Object.hasOwn(entry.row, "cooler_raw")) ? 3 : entries.some(entry => entry.recording) ? 2 : 1;
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await roomLogger.restore(JSON.stringify({ format: "amazon-smart-thermostat-logger", version,
        measurements: version === 1 ? entries.map(entry => entry.row) : entries }));
    }
    finally { window.confirm = confirm; }
  }, { measurements, temperature, temperatureScale });
}

async function drag(page, locator, dx, dy) {
  const rect = await locator.boundingBox();
  const x = rect.x + Math.min(38, rect.width / 2);
  const y = rect.y + rect.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

async function resizePanel(page, host, direction, dx, dy) {
  const box = await host.boundingBox();
  const x = direction.includes("w") ? box.x - 2 : direction.includes("e") ? box.x + box.width + 2
    : box.x + box.width / 2;
  const y = direction.includes("n") ? box.y - 2 : direction.includes("s") ? box.y + box.height + 2
    : box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

async function showAt(page, box) {
  await page.evaluate(({ key, box }) => {
    roomLogger.hide();
    localStorage.setItem(key, JSON.stringify({ version: 1, range: "1", minimized: false, ...box }));
    roomLogger.show();
  }, { key: layoutKey, box });
}

async function chartPoint(host, fraction) {
  const chart = host.locator("canvas");
  await chart.scrollIntoViewIfNeeded();
  const box = await chart.boundingBox();
  return { x: box.x + 58 + (box.width - 71) * fraction, y: box.y + 54 };
}

async function selectChartRange(page, host, first, last, { pan = false, outside = false, beforeRelease } = {}) {
  const a = await chartPoint(host, first);
  const b = await chartPoint(host, last);
  if (pan) await page.keyboard.down("Shift");
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, outside ? 20 : b.y, { steps: 5 });
  await beforeRelease?.();
  await page.mouse.up();
  if (pan) await page.keyboard.up("Shift");
}

async function expectZoom(host, start, end) {
  await host.locator("#zoomControls").waitFor();
  await host.locator('#viewStart[datetime="' + new Date(start).toISOString() + '"]').waitFor();
  await host.locator('#viewEnd[datetime="' + new Date(end).toISOString() + '"]').waitFor();
  await host.locator('#heatingResults[aria-busy="false"]').waitFor();
}

test("zooms in either direction, cancels selection, and navigates zoom history with exact statistics", async () => {
  await withOfflineDashboard(async (page, host) => {
    const recording = { intervalMs: 300_000, session: "00000000-0000-4000-8000-000000000001" };
    await seedHistory(page, Array.from({ length: 13 }, (_, i) => [
      i * 5 - 60, i < 6 ? "STAGE_1" : "OFF", 40 + i, undefined, recording,
    ]));
    await showAt(page, { x: 26, y: 25, width: 490, height: 700 });
    await waitForDashboard(page, "total", "13");
    const end = fixedTime.getTime() - 12_000;
    const at = minutes => end + minutes * 60_000;
    const a = await chartPoint(host, 0.25);
    const b = await chartPoint(host, 0.75);
    await page.mouse.move(a.x, a.y);
    await host.locator("#crosshair").waitFor();
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 5 });
    await host.locator("#zoomSelection").waitFor();
    assert.equal(await host.locator("#tooltip").isVisible(), false);
    const canvasHeight = await host.locator("canvas").evaluate(canvas => canvas.clientHeight);
    assert.equal((await host.locator("#zoomSelection").boundingBox()).height, canvasHeight - 28 - 30);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.equal(await host.count(), 1);
    assert.equal(await host.locator("#zoomSelection").isVisible(), false);
    assert.equal(await host.locator("#zoomControls").isVisible(), false);
    await selectChartRange(page, host, 0.25, 0.255);
    assert.equal(await host.locator("#zoomControls").isVisible(), false);

    await selectChartRange(page, host, 0.25, 0.75, { outside: true });
    await expectZoom(host, at(-45), at(-15));
    await waitForDashboard(page, "on", "15.0 min");
    assert.equal(await host.locator("#duty").textContent(), "50.0%");
    assert.equal(await host.locator("#fullCoverage").textContent(), "100.0%");
    assert.equal(await host.locator("#cycleCount").textContent(), "0");
    assert.equal(await host.locator("#details-STAGE_1-time").textContent(), "15.0 min");
    assert.equal(await host.locator("#humidity").textContent(), "52%");
    assert.match(await host.locator("#viewEnd").textContent(), /UTC/);

    await selectChartRange(page, host, 0.8, 0.2);
    await expectZoom(host, at(-39), at(-21));
    await waitForDashboard(page, "on", "9.0 min");
    const chart = host.locator("canvas");
    assert.deepEqual(await readTraceColors(chart, 0.0125), { temperature: true, humidity: true, heat: true });
    assert.deepEqual(await readTraceColors(chart, 0.9875), { temperature: true, humidity: true, heat: false });
    const right = await chartPoint(host, 0.9875);
    await page.mouse.move(right.x, right.y);
    await waitForDashboard(page, "hoverValues", "Temperature 72°F · RH 48%");
    await host.getByRole("button", { name: "Zoom back" }).click();
    await expectZoom(host, at(-45), at(-15));

    await selectChartRange(page, host, 0.4, 0.6, { pan: true, beforeRelease: async () => {
      await host.locator("#historyPending").waitFor();
      await host.locator("#statsPending").waitFor();
      assert.equal(await host.locator("#coverageWarning").isVisible(), false);
      assert.equal(await host.locator("#fullCoverage").textContent(), "100.0%");
    } });
    await expectZoom(host, at(-51), at(-21));
    await waitForDashboard(page, "on", "21.0 min");
    const before = await host.boundingBox();
    await drag(page, host.locator("header"), 25, 20);
    await resizePanel(page, host, "e", 30, 0);
    assert.ok((await host.boundingBox()).width > before.width);
    await expectZoom(host, at(-51), at(-21));
    await host.getByRole("tab", { name: "Data Management" }).click();
    assert.equal(await host.locator("#zoomControls").isVisible(), false);
    await host.getByRole("button", { name: "Maximize dashboard" }).click();
    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await host.locator("#zoomControls").isVisible(), false);
    await host.getByRole("button", { name: "Restore dashboard" }).click();
    await host.getByRole("tab", { name: "Monitor" }).click();
    await expectZoom(host, at(-51), at(-21));
    await host.getByRole("button", { name: "Reset zoom" }).click();
    await host.locator("#zoomControls").waitFor({ state: "hidden" });
    await waitForDashboard(page, "on", "30.0 min");

    await selectChartRange(page, host, 0.25, 0.75);
    await host.locator("#zoomControls").waitFor();
    const middle = await chartPoint(host, 0.5);
    await page.mouse.dblclick(middle.x, middle.y);
    await host.locator("#zoomControls").waitFor({ state: "hidden" });
  });
});

test("wheel zoom keeps the pointer anchored, coalesces reads, and rejects a stale historical read", async () => {
  await withOfflineDashboard(async (page, host) => {
    const end = fixedTime.getTime() - 12_000;
    await seedHistory(page, Array.from({ length: 61 }, (_, i) => [i - 60, "OFF", 42]));
    await showAt(page, { x: 26, y: 25, width: 490, height: 700 });
    await waitForDashboard(page, "total", "61");
    await page.evaluate(() => {
      window.zoomReads = [];
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (range, ...args) {
        window.zoomReads.push([range.lower[0], range.upper[0]]);
        const request = getAll.call(this, range, ...args);
        if (window.holdNextZoom) {
          window.holdNextZoom = false;
          Object.defineProperty(request, "onsuccess", { set(handler) {
            request.addEventListener("success", () => { window.releaseOldZoom = handler; }, { once: true });
          } });
        }
        return request;
      };
    });
    const anchor = await chartPoint(host, 0.25);
    await page.mouse.move(anchor.x, anchor.y);
    await Promise.all(Array.from({ length: 8 }, () => page.mouse.wheel(0, -24)));
    await host.locator("#zoomControls").waitFor();
    const readBounds = () => host.locator("#viewBounds time").evaluateAll(elements => elements.map(node => Date.parse(node.dateTime)));
    const [start, stop] = await readBounds();
    assert.ok(stop - start < 3_600_000);
    assert.ok(Math.abs(start + (stop - start) / 4 - (end - 45 * 60_000)) <= 10_000);
    assert.deepEqual(await page.evaluate(() => window.zoomReads), [[start, stop]]);
    const wheelOut = await chartPoint(host, 0.25);
    await page.mouse.move(wheelOut.x, wheelOut.y);
    await page.evaluate(() => {
      const schedule = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        if (callback.name === "finishWheel") {
          window.commitWheel = callback;
          return schedule(callback, 10_000, ...args);
        }
        return schedule(callback, delay, ...args);
      };
    });
    await page.mouse.wheel(0, 90);
    await host.locator("#historyPending").waitFor();
    await host.locator("#statsPending").waitFor();
    assert.equal(await host.locator("#coverageWarning").isVisible(), false);
    assert.equal(await host.locator("#fullCoverage").textContent(), "100.0%");
    assert.equal((await page.evaluate(() => window.zoomReads)).length, 1);
    await page.evaluate(() => window.commitWheel());
    await page.waitForFunction(previous => {
      const root = document.querySelector("aside").shadowRoot;
      return Date.parse(root.getElementById("viewEnd").dateTime) - Date.parse(root.getElementById("viewStart").dateTime) > previous
        && window.zoomReads.length === 2;
    }, stop - start);

    await page.evaluate(() => { window.holdNextZoom = true; });
    await selectChartRange(page, host, 0.25, 0.75);
    await page.waitForFunction(() => Boolean(window.releaseOldZoom));
    await selectChartRange(page, host, 0.4, 0.6, { pan: true });
    await page.waitForFunction(() => window.zoomReads.length === 4);
    await host.getByRole("combobox", { name: "Display range" }).selectOption("6");
    await host.locator("#zoomControls").waitFor({ state: "hidden" });
    await page.evaluate(() => window.releaseOldZoom());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await host.locator("#zoomControls").isVisible(), false);
    await waitForDashboard(page, "fullCoverage", "100.0%");
    assert.equal((await page.evaluate(() => window.zoomReads)).length, 5);
    await page.evaluate(() => {
      const schedule = window.setTimeout;
      const cancel = window.clearTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        const id = schedule(callback, callback.name === "finishWheel" ? 10_000 : delay, ...args);
        if (callback.name === "finishWheel") window.pendingWheel = id;
        return id;
      };
      window.clearTimeout = id => {
        if (id === window.pendingWheel) window.pendingWheel = null;
        cancel(id);
      };
    });
    const afterReset = await chartPoint(host, 0.5);
    await page.mouse.move(afterReset.x, afterReset.y);
    await page.mouse.wheel(0, -80);
    await page.waitForFunction(() => Boolean(window.pendingWheel));
    assert.equal(await page.evaluate(() => roomLogger.hide()), true);
    assert.equal(await page.evaluate(() => window.pendingWheel), null);
  });
});

test("formats heating totals and keeps comparison statistics in minutes on wide and narrow panels", async () => {
  await withOfflineDashboard(async (page, host) => {
    const recording = { intervalMs: 60_000, session: "00000000-0000-4000-8000-000000000001" };
    await seedHistory(page, Array.from({ length: 1956 }, (_, index) => [
      index - 1955, index < 142 ? "STAGE_1" : index < 1955 ? "STAGE_2" : "OFF", 44, undefined, recording,
    ]));
    await showAt(page, { x: 25, y: 26, width: 660, height: 740, range: "all" });
    await waitForDashboard(page, "on", "1 d 8 h 35 min");
    await waitForDashboard(page, "visible-STAGE_1-time", "2 h 22 min");
    assert.equal(await host.locator("#meanOn").textContent(), "—");
    assert.equal(await host.locator("#meanOff").textContent(), "—");
    const cols = () => host.locator("#stats").evaluate(node => getComputedStyle(node).gridTemplateColumns.split(" ").length);
    assert.equal(await cols(), 4);
    await page.setViewportSize({ width: 420, height: 800 });
    await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().width <= 420);
    assert.equal(await cols(), 2);

    await seedHistory(page, [[-7, "OFF", 44], [-6, "STAGE_1", 44], [-5, "STAGE_1", 44], [-4, "OFF", 44],
      [-3, "OFF", 44], [-2, "STAGE_1", 44], [-1, "STAGE_1", 44], [0, "OFF", 44]]);
    await waitForDashboard(page, "on", "4.0 min");
    assert.equal(await host.locator("#meanOn").textContent(), "2.0 min");
    assert.equal(await host.locator("#meanOff").textContent(), "2.0 min");
  });
});

test("uses a single viewport-clamped help popup for hover, click, focus, and dismissal", async () => {
  await withOfflineDashboard(async (page, host) => {
    await page.setViewportSize({ width: 500, height: 920 });
    await seedHistory(page, [[-2, "STAGE_1", 43], [-1, "OFF", 44], [0, "OFF", 42]]);
    await showAt(page, { x: 112, y: 50, width: 380, height: 850 });
    await waitForDashboard(page, "total", "3");
    assert.deepEqual(await host.locator(".info-button:visible").evaluateAll(buttons => buttons.map(button => button.ariaLabel)),
      ["About Latest readings", "About Waveform Viewer", "About HVAC statistics"]);
    const help = host.getByRole("button", { name: "About Waveform Viewer" });
    const tip = host.locator("#dashboardInfo");
    await help.hover();
    await tip.waitFor();
    assert.match(await tip.textContent(), /Shift \+ drag to pan/);
    assert.match(await tip.textContent(), /Blank gaps mark interrupted observations/);
    assert.deepEqual(await tip.evaluate(node => {
      const { fontSize, lineHeight } = getComputedStyle(node);
      return { fontSize, lineHeight, paragraphs: node.querySelectorAll("p").length };
    }), { fontSize: "14px", lineHeight: "21px", paragraphs: 3 });
    assert.ok(fits(await tip.boundingBox(), page.viewportSize()));
    assert.equal(await tip.getAttribute("data-scrollable"), null);
    await page.keyboard.press("Escape");
    await tip.waitFor({ state: "hidden" });
    assert.equal(await host.count(), 1);

    await help.click();
    await tip.waitFor();
    await page.mouse.move(4, 4);
    assert.equal(await tip.isVisible(), true);
    await page.mouse.click(4, 4);
    await tip.waitFor({ state: "hidden" });
    await host.getByRole("button", { name: "About Latest readings" }).focus();
    await tip.waitFor();
    assert.match(await tip.textContent(), /Polling interval.*\nSensor reading age.*\nHVAC status.*Primary heating and cooling states reported by Alexa/);
    assert.deepEqual(await tip.locator("strong").allTextContents(), ["Polling interval", "Sensor reading age", "HVAC status"]);
    await page.keyboard.press("Escape");
    assert.equal(await host.count(), 1);

    await host.getByRole("button", { name: "About HVAC statistics" }).click();
    await tip.waitFor();
    assert.match(await tip.textContent(), /Duty cycle.*\nEstimated ON time.*\nAvg\. ON\/OFF duration.*\nCompleted cycles/);
    await page.keyboard.press("Escape");

    await help.click();
    await selectChartRange(page, host, 0.15, 0.8);
    await host.locator("#zoomControls").waitFor();
    assert.equal(await tip.isVisible(), false);
    await host.getByRole("tab", { name: "Data Management" }).click();
    assert.equal(await host.locator(".info-button:visible").count(), 2);
    await host.getByRole("button", { name: "About Storage Summary" }).focus();
    await tip.waitFor();
    assert.match(await tip.textContent(), /Estimated data size.*metadata and disk usage.*\nHistory span.*\nEstimated daily growth/);
    await page.keyboard.press("Escape");
    assert.equal(await host.count(), 1);

    const recovery = host.locator("#recovery");
    await recovery.getByRole("button", { name: "About website storage in Advanced / Recovery" }).click();
    await tip.waitFor();
    assert.match(await tip.textContent(), /Website storage used.*Alexa Web data.*\nWebsite storage limit/);
    assert.equal(await recovery.evaluate(node => node.open), false);
    await page.keyboard.press("Escape");
    await recovery.locator("summary").click();
    assert.equal(await recovery.evaluate(node => node.open), true);
  });
});

test("keeps long help inside a short viewport and scrollable to its last line", async () => {
  await withOfflineDashboard(async (page, host) => {
    await page.setViewportSize({ width: 230, height: 138 });
    await seedHistory(page, [[-1, "STAGE_1", 43], [0, "OFF", 43]]);
    await page.evaluate(() => roomLogger.show());
    await waitForDashboard(page, "total", "2");
    assert.ok((await host.locator("#monitor").boundingBox()).height >= 30);
    const help = host.getByRole("button", { name: "About Waveform Viewer" });
    const tip = host.locator("#dashboardInfo");
    await help.scrollIntoViewIfNeeded();
    await help.click();
    await tip.waitFor();
    const box = await tip.boundingBox();
    assert.ok(fits(box, page.viewportSize()));
    assert.ok(box.width >= 210);
    assert.ok(await tip.evaluate(node => node.scrollHeight > node.clientHeight));
    await page.keyboard.press("ArrowDown");
    assert.ok(await tip.evaluate(node => node.scrollTop > 0));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1000);
    await page.waitForFunction(selector => {
      const tip = document.querySelector(selector).shadowRoot.getElementById("dashboardInfo");
      return !tip.hidden && tip.scrollTop + tip.clientHeight >= tip.scrollHeight - 1;
    }, dashboardSelector);
    assert.match(await tip.textContent(), /Hover shows actual observations\.$/);
    await page.keyboard.press("Escape");
    await tip.waitFor({ state: "hidden" });
    assert.equal(await host.count(), 1);
  });
});

test("keeps 12px axis labels clear across widths, DST, year changes and seconds", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, Array.from({ length: 33 }, (_, i) => [(i - 32) * 1440, "OFF", 44]));
    await page.evaluate(() => {
      window.axis = { frames: 0, labels: [], readings: [] };
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (...args) {
        window.axis.frames++;
        window.axis.labels = [];
        window.axis.readings = [];
        return getContext.apply(this, args);
      };
      const fill = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
        const width = this.measureText(text).width;
        if (y === this.canvas.clientHeight - 6) window.axis.labels.push({ text, x, width, font: this.font });
        if (this.textAlign === "right") window.axis.readings.push({ y, x, width: Math.min(width, maxWidth), font: this.font });
        return fill.apply(this, arguments);
      };
      roomLogger.show();
    });
    async function readLabels() {
      const { labels, readings } = await page.evaluate(() => window.axis);
      assert.ok(labels.length > 0);
      assert.ok(labels.every(label => label.font.startsWith("12px")));
      assert.equal(new Set(labels.map(label => label.text)).size, labels.length);
      for (let i = 1; i < labels.length; i++) {
        assert.ok(labels[i - 1].x + labels[i - 1].width / 2 <= labels[i].x - labels[i].width / 2);
      }
      const ordered = readings.sort((a, b) => a.y - b.y);
      for (const [i, label] of ordered.entries()) {
        assert.ok(label.font.startsWith("12px") && label.x - label.width >= 0);
        if (i > 0) assert.ok(label.y - ordered[i - 1].y >= 14.9);
      }
      return labels.map(label => label.text);
    }
    const range = host.getByRole("combobox", { name: "Display range" });
    for (const width of [980, 365]) {
      await page.setViewportSize({ width, height: 820 });
      await page.waitForFunction(expected => document.querySelector("aside").getBoundingClientRect().width === expected,
        Math.min(560, width - 20));
      for (const size of ["24", "72", "168", "720", "all"]) {
        const previous = await page.evaluate(() => window.axis.frames);
        await range.selectOption(size);
        await page.waitForFunction(previous => window.axis.frames > previous && document.querySelector("aside").shadowRoot
          .getElementById("heatingResults").getAttribute("aria-busy") === "false", previous);
        if (size === "24") await page.waitForFunction(() => window.axis.labels.some(label => /PST|PDT/.test(label.text)));
        await readLabels();
      }
    }
    await page.clock.setFixedTime(new Date("2026-01-01T20:00:00Z"));
    await seedHistory(page, [[-2880, "OFF", 44], [0, "OFF", 44]]);
    await waitForDashboard(page, "total", "2");
    await page.waitForFunction(() => window.axis.labels.some(label => label.text.includes("2025")));
    assert.ok((await readLabels()).some(label => label.includes("2025")));
    await seedHistory(page, [[-1, "OFF", 44], [0, "OFF", 44]]);
    await waitForDashboard(page, "fullCoverage", "100.0%");
    await selectChartRange(page, host, 0.2, 0.45);
    await host.locator('#zoomControls').waitFor();
    await page.waitForFunction(() => window.axis.labels.some(label => /\d:\d\d:\d\d/.test(label.text)));
    await readLabels();
  }, { timezoneId: "America/Los_Angeles", time: new Date("2025-11-02T20:00:00Z") });
});

test("keeps both Y-axis bounds and matches gridlines to nonoverlapping labels across chart heights", async () => {
  await withOfflineDashboard(async (page, host) => {
    await page.evaluate(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (...args) {
        window.yAxes = { height: this.clientHeight, labels: [], grid: [] };
        return getContext.apply(this, args);
      };
      const fillText = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
        if (this.textAlign === "right") {
          const metrics = this.measureText(text);
          window.yAxes.labels.push({ text, y, top: y - metrics.actualBoundingBoxAscent, bottom: y + metrics.actualBoundingBoxDescent });
        }
        return fillText.apply(this, arguments);
      };
      const lineTo = CanvasRenderingContext2D.prototype.lineTo;
      CanvasRenderingContext2D.prototype.lineTo = function (x, y) {
        if (this.strokeStyle === "#dae4e3") window.yAxes.grid.push(y);
        return lineTo.apply(this, arguments);
      };
      roomLogger.show();
    });
    const datasets = [
      { scale: "FAHRENHEIT", unit: "°F", temperature: [70.25, 71.75], humidity: [42, 45],
        short: [[68, 74], [35, 50]],
        normal: [[68, 70, 72, 74], [35, 40, 45, 50]],
        tall: [[69, 70, 71, 72, 73], [38, 40, 42, 44, 46, 48]] },
      { scale: "CELSIUS", unit: "°C", temperature: [21.3, 21.3], humidity: [50.25, 50.25],
        short: [[20, 23], [45, 50, 55]],
        normal: [[20, 21, 22, 23], [45, 50, 55]],
        tall: [[20, 20.5, 21, 21.5, 22, 22.5], [46, 48, 50, 52, 54, 56]] },
      { scale: "CELSIUS", unit: "°C", temperature: [-25.5, 45.75], humidity: [12.5, 87.5],
        short: [[-50, 100], [0, 50, 100]],
        normal: [[-50, 0, 50, 100], [0, 50, 100]],
        tall: [[-40, -20, 0, 20, 40, 60], [0, 25, 50, 75, 100]] },
    ];
    for (const { scale, unit, temperature, humidity, short, normal, tall } of datasets) {
      await seedHistory(page, humidity.map((value, i) => [i - 1, "OFF", value]), temperature, scale);
      await waitForDashboard(page, "temp", temperature.at(-1) + unit);
      for (const [height, expected] of [[218, short], [230, normal], [250, normal], [300, normal], [500, tall]]) {
        await host.locator("#chart").evaluate((chart, height) => {
          chart.style.flex = "none";
          chart.style.height = height + "px";
        }, height);
        await page.waitForFunction(height => window.yAxes?.height === height && window.yAxes.labels.length > 0, height);
        const { labels, grid } = await page.evaluate(() => window.yAxes);
        assert.deepEqual(labels.map(label => label.text),
          expected.flatMap((ticks, i) => ticks.map(value => value + (i === 0 ? unit : "%"))),
          `${scale}, ${height}px canvas, temperature ${temperature} and humidity ${humidity}`);
        assert.deepEqual(labels.map(label => label.y), grid.map(y => y + 4));
        const ordered = labels.sort((a, b) => a.y - b.y);
        for (const [i, label] of ordered.entries()) {
          assert.ok(label.top >= 0 && label.bottom <= height);
          if (i > 0) assert.ok(label.top >= ordered[i - 1].bottom);
        }
      }
    }
  });
});

test("keeps empty, single-reading, and observation-free zoom windows usable", async () => {
  await withOfflineDashboard(async (page, host) => {
    await showAt(page, { x: 26, y: 25, width: 490, height: 700 });
    await waitForDashboard(page, "empty", "No saved readings");
    assert.equal(await host.locator("canvas").isVisible(), false);
    await seedHistory(page, [[0, "OFF", 42]]);
    await waitForDashboard(page, "total", "1");
    await selectChartRange(page, host, 0.25, 0.75);
    assert.equal(await host.locator("#zoomControls").isVisible(), false);

    await seedHistory(page, [[-60, "STAGE_1", 40], [-59, "OFF", 41], [0, "OFF", 42]]);
    await waitForDashboard(page, "total", "3");
    await selectChartRange(page, host, 0.25, 0.75);
    await host.locator("#empty").waitFor();
    await waitForDashboard(page, "empty", "No observations in this range");
    await waitForDashboard(page, "coverage", "0.0%");
    assert.equal(await host.locator("#duty").textContent(), "—");
    const middle = await chartPoint(host, 0.5);
    await page.mouse.move(middle.x, middle.y);
    await waitForDashboard(page, "hoverTime", "No observations in this gap");
    await host.getByRole("button", { name: "Zoom back" }).click();
    await host.locator("#zoomControls").waitFor({ state: "hidden" });
    assert.equal(await host.locator("#empty").isVisible(), false);
    await selectChartRange(page, host, 0.001, 0.016);
    await host.locator("#zoomControls").waitFor();
    await waitForDashboard(page, "fullCoverage", "100.0%");
    assert.equal(await host.locator("#empty").isVisible(), false);
    assert.equal(await host.locator("#duty").textContent(), "100.0%");
  });
});

function fits(box, viewport) {
  return box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1;
}

test("moves and resizes the panel, persists preferences and resets via the Console", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-2, "STAGE_1", 43], [-1, "STAGE_1", 44], [0, "OFF", 45]]);
    const originalReadings = await page.evaluate(() => roomLogger.data());
    await page.evaluate(() => roomLogger.show());
    await waitForDashboard(page, "temp", "72°F");
    const original = await host.boundingBox();
    const canvas = host.locator("canvas");
    const originalChart = await canvas.boundingBox();
    await drag(page, host.locator("header"), -290, 32);
    const moved = await host.boundingBox();
    assert.ok(moved.x < original.x - 200 && moved.y > original.y + 30);

    await resizePanel(page, host, "se", 180, 135);
    const resized = await host.boundingBox();
    assert.ok(resized.width > original.width + 160 && resized.height > original.height + 60);
    await page.waitForFunction(({ selector, width, height }) => {
      const chart = document.querySelector(selector).shadowRoot.querySelector("canvas");
      return chart.width > width + 140 && chart.height > height;
    }, { selector: dashboardSelector, width: originalChart.width, height: originalChart.height });

    await drag(page, host.locator("header"), -800, -260);
    const left = await host.boundingBox();
    assert.ok(fits(left, page.viewportSize()) && left.x < 15 && left.y < 15);
    await drag(page, host.locator("header"), 1400, 800);
    const edge = await host.boundingBox();
    assert.ok(fits(edge, page.viewportSize()) && edge.x + edge.width > 1160 && edge.y + edge.height > 850);

    await page.setViewportSize({ width: 410, height: 500 });
    await page.waitForFunction(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return box.right <= innerWidth && box.bottom <= innerHeight;
    }, dashboardSelector);
    assert.ok(fits(await host.boundingBox(), page.viewportSize()));
    await page.setViewportSize({ width: 1190, height: 880 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.6 });
    await page.waitForFunction(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      const view = visualViewport;
      return view.scale > 1 && box.left >= view.offsetLeft && box.top >= view.offsetTop
        && box.right <= view.offsetLeft + view.width + 1 && box.bottom <= view.offsetTop + view.height + 1;
    }, dashboardSelector);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await cdp.detach();
    await page.waitForFunction(({ selector, expected }) => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return visualViewport.scale === 1 && ["x", "y", "width", "height"].every(key => box[key] === expected[key]);
    }, { selector: dashboardSelector, expected: edge });
    const range = host.getByRole("combobox", { name: "Display range" });
    await range.selectOption("12");
    const beforeMinimize = await host.boundingBox();
    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    const mini = await host.boundingBox();
    assert.ok(mini.height < 130 && mini.width < beforeMinimize.width);
    assert.equal(await host.locator("[data-resize]:visible").count(), 0);
    assert.equal(await canvas.isVisible(), false);
    assert.equal(await host.locator("#temp").isVisible(), true);
    const persisted = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
    assert.equal(persisted.range, "12");
    assert.equal(persisted.minimized, true);

    await page.reload();
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    await page.evaluate(() => roomLogger.show());
    await host.getByRole("button", { name: "Restore dashboard" }).click();
    await waitForDashboard(page, "temp", "72°F");
    assert.deepEqual(await host.boundingBox(), beforeMinimize);
    assert.equal(await range.inputValue(), "12");
    const details = host.locator("#details");
    assert.equal(await details.evaluate(node => node.open), false);
    await host.locator("#details > summary").click();
    assert.equal(await details.evaluate(node => node.open), true);
    assert.equal(await details.getByRole("button", { name: "Reset layout" }).count(), 0);
    await host.locator("#details > summary").click();
    assert.equal(await details.evaluate(node => node.open), false);
    await page.evaluate(key => {
      roomLogger.hide();
      localStorage.removeItem(key);
      roomLogger.show();
    }, layoutKey);
    assert.deepEqual(await host.boundingBox(), original);
    assert.equal(await range.inputValue(), "1");
    assert.deepEqual(await page.evaluate(() => roomLogger.data()), originalReadings);
  });
});

function readTraceColors(chart, fraction) {
  return chart.evaluate((canvas, fraction) => {
    const scale = canvas.width / canvas.clientWidth;
    const x = Math.round((58 + (canvas.clientWidth - 71) * fraction) * scale);
    const colors = canvas.getContext("2d").getImageData(x, 0, 1, canvas.height).data;
    const includes = matches => colors.some((red, i) => i % 4 === 0 && matches(red, colors[i + 1], colors[i + 2]));
    return { temperature: includes((r, g, b) => b - r > 70 && b > g + 22),
      humidity: includes((r, g, b) => g - r > 60 && Math.abs(g - b) < 18),
      heat: includes((r, g, b) => r === 248 && g === 236 && b === 219) };
  }, fraction);
}

test("shows heating and cooling independently across legacy rows, stages, gaps, sessions, and zoom edges", async () => {
  await withOfflineDashboard(async (page, host) => {
    const recording = { intervalMs: 60_000, session: "00000000-0000-4000-8000-000000000001" };
    const nextSession = { ...recording, session: "00000000-0000-4000-8000-000000000002" };
    const values = [
      [-12, "STAGE_1"], [-11, "OFF"], [-10, "STAGE_1", "STAGE_1"], [-9, "OFF", "STAGE_2"],
      [-8, "OFF", "UNKNOWN"], [-7, "OFF", "OFF"], [-6, "STAGE_1", "STAGE_1"],
      [-5, "OFF", "STAGE_2"], [-4, "OFF", "OFF"], [-1, "OFF", "STAGE_1"], [0, "OFF", "OFF"],
    ];
    await seedHistory(page, values.map(([time, heat, cool]) =>
      [time, heat, 44, undefined, time >= -5 ? nextSession : recording, cool]));
    await showAt(page, { x: 26, y: 25, width: 640, height: 780, range: "all" });
    await waitForDashboard(page, "duty", "25.0%");
    assert.equal(await host.locator("#heater").textContent(), "OFF");
    assert.equal(await host.locator("#cooler").textContent(), "OFF");
    assert.equal(await host.locator("#coolUnrecorded").isVisible(), true);

    const chart = host.locator("canvas");
    const timelineColors = fraction => chart.evaluate((canvas, fraction) => {
      const scale = canvas.width / canvas.clientWidth;
      const x = Math.round((58 + (canvas.clientWidth - 71) * fraction) * scale);
      return [53, 37].map(offset => Array.from(canvas.getContext("2d")
        .getImageData(x, Math.round((canvas.clientHeight - offset) * scale), 1, 1).data).slice(0, 3));
    }, fraction);
    assert.deepEqual(await timelineColors(2.5 / 12), [[196, 124, 50], [55, 133, 186]]);
    assert.deepEqual(await timelineColors(5.5 / 12), [[129, 149, 152], [129, 149, 152]]);
    const point = await chartPoint(host, 2 / 12);
    await page.mouse.move(point.x, point.y);
    await waitForDashboard(page, "hoverHeat", "Heating: ON · Stage 1");
    await waitForDashboard(page, "hoverCool", "Cooling: ON · Stage 1");
    const unknown = await chartPoint(host, 4 / 12);
    await page.mouse.move(unknown.x, unknown.y);
    await waitForDashboard(page, "hoverCool", "Cooling: UNKNOWN");

    const select = host.getByRole("combobox", { name: "Statistics type" });
    await select.selectOption("cooler");
    await waitForDashboard(page, "duty", "80.0%");
    await waitForDashboard(page, "on", "4.0 min");
    await waitForDashboard(page, "coverage", "41.7%");
    await waitForDashboard(page, "stageChanges", "1");
    assert.equal(await host.locator("#observedStages").isVisible(), true);
    await selectChartRange(page, host, 3.1 / 12, 3.9 / 12);
    await host.locator("#zoomControls").waitFor();
    await host.locator('#heatingResults[aria-busy="false"]').waitFor();
    await waitForDashboard(page, "duty", "100.0%");
    await waitForDashboard(page, "on", "0.8 min");
    assert.equal(await host.locator("#observedStages").isVisible(), false);

    await page.setViewportSize({ width: 410, height: 650 });
    await host.getByRole("button", { name: "Maximize dashboard" }).click();
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, width: 410, height: 650 });
    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await host.locator("#heater").isVisible(), true);
    assert.equal(await host.locator("#cooler").isVisible(), true);
    assert.equal(await select.isVisible(), false);
    assert.ok(fits(await host.boundingBox(), page.viewportSize()));
  });
});

test("keeps cooling statistics unavailable for legacy records", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-2, "ON", 42, "ON"], [-1, "STAGE_1", 43], [0, "OFF", 44]]);
    await page.evaluate(() => roomLogger.show());
    await waitForDashboard(page, "total", "3");
    await host.getByRole("combobox", { name: "Statistics type" }).selectOption("cooler");
    await host.getByText("Cooling not recorded in this range.").waitFor();
    await waitForDashboard(page, "cooler", "Not recorded");
    await waitForDashboard(page, "duty", "—");
    await waitForDashboard(page, "fullCoverage", "—");
    assert.equal(await host.locator("#coverageWarning").isVisible(), false);
  });
});

test("uses recorded 5- and 10-minute intervals for graph traces, hover and heating estimates", async () => {
  await withOfflineDashboard(async (page, host) => {
    await page.evaluate(() => roomLogger.show());
    for (const step of [5, 10]) {
      const recording = { intervalMs: step * 60_000, session: "00000000-0000-4000-8000-000000000001" };
      await seedHistory(page, Array.from({ length: 60 / step + 1 }, (_, i) => {
        const minute = i * step - 60;
        return [minute, minute < -30 ? "STAGE_1" : "OFF", 42, undefined, recording];
      }));
      await waitForDashboard(page, "total", String(60 / step + 1));
      await waitForDashboard(page, "fullCoverage", "100.0%");
      assert.equal(await host.locator("#duty").textContent(), "50.0%");
      assert.equal(await host.locator("#on").textContent(), "30.0 min");
      const chart = host.locator("canvas");
      const rendered = await readTraceColors(chart, step / 120);
      assert.deepEqual(rendered, { temperature: true, humidity: true, heat: true });
      const box = await chart.boundingBox();
      await page.mouse.move(box.x + 58 + (box.width - 71) * step / 120, box.y + 35);
      await waitForDashboard(page, "hoverValues", "Temperature 72°F · RH 42%");
    }
  });
});

test("clips a continuous pre-window observation to the chart edge without bridging gaps or sessions", async () => {
  await withOfflineDashboard(async (page, host) => {
    const recording = { intervalMs: 300_000, session: "00000000-0000-4000-8000-000000000001" };
    const otherSession = { ...recording, session: "00000000-0000-4000-8000-000000000002" };
    // The first in-window sample is 5m 4s after the preceding reading.
    const inside = Array.from({ length: 12 }, (_, i) => [-55 + i * 5, "OFF", 42, undefined, recording]);
    const preceding = -60 - 4 / 60;
    for (const [minute, priorRecording, contiguous] of [[preceding, recording, true], [-65, recording, false],
      [preceding, otherSession, false]]) {
      await page.evaluate(() => roomLogger.hide());
      await seedHistory(page, [[minute, "STAGE_1", 63, undefined, priorRecording], ...inside]);
      await page.evaluate(() => roomLogger.show());
      await waitForDashboard(page, "total", "13");
      await waitForDashboard(page, "coverage", contiguous ? "100.0%" : "91.7%");
      assert.equal(await host.locator("#on").textContent(), contiguous ? "5.0 min" : "0.0 min");
      const chart = host.locator("canvas");
      assert.deepEqual(await readTraceColors(chart, 0.005), { temperature: contiguous, humidity: contiguous, heat: contiguous });
      const box = await chart.boundingBox();
      await page.mouse.move(box.x + 58 + (box.width - 71) * 0.005, box.y + 35);
      if (contiguous) {
        await waitForDashboard(page, "hoverValues", "Temperature 72°F · RH 63%");
      } else {
        await waitForDashboard(page, "hoverTime", "No observations in this gap");
      }
    }
  });
});

test("breaks at real outages, recording boundaries, and long gaps in legacy observations", async () => {
  await withOfflineDashboard(async (page, host) => {
    const recording = (intervalMs, lastDigit) => ({ intervalMs, session: "00000000-0000-4000-8000-00000000000" + lastDigit });
    const first = recording(60_000, 1);
    const second = recording(300_000, 2);
    const third = recording(60_000, 3);
    await seedHistory(page, [
      [-38, null, 42, "ON"], [-37, "OFF", 42], [-33, "OFF", 42],
      [-32, "STAGE_1", 42, undefined, first], [-31, "OFF", 42, undefined, first],
      [-30, "STAGE_1", 42, undefined, second], [-25, "STAGE_1", 42, undefined, second],
      [-19, "OFF", 42, undefined, second], [-7, "STAGE_1", 42, undefined, second],
      [-2, "OFF", 42, undefined, second], [-1, "STAGE_1", 42, undefined, third], [0, "OFF", 42, undefined, third],
    ]);
    await page.evaluate(() => roomLogger.show());
    await waitForDashboard(page, "coverage", "50.0%");
    assert.equal(await host.locator("#on").textContent(), "19.0 min");
    assert.equal(await host.locator("#duty").textContent(), "100.0%");
    assert.equal(await host.locator("#cycleCount").textContent(), "0");
    const chart = host.locator("canvas");
    const box = await chart.boundingBox();
    for (const minute of [-35, -32.5, -30.5, -13, -1.5]) {
      await page.mouse.move(box.x + 58 + (box.width - 71) * (minute + 38) / 38, box.y + 35);
      await waitForDashboard(page, "hoverTime", "No observations in this gap");
    }
    await host.getByRole("combobox", { name: "Polling interval" }).selectOption("600000");
    await waitForDashboard(page, "coverage", "50.0%");
    assert.equal(await host.locator("#on").textContent(), "19.0 min");
    await page.evaluate(() => roomLogger.show({ gapMinutes: 30 }));
    await waitForDashboard(page, "coverage", "60.5%");
    assert.equal(await host.locator("#on").textContent(), "19.0 min");
  });
});

test("maximizes to the viewport, persists normal bounds, and restores after reload and minimize", async () => {
  await withOfflineDashboard(async (page, host) => {
    const normal = { x: 260, y: 130, width: 510, height: 615 };
    await showAt(page, normal);
    const labels = await host.locator(".window-buttons button").evaluateAll(buttons =>
      buttons.map(button => button.getAttribute("aria-label")));
    assert.deepEqual(labels, ["Minimize dashboard", "Maximize dashboard", "Close dashboard"]);

    await host.getByRole("button", { name: "Maximize dashboard" }).click();
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
    assert.equal(await host.locator("[data-resize]:visible").count(), 0);
    const savedLayout = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
    assert.deepEqual(await savedLayout(), { version: 1, range: "1", minimized: false, maximized: true, ...normal });

    await page.setViewportSize({ width: 1360, height: 920 });
    await page.waitForFunction(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return box.width === innerWidth && box.height === innerHeight;
    }, dashboardSelector);
    await page.reload();
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    await page.evaluate(() => roomLogger.show());
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });

    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.ok((await host.boundingBox()).height < 130);
    assert.equal((await savedLayout()).maximized, true);
    await host.getByRole("button", { name: "Restore dashboard", exact: true }).click();
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
    await host.getByRole("button", { name: "Restore window size" }).click();
    assert.deepEqual(await host.boundingBox(), normal);
    assert.equal(await host.locator("[data-resize]:visible").count(), 8);
    assert.deepEqual(await savedLayout(), { version: 1, range: "1", minimized: false, maximized: false, ...normal });
  });
});

test("toggles maximization by double-click and restores under the pointer when dragged", async () => {
  await withOfflineDashboard(async (page, host) => {
    const normal = { x: 250, y: 120, width: 510, height: 615 };
    await showAt(page, normal);
    const title = host.getByRole("heading", { name: "Thermostat logger" });
    await title.dblclick();
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
    await title.dblclick();
    assert.deepEqual(await host.boundingBox(), normal);
    await title.dblclick();

    const grip = 0.4;
    const pointerX = page.viewportSize().width * grip;
    const pointerY = 20;
    await page.mouse.move(pointerX, pointerY);
    await page.mouse.down();
    await page.mouse.move(pointerX + 1, pointerY + 1);
    assert.deepEqual(await host.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
    await page.mouse.move(pointerX - 100, pointerY + 200, { steps: 8 });
    await page.mouse.up();
    const moved = { x: pointerX - 100 - normal.width * grip, y: 200, width: normal.width, height: normal.height };
    assert.deepEqual(await host.boundingBox(), moved);
    assert.equal(await host.locator("[data-resize]:visible").count(), 8);
    const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
    assert.deepEqual(stored, { version: 1, range: "1", minimized: false, maximized: false, ...moved });
  });
});

test("resizes from every edge and corner while the opposite edges stay fixed", async t => {
  await withOfflineDashboard(async (page, host) => {
    const box = { x: 300, y: 110, width: 510, height: 615 };
    for (const [direction, cursor, expected] of [
      ["n", "ns-resize", { y: 82, height: 643 }],
      ["e", "ew-resize", { width: 546 }],
      ["s", "ns-resize", { height: 643 }],
      ["w", "ew-resize", { x: 264, width: 546 }],
      ["nw", "nwse-resize", { x: 264, y: 82, width: 546, height: 643 }],
      ["ne", "nesw-resize", { y: 82, width: 546, height: 643 }],
      ["se", "nwse-resize", { width: 546, height: 643 }],
      ["sw", "nesw-resize", { x: 264, width: 546, height: 643 }],
    ]) {
      await t.test(direction, async () => {
        await showAt(page, box);
        const handle = host.locator(`[data-resize="${direction}"]`);
        assert.equal(await handle.evaluate(node => getComputedStyle(node).cursor), cursor);
        await resizePanel(page, host, direction, direction.includes("w") ? -36 : 36,
          direction.includes("n") ? -28 : 28);
        assert.deepEqual(await host.boundingBox(), { ...box, ...expected });
        const stored = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
        assert.deepEqual(stored, { version: 1, range: "1", minimized: false, maximized: false, ...box, ...expected });
      });
    }
  });
});

test("limits resizing by the viewport and size bounds and keeps the panel scrollable", async () => {
  await withOfflineDashboard(async (page, host) => {
    const box = { x: 300, y: 110, width: 510, height: 615 };
    await seedHistory(page, [[-2, "STAGE_1", 43], [-1, "STAGE_1", 44], [0, "OFF", 45]]);
    await showAt(page, box);
    await resizePanel(page, host, "nw", 600, 700);
    assert.deepEqual(await host.boundingBox(), { x: 490, y: 380, width: 320, height: 345 });
    await host.locator("#details > summary").click();
    const main = host.locator("main");
    await main.evaluate(node => { node.scrollTop = 0; });
    const scroll = await main.boundingBox();
    await page.mouse.move(scroll.x + scroll.width - 5, scroll.y + scroll.height / 2);
    await page.mouse.wheel(0, 150);
    await page.waitForFunction(selector => document.querySelector(selector).shadowRoot.querySelector("main").scrollTop > 0,
      dashboardSelector);

    await showAt(page, box);
    await resizePanel(page, host, "nw", -650, -400);
    assert.deepEqual(await host.boundingBox(), { x: 10, y: 10, width: 800, height: 715 });
    await showAt(page, box);
    await resizePanel(page, host, "se", 700, 600);
    assert.deepEqual(await host.boundingBox(), { x: 300, y: 110, width: 880, height: 760 });

    await page.setViewportSize({ width: 1600, height: 1500 });
    const spacious = { ...box, x: 150, y: 130 };
    await showAt(page, spacious);
    await resizePanel(page, host, "se", 1200, 1200);
    assert.deepEqual(await host.boundingBox(), { ...spacious, width: 1200, height: 1100 });
  });
});

test("uses a shared cursor, keeps gaps empty and applies an explicit cadence threshold", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-7, "STAGE_1", 42], [-6, "STAGE_1", 43], [-1, "OFF", 44], [0, "OFF", 46]]);
    await page.evaluate(() => {
      window.chartLabels = [];
      window.chartPaints = 0;
      window.storageReads = 0;
      const fill = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (label, ...args) {
        window.chartLabels.push(label);
        return fill.call(this, label, ...args);
      };
      const context = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (...args) {
        window.chartPaints++;
        return context.apply(this, args);
      };
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function (...args) {
        window.storageReads++;
        return read.apply(this, args);
      };
      roomLogger.show();
    });
    await waitForDashboard(page, "coverage", "28.6%");
    assert.equal(await host.locator("#coverageWarning").isVisible(), true);
    assert.equal(await host.locator("#observedStages").isVisible(), false);
    assert.equal(await host.locator("#savedAge").textContent(), "Last recorded 12s ago");
    assert.equal(await host.locator("#tempAge").textContent(), "10 min old at capture");
    assert.equal(await host.locator("#humidityAge").textContent(), "2h 43m old at capture");
    await page.clock.setFixedTime(new Date(fixedTime.getTime() + 3000));
    await waitForDashboard(page, "savedAge", "Last recorded 15s ago");
    assert.equal(await host.locator("#tempAge").textContent(), "10 min old at capture");
    const chart = host.locator("canvas");
    await chart.waitFor();
    const labels = await page.evaluate(() => window.chartLabels);
    assert.ok(["70°F", "72°F", "74°F", "40%", "45%", "50%"].every(label => labels.includes(label)));

    const box = await chart.boundingBox();
    const pointX = minute => box.x + 58 + (box.width - 71) * minute / 7;
    const counts = await page.evaluate(() => [window.storageReads, window.chartPaints]);
    await page.mouse.move(pointX(0.8), box.y + 34);
    await waitForDashboard(page, "hoverValues", "Temperature 72°F · RH 43%");
    assert.equal(await host.locator("#hoverTime").textContent(), "Jan 1, 2025, 12:23:48 PM UTC");
    assert.equal(await host.locator("#hoverHeat").textContent(), "Heating: ON · Stage 1");
    assert.equal(await host.locator("#crosshair").isVisible(), true);
    const line = await host.locator("#crosshair").boundingBox();
    await page.mouse.move(pointX(0.8), box.y + box.height - 40);
    assert.equal((await host.locator("#crosshair").boundingBox()).x, line.x);
    await page.mouse.move(pointX(3), box.y + 40);
    await waitForDashboard(page, "hoverTime", "No observations in this gap");
    assert.equal(await host.locator("#hoverValues").textContent(), "");
    assert.deepEqual(await page.evaluate(() => [window.storageReads, window.chartPaints]), counts);
    await page.mouse.move(12, 12);
    assert.equal(await host.locator("#tooltip").isVisible(), false);

    assert.equal(await page.evaluate(() => roomLogger.show({ gapMinutes: 6 })), false);
    await waitForDashboard(page, "coverage", "100.0%");
    assert.equal(await host.locator("#coverageWarning").isVisible(), false);
    assert.equal(await host.locator("#on").textContent(), "6.0 min");
    await page.mouse.move(pointX(3), box.y + 40);
    await waitForDashboard(page, "hoverValues", "Temperature 72°F · RH 43%");
    await assert.rejects(page.evaluate(() => roomLogger.show({ gapMinutes: 0 })), /positive finite number/);
    await host.locator("#details > summary").click();
    assert.equal(await host.locator("#fullCoverage").textContent(), "100.0%");
    assert.equal(await host.locator("#details-STAGE_3").isVisible(), false);
    assert.equal(await host.locator("#tempTime").textContent(), "Jan 1, 2025, 12:19:48 PM UTC");

    await page.evaluate(() => roomLogger.hide());
    await seedHistory(page, [[-3100, "STAGE_2", 43], [-1, "STAGE_1", 46], [0, "OFF", 42]], 20, "CELSIUS");
    await page.evaluate(() => { window.chartLabels = []; roomLogger.show(); });
    await waitForDashboard(page, "temp", "20°C");
    assert.equal(await host.locator("#observedStages").isVisible(), false);
    await host.getByRole("combobox", { name: "Display range" }).selectOption("all");
    await host.locator("#observedStages").waitFor();
    const longRangeLabels = await page.evaluate(() => window.chartLabels);
    assert.ok(longRangeLabels.includes("19°C") && longRangeLabels.includes("21°C"));
    assert.ok(longRangeLabels.some(label => /Dec (30|31)/.test(label)));
  });
});

test("recovers from invalid and unwritable layout storage and releases dashboard resources", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-1, "STAGE_2", 41], [0, "STAGE_1", 42]]);
    await page.evaluate(key => {
      localStorage.setItem(key, JSON.stringify({ version: 0, width: -1, x: -300, range: "bad", minimized: true }));
      window.dashboardResources = { signals: [], disconnected: 0, timers: new Set(), channels: new Set() };
      const resources = window.dashboardResources;
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (options?.signal && ["pointerdown", "pointermove", "resize", "scroll", "keydown", "focus", "visibilitychange"].includes(type)) {
          resources.signals.push(options.signal);
        }
        return add.call(this, type, listener, options);
      };
      window.BroadcastChannel = class extends BroadcastChannel {
        constructor(name) {
          super(name);
          resources.channels.add(this);
        }
        close() {
          resources.channels.delete(this);
          super.close();
        }
      };
      window.ResizeObserver = class extends ResizeObserver {
        disconnect() {
          resources.disconnected++;
          super.disconnect();
        }
      };
      const startTimer = window.setInterval;
      const clearTimer = window.clearInterval;
      window.setInterval = (...args) => {
        const id = startTimer(...args);
        if (args[0].name === "refreshSavedAge") resources.timers.add(id);
        return id;
      };
      window.clearInterval = id => {
        resources.timers.delete(id);
        clearTimer(id);
      };
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (storageKey, value) {
        if (storageKey === key) throw new Error("Synthetic layout write failure");
        return save.call(this, storageKey, value);
      };
      roomLogger.show();
    }, layoutKey);
    await waitForDashboard(page, "temp", "72°F");
    assert.equal(await host.getByRole("combobox", { name: "Display range" }).inputValue(), "1");
    assert.equal((await host.boundingBox()).width, 560);
    assert.equal(await host.locator("#observedStages").isVisible(), true);
    assert.equal(await host.locator("#visible-STAGE_3").isVisible(), false);
    assert.equal(await host.locator("#coverageWarning").isVisible(), false);
    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await host.locator("#observedStages").isVisible(), false);
    assert.ok((await host.boundingBox()).height < 130);
    await host.getByRole("button", { name: "Restore dashboard" }).click();
    assert.equal(await page.evaluate(() => roomLogger.count()), 2);

    const header = await host.locator("header").boundingBox();
    await page.mouse.move(header.x + 20, header.y + 13);
    await page.mouse.down();
    await page.mouse.move(header.x - 20, header.y + 60);
    assert.equal(await page.evaluate(() => roomLogger.hide()), true);
    await page.mouse.up();
    assert.equal(await host.count(), 0);
    const cleaned = await page.evaluate(() => {
      const { signals, disconnected, timers, channels } = window.dashboardResources;
      return { released: signals.length > 4 && signals.every(signal => signal.aborted),
        disconnected, timers: timers.size, channels: channels.size };
    });
    assert.deepEqual(cleaned, { released: true, disconnected: 1, timers: 0, channels: 0 });
  });
});

test("tabs keep separate scroll positions and preserve the selected view through window controls", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-2, "STAGE_1", 43], [-1, "STAGE_1", 44], [0, "OFF", 45]]);
    await page.evaluate(() => {
      window.storageChecks = 0;
      navigator.storage.estimate = async () => { window.storageChecks++; return { usage: 2048, quota: 1048576 }; };
      roomLogger.show();
    });
    await waitForDashboard(page, "temp", "72°F");
    const monitor = host.getByRole("tab", { name: "Monitor" });
    const manage = host.getByRole("tab", { name: "Data Management" });
    const tabs = host.getByRole("tablist");
    assert.equal(await monitor.getAttribute("aria-selected"), "true");
    assert.equal(await page.evaluate(() => window.storageChecks), 0);
    const details = host.locator("#details");
    assert.equal(await details.evaluate(node => node.open), false);
    assert.equal(await details.getByText("Data Management", { exact: true }).count(), 0);
    const panel = host.locator("#monitor");
    await details.locator("summary").click();
    const monitorScroll = await panel.evaluate(node => { node.scrollTop = 70; return node.scrollTop; });
    assert.ok(monitorScroll > 0);
    const tabTop = (await tabs.boundingBox()).y;
    await monitor.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await manage.getAttribute("aria-selected"), "true");
    assert.equal(await panel.isVisible(), false);
    await waitForDashboard(page, "dbCount", "3");
    assert.equal(await host.locator("#storageMessage").textContent(), "");
    const management = host.locator("#management");
    const recovery = management.locator("#recovery");
    assert.equal(await recovery.evaluate(node => node.open), false);
    assert.equal(await management.locator("#resetStorage").isVisible(), false);
    await recovery.locator("summary").click();
    const managementScroll = await management.evaluate(node => { node.scrollTop = 50; return node.scrollTop; });
    assert.ok(managementScroll > 0);
    assert.equal((await tabs.boundingBox()).y, tabTop);
    await monitor.click();
    assert.equal(await panel.evaluate(node => node.scrollTop), monitorScroll);
    await manage.click();
    await page.waitForFunction(() => window.storageChecks === 2);
    await waitForDashboard(page, "storageMessage", "");
    assert.equal(await management.evaluate(node => node.scrollTop), managementScroll);

    await host.getByRole("button", { name: "Minimize dashboard" }).click();
    assert.equal(await tabs.isVisible(), false);
    assert.equal(await management.isVisible(), false);
    assert.equal(await host.locator("#temp").isVisible(), true);
    assert.equal(await host.locator("canvas").isVisible(), false);
    await host.getByRole("button", { name: "Restore dashboard", exact: true }).click();
    assert.equal(await manage.getAttribute("aria-selected"), "true");
    assert.equal(await management.evaluate(node => node.scrollTop), managementScroll);
    await host.getByRole("button", { name: "Maximize dashboard" }).click();
    assert.equal(await management.isVisible(), true);
    assert.equal(await panel.isVisible(), false);
    await host.getByRole("button", { name: "Restore window size" }).click();
    assert.equal(await management.isVisible(), true);
    await management.getByRole("button", { name: "Refresh" }).click();
    await page.waitForFunction(() => window.storageChecks === 3);
    await waitForDashboard(page, "storageMessage", "");
    assert.equal(await page.evaluate(() => { roomLogger.hide(); return roomLogger.show(); }), true);
    assert.equal(await monitor.getAttribute("aria-selected"), "true");
    assert.equal(await details.evaluate(node => node.open), false);
  });
});

test("shows coverage and only observed stage statistics without repeating their values", async () => {
  await withOfflineDashboard(async (page, host) => {
    await seedHistory(page, [[-2, "STAGE_1", 43], [-1, "STAGE_1", 43], [0, "OFF", 43]]);
    await page.evaluate(() => roomLogger.show());
    await waitForDashboard(page, "fullCoverage", "100.0%");
    await host.locator("#details > summary").click();
    assert.equal(await host.locator("#detailsCoverage").isVisible(), true);
    assert.equal(await host.locator("#detailsStageCoverage").isVisible(), false);
    const coverageHelp = host.getByRole("button", { name: "About heating data coverage", exact: true });
    const stageCoverageHelp = host.getByRole("button", { name: "About known-stage coverage" });
    const stageDutyHelp = host.getByRole("button", { name: "About stage duty" });
    assert.equal(await coverageHelp.count(), 1);
    assert.equal(await stageCoverageHelp.count(), 0);
    assert.equal(await stageDutyHelp.count(), 0);
    assert.equal(await host.locator("#stageChangesRow").isVisible(), false);
    assert.equal(await host.locator("#details-STAGE_1").isVisible(), false);
    assert.equal(await host.locator("#details-STAGE_2").isVisible(), false);
    assert.equal(await host.locator("#details-STAGE_3").isVisible(), false);

    await seedHistory(page, [[-3, null, 43, "OFF"], [-2, "STAGE_1", 43], [-1, "STAGE_1", 43], [0, "OFF", 43]]);
    await waitForDashboard(page, "stageCoverage", "66.7%");
    assert.equal(await host.locator("#details-STAGE_1").isVisible(), true);
    assert.equal(await stageCoverageHelp.count(), 1);
    assert.equal(await stageDutyHelp.count(), 1);
    assert.equal(await host.locator("#duty").textContent(), "66.7%");
    assert.equal(await host.locator("#details-STAGE_1-duty").textContent(), "100.0%");

    await seedHistory(page, [[-3, null, 43, "ON"], [-2, "STAGE_1", 43], [-1, "STAGE_2", 43], [0, "OFF", 43]]);
    await waitForDashboard(page, "stageChanges", "1");
    assert.equal(await host.locator("#detailsStageCoverage").isVisible(), true);
    assert.equal(await host.locator("#stageChanges").textContent(), "1");
    assert.equal(await host.locator("#stageChangesRow").isVisible(), true);
    assert.equal(await host.locator("#visible-STAGE_1").isVisible(), true);
    assert.equal(await host.locator("#visible-STAGE_2").isVisible(), true);
    assert.equal(await host.locator("#visible-STAGE_3").isVisible(), false);
    assert.equal(await host.locator("#detailsStages").isVisible(), false);

    await seedHistory(page, [[-7, "OFF", 43], [-6, "STAGE_1", 43], [-1, "STAGE_1", 43], [0, "OFF", 43]]);
    await waitForDashboard(page, "coverage", "28.6%");
    assert.match(await host.locator("#coverageWarning").textContent(), /Heating data coverage 28.6%/);
    assert.equal(await host.locator("#detailsCoverage").isVisible(), false);
    assert.equal(await host.locator("#detailsStageCoverage").isVisible(), false);
    assert.equal(await host.locator("#stageChangesRow").isVisible(), false);
    assert.equal(await coverageHelp.count(), 1);
    assert.equal(await host.locator(".info-button:visible").count(), 4);

    // Legacy heater state fills a 30 ms interval without a known raw stage. Both percentages round to 100.0%.
    await seedHistory(page, [[-4, "OFF", 43], [-3, null, 43, "ON"], [-3 + 0.0005, "STAGE_1", 43],
      [-2, "STAGE_1", 43], [-1, "OFF", 43], [0, "OFF", 43]]);
    await waitForDashboard(page, "stageCoverage", "100.0%");
    assert.equal(await host.locator("#fullCoverage").textContent(), "100.0%");
    assert.equal(await host.locator("#detailsCoverage").isVisible(), true);
    assert.equal(await host.locator("#detailsStageCoverage").isVisible(), true);
  });
});
