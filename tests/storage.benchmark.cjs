"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const url = "https://dashboard.invalid/";
const days = process.argv.slice(2).map(Number);
if (days.some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error("Provide whole positive day counts");
const horizons = days.length ? days : [1, 30, 365];

async function measure(source, days) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "thermostat-benchmark-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_EXECUTABLE, headless: true,
      serviceWorkers: "block", viewport: { width: 1000, height: 850 }, locale: "en-US",
    });
    await context.route("**/*", route => route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Synthetic storage benchmark</title>" })
      : route.abort());
    const page = context.pages()[0];
    await page.goto(url);
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    const result = await page.evaluate(async ({ source, days }) => {
      const module = { exports: {} };
      new Function("window", "module", source)(undefined, module);
      const store = module.exports.createMeasurementStorage(window);
      const start = Date.UTC(2025, 0, 1);
      const count = days * 1440;
      const recording = { intervalMs: 60_000, session: "00000000-0000-4000-8000-000000000001" };

      function sample(i) {
        const date = start + i * 60_000;
        const heater = i % 15 < 5 ? "ON" : "OFF";
        const cooler = i % 19 < 8 ? "ON" : "OFF";
        const row = {
          timestamp: new Date(date).toISOString(), temperature: 68 + i % 5 * 0.5,
          temperature_scale: "FAHRENHEIT", humidity: 40 + i % 6, heater,
          temperature_sample: new Date(date - i % 3 * 60_000).toISOString(),
          humidity_sample: new Date(date - i % 7 * 60_000).toISOString(),
          heater_raw: heater === "ON" ? "STAGE_1" : "OFF",
          cooler, cooler_raw: cooler === "ON" ? (i % 19 < 4 ? "STAGE_1" : "STAGE_2") : "OFF",
        };
        return { row, recording };
      }

      const timed = async operation => {
        const began = performance.now();
        const result = await operation();
        return { ms: performance.now() - began, result };
      };
      const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

      const seed = await timed(() => store.replace(Array.from({ length: count }, (_, i) => sample(i))));
      const measurements = await store.capacity();
      const origin = await navigator.storage.estimate();
      const append = [];
      const recent = [];
      for (let i = 0; i < 7; i++) {
        const { row, recording } = sample(count + i);
        append.push((await timed(() => store.append(row, recording))).ms);
        recent.push((await timed(() => store.window(6))).ms);
      }

      function rendered(root, change, ready) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            watch.disconnect();
            reject(new Error("Dashboard paint did not finish"));
          }, 120_000);
          const watch = new MutationObserver(records => {
            if (!records.some(record => record.target.tagName === "CANVAS" && record.attributeName === "width") || !ready()) return;
            clearTimeout(timer);
            watch.disconnect();
            resolve();
          });
          watch.observe(root, { subtree: true, attributes: true, attributeFilter: ["width"] });
          change();
        });
      }

      await timed(() => store.window(6)); // Warm the recent-window path before the paint measurements.
      const chart = await timed(() => {
        const layout = { version: 1, width: 510, height: 615, x: null, y: null, range: "6", minimized: false };
        localStorage.setItem("thermostat_dashboard_layout", JSON.stringify(layout));
        roomLogger.show();
        const root = document.querySelector("[data-room-logger-dashboard]").shadowRoot;
        return rendered(root, () => {}, () => root.getElementById("total").textContent === (count + 7).toLocaleString());
      });
      const all = await timed(() => {
        const root = document.querySelector("[data-room-logger-dashboard]").shadowRoot;
        return rendered(root, () => {
          const range = root.getElementById("toolbar").querySelector("select");
          range.value = "all";
          range.dispatchEvent(new Event("change"));
        }, () => Number(root.getElementById("on").dataset.durationMs) > 360 * 60_000);
      });
      const exported = await timed(async () => new Blob(await store.exportParts({}, false), { type: "text/csv" }).size);
      return {
        days, count, seedMs: seed.ms, appendMs: median(append), sixHoursMs: median(recent),
        dashboardSixHoursMs: chart.ms, dashboardAllMs: all.ms, csvMs: exported.ms, csvBytes: exported.result,
        measurementJsonBytes: measurements.bytes, originUsageBytes: origin.usage, originQuotaBytes: origin.quota,
      };
    }, { source, days });

    const dashboard = page.locator("[data-room-logger-dashboard]");
    async function dragChart(from, to, pan = false) {
      const canvas = dashboard.locator("canvas");
      await canvas.scrollIntoViewIfNeeded();
      const box = await canvas.boundingBox();
      const x = fraction => box.x + 58 + (box.width - 71) * fraction;
      const y = box.y + 50;
      if (pan) await page.keyboard.down("Shift");
      await page.mouse.move(x(from), y);
      const started = performance.now();
      await page.mouse.down();
      await page.mouse.move(x(to), y, { steps: 5 });
      await page.mouse.up();
      if (pan) await page.keyboard.up("Shift");
      return started;
    }
    const zoomStarted = await dragChart(0.40, 0.42);
    await dashboard.locator("#viewBounds").waitFor();
    await dashboard.locator('#heatingResults[aria-busy="false"]').waitFor();
    const zoomMs = performance.now() - zoomStarted;
    const firstStart = await dashboard.locator("#viewStart").getAttribute("datetime");
    const panStarted = await dragChart(0.5, 0.7, true);
    await page.waitForFunction(oldStart => {
      const root = document.querySelector("[data-room-logger-dashboard]").shadowRoot;
      return root.getElementById("viewStart").dateTime < oldStart
        && root.getElementById("heatingResults").getAttribute("aria-busy") === "false"
        && root.getElementById("fullCoverage").textContent === "100.0%";
    }, firstStart);
    const panMs = performance.now() - panStarted;
    await page.evaluate(() => roomLogger.hide());
    return { ...result, zoomMs, panMs };
  } finally {
    await context?.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
}

(async () => {
  const source = await fs.readFile(require.resolve("../logger.js"), "utf8");
  for (const days of horizons) process.stdout.write(JSON.stringify(await measure(source, days)) + "\n");
})().catch(error => { process.stderr.write(String(error) + "\n"); process.exitCode = 1; });
