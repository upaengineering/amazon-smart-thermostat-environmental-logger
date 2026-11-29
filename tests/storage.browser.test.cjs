"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { chromium } = require("playwright");
const fixture = require("./alexa-response.json");
const { toCsv } = require("../logger.js");

const databaseName = "amazon_smart_thermostat_logger";
const layoutKey = "thermostat_dashboard_layout";
const origin = "https://alexa.amazon.com";
const url = origin + "/offline-storage-test";
const options = { endpointId: "synthetic-device", intervalMs: 60_000, verbose: false };
const day = 86_400_000;
const midnight = Date.UTC(2025, 1, 12);
const stamp = offset => new Date(midnight + offset).toISOString();
const oldRows = [
  { timestamp: stamp(-2 * day), temperature: 20, temperature_scale: "CELSIUS", humidity: null, heater: "OFF",
    temperature_sample: stamp(-2 * day - 60_000), humidity_sample: null },
  { timestamp: stamp(-day), temperature: 21, temperature_scale: "CELSIUS", humidity: 44, heater: null,
    temperature_sample: stamp(-day), humidity_sample: stamp(-day - 60_000), heater_raw: "STAGE_1" },
  { timestamp: stamp(-day), temperature: null, temperature_scale: null, humidity: 45, heater: null,
    temperature_sample: null, humidity_sample: stamp(-day), heater_raw: false },
];
const backup = measurements => JSON.stringify({ format: "amazon-smart-thermostat-logger", version: 1, measurements });
const backupV2 = measurements => ({ format: "amazon-smart-thermostat-logger", version: 2, measurements });
const backupV3 = measurements => ({ ...backupV2(measurements), version: 3 });

async function session(run, { timezoneId = "UTC", autoInstall = true } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  try {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: true, timezoneId, locale: "en-US" });
    const recorded = { polls: 0, unknown: [], errors: [] };
    await context.route("**/*", route => {
      const request = route.request();
      if (request.url() === url) return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Storage test</title>" });
      if (request.url() === origin + "/nexus/v1/graphql" && request.method() === "POST") {
        assert.equal(request.postDataJSON()[0].operationName, "ReadEnvironment");
        recorded.polls++;
        return route.fulfill({ json: fixture });
      }
      recorded.unknown.push(request.url());
      return route.abort();
    });
    const newPage = async (install = true) => {
      const page = await context.newPage();
      page.on("pageerror", error => recorded.errors.push(error.message));
      await page.goto(url);
      if (install) await page.addScriptTag({ path: require.resolve("../logger.js") });
      return page;
    };
    await run(await newPage(autoInstall), newPage, recorded);
    assert.deepEqual(recorded.unknown, []);
    assert.deepEqual(recorded.errors, []);
  } finally { await browser.close(); }
}

async function seedHistory(page, rows = oldRows) {
  const result = await confirmed(page, () => page.evaluate(source => roomLogger.restore(source), backup(rows)));
  assert.equal(result.result, true);
}

const data = page => page.evaluate(() => roomLogger.data());
const info = page => page.evaluate(() => roomLogger.storageInfo());
const panel = page => page.locator("[data-room-logger-dashboard]");
const management = page => panel(page).locator("#management");

async function waitForText(page, id, pattern) {
  await page.waitForFunction(({ id, pattern }) => {
    const element = document.querySelector("aside")?.shadowRoot.getElementById(id);
    return element && new RegExp(pattern).test(element.textContent);
  }, { id, pattern: pattern.source });
}

async function downloadText(page, action) {
  const pending = page.waitForEvent("download");
  await action();
  const file = await pending;
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function confirmed(page, operation) {
  const decision = page.waitForEvent("dialog").then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  const [result, message] = await Promise.all([operation(), decision]);
  return { result, message };
}

async function databaseContents(page) {
  return page.evaluate(async name => {
    const complete = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await complete(indexedDB.open(name));
    try {
      const tx = db.transaction(["readings", "metadata"]);
      const readings = tx.objectStore("readings");
      const metadata = tx.objectStore("metadata");
      const [entries, keys, values] = await Promise.all([
        complete(readings.getAll()), complete(metadata.getAllKeys()), complete(metadata.getAll()),
      ]);
      return { version: db.version, stores: Array.from(db.objectStoreNames), keyPath: readings.keyPath,
        autoIncrement: readings.autoIncrement, timeIndex: readings.index("time").keyPath, entries,
        metadata: Object.fromEntries(keys.map((key, i) => [key, values[i]])) };
    } finally {
      db.close();
    }
  }, databaseName);
}

test("starts in a fresh profile and writes directly to IndexedDB when Local Storage is unavailable", async () => {
  await session(async (page, _, recorded) => {
    assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
    await page.evaluate(() => {
      for (const method of ["getItem", "setItem", "removeItem"]) {
        Storage.prototype[method] = () => { throw new Error("Synthetic Local Storage denial"); };
      }
    });
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    assert.equal(await page.evaluate(endpointId => roomLogger.start({ endpointId }), options.endpointId), true);
    await page.waitForFunction(() => roomLogger.status().lastSuccess !== null);
    assert.equal(await page.evaluate(() => roomLogger.status().intervalMs), 60_000);
    await page.evaluate(() => roomLogger.stop());
    await page.waitForFunction(() => roomLogger.status().phase === "idle");

    const [row] = await data(page);
    assert.equal(row.heater_raw, "OFF");
    const contents = await databaseContents(page);
    const { recording } = contents.entries[0];
    assert.equal(recording.intervalMs, 60_000);
    assert.match(recording.session, /^[0-9a-f-]{36}$/);
    assert.deepEqual(contents, {
      version: 1, stores: ["metadata", "readings"], keyPath: "id", autoIncrement: true, timeIndex: ["time", "id"],
      entries: [{ id: 1, time: Date.parse(row.timestamp), row, recording }], metadata: { "measurement-count": 1 },
    });
    assert.equal(recorded.polls, 1);
  }, { autoInstall: false });
});

test("resumes an existing v1 IndexedDB history without rewriting records or depending on old metadata", async () => {
  await session(async (page, _, recorded) => {
    const marker = { state: "verified", digest: "synthetic", count: oldRows.length };
    const priorEntries = oldRows.map((row, i) => ({ id: 10 + 2 * i, time: Date.parse(row.timestamp), row }));
    await page.evaluate(async ({ name, entries, marker }) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        const readings = db.createObjectStore("readings", { keyPath: "id", autoIncrement: true });
        readings.createIndex("time", ["time", "id"]);
        for (const entry of entries) readings.add(entry);
        const metadata = db.createObjectStore("metadata");
        metadata.put(entries.length, "measurement-count");
        metadata.put(marker, "legacy-migration");
      };
      const db = await new Promise((resolve, reject) => {
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      db.close();
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        if (this.name === "metadata" && key === "legacy-migration") throw new Error("Obsolete metadata was read");
        return get.call(this, key);
      };
    }, { name: databaseName, entries: priorEntries, marker });
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    assert.equal(await page.evaluate(endpointId => roomLogger.start({ endpointId }), options.endpointId), true);
    await page.waitForFunction(() => roomLogger.status().lastSuccess !== null);
    await page.evaluate(() => roomLogger.stop());
    await page.waitForFunction(() => roomLogger.status().phase === "idle");
    await page.reload();
    await page.addScriptTag({ path: require.resolve("../logger.js") });

    const rows = await data(page);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.slice(0, 3), oldRows);
    assert.deepEqual(await page.evaluate(() => roomLogger.recent(2)), [rows[3], rows[2]]);
    const db = await databaseContents(page);
    assert.equal(db.version, 1);
    assert.deepEqual(db.entries.slice(0, 3), priorEntries);
    assert.equal(db.entries.at(-1).id, 15);
    assert.deepEqual(db.metadata, { "legacy-migration": marker, "measurement-count": 4 });
    assert.equal(recorded.polls, 1);
  }, { autoInstall: false });
});

test("stops after an append transaction aborts and preserves previously committed rows", async () => {
  await session(async (page, _, recorded) => {
    await seedHistory(page);
    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      window.restoreAdd = () => { IDBObjectStore.prototype.add = add; };
      IDBObjectStore.prototype.add = function (...args) {
        const request = add.apply(this, args);
        if (this.name === "readings") request.addEventListener("success", () => this.transaction.abort(), { once: true });
        return request;
      };
    });
    assert.equal(await page.evaluate(opts => roomLogger.start(opts), options), true);
    await page.waitForFunction(() => roomLogger.status().phase === "idle");
    const stopped = await page.evaluate(() => roomLogger.status());
    assert.match(stopped.lastError, /Cannot save measurements to IndexedDB/);
    assert.equal(stopped.lastSuccess, null);
    assert.deepEqual(await data(page), oldRows);
    assert.equal(recorded.polls, 1);
    await page.evaluate(() => window.restoreAdd());
    assert.equal(await page.evaluate(opts => roomLogger.start(opts), options), true);
    await page.waitForFunction(() => roomLogger.status().lastSuccess !== null);
    await page.evaluate(() => roomLogger.stop());
    await page.waitForFunction(() => roomLogger.status().phase === "idle");
    await page.reload();
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    const rows = await data(page);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.slice(0, 3), oldRows);
  });
});

test("exports exact CSV and JSON, confirms deletion counts and restores transactionally", async () => {
  await session(async page => {
    await seedHistory(page);
    const csv = await downloadText(page, () => page.evaluate(() => roomLogger.download()));
    assert.equal(csv, toCsv(oldRows));
    const bounded = await downloadText(page, () => page.evaluate(t => roomLogger.download({ from: t, to: t }), stamp(-day)));
    assert.equal(bounded, toCsv(oldRows.slice(1)));
    const saved = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
    assert.deepEqual(JSON.parse(saved), backupV3(oldRows.map(row => ({ row }))));
    await assert.rejects(page.evaluate(source => roomLogger.restore(source), backup([{ timestamp: "bad" }])), /Invalid measurement/);

    page.once("dialog", dialog => dialog.dismiss());
    assert.equal(await page.evaluate(t => roomLogger.deleteBefore(t), stamp(-day)), false);
    assert.deepEqual(await data(page), oldRows);
    const deleted = await confirmed(page, () => page.evaluate(t => roomLogger.deleteBefore(t), stamp(-day)));
    assert.match(deleted.message, /Delete 1 measurements.*2 measurements will remain/);
    assert.equal(deleted.result, 1);
    assert.deepEqual(await data(page), oldRows.slice(1));

    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      window.restoreAdd = () => { IDBObjectStore.prototype.add = add; };
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === "readings") {
          this.transaction.abort();
          throw new Error("Synthetic restore interruption");
        }
        return add.apply(this, args);
      };
    });
    page.once("dialog", dialog => dialog.accept());
    await assert.rejects(page.evaluate(source => roomLogger.restore(source), saved), /restore interruption/);
    assert.deepEqual(await data(page), oldRows.slice(1));
    assert.equal(await page.evaluate(() => roomLogger.count()), 2);
    await page.evaluate(() => window.restoreAdd());
    const restored = await confirmed(page, () => page.evaluate(source => roomLogger.restore(source), saved));
    assert.match(restored.message, /Replace 2 saved measurements with 3/);
    assert.deepEqual(await data(page), oldRows);
    const clear = await confirmed(page, () => page.evaluate(() => roomLogger.clear()));
    assert.match(clear.message, /Delete 3 measurements.*0 measurements will remain/);
    assert.deepEqual(await data(page), []);
  });
});

test("round-trips interval and session metadata while keeping old rows and exports intact", async () => {
  await session(async (page, _, recorded) => {
    await seedHistory(page);
    for (const [index, intervalMs] of [60_000, 300_000].entries()) {
      assert.equal(await page.evaluate(options => roomLogger.start(options), { ...options, intervalMs }), true);
      await waitForText(page, "total", new RegExp("^" + (oldRows.length + index + 1) + "$"));
      await page.evaluate(() => roomLogger.stop());
      await page.waitForFunction(() => roomLogger.status().phase === "idle");
    }
    const rows = await data(page);
    assert.deepEqual(rows.slice(0, oldRows.length), oldRows);
    const saved = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
    const { version, measurements } = JSON.parse(saved);
    assert.equal(version, 3);
    assert.deepEqual(measurements.slice(0, oldRows.length), oldRows.map(row => ({ row })));
    assert.deepEqual(measurements.map(entry => entry.row), rows);
    assert.deepEqual(measurements.slice(-2).map(entry => entry.recording.intervalMs), [60_000, 300_000]);
    assert.notEqual(measurements.at(-1).recording.session, measurements.at(-2).recording.session);
    assert.equal(saved.includes(options.endpointId), false);
    const invalid = JSON.parse(saved);
    invalid.measurements.at(-1).recording.intervalMs = 0;
    await assert.rejects(page.evaluate(text => roomLogger.restore(text), JSON.stringify(invalid)), /Invalid backup entry/);
    assert.deepEqual(await data(page), rows);

    await confirmed(page, () => page.evaluate(() => roomLogger.clear()));
    assert.equal((await confirmed(page, () => page.evaluate(text => roomLogger.restore(text), saved))).result, true);
    assert.deepEqual(await data(page), rows);
    const restored = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
    assert.deepEqual(JSON.parse(restored), JSON.parse(saved));
    assert.equal(await downloadText(page, () => page.evaluate(() => roomLogger.download())), toCsv(rows));
    assert.equal(recorded.polls, 2);
  });
});

test("restores version 2 and round-trips version 3 cooling without filling legacy rows", async () => {
  await session(async page => {
    const recording = { intervalMs: 300_000, session: "00000000-0000-4000-8000-000000000001" };
    const legacy = { row: oldRows[0], recording };
    const restore = measurements => confirmed(page, () => page.evaluate(source => roomLogger.restore(source), JSON.stringify(measurements)));
    await restore(backupV2([legacy]));
    const v2Export = JSON.parse(await downloadText(page, () => page.evaluate(() => roomLogger.backup())));
    assert.deepEqual(v2Export, backupV3([legacy]));

    const unknown = { row: { ...oldRows[1], cooler: null, cooler_raw: null }, recording };
    const active = { row: { ...oldRows[2], cooler: "ON", cooler_raw: "STAGE_2" }, recording };
    const current = backupV3([legacy, unknown, active]);
    await restore(current);
    assert.deepEqual(await data(page), [legacy.row, unknown.row, active.row]);
    assert.deepEqual(JSON.parse(await downloadText(page, () => page.evaluate(() => roomLogger.backup()))), current);
    const csv = await downloadText(page, () => page.evaluate(() => roomLogger.download()));
    assert.equal(csv, toCsv([legacy.row, unknown.row, active.row]));
    assert.ok(csv.split("\r\n")[1].endsWith(",,"));
    assert.ok(csv.split("\r\n")[2].endsWith(",,"));
    assert.ok(csv.split("\r\n")[3].endsWith(",ON,STAGE_2"));
    const invalid = { ...current, measurements: [{ ...active, row: { ...active.row, cooler_raw: {} } }] };
    await assert.rejects(page.evaluate(source => roomLogger.restore(source), JSON.stringify(invalid)), /Invalid measurement/);
    assert.deepEqual(await data(page), current.measurements.map(entry => entry.row));
  });
});

test("restores sub-minute recording metadata and preserves continuity in historical readings", async () => {
  await session(async (page, _, recorded) => {
    const recording = { intervalMs: 1_000, session: "00000000-0000-4000-8000-000000000001" };
    const measurements = [
      [0, "ON", "STAGE_1"], [1_000, "ON", "STAGE_1"], [3_001, "OFF", "OFF"], [4_001, "OFF", "OFF"],
    ].map(([offset, heater, heater_raw]) => ({
      row: { ...oldRows[0], timestamp: stamp(offset), heater, heater_raw }, recording,
    }));
    for (const source of [backupV2(measurements), backupV3(measurements)]) {
      const restored = await confirmed(page, () =>
        page.evaluate(backup => roomLogger.restore(backup), JSON.stringify(source)));
      assert.equal(restored.result, true);
      assert.deepEqual(await data(page), measurements.map(entry => entry.row));
      const exported = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
      assert.deepEqual(JSON.parse(exported), backupV3(measurements));
    }
    await waitForText(page, "total", /^4$/);
    await waitForText(page, "fullCoverage", /^50\.0%$/);
    await waitForText(page, "duty", /^50\.0%$/);
    assert.equal(recorded.polls, 0);
  });
});

test("protects CSV cells from a restored backup while preserving the original IndexedDB and JSON values", async () => {
  await session(async page => {
    const row = { ...oldRows[0], temperature: -12.5, humidity: 40, heater: null, temperature_sample: null,
      heater_raw: '=SUM("1",2)\n', cooler: null, cooler_raw: "　＠SUM(1)" };
    const source = backupV3([{ row }]);
    await confirmed(page, () => page.evaluate(text => roomLogger.restore(text), JSON.stringify(source)));
    const csv = await downloadText(page, () => page.evaluate(() => roomLogger.download()));
    assert.equal(csv.split("\r\n")[1], row.timestamp + ",-12.5,CELSIUS,40,,,,\"'=SUM(\"\"1\"\",2)\n\",,\"'　＠SUM(1)\"");
    assert.deepEqual(await data(page), [row]);
    const saved = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
    assert.deepEqual(JSON.parse(saved), source);
  });
});

test("shares committed samples across tabs without repeating range reads and blocks concurrent writes", async () => {
  await session(async (page, newPage, recorded) => {
    const observer = await newPage();
    await observer.evaluate(() => {
      window.timelineReads = 0;
      const read = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (...args) { window.timelineReads++; return read.apply(this, args); };
      roomLogger.show();
    });
    await observer.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("total").textContent === "0");
    assert.equal(await page.evaluate(opts => roomLogger.start(opts), options), true);
    await observer.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("total").textContent === "1");
    assert.equal(await observer.evaluate(() => window.timelineReads), 0);
    assert.equal(await observer.evaluate(opts => roomLogger.start(opts), options), false);
    await assert.rejects(observer.evaluate(() => roomLogger.clear()), /in use/);
    await assert.rejects(observer.evaluate(() => roomLogger.deleteBefore("2025-02-12T00:00:00Z")), /in use/);
    await assert.rejects(observer.evaluate(text => roomLogger.restore(text), backup(oldRows)), /in use/);
    await assert.rejects(observer.evaluate(() => roomLogger.resetStorage()), /in use/);
    await page.evaluate(() => roomLogger.stop());
    await page.waitForFunction(() => roomLogger.status().phase === "idle");
    await confirmed(page, () => page.evaluate(() => roomLogger.clear()));
    await observer.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("total").textContent === "0");
    assert.ok(recorded.polls >= 1);
  });
});

test("loads each indexed dashboard range and keeps its preceding heater state", async () => {
  await session(async page => {
    await page.evaluate(() => roomLogger.hide());
    const rows = [];
    for (let hours = 744; hours >= 2; hours--) rows.push({ timestamp: stamp(-hours * 3_600_000), heater_raw: "OFF" });
    rows.push({ timestamp: stamp(-61 * 60_000), heater_raw: "STAGE_1" },
      { timestamp: stamp(-59 * 60_000), heater_raw: "OFF" }, { timestamp: stamp(0), heater_raw: "OFF" });
    await seedHistory(page, rows);
    await page.evaluate(() => {
      window.timelineRanges = [];
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (range, ...args) {
        window.timelineRanges.push([range.lower[0], range.upper[0]]);
        return getAll.call(this, range, ...args);
      };
      const cursor = IDBIndex.prototype.openCursor;
      window.boundaryReads = [];
      IDBIndex.prototype.openCursor = function (range, direction) {
        if (range && direction === "prev") window.boundaryReads.push(range.upper[0]);
        return cursor.call(this, range, direction);
      };
      roomLogger.show();
    });
    await page.waitForFunction(() => document.querySelector("aside").shadowRoot.getElementById("on").textContent === "1.0 min");
    for (const hours of [1, 6, 12, 24, 72, 168, 720, 744]) {
      const selector = panel(page).getByRole("combobox", { name: "Display range" });
      if (hours !== 1) await selector.selectOption(hours === 744 ? "all" : String(hours));
      await page.waitForFunction(range => window.timelineRanges.some(item => item[0] === range[0] && item[1] === range[1]),
        [midnight - hours * 3_600_000, midnight]);
    }
    assert.deepEqual(await page.evaluate(() => window.boundaryReads),
      [1, 6, 12, 24, 72, 168, 720].map(hours => midnight - hours * 3_600_000));
    await panel(page).getByRole("combobox", { name: "Display range" }).selectOption({ label: "30 days" });
    await page.reload();
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    assert.equal(await panel(page).getByRole("combobox", { name: "Display range" }).inputValue(), "720");
  });
});

test("reports unavailable IndexedDB before polling and displays a persistent backup error", async () => {
  await session(async (page, _, recorded) => {
    await page.clock.install();
    await page.evaluate(() => Object.defineProperty(window, "indexedDB", { value: undefined }));
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    assert.equal(await page.evaluate(opts => roomLogger.start(opts), options), false);
    assert.match(await page.evaluate(() => roomLogger.status().lastError), /IndexedDB is unavailable/);
    await page.evaluate(() => roomLogger.show());
    await panel(page).getByRole("tab", { name: "Data Management" }).click();
    await waitForText(page, "dbStatus", /^IndexedDB is unavailable$/);
    assert.equal(await management(page).locator("#recovery").evaluate(node => node.open), false);
    await management(page).locator("#backupOperation > summary").click();
    await management(page).getByRole("button", { name: "Download backup", exact: true }).click();
    await waitForText(page, "backupMessage", /^IndexedDB is unavailable$/);
    await page.clock.fastForward(5200);
    await waitForText(page, "backupMessage", /^IndexedDB is unavailable$/);
    assert.equal(recorded.polls, 0);
  }, { autoInstall: false });
});

test("can reset an unopenable logger database while preserving dashboard settings and other site storage", async () => {
  await session(async (page, _, recorded) => {
    const layout = '{"range":"6"}';
    await page.evaluate(async ({ name, layoutKey, layout }) => {
      localStorage.setItem(layoutKey, layout);
      localStorage.setItem("other_alexa_key", "preserve");
      const faulty = indexedDB.open(name, 2);
      faulty.onupgradeneeded = () => faulty.result.createObjectStore("synthetic_damage");
      const other = indexedDB.open("other_alexa_fixture", 1);
      other.onupgradeneeded = () => other.result.createObjectStore("unrelated").put("untouched", "example");
      await Promise.all([faulty, other].map(request => new Promise(resolve => {
        request.onsuccess = () => { request.result.close(); resolve(); };
      })));
    }, { name: databaseName, layoutKey, layout });
    await page.addScriptTag({ path: require.resolve("../logger.js") });
    await assert.rejects(data(page), /version/i);
    assert.equal((await info(page)).capacity, undefined);
    await page.evaluate(() => roomLogger.show());
    await panel(page).getByRole("tab", { name: "Data Management" }).click();
    await waitForText(page, "dbStatus", /version/i);
    await management(page).locator("#recovery > summary").click();
    const reset = await confirmed(page, () => management(page).getByRole("button", { name: "Reset logger IndexedDB" }).click());
    assert.match(reset.message, /Dashboard settings will be kept/);
    await waitForText(page, "recoveryMessage", /^Logger IndexedDB reset$/);
    assert.deepEqual(await data(page), []);
    assert.equal((await databaseContents(page)).version, 1);
    assert.deepEqual(await page.evaluate(async key => {
      const open = indexedDB.open("other_alexa_fixture");
      const db = await new Promise(resolve => { open.onsuccess = () => resolve(open.result); });
      const get = db.transaction("unrelated").objectStore("unrelated").get("example");
      const value = await new Promise(resolve => { get.onsuccess = () => resolve(get.result); });
      db.close();
      return [localStorage.getItem(key), localStorage.getItem("other_alexa_key"), value];
    }, layoutKey), [layout, "preserve", "untouched"]);
    assert.equal(recorded.polls, 0);
  }, { autoInstall: false });
});

test("uses local time and DST in dashboard dates and confirmations while exports retain UTC", async t => {
  const winter = "2025-01-15T18:00:00.000Z";
  const summer = "2025-07-15T17:00:00.000Z";
  const rows = [
    { timestamp: winter, heater: "OFF" },
    { timestamp: summer, temperature_sample: winter, humidity_sample: summer, heater_raw: "STAGE_1" },
  ];
  for (const [zone, winterDisplay, summerDisplay] of [
    ["America/Los_Angeles", /^Jan 15, 2025, 10:00:00 AM PST$/, /^Jul 15, 2025, 10:00:00 AM PDT$/],
    ["Asia/Tokyo", /^Jan 16, 2025, 3:00:00 AM (?:GMT\+9|JST)$/, /^Jul 16, 2025, 2:00:00 AM (?:GMT\+9|JST)$/],
  ]) {
    await t.test(zone, async () => {
      await session(async page => {
        await seedHistory(page, rows);
        await page.evaluate(() => roomLogger.show());
        await waitForText(page, "last", summerDisplay);
        await panel(page).locator("#details > summary").click();
        assert.match(await panel(page).locator("#tempTime").textContent(), winterDisplay);
        assert.match(await panel(page).locator("#humidityTime").textContent(), summerDisplay);
        await panel(page).getByRole("tab", { name: "Data Management" }).click();
        await waitForText(page, "dbFirst", winterDisplay);
        assert.match(await panel(page).locator("#dbLast").textContent(), summerDisplay);
        const decision = page.waitForEvent("dialog").then(async dialog => {
          const text = dialog.message();
          await dialog.dismiss();
          return text;
        });
        const [canceled, prompt] = await Promise.all([
          page.evaluate(date => roomLogger.deleteBefore(date), summer), decision,
        ]);
        assert.equal(canceled, false);
        assert.match(prompt, new RegExp("dates before " + summerDisplay.source.slice(1, -1)));
        assert.deepEqual(await data(page), rows);
        const csv = await downloadText(page, () => page.evaluate(() => roomLogger.download()));
        const saved = await downloadText(page, () => page.evaluate(() => roomLogger.backup()));
        assert.equal(csv, toCsv(rows));
        assert.deepEqual(JSON.parse(saved), backupV3(rows.map(row => ({ row }))));
      }, { timezoneId: zone });
    });
  }
});

test("groups backup operations and bounds Data Management without narrowing a maximized Monitor", async () => {
  await session(async page => {
    await page.setViewportSize({ width: 1160, height: 860 });
    await seedHistory(page);
    await page.evaluate(() => roomLogger.show());
    const dashboard = panel(page);
    await dashboard.getByRole("button", { name: "Maximize dashboard" }).click();
    await waitForText(page, "total", /^3$/);
    assert.ok((await dashboard.locator("canvas").boundingBox()).width > 1100);

    await dashboard.getByRole("tab", { name: "Data Management" }).click();
    await waitForText(page, "dbCount", /^3$/);
    const managementView = management(page);
    const content = managementView.locator(".management-content");
    const { x, width } = await content.boundingBox();
    assert.equal(width, 800);
    assert.ok(Math.abs(x + width / 2 - 580) < 8);
    assert.deepEqual(await managementView.locator(".data-operations summary").allTextContents(),
      ["Export CSV", "Backup / Restore", "Delete measurements"]);
    assert.equal(await managementView.locator("#recovery").evaluate(node => node.closest(".data-operations")), null);

    const backup = managementView.locator("#backupOperation");
    const download = backup.getByRole("button", { name: "Download backup", includeHidden: true });
    const restore = backup.getByRole("button", { name: "Restore from backup", includeHidden: true });
    assert.equal(await download.isVisible(), false);
    assert.equal(await restore.isVisible(), false);
    await backup.locator("summary").click();
    assert.equal(await download.isVisible(), true);
    assert.equal(await restore.isVisible(), true);
    assert.match(await backup.textContent(), /Save all measurements to a JSON backup file/);
    assert.match(await backup.textContent(), /replaces all existing measurements after confirmation/);

    await page.setViewportSize({ width: 340, height: 650 });
    await page.waitForFunction(() => document.querySelector("aside").getBoundingClientRect().width === 340);
    for (const menu of ["exportOperation", "deleteOperation", "recovery"]) {
      await managementView.locator(`#${menu} > summary`).click();
    }
    assert.ok(await managementView.evaluate(node => node.scrollWidth === node.clientWidth));
    assert.equal(await download.isVisible(), true);
    assert.equal(await restore.isVisible(), true);
  });
});

test("Data Management combines file selection, recording in either tab, and busy operations", async () => {
  await session(async (page, newPage, recorded) => {
    await seedHistory(page);
    await page.evaluate(() => roomLogger.show());
    await panel(page).getByRole("tab", { name: "Data Management" }).click();
    const view = management(page);
    for (const menu of ["backupOperation", "exportOperation", "deleteOperation", "recovery"]) {
      await view.locator(`#${menu} > summary`).click();
    }
    const file = view.locator("#restoreFile");
    const restore = view.locator("#restoreJson");
    const downloadBackup = view.locator("#backupJson");
    const exportCsv = view.locator("#exportCsv");
    const checkChanges = async disabled => {
      for (const id of ["restoreJson", "deleteOld", "clearMeasurements", "resetStorage"]) {
        assert.equal(await view.locator("#" + id).isDisabled(), disabled, id);
      }
    };
    const selectedFile = { name: "synthetic.json", mimeType: "application/json", buffer: Buffer.from(backup(oldRows)) };
    await waitForText(page, "restoreAvailability", /^Choose a JSON backup file\.$/);
    assert.equal(await restore.isDisabled(), true);
    await file.dispatchEvent("cancel");
    assert.equal(await restore.isDisabled(), true);
    await file.setInputFiles(selectedFile);
    assert.equal(await view.locator("#restoreAvailability").isHidden(), true);
    await checkChanges(false);
    await file.dispatchEvent("cancel");
    assert.equal(await restore.isEnabled(), true);
    await file.setInputFiles([]);
    assert.equal(await restore.isDisabled(), true);
    await file.setInputFiles({ ...selectedFile, buffer: Buffer.from("{") });
    await restore.click();
    await waitForText(page, "restoreMessage", /^Backup is not valid JSON$/);
    await page.waitForFunction(() => !document.querySelector("aside").shadowRoot.getElementById("restoreJson").disabled);
    await checkChanges(false);
    assert.deepEqual(await data(page), oldRows);
    await file.setInputFiles(selectedFile);

    await page.evaluate(() => {
      navigator.storage.estimate = () => new Promise(resolve => { window.completeEstimate = resolve; });
    });
    await view.locator("#refreshStorage").click();
    await waitForText(page, "restoreAvailability", /^Wait for the current data operation to finish\.$/);
    assert.equal(await file.isDisabled(), true);
    assert.equal(await downloadBackup.isDisabled(), true);
    await checkChanges(true);

    const slowOptions = { ...options, intervalMs: 60_000 };
    assert.equal(await page.evaluate(opts => roomLogger.start(opts), slowOptions), true);
    await waitForText(page, "phase", /^Recording$/);
    assert.equal(await exportCsv.isDisabled(), true);
    await page.evaluate(() => window.completeEstimate({ usage: 2048, quota: 1_048_576 }));
    await waitForText(page, "restoreAvailability", /^Stop logging before restoring\.$/);
    await checkChanges(true);
    assert.equal(await file.isEnabled(), true);
    const csv = await downloadText(page, () => exportCsv.click());
    const saved = await downloadText(page, () => downloadBackup.click());
    assert.equal(csv, toCsv(await data(page)));
    assert.equal(JSON.parse(saved).measurements.length, 4);
    assert.equal(await restore.isDisabled(), true);
    await page.evaluate(() => roomLogger.stop());
    await waitForText(page, "restoreAvailability", /^$/);
    await checkChanges(false);

    const recorder = await newPage();
    assert.equal(await recorder.evaluate(opts => roomLogger.start(opts), slowOptions), true);
    await waitForText(page, "restoreAvailability", /^Measurement storage is in use in another tab\.$/);
    await checkChanges(true);
    assert.equal(await exportCsv.isEnabled(), true);
    assert.equal(await downloadBackup.isEnabled(), true);
    await recorder.evaluate(() => roomLogger.stop());
    await waitForText(page, "restoreAvailability", /^$/);
    await checkChanges(false);
    assert.ok(recorded.polls >= 1);
  });
});

test("Data Management shows operation-specific messages, expires successes and keeps errors", async () => {
  await session(async (page, _, recorded) => {
    await page.clock.install();
    await page.evaluate(() => {
      window.dashboardTimers = new Set();
      const schedule = window.setTimeout;
      const cancel = window.clearTimeout;
      window.setTimeout = (callback, delay, ...args) => {
        if (delay !== 5000) return schedule(callback, delay, ...args);
        const id = schedule(() => { window.dashboardTimers.delete(id); callback(...args); }, delay);
        window.dashboardTimers.add(id);
        return id;
      };
      window.clearTimeout = id => { window.dashboardTimers.delete(id); cancel(id); };
      roomLogger.show();
    });
    await panel(page).getByRole("tab", { name: "Data Management" }).click();
    await waitForText(page, "dbStatus", /^Ready$/);
    await waitForText(page, "storageMessage", /^$/);
    assert.equal(await management(page).getByText("Done.", { exact: true }).count(), 0);
    await page.evaluate(() => {
      const estimate = navigator.storage.estimate.bind(navigator.storage);
      navigator.storage.estimate = () => new Promise(resolve => { window.finishEstimate = () => resolve(estimate()); });
    });
    await management(page).getByRole("button", { name: "Refresh" }).click();
    await waitForText(page, "storageMessage", /^Reading storage information…$/);
    await page.evaluate(() => window.finishEstimate());
    await waitForText(page, "storageMessage", /^$/);
    await page.evaluate(() => { navigator.storage.estimate = async () => ({ usage: 2048, quota: 1048576 }); });

    await seedHistory(page);
    await management(page).locator("#exportOperation > summary").click();
    const csv = await downloadText(page, () => management(page).getByRole("button", { name: "Export CSV" }).click());
    assert.equal(csv, toCsv(oldRows));
    await waitForText(page, "csvMessage", /^CSV download initiated$/);
    await page.clock.fastForward(5200);
    await waitForText(page, "csvMessage", /^$/);
    await management(page).locator("#exportFrom").fill("2025-02-12T00:00");
    await management(page).locator("#exportTo").fill("2025-02-11T00:00");
    await management(page).getByRole("button", { name: "Export CSV" }).click();
    await waitForText(page, "csvMessage", /^Start must not be later than end$/);
    await page.clock.fastForward(5200);
    await waitForText(page, "csvMessage", /^Start must not be later than end$/);

    await management(page).locator("#backupOperation > summary").click();
    await management(page).locator("#restoreFile").setInputFiles({
      name: "synthetic.json", mimeType: "application/json", buffer: Buffer.from(backup(oldRows)),
    });
    page.once("dialog", dialog => dialog.dismiss());
    await management(page).getByRole("button", { name: "Restore from backup" }).click();
    await waitForText(page, "restoreMessage", /^$/);
    await confirmed(page, () => management(page).getByRole("button", { name: "Restore from backup" }).click());
    await waitForText(page, "restoreMessage", /^3 measurements restored$/);
    await waitForText(page, "dbCount", /^3$/);
    const file = management(page).locator("#restoreFile");
    const restore = management(page).getByRole("button", { name: "Restore from backup" });
    await file.setInputFiles({
      name: "empty.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backupV2([]))),
    });
    page.once("dialog", dialog => dialog.dismiss());
    await restore.click();
    await waitForText(page, "restoreMessage", /^$/);
    await waitForText(page, "dbCount", /^3$/);
    await confirmed(page, () => restore.click());
    await waitForText(page, "restoreMessage", /^0 measurements restored$/);
    await waitForText(page, "dbCount", /^0$/);
    await waitForText(page, "dbBytes", /^2 B$/);
    for (const field of ["dbFirst", "dbLast", "dbDuration", "dbDaily"]) await waitForText(page, field, /^—$/);
    assert.deepEqual(await data(page), []);
    await file.setInputFiles({
      name: "synthetic.json", mimeType: "application/json", buffer: Buffer.from(backup(oldRows)),
    });
    await confirmed(page, () => restore.click());
    await waitForText(page, "restoreMessage", /^3 measurements restored$/);

    await management(page).locator("#deleteOperation > summary").click();
    await management(page).locator("#keepDays").selectOption("date");
    await management(page).locator("#cutoffDate").fill("2025-02-01");
    await management(page).getByRole("button", { name: "Review deletion" }).click();
    await waitForText(page, "deleteMessage", /^No matching measurements$/);
    await confirmed(page, () => management(page).getByRole("button", { name: "Clear all measurements" }).click());
    await waitForText(page, "deleteMessage", /^3 measurements deleted$/);

    const saved = await downloadText(page, () => management(page).getByRole("button", { name: "Download backup", exact: true }).click());
    assert.deepEqual(JSON.parse(saved), backupV3([]));
    await waitForText(page, "backupMessage", /^JSON backup download initiated$/);
    assert.ok(await page.evaluate(() => window.dashboardTimers.size > 0));
    await page.evaluate(() => roomLogger.hide());
    assert.equal(await page.evaluate(() => window.dashboardTimers.size), 0);
    assert.equal(recorded.polls, 0);
  });
});
