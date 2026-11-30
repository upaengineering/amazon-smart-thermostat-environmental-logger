"use strict";
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const { test } = require("node:test");
const { createLogger, parseResponse, toCsv } = require("../logger.js");

const timestamp = "2025-01-01T12:00:00.000Z";
const sensorTime = "2025-01-01T11:59:00.123456Z";
const key = "measurements";
const payload = require("./alexa-response.json");
const options = { endpointId: "synthetic-device" };
const flush = () => new Promise(resolve => setImmediate(resolve));
const ok = () => ({ ok: true, status: 200, json: async () => payload });
const graphqlFailure = (errors, retryAfter, status = 200) => ({
  ok: status === 200,
  status,
  headers: new Headers(retryAfter ? { "Retry-After": retryAfter } : {}),
  json: async () => [{ ...payload[0], errors }],
});

function fixture(fetch = async () => ok()) {
  const saved = new Map();
  const timers = new Map();
  let id = 0;
  let busy = false;
  const messages = [];
  const browser = Object.assign(new EventTarget(), {
    console: { info: message => messages.push(message), warn: message => messages.push(message) },
    location: { origin: "https://alexa.amazon.com" },
    navigator: { locks: { request: async (_name, _options, callback) => {
      if (busy) return callback(null);
      busy = true;
      try {
        return await callback({});
      } finally {
        busy = false;
      }
    } } },
    performance: { now: () => 0 },
    setTimeout: (callback, delay) => { timers.set(++id, { callback, delay }); return id; },
    clearTimeout: timer => timers.delete(timer),
    fetch,
  });
  const read = () => JSON.parse(saved.get(key) ?? "[]");
  browser.testStorage = {
    count: async () => read().length,
    data: async () => read(),
    append: async row => {
      const rows = read();
      rows.push(row);
      saved.set(key, JSON.stringify(rows));
      return { row, time: Date.parse(row.timestamp), id: rows.length };
    },
  };
  return { browser, saved, timers, messages };
}

const createTestLogger = browser => createLogger(browser, browser.testStorage);

function fire(timers, delay) {
  const [id, timer] = [...timers].find(([, item]) => item.delay === delay);
  timers.delete(id);
  timer.callback();
}

test("guards the recording tab from the first poll through backoff and removes the guard on stop", async () => {
  let calls = 0;
  let now = 0;
  let finishFirstPoll;
  const { browser, timers } = fixture(async () => {
    calls++;
    if (calls === 1) return new Promise(resolve => { finishFirstPoll = resolve; });
    if (calls === 2) throw new Error("Synthetic network failure");
    return ok();
  });
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  const listeners = () => getEventListeners(browser, "beforeunload").length;
  assert.equal(listeners(), 0);
  assert.equal(await logger.start(options), true);
  assert.equal(logger.status().phase, "starting");
  assert.equal(await logger.start(options), false);
  assert.equal(listeners(), 1);

  const event = new Event("beforeunload", { cancelable: true });
  Object.defineProperty(event, "returnValue", { value: "", writable: true });
  assert.equal(browser.dispatchEvent(event), false);
  assert.equal(event.returnValue, true);
  assert.equal(calls, 1);
  finishFirstPoll(ok());
  await flush();
  assert.equal(logger.status().phase, "running");
  assert.equal(listeners(), 1);

  now = 60_000;
  fire(timers, 60_000);
  await flush();
  assert.match(logger.status().lastError, /Backoff: retrying in 120 s/);
  assert.equal(listeners(), 1);
  now = 180_000;
  fire(timers, 120_000);
  await flush();
  assert.equal(await logger.count(), 2);
  assert.equal(listeners(), 1);
  assert.equal(logger.stop(), true);
  assert.equal(listeners(), 0);
  await flush();

  assert.equal(await logger.start(options), true);
  assert.equal(listeners(), 1);
  assert.equal(logger.stop(), true);
  await flush();
  assert.equal(listeners(), 0);
});

test("never registers the unload guard for a lock denial, failed storage check, or canceled start", async () => {
  let requests = 0;
  let finishStorageCheck;
  const { browser } = fixture(async () => { requests++; return ok(); });
  const logger = createTestLogger(browser);
  const lockRequest = browser.navigator.locks.request;
  browser.navigator.locks.request = async (_name, _options, callback) => callback(null);
  assert.equal(await logger.start(options), false);
  assert.equal(getEventListeners(browser, "beforeunload").length, 0);

  browser.navigator.locks.request = lockRequest;
  browser.testStorage.count = async () => { throw new Error("Synthetic storage check failure"); };
  assert.equal(await logger.start(options), false);
  assert.equal(getEventListeners(browser, "beforeunload").length, 0);

  browser.testStorage.count = () => new Promise(resolve => { finishStorageCheck = resolve; });
  const starting = logger.start(options);
  assert.equal(getEventListeners(browser, "beforeunload").length, 0);
  assert.equal(logger.stop(), true);
  finishStorageCheck(0);
  assert.equal(await starting, false);
  assert.equal(getEventListeners(browser, "beforeunload").length, 0);
  assert.equal(requests, 0);
});

test("cleans up the unload guard when authorization or a storage write fails", async () => {
  for (const failure of ["auth", "storage"]) {
    const { browser, timers } = fixture(async () => {
      assert.equal(getEventListeners(browser, "beforeunload").length, 1);
      return failure === "auth" ? { ...ok(), status: 401, ok: false } : ok();
    });
    if (failure === "storage") {
      browser.testStorage.append = async () => { throw new Error("Synthetic write failure"); };
    }
    const logger = createTestLogger(browser);
    assert.equal(await logger.start(options), true);
    await flush();
    assert.equal(logger.status().phase, "idle");
    assert.match(logger.status().lastError, failure === "auth" ? /authorization failed/ : /Cannot save measurements/);
    assert.equal(getEventListeners(browser, "beforeunload").length, 0);
    assert.equal(timers.size, 0);
  }
});

test("maps sensor values, units and unchanged sample timestamps", () => {
  const row = parseResponse(payload, timestamp);
  assert.deepEqual(row, {
    timestamp, temperature: 68, temperature_scale: "FAHRENHEIT", humidity: 40,
    heater: "OFF", temperature_sample: sensorTime, humidity_sample: sensorTime, heater_raw: "OFF",
  });
  const next = parseResponse(payload, "2025-01-01T12:05:00Z");
  assert.equal(next.temperature_sample, sensorTime);
});

test("maps all active primary stages to ON and preserves the raw code", () => {
  const response = structuredClone(payload);
  const stage = response[0].data.endpoint.features[1].properties[0].primaryHeaterStageValue;
  for (const [code, state] of [["OFF", "OFF"], ["STAGE_1", "ON"], ["STAGE_2", "ON"], ["STAGE_3", "ON"],
    ["UNKNOWN", null], ["STAGE_4", null], [null, null]]) {
    stage.value = code;
    const row = parseResponse(response, timestamp);
    assert.equal(row.heater, state);
    assert.equal(row.heater_raw, code);
  }
});

test("preserves missing and malformed fields as null and exposes unverified heater codes", () => {
  const malformed = structuredClone(payload);
  const [environment, heating] = malformed[0].data.endpoint.features;
  const [, temperature, humidity] = environment.properties;
  temperature.temperature.scale = "unknown";
  temperature.timeOfSample = "2025-02-30T11:00:00Z";
  humidity.relativeHumidityValue.value = 101;
  humidity.timeOfSample = "2025-01-01T10:00:00";
  for (const heater of ["ON", "SYNTHETIC_ACTIVE_STAGE", 0, false]) {
    heating.properties[0].primaryHeaterStageValue.value = heater;
    const parsed = parseResponse(malformed, timestamp);
    assert.deepEqual(Object.values(parsed), [timestamp, null, null, null, null, null, null, heater]);
  }
  const missing = parseResponse([{ data: { endpoint: { features: [null, {}] } } }], timestamp);
  assert.deepEqual(Object.values(missing), [timestamp, null, null, null, null, null, null, null]);
});

test("rejects malformed batches, GraphQL errors and a missing endpoint", () => {
  for (const invalid of [payload[0], [], [null], [...payload, { errors: [{}] }]]) {
    assert.throws(() => parseResponse(invalid, timestamp), /Invalid GraphQL response/);
  }
  assert.throws(() => parseResponse([{ ...payload[0], errors: [{}] }], timestamp), /GraphQL returned errors/);
  assert.throws(() => parseResponse([{ data: { endpoint: null } }], timestamp), /missing the thermostat endpoint/);
  assert.throws(() => parseResponse([{ data: { endpoint: {} } }], timestamp), /missing thermostat features/);
});

test("protects formula-like CSV strings while leaving numeric temperatures and normal stage values intact", () => {
  const row = { ...parseResponse(payload, timestamp), temperature: -12.5 };
  const baseline = "timestamp,temperature,temperature_scale,humidity,heater,temperature_sample,humidity_sample,heater_raw,cooler,cooler_raw\r\n"
    + timestamp + ",-12.5,FAHRENHEIT,40,OFF," + sensorTime + "," + sensorTime + ",OFF,,\r\n";
  assert.equal(toCsv([row]), baseline);
  for (const value of ["=1+2", "+1", "-1", "@SUM(1)", "\ttext", "\rtext", "\ntext",
    "  =1", "\u0001+1", "\u200b@SUM(1)", "　－1", "＝1", "＋1", "＠SUM(1)", '=SUM("1",2)\n']) {
    const escaped = "\"'" + value.replaceAll('"', '""') + '"';
    const csv = toCsv([{ ...row, heater_raw: value, cooler_raw: value }]);
    assert.equal(csv, baseline.replace(",OFF,,\r\n", "," + escaped + ",," + escaped + "\r\n"));
  }
  for (const value of ["OFF", "ON", "STAGE_1", "STAGE_2", "STAGE_3", "UNKNOWN", -1]) {
    assert.ok(toCsv([{ ...row, heater_raw: value, cooler_raw: value }]).endsWith("," + value + ",," + value + "\r\n"));
  }
});

test("appends cooling columns and leaves them empty for old rows", () => {
  assert.equal(toCsv([{ timestamp, heater: "OFF" }, { timestamp, heater_raw: 'a,"b"\nc', cooler: "ON", cooler_raw: "STAGE_2" }]),
    "timestamp,temperature,temperature_scale,humidity,heater,temperature_sample,humidity_sample,heater_raw,cooler,cooler_raw\r\n" +
    timestamp + ',,,,OFF,,,,,\r\n' + timestamp + ',,,,,,,"a,""b""\nc",ON,STAGE_2\r\n');
});

test("records cooling-only properties, preserves raw values, and distinguishes absent and unknown cooling", async () => {
  const sample = raw => [{ data: { endpoint: { features: [{ properties: [
    { __typename: "HvacCoolerStage", coolerStageValue: { value: raw } },
  ] }] } } }];
  for (const [raw, state] of [["OFF", "OFF"], ["STAGE_1", "ON"], ["STAGE_2", "ON"], ["STAGE_3", "ON"],
    ["UNKNOWN", null], [undefined, null], ["STAGE_4", null], [0, null], [false, null]]) {
    const row = parseResponse(sample(raw), timestamp, { requireMeasurementProperties: true });
    assert.equal(row.cooler, state);
    assert.equal(row.cooler_raw, raw ?? null);
    assert.equal(row.heater, null);
  }
  assert.equal(Object.hasOwn(parseResponse(payload, timestamp), "cooler_raw"), false);
  const { browser } = fixture(async (_url, request) => {
    const [operation] = JSON.parse(request.body);
    assert.equal(operation.query, require("node:fs").readFileSync(require.resolve("../tools/graphql/13-read-environment-hvac.graphql"), "utf8").trim());
    return { ...ok(), json: async () => sample("STAGE_2") };
  });
  const logger = createTestLogger(browser);
  assert.equal(await logger.start(options), true);
  await flush();
  assert.equal(logger.status().phase, "running");
  assert.equal((await logger.data())[0].cooler_raw, "STAGE_2");
  logger.stop();
  await flush();
});

test("requires at least 60 seconds for new recordings before requesting discovery or measurements", async () => {
  let requests = 0;
  const { browser, timers } = fixture(async () => { requests++; return ok(); });
  const logger = createTestLogger(browser);
  for (const intervalMs of [1_000, 59_999, 60_000.5, 2_147_483_648]) {
    for (const settings of [{ intervalMs }, { ...options, intervalMs }]) {
      await assert.rejects(logger.start(settings), /intervalMs must be an integer between 60000 and 2147483647/);
    }
  }
  assert.equal(requests, 0);
  assert.equal(timers.size, 0);
  assert.equal(await logger.count(), 0);
  assert.equal(logger.status().phase, "idle");

  for (const [index, intervalMs] of [undefined, 60_000, 60_001, 300_000].entries()) {
    assert.equal(await logger.start({ ...options, intervalMs }), true);
    await flush();
    assert.equal(logger.status().phase, "running");
    assert.equal(logger.status().intervalMs, intervalMs ?? 60_000);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [intervalMs ?? 60_000]);
    assert.equal(requests, index + 1);
    assert.equal(await logger.count(), index + 1);
    assert.equal(logger.stop(), true);
    await flush();
    assert.equal(timers.size, 0);
  }
});

test("prevents duplicate starts across instances and persists through reload", async () => {
  let calls = 0;
  const { browser, saved, timers } = fixture(async (url, request) => {
    assert.equal(url, "https://alexa.amazon.com/nexus/v1/graphql");
    assert.equal(request.method, "POST");
    assert.equal(request.credentials, "include");
    assert.equal(request.mode, "cors");
    assert.deepEqual(request.headers, {
      accept: "*/*",
      "accept-language": "en-US",
      "content-type": "application/json",
      "x-amzn-caller-package": "AlexaDCWebsiteAssets",
    });
    const batch = JSON.parse(request.body);
    assert.equal(Array.isArray(batch), true);
    assert.equal(batch.length, 1);
    const [operation] = batch;
    assert.deepEqual(Object.keys(operation), ["operationName", "query", "variables"]);
    assert.equal(operation.operationName, "ReadEnvironment");
    assert.deepEqual(operation.variables, { endpointId: options.endpointId });
    assert.match(operation.query, /^query ReadEnvironment\(\$endpointId: String!\)/);
    assert.match(operation.query, /endpoint\(id: \$endpointId\)/);
    for (const type of ["TemperatureSensor", "RelativeHumidity", "HvacPrimaryHeaterStage"]) {
      assert.ok(operation.query.includes("... on " + type));
    }
    assert.doesNotMatch(operation.query, /\bmutation\b/);
    calls++;
    return ok();
  });
  saved.set(key, JSON.stringify([{ timestamp }]));
  const logger = createTestLogger(browser);
  const otherTab = createTestLogger(browser);
  assert.equal(await logger.start(options), true);
  assert.equal(await logger.start(options), false);
  assert.equal(await otherTab.start(options), false);
  assert.match(otherTab.status().lastError, /another tab/);
  await flush();
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [60_000]);
  fire(timers, 60_000);
  await flush();
  assert.equal(calls, 2);
  assert.equal(logger.status().lastHeaterRaw, "OFF");
  assert.equal(logger.stop(), true);
  assert.equal(logger.stop(), false);
  await flush();
  assert.equal(logger.status().phase, "idle");
  assert.equal(timers.size, 0);
  const rows = (await createTestLogger(browser).data());
  assert.equal(rows.length, 3);
  assert.equal(rows[0].timestamp, timestamp);
  assert.equal(rows[1].timestamp, new Date(rows[1].timestamp).toISOString());
  assert.equal(rows[1].temperature_sample, rows[2].temperature_sample);
  assert.equal(await otherTab.start({ ...options, intervalMs: 60_001 }), true);
  await flush();
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [60_001]);
  otherTab.stop();
  await flush();
});

test("stop aborts an in-flight poll and retains the lock until it settles", async () => {
  let complete;
  let signal;
  const { browser, timers } = fixture((_url, request) => {
    signal = request.signal;
    return new Promise(resolve => { complete = resolve; });
  });
  const logger = createTestLogger(browser);
  await logger.start(options);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [30_000]);
  logger.stop();
  assert.equal(signal.aborted, true);
  assert.equal(await createTestLogger(browser).start(options), false);
  complete(ok());
  await flush();
  assert.deepEqual((await logger.data()), []);
  assert.equal(timers.size, 0);
  assert.equal(logger.status().phase, "idle");
});

test("reports request failures and retries without fabricating rows", async () => {
  const unknownHeater = structuredClone(payload);
  unknownHeater[0].data.endpoint.features[1].properties[0].primaryHeaterStageValue.value = "SYNTHETIC_ACTIVE_STAGE";
  const responses = [
    async () => ({ ...ok(), json: async () => { throw new Error("private body"); } }),
    async (_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
    async () => ({ ...ok(), json: async () => unknownHeater }),
  ];
  const { browser, timers, messages } = fixture((...args) => responses.shift()(...args));
  let now = 0;
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start(options);
  await flush();
  assert.match(logger.status().lastError, /invalid JSON/);
  assert.match(messages.at(-1), /invalid JSON/);
  assert.deepEqual((await logger.data()), []);
  now += 60_000;
  fire(timers, 60_000);
  now += 30_000;
  fire(timers, 30_000);
  await flush();
  assert.match(logger.status().lastError, /timed out/);
  assert.equal((await logger.data()).length, 0);
  now += 120_000;
  fire(timers, 120_000);
  await flush();
  assert.equal(logger.status().lastError, null);
  assert.equal((await logger.data()).length, 1);
  assert.equal((await logger.data())[0].heater, null);
  assert.equal(logger.status().lastHeaterRaw, "SYNTHETIC_ACTIVE_STAGE");
  assert.equal((await createTestLogger(browser).data())[0].heater_raw, "SYNTHETIC_ACTIVE_STAGE");
  logger.stop();
  await flush();
});

test("stops polling and releases the lock after authorization failures", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const { browser, timers, saved } = fixture(async () => {
      calls++;
      return calls === 1 ? { ok: false, status } : ok();
    });
    const history = JSON.stringify([{ timestamp }]);
    saved.set(key, history);
    const logger = createTestLogger(browser);
    assert.equal(await logger.start(options), true);
    await flush();
    assert.match(logger.status().lastError, new RegExp("authorization failed .*" + status));
    assert.equal(logger.status().phase, "idle");
    assert.equal(calls, 1);
    assert.equal(timers.size, 0);
    assert.equal(saved.get(key), history);
    assert.equal(await logger.start(options), true);
    await flush();
    assert.equal((await logger.data()).length, 2);
    logger.stop();
    await flush();
  }
});

test("backs off for consecutive server and network errors up to the cap", async () => {
  let now = 0;
  let calls = 0;
  const { browser, timers, messages } = fixture(async () => {
    if (++calls === 2) throw new Error("private transport details");
    if (calls === 3) {
      return { ...ok(), json: async () => { throw new TypeError("private body details"); } };
    }
    return { status: calls % 2 ? 502 : 503, ok: false };
  });
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start(options);
  for (const delay of [120_000, 240_000, 480_000, 900_000, 900_000]) {
    await flush();
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [delay]);
    assert.match(logger.status().lastError, /Backoff/);
    assert.doesNotMatch(messages.at(-1), /private/);
    assert.deepEqual((await logger.data()), []);
    now += delay;
    fire(timers, delay);
  }
  logger.stop();
  await flush();
});

test("backs off on rate limits, honors Retry-After and resets after success", async () => {
  const limited = (status, retryAfter = null) => ({
    ok: false, status, headers: new Headers(retryAfter ? { "Retry-After": retryAfter } : {}),
  });
  const replies = [limited(429), limited(429, "300"), ok(), limited(429)];
  const { browser, timers, messages } = fixture(async () => replies.shift());
  let now = 0;
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start(options);
  for (const [delay, rows] of [[120_000, 0], [300_000, 0], [60_000, 1]]) {
    await flush();
    assert.equal((await logger.data()).length, rows);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [delay]);
    now += delay;
    fire(timers, delay);
  }
  await flush();
  assert.match(logger.status().lastError, /HTTP 429.*120 s/);
  assert.match(messages.at(-1), /rate limit.*Backoff.*120 s/);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [120_000]);
  logger.stop();
  await flush();
  assert.equal(timers.size, 0);
});

test("honors an HTTP-date Retry-After on service unavailable", async t => {
  t.mock.method(Date, "now", () => Date.parse("2025-01-01T12:00:00Z"));
  const { browser, timers } = fixture(async () => ({
    ok: false, status: 503,
    headers: new Headers({ "Retry-After": "Wed, 01 Jan 2025 12:10:00 GMT" }),
  }));
  const logger = createTestLogger(browser);
  await logger.start(options);
  await flush();
  assert.match(logger.status().lastError, /HTTP 503.*600 s/);
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [600_000]);
  logger.stop();
  await flush();
});

test("stops on HTTP 200 GraphQL authorization errors and prioritizes them over rate limits", async () => {
  const authErrors = [
    { extensions: { code: "UNAUTHENTICATED" } },
    { errorType: "UNAUTHORIZED" },
    { extensions: { http: { status: 401 } } },
    { extensions: { http: { status: "403" } } },
    { extensions: { code: "FORBIDDEN" } },
    { extensions: { code: "ACCESS_DENIED" } },
    { message: "Access denied: synthetic error details" },
  ];
  for (const [index, error] of authErrors.entries()) {
    const initialRows = index % 2;
    let calls = 0;
    const { browser, timers, messages } = fixture(async () =>
      ++calls <= initialRows ? ok() : graphqlFailure([{ extensions: { code: "THROTTLED" } }, error], "600"));
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    if (initialRows) {
      assert.equal((await logger.data()).length, 1);
      fire(timers, 60_000);
      await flush();
    }
    assert.equal(logger.status().phase, "idle");
    assert.match(logger.status().lastError, /authorization failed .*signed in/);
    assert.equal((await logger.data()).length, initialRows);
    assert.equal(calls, initialRows + 1);
    assert.equal(timers.size, 0);
    assert.ok(messages.every(message => !message.includes("synthetic error details")));
  }
});

test("backs off for HTTP 200 GraphQL rate limits, respects Retry-After, and resets after a saved response", async t => {
  const base = Date.parse(timestamp);
  let now = 0;
  t.mock.method(Date, "now", () => base + now);
  const replies = [
    graphqlFailure([{ extensions: { code: "RATE_LIMITED" } }], "600"),
    graphqlFailure([{ errorType: "RATE_LIMIT_EXCEEDED" }], new Date(base + 900_000).toUTCString()),
    graphqlFailure([{ extensions: { http: { status: 429 } } }]),
    ok(),
    graphqlFailure([{ extensions: { code: "TOO_MANY_REQUESTS" } }]),
  ];
  let calls = 0;
  const { browser, timers } = fixture(async () => replies[calls++]);
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start(options);
  for (const [delay, rows] of [[600_000, 0], [300_000, 0], [480_000, 0], [60_000, 1], [120_000, 1]]) {
    await flush();
    assert.equal((await logger.data()).length, rows);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [delay]);
    if (delay === 60_000) assert.equal(logger.status().lastError, null);
    else assert.match(logger.status().lastError, /GraphQL rate limit.*Backoff/);
    if (calls === replies.length) break;
    now += delay;
    fire(timers, delay);
  }
  assert.equal(logger.stop(), true);
  await flush();
  assert.equal(calls, 5);
  assert.equal(timers.size, 0);
  assert.equal(logger.status().phase, "idle");
});

test("keeps the configured interval and caps each timer for a long GraphQL Retry-After", async () => {
  let now = 0;
  let calls = 0;
  const limited = retryAfter => graphqlFailure([{ message: "Too many requests: synthetic details" }], retryAfter);
  const replies = [limited("10"), limited("3000000"), ok()];
  const { browser, timers } = fixture(async () => replies[calls++]);
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start({ ...options, intervalMs: 300_000 });
  const chunk = 2_147_483_647;
  for (const [delay, requests] of [[300_000, 1], [chunk, 2], [3_000_000_000 - chunk, 2]]) {
    await flush();
    assert.equal(calls, requests);
    assert.equal((await logger.data()).length, 0);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [delay]);
    now += delay;
    fire(timers, delay);
  }
  await flush();
  assert.equal(calls, 3);
  assert.equal((await logger.data()).length, 1);
  logger.stop();
  await flush();
});

test("stops on permanent GraphQL validation and parse errors without reporting raw details", async () => {
  for (const error of [
    { extensions: { code: "GRAPHQL_VALIDATION_FAILED" }, message: "Synthetic private details" },
    { errorType: "GRAPHQL_PARSE_FAILED" },
    { errorType: "ValidationError" },
    { message: "Cannot query field synthetic_field" },
  ]) {
    const { browser, timers, messages } = fixture(async () =>
      graphqlFailure([{ extensions: { code: "INTERNAL_SERVER_ERROR" } }, error]));
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.equal(logger.status().phase, "idle");
    assert.match(logger.status().lastError, /rejected the measurement query/);
    assert.equal(timers.size, 0);
    assert.equal((await logger.data()).length, 0);
    assert.ok(messages.every(message => !/private details|synthetic_field/.test(message)));
  }
});

test("backs off on temporary or incomplete GraphQL responses without saving partial results", async () => {
  let now = 0;
  const replies = [
    graphqlFailure([{ extensions: { code: { toString: null } }, message: { toString: null } }]),
    { ...ok(), json: async () => [{ data: { endpoint: {} } }] },
    { ...ok(), json: async () => [{ ...payload[0], errors: {} }] },
    ok(),
  ];
  const { browser, timers } = fixture(async () => replies.shift());
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  await logger.start(options);
  for (const delay of [120_000, 240_000, 480_000]) {
    await flush();
    assert.equal((await logger.data()).length, 0);
    assert.deepEqual([...timers.values()].map(timer => timer.delay), [delay]);
    now += delay;
    fire(timers, delay);
  }
  await flush();
  assert.equal((await logger.data()).length, 1);
  logger.stop();
  await flush();
});

test("classifies HTTP 400 and 422 GraphQL bodies without saving their partial data", async () => {
  for (const [status, rejected] of [[400, "GRAPHQL_VALIDATION_FAILED"], [422, "GRAPHQL_PARSE_FAILED"]]) {
    for (const [code, expectedError] of [
      ["UNAUTHENTICATED", /authorization failed/],
      [rejected, /rejected the measurement query/],
      ["THROTTLED", /GraphQL rate limit.*600 s/],
    ]) {
      let now = 0;
      let reads = 0;
      const calls = [];
      const error = graphqlFailure([{ extensions: { code }, message: "synthetic private response" }], "600", status);
      const { browser, timers, messages } = fixture(async () => {
        calls.push(now);
        if (calls.length > 1) return ok();
        return { ...error, json: async () => {
          reads++;
          const batch = await error.json();
          return status === 422 ? batch[0] : batch;
        } };
      });
      browser.performance.now = () => now;
      const logger = createTestLogger(browser);
      assert.equal(await logger.start(options), true);
      await flush();
      assert.match(logger.status().lastError, expectedError);
      assert.doesNotMatch(messages.join("\n"), /synthetic private response/);
      assert.equal(reads, 1);
      assert.equal(await logger.count(), 0);
      assert.deepEqual(calls, [0]);
      if (code === "THROTTLED") {
        assert.deepEqual([...timers.values()].map(timer => timer.delay), [600_000]);
        now = 600_000;
        fire(timers, 600_000);
        await flush();
        assert.deepEqual(calls, [0, 600_000]);
        assert.equal(await logger.count(), 1);
        assert.equal(logger.status().lastError, null);
        logger.stop();
        await flush();
      }
      assert.equal(logger.status().phase, "idle");
      assert.equal(timers.size, 0);
    }
  }
});

test("stops on mixed GraphQL failures while keeping the rate deadline for manual starts", async () => {
  const validation = { extensions: { code: "GRAPHQL_VALIDATION_FAILED", http: { status: 429 } } };
  const auth = { errorType: "FORBIDDEN" };
  for (const [status, errors, expectedError] of [
    [200, [validation], /rejected the measurement query/],
    [400, [validation, auth], /authorization failed/],
    [422, [auth, validation], /authorization failed/],
    [429, [validation], /rejected the measurement query/],
  ]) {
    let now = 0;
    const calls = [];
    const { browser, timers } = fixture(async () => {
      calls.push(now);
      return calls.length === 1 ? graphqlFailure(errors, "600", status) : ok();
    });
    browser.performance.now = () => now;
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.equal(logger.status().phase, "idle");
    assert.match(logger.status().lastError, expectedError);
    assert.equal(await logger.count(), 0);
    assert.equal(timers.size, 0);
    now = 180_000;
    assert.equal(await logger.start({ ...options, intervalMs: 60_000 }), false);
    assert.match(logger.status().lastError, /Wait 420 s/);
    now = 599_999;
    assert.equal(await logger.start(), false);
    assert.match(logger.status().lastError, /Wait 1 s/);
    now = 600_000;
    assert.deepEqual(calls, [0]);
    assert.equal(timers.size, 0);
    assert.equal(await logger.start(options), true);
    await flush();
    assert.deepEqual(calls, [0, 600_000]);
    assert.equal(await logger.count(), 1);
    logger.stop();
    await flush();
    assert.equal(timers.size, 0);
  }
});

test("stops on HTTP 400 and 422 with non-GraphQL bodies and never saves data from an HTTP failure", async () => {
  for (const [status, response] of [
    [400, new Response("<html>Synthetic private response</html>", { status: 400 })],
    [422, new Response("{", { status: 422 })],
    [400, new Response(null, { status: 400 })],
    [422, Response.json(payload, { status: 422 })],
  ]) {
    const { browser, timers, messages } = fixture(async () => response);
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.equal(response.bodyUsed, response.body !== null);
    assert.match(logger.status().lastError, new RegExp("rejected the measurement query.*HTTP " + status));
    assert.equal(logger.status().phase, "idle");
    assert.equal(await logger.count(), 0);
    assert.equal(timers.size, 0);
    assert.doesNotMatch(messages.join("\n"), /Synthetic private response/);
  }
});

test("keeps discovery throttling across explicit measurement starts and converts HTTP-date once", async t => {
  const base = Date.parse(timestamp);
  let wallTime = base;
  let now = 0;
  const calls = [];
  t.mock.method(Date, "now", () => wallTime);
  const { browser, timers } = fixture(async (_url, request) => {
    const operation = JSON.parse(request.body)[0].operationName;
    calls.push([operation, now]);
    return operation === "DiscoverThermostats"
      ? graphqlFailure([{ errorType: "THROTTLED" }], new Date(base + 600_000).toUTCString(), 422)
      : ok();
  });
  browser.performance.now = () => now;
  const logger = createTestLogger(browser);
  assert.equal(await logger.start(), false);
  assert.match(logger.status().lastError, /Wait 600 s/);
  assert.equal(timers.size, 0);
  wallTime += 86_400_000;
  now = 599_999;
  assert.equal(await logger.start(options), false);
  assert.equal(await logger.count(), 0);
  assert.deepEqual(calls, [["DiscoverThermostats", 0]]);
  now = 600_000;
  assert.equal(await logger.start(options), true);
  await flush();
  assert.deepEqual(calls, [["DiscoverThermostats", 0], ["ReadEnvironment", 600_000]]);
  assert.equal(logger.status().phase, "running");
  assert.equal(await logger.count(), 1);
  logger.stop();
  await flush();
});

test("retains rate deadlines after Stop and permits immediate restarts after ordinary failures", async () => {
  for (const [reply, deadline, initialRows] of [
    [graphqlFailure([{ errorType: "THROTTLED" }]), 120_000, 0],
    [graphqlFailure([{ errorType: "THROTTLED" }], "3000000"), 3_000_000_000, 0],
    [graphqlFailure([{ extensions: { code: "INTERNAL_SERVER_ERROR" } }], undefined, 409), 0, 0],
    [{ status: 503, ok: false }, 0, 0],
    [ok(), 0, 1],
  ]) {
    let now = 0;
    const calls = [];
    const { browser, timers } = fixture(async () => {
      calls.push(now);
      return calls.length === 1 ? reply : ok();
    });
    browser.performance.now = () => now;
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.equal(await logger.count(), initialRows);
    assert.deepEqual([...timers.values()].map(timer => timer.delay),
      [deadline ? Math.min(2_147_483_647, deadline) : initialRows ? 60_000 : 120_000]);
    assert.equal(logger.stop(), true);
    await flush();
    assert.equal(timers.size, 0);
    if (deadline) {
      now = deadline - 1;
      assert.equal(await logger.start(options), false);
      assert.match(logger.status().lastError, /Wait 1 s/);
      assert.deepEqual(calls, [0]);
    }
    now = deadline;
    assert.equal(await logger.start(options), true);
    await flush();
    assert.deepEqual(calls, [0, deadline]);
    assert.equal(await logger.count(), initialRows + 1);
    assert.equal(logger.status().lastError, null);
    logger.stop();
    await flush();
  }
});

test("times out or cancels HTTP error body reads without losing an HTTP 429 deadline", async () => {
  for (const [status, action] of [[400, "timeout"], [422, "stop"], [429, "stop"]]) {
    let now = 0;
    let reads = 0;
    const calls = [];
    const { browser, timers, messages } = fixture(async (_url, { signal }) => {
      calls.push(now);
      return {
        status, ok: false, headers: new Headers({ "Retry-After": "600" }),
        json: () => {
          reads++;
          return new Promise((_, reject) => signal.addEventListener("abort", () =>
            reject(new TypeError("synthetic interrupted body")), { once: true }));
        },
      };
    });
    browser.performance.now = () => now;
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.equal(reads, 1);
    if (action === "timeout") {
      now = 30_000;
      fire(timers, 30_000);
      await flush();
      assert.match(logger.status().lastError, /Request timed out/);
    }
    assert.equal(logger.stop(), true);
    await flush();
    assert.equal(logger.status().phase, "idle");
    assert.equal(timers.size, 0);
    assert.equal(await logger.count(), 0);
    assert.deepEqual(calls, [0]);
    assert.doesNotMatch(messages.join("\n"), /synthetic interrupted body/);
    if (status === 429) {
      assert.equal(await logger.start(options), false);
      assert.match(logger.status().lastError, /Wait 600 s/);
      assert.deepEqual(calls, [0]);
    }
  }
});

test("requires an endpoint ID and preserves unreadable or full storage", async () => {
  let calls = 0;
  const { browser, saved, timers } = fixture(async () => { calls++; return ok(); });
  const logger = createTestLogger(browser);
  for (const endpointId of [null, " ", "YOUR_DEVICE_ENDPOINT_ID"]) {
    await assert.rejects(logger.start({ endpointId }), /Provide your thermostat endpointId/);
  }
  saved.set(key, "invalid");
  assert.equal(await logger.start(options), false);
  assert.equal(saved.get(key), "invalid");
  const history = JSON.stringify([{ timestamp }]);
  saved.set(key, history);
  const append = browser.testStorage.append;
  browser.testStorage.append = async () => { throw new Error("quota"); };
  assert.equal(await logger.start(options), true);
  await flush();
  assert.match(logger.status().lastError, /Cannot save/);
  assert.equal(logger.status().phase, "idle");
  assert.equal(timers.size, 0);
  assert.equal(calls, 1);
  assert.equal(saved.get(key), history);
  browser.testStorage.append = append;
  assert.equal(await logger.start(options), true);
  await flush();
  assert.equal((await logger.data()).length, 2);
  logger.stop();
  await flush();
});

test("announces the installed version and preserves an existing logger and history", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const script = fs.readFileSync(require.resolve("../logger.js"), "utf8");
  const { browser, messages, saved } = fixture();
  const history = JSON.stringify([{ timestamp }]);
  saved.set(key, history);
  const context = vm.createContext({ window: browser, TextEncoder });
  vm.runInContext(script, context);
  const instance = browser.roomLogger;
  assert.equal(instance.version, "1.1.0");
  assert.match(messages.at(-1), /v1\.1\.0 loaded.*Start logging/);
  vm.runInContext(script, context);
  assert.equal(browser.roomLogger, instance);
  assert.match(messages.at(-1), /v1\.1\.0 is already loaded/);
  for (const [previous, label] of [[{ version: "0.9.2" }, "v0.9.2"], [{}, "unversioned"]]) {
    browser.roomLogger = previous;
    previous.stop = () => assert.fail("existing logger must not be stopped automatically");
    vm.runInContext(script, context);
    assert.equal(browser.roomLogger, previous);
    assert.ok(messages.at(-1).includes("Current: " + label));
    assert.match(messages.at(-1), /v1\.1\.0.*stop.*reload Alexa Web/);
  }
  assert.equal(saved.get(key), history);
});

test("reports one measurement line per saved sample and respects verbose false", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(timestamp) });
  const { browser, messages, saved, timers } = fixture();
  saved.set(key, JSON.stringify([{ timestamp }]));
  const logger = createTestLogger(browser);
  assert.equal(await logger.start(options), true);
  await flush();
  assert.deepEqual(messages, [
    "[roomLogger] Logging started (interval 60 s).",
    "[roomLogger] " + new Date(timestamp).toLocaleString() +
      ' | Temp 68 °F | Humidity 40 %RH | Heater OFF (raw "OFF") | Session #1' +
      " | Temp sample age 59.9 s | Humidity sample age 59.9 s",
  ]);
  fire(timers, 60_000);
  await flush();
  assert.match(messages.at(-1), /Session #2/);
  logger.stop();
  await flush();
  assert.match(messages.at(-1), /Logging stopped.*2/);

  assert.equal(await logger.start({ ...options, verbose: false }), true);
  await flush();
  logger.stop();
  await flush();
  assert.match(messages.at(-2), /Logging started/);
  assert.match(messages.at(-1), /Logging stopped.*1/);
  assert.equal((await logger.data()).length, 4);
});

const alexaGraphql = "https://alexa.amazon.com/nexus/v1/graphql";
const requestFor = endpointId => ({ operationName: "KoshuThermostatControlMolecule", variables: { endpointId } });
const discoveredDevice = (id, fields = {}) => ({ id, endpointId: id, friendlyName: "Synthetic thermostat",
  enablement: "ENABLED", displayCategories: { primary: { value: "THERMOSTAT" } }, ...fields });
const listed = (endpoints, fields = {}) => ({ ...ok(), json: async () => [{ data: { listEndpoints: {
  endpoints, completeResult: true, paginationInfo: { nextToken: null }, ...fields,
} } }] });

test("automatically uses a unique enabled thermostat from a complete list and remembers it after a save", async () => {
  const calls = [];
  const { browser, saved, messages } = fixture(async (url, init) => {
    const [operation] = JSON.parse(init.body);
    calls.push({ url, init, operation });
    return operation.operationName === "DiscoverThermostats" ? listed([
      discoveredDevice("disabled-device", { enablement: "DISABLED" }),
      discoveredDevice(options.endpointId), discoveredDevice(options.endpointId),
      discoveredDevice("wrong-category", { displayCategories: { primary: { value: "LIGHT" } } }),
    ]) : ok();
  });
  const logger = createTestLogger(browser);
  assert.equal(await logger.start(), true);
  await flush();
  assert.equal(await logger.count(), 1);
  assert.deepEqual(calls.map(call => call.operation.operationName), ["DiscoverThermostats", "ReadEnvironment"]);
  const [discovery, read] = calls;
  assert.equal(discovery.url, alexaGraphql);
  for (const field of ["method", "credentials", "mode", "headers", "redirect"]) {
    assert.deepEqual(discovery.init[field], read.init[field]);
  }
  assert.deepEqual(discovery.operation.variables, {});
  assert.equal(discovery.operation.query.trim(), require("node:fs").readFileSync(
    require.resolve("../tools/graphql/12-discover-thermostats.graphql"), "utf8").trim());
  assert.deepEqual(read.operation.variables, options);
  assert.doesNotMatch(messages.join("\n") + saved.get(key), /synthetic-device|Synthetic thermostat/);
  logger.stop();
  await flush();
  assert.equal(await logger.start(), true);
  await flush();
  assert.deepEqual(calls.map(call => call.operation.operationName), ["DiscoverThermostats", "ReadEnvironment", "ReadEnvironment"]);
  logger.stop();
  await flush();
});

test("repeats discovery until a usable measurement has been saved", async () => {
  let lookups = 0;
  let measurement = ok();
  const { browser } = fixture(async (_url, init) => {
    if (JSON.parse(init.body)[0].operationName !== "DiscoverThermostats") return measurement;
    lookups++;
    return listed([discoveredDevice(options.endpointId)]);
  });
  const append = browser.testStorage.append;
  browser.testStorage.append = async () => { throw new Error("synthetic storage error"); };
  const logger = createTestLogger(browser);
  assert.equal(await logger.start(), true);
  await flush();
  assert.equal(logger.status().phase, "idle");
  assert.equal(await logger.count(), 0);
  browser.testStorage.append = append;
  measurement = { ...ok(), json: async () => [{ data: { endpoint: {
    features: [{ properties: [{ __typename: "TemperatureSensor", temperature: null }] }],
  } } }] };
  assert.equal(await logger.start(), true);
  await flush();
  assert.equal(lookups, 2);
  assert.equal(await logger.count(), 1);
  logger.stop();
  await flush();
  measurement = ok();
  assert.equal(await logger.start(), true);
  await flush();
  assert.equal(lookups, 3);
  assert.equal(await logger.count(), 2);
  logger.stop();
  await flush();
});

test("falls back without choosing from an empty, incomplete, unsupported, or unusable list", async t => {
  const device = discoveredDevice(options.endpointId);
  for (const [label, reply] of [
    ["empty", listed([])],
    ["incomplete", listed([device], { completeResult: false })],
    ["continuation token", listed([device], { paginationInfo: { nextToken: "synthetic-token" } })],
    ["invalid pagination info", listed([device], { paginationInfo: true })],
    ["invalid devices", listed([null, discoveredDevice("disabled", { enablement: "DISABLED" }),
      discoveredDevice("mismatched", { endpointId: "other-id" }), discoveredDevice("")])],
    ["unsupported", { ...ok(), json: async () => [{ errors: [{ extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] }] }],
  ]) {
    await t.test(label, async () => {
      const { browser, timers } = fixture(async () => reply);
      const original = browser.fetch;
      const logger = createTestLogger(browser);
      const starting = logger.start();
      await flush();
      assert.equal(logger.status().phase, "discovering");
      assert.equal(await logger.count(), 0);
      assert.notEqual(browser.fetch, original);
      assert.equal(logger.stop(), true);
      assert.equal(await starting, false);
      assert.equal(browser.fetch, original);
      assert.equal(timers.size, 0);
    });
  }
});

test("reports authorization and rate limits without passive fallback or a scheduled retry", async () => {
  const limited = { status: 429, headers: new Headers({ "Retry-After": "180" }) };
  const forbidden = { ...ok(), json: async () => [{ errors: [{ message: "private-device-name",
    extensions: { code: "FORBIDDEN" } }] }] };
  for (const [reply, message] of [[{ status: 401 }, /authorization/], [{ status: 403 }, /authorization/],
    [forbidden, /authorization/],
    [{ ...ok(), status: 400, json: async () => [{ errors: [{ message: "Unauthorized" }] }] }, /authorization/],
    [{ ...ok(), json: async () => [{ errors: [{ extensions: { code: "THROTTLED" } }] }] }, /rate limited.*120 s/],
    [limited, /rate limited.*180 s/]]) {
    let requests = 0;
    let now = 0;
    const { browser, timers, messages } = fixture(async () => { requests++; return reply; });
    browser.performance.now = () => now;
    const original = browser.fetch;
    const logger = createTestLogger(browser);
    assert.equal(await logger.start(), false);
    assert.match(logger.status().lastError, message);
    assert.equal(browser.fetch, original);
    assert.equal(timers.size, 0);
    assert.doesNotMatch(messages.join("\n"), /private-device-name/);
    if (reply === limited) {
      assert.equal(await logger.start(), false);
      assert.equal(requests, 1);
      now = 180_000;
      assert.equal(await logger.start(), false);
      assert.equal(requests, 2);
    }
  }
});

test("classifies discovery errors in both GraphQL response formats", async t => {
  const discovery = listed([discoveredDevice(options.endpointId)]);
  const [result] = await discovery.json();
  const authorization = { extensions: { code: "UNAUTHENTICATED" }, message: "Synthetic private detail" };
  const throttled = { errorType: "THROTTLED", message: "Synthetic private detail" };
  const rejected = { extensions: { code: "GRAPHQL_VALIDATION_FAILED" }, message: "Synthetic private detail" };
  const cases = [
    { name: "authorization", errors: [authorization], message: /authorization failed/ },
    { name: "rate limit", errors: [throttled], message: /rate limited.*600 s/, wait: true },
    { name: "mixed authorization and rate limit", errors: [throttled, authorization], message: /authorization failed/, wait: true },
    { name: "validation", errors: [rejected], fallback: true },
  ];

  for (const status of [200, 400, 422]) {
    for (const batched of [true, false]) {
      for (const { name, errors, message, wait, fallback } of cases) {
        const format = batched ? "batch" : "object";
        await t.test("HTTP " + status + " " + format + " " + name, async () => {
          let now = 0;
          const calls = [];
          const body = { ...result, errors };
          const { browser, timers, messages } = fixture(async (_url, init) => {
            const [{ operationName }] = JSON.parse(init.body);
            calls.push([operationName, now]);
            if (calls.length === 1) return {
              ok: status === 200, status,
              headers: new Headers(wait ? { "Retry-After": "600" } : {}),
              json: async () => batched ? [body] : body,
            };
            return operationName === "DiscoverThermostats" ? discovery : ok();
          });
          browser.performance.now = () => now;
          const original = browser.fetch;
          const logger = createTestLogger(browser);
          const starting = logger.start();
          await flush();
          assert.deepEqual(calls, [["DiscoverThermostats", 0]]);
          assert.equal(await logger.count(), 0);
          if (fallback) {
            assert.equal(logger.status().phase, "discovering");
            assert.notEqual(browser.fetch, original);
            assert.equal(logger.stop(), true);
          } else {
            assert.equal(logger.status().phase, "idle");
            assert.match(logger.status().lastError, message);
          }
          assert.equal(await starting, false);
          assert.equal(browser.fetch, original);
          assert.equal(timers.size, 0);
          assert.doesNotMatch(messages.join("\n"), /Synthetic private detail/);
          assert.doesNotMatch(logger.status().lastError ?? "", /Synthetic private detail/);
          if (!wait) return;

          now = 599_999;
          assert.equal(await logger.start(), false);
          assert.equal(await logger.start(options), false);
          assert.match(logger.status().lastError, /Wait 1 s/);
          assert.deepEqual(calls, [["DiscoverThermostats", 0]]);
          assert.equal(await logger.count(), 0);
          assert.equal(timers.size, 0);
          now = 600_000;
          assert.equal(await logger.start(), true);
          await flush();
          assert.deepEqual(calls, [
            ["DiscoverThermostats", 0], ["DiscoverThermostats", 600_000], ["ReadEnvironment", 600_000],
          ]);
          assert.equal(logger.status().phase, "running");
          assert.equal(await logger.count(), 1);
          assert.equal(logger.stop(), true);
          await flush();
          assert.equal(timers.size, 0);
        });
      }
    }
  }
});

test("keeps successful discovery and measurement responses restricted to a GraphQL batch", async () => {
  const discovery = listed([discoveredDevice(options.endpointId)]);
  const [result] = await discovery.json();
  const calls = [];
  const { browser, timers } = fixture(async (_url, init) => {
    const [{ operationName }] = JSON.parse(init.body);
    calls.push(operationName);
    if (calls.length === 1) return { ...ok(), json: async () => result };
    return operationName === "DiscoverThermostats" ? discovery : { ...ok(), json: async () => payload[0] };
  });
  const logger = createTestLogger(browser);
  const starting = logger.start();
  await flush();
  assert.equal(logger.status().phase, "idle");
  assert.equal(await starting, false);
  assert.match(logger.status().lastError, /could not complete thermostat discovery/);
  assert.deepEqual(calls, ["DiscoverThermostats"]);
  assert.equal(await logger.count(), 0);
  assert.equal(timers.size, 0);

  assert.equal(await logger.start(), true);
  await flush();
  assert.deepEqual(calls, ["DiscoverThermostats", "DiscoverThermostats", "ReadEnvironment"]);
  assert.equal(await logger.count(), 0);
  assert.match(logger.status().lastError, /Invalid GraphQL response/);
  assert.equal(logger.stop(), true);
  await flush();
  assert.equal(timers.size, 0);
});

test("ignores a late successful lookup after cancellation or timeout", async () => {
  for (const interruption of ["cancel", "timeout"]) {
    let finish;
    let signal;
    const { browser, timers } = fixture(async (_url, init) => {
      signal = init.signal;
      return new Promise(resolve => { finish = resolve; });
    });
    const original = browser.fetch;
    const logger = createTestLogger(browser);
    const started = logger.start();
    assert.equal(logger.status().phase, "finding");
    if (interruption === "timeout") fire(timers, 30_000);
    else assert.equal(logger.stop(), true);
    assert.equal(await started, false);
    assert.equal(signal.aborted, true);
    if (interruption === "timeout") assert.match(logger.status().lastError, /request timed out/);
    finish(listed([discoveredDevice(options.endpointId)]));
    await flush();
    assert.equal(logger.status().phase, "idle");
    assert.equal(browser.fetch, original);
    assert.equal(timers.size, 0);
    assert.equal(await logger.count(), 0);
  }
});

test("starts for the first passively detected thermostat and keeps start options", async () => {
  const requests = [];
  const { browser, messages, timers } = fixture(async (url, init) => {
    requests.push([url, init]);
    return ok();
  });
  const original = browser.fetch;
  const logger = createTestLogger(browser);
  const starting = logger.start({ intervalMs: 300_000, verbose: false });
  assert.equal(logger.status().phase, "finding");
  await flush();
  assert.equal(logger.status().phase, "discovering");
  assert.equal(await logger.start(options), false);
  assert.equal(requests.length, 1);
  const control = JSON.stringify([requestFor("synthetic-detected"), requestFor("synthetic-second")]);
  await browser.fetch("https://example.invalid/nexus/v1/graphql", { method: "POST", body: control });
  await browser.fetch(alexaGraphql, { method: "POST", body: JSON.stringify({ operationName: "Unrelated" }) });
  assert.equal(logger.status().phase, "discovering");
  const observed = browser.fetch("/nexus/v1/graphql", { method: "POST", body: control });
  assert.equal(browser.fetch, original);
  assert.equal(await logger.start(), false);
  await observed;
  assert.equal(await starting, true);
  await flush();
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [300_000]);
  assert.equal(JSON.parse(requests.at(-1)[1].body)[0].variables.endpointId, "synthetic-detected");
  assert.ok(messages.every(message => !/synthetic-detected|Session #/.test(message)));
  assert.equal((await logger.data()).length, 1);
  assert.ok(!JSON.stringify((await logger.data())).includes("synthetic-detected"));
  logger.stop();
  await flush();
});

test("discovers through Request or XHR and restores both wrappers", async () => {
  for (const transport of ["fetch", "xhr"]) {
    const { browser } = fixture();
    browser.Request = Request;
    browser.XMLHttpRequest = class {
      open() {}
      send() {}
    };
    const originalFetch = browser.fetch;
    const originalOpen = browser.XMLHttpRequest.prototype.open;
    const originalSend = browser.XMLHttpRequest.prototype.send;
    const logger = createTestLogger(browser);
    const starting = logger.start();
    await flush();
    assert.equal(logger.status().phase, "discovering");
    const body = JSON.stringify(requestFor("synthetic-device"));
    if (transport === "fetch") {
      const request = new Request(alexaGraphql, { method: "POST", body });
      await browser.fetch(request);
      assert.equal(request.bodyUsed, false);
    } else {
      const xhr = new browser.XMLHttpRequest();
      xhr.open("POST", alexaGraphql);
      xhr.send(body);
    }
    assert.equal(await starting, true);
    assert.equal(browser.fetch, originalFetch);
    assert.equal(browser.XMLHttpRequest.prototype.open, originalOpen);
    assert.equal(browser.XMLHttpRequest.prototype.send, originalSend);
    logger.stop();
    await flush();
  }
});

test("cancels passive discovery and times it out after five minutes without polling", async () => {
  const { browser, timers, messages } = fixture(async (_url, init) => {
    assert.equal(JSON.parse(init.body)[0].operationName, "DiscoverThermostats");
    return { status: 404 };
  });
  const original = browser.fetch;
  const logger = createTestLogger(browser);
  const cancelled = logger.start();
  await flush();
  assert.equal(logger.status().phase, "discovering");
  assert.equal(logger.stop(), true);
  assert.equal(await cancelled, false);
  assert.equal(timers.size, 0);
  assert.equal(browser.fetch, original);
  const timedOut = logger.start();
  await flush();
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [300_000]);
  fire(timers, 300_000);
  assert.equal(await timedOut, false);
  assert.equal(browser.fetch, original);
  assert.equal(logger.status().phase, "idle");
  assert.match(messages.at(-1), /timed out after five minutes.*Start logging/);
});

test("formats sensor sample ages using seconds, minutes, or hours without changing stored time", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(timestamp) });
  for (const [seconds, label] of [[43.7, "43.7 s"], [192, "3 min 12 s"], [2399, "39 min 59 s"],
    [7920, "2 h 12 min"], [-192, "-3 min 12 s"], [null, "unknown"]]) {
    const sample = structuredClone(payload);
    const properties = sample[0].data.endpoint.features[0].properties;
    properties[1].timeOfSample = seconds === null ? null : new Date(Date.now() - seconds * 1000).toISOString();
    const { browser, messages } = fixture(async () => ({ ...ok(), json: async () => sample }));
    const logger = createTestLogger(browser);
    await logger.start(options);
    await flush();
    assert.ok(messages.at(-1).includes("Temp sample age " + label + " |"));
    assert.equal((await logger.data())[0].timestamp, timestamp);
    logger.stop();
    await flush();
  }
});

test("schema inspection sends a read-only introspection query and prints schema fields only", async () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const script = fs.readFileSync(require.resolve("../tools/inspect-alexa-schema.js"), "utf8");
  const tables = [];
  await vm.runInNewContext(script, {
    location: { origin: "https://alexa.amazon.com" },
    URL, AbortSignal,
    console: { info() {}, table: table => tables.push(JSON.stringify(table)), warn: assert.fail },
    fetch: async (url, request) => {
      assert.equal(url, alexaGraphql);
      assert.equal(request.credentials, "include");
      const [operation] = JSON.parse(request.body);
      assert.match(operation.query, /^query InspectAlexaReadSchema/);
      assert.match(operation.query, /__schema/);
      assert.equal(operation.variables.inspectType, false);
      const type = { kind: "SCALAR", name: "String" };
      return { ok: true, json: async () => [{
        data: { __schema: { queryType: { name: "Query", fields: [
          { name: "syntheticField", args: [{ name: "id", type }], type, ignored: "synthetic-extra" },
        ] } } },
      }] };
    },
  });
  assert.deepEqual(tables.map(JSON.parse), [[{
    field: "syntheticField", arguments: "id: String", returns: "String",
  }]]);
});
