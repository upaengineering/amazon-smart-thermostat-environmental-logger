"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const { createDiagnostic } = require("../tools/thermostat-diagnostic.js");

const endpoint = "https://alexa.amazon.com/nexus/v1/graphql";
const endpointId = "synthetic-private-endpoint";
const ok = data => ({ ok: true, json: async () => [{ data }] });
const batch = properties => ({ endpoint: { features: [{ name: "thermostat", properties }] } });
const clockTime = "2026-01-01T00:00:00.000Z";

function fixture(fetch) {
  const timer = new Map();
  const messages = [];
  const browser = {
    fetch,
    location: { origin: new URL(endpoint).origin },
    setTimeout: (callback, delay) => { timer.set(delay, callback); return delay; },
    clearTimeout: delay => timer.delete(delay),
    console: { info: message => messages.push(message) },
    get localStorage() { assert.fail("diagnostic must not access storage"); },
  };
  return { browser, timer, messages, diagnostic: createDiagnostic(browser) };
}

test("runs each runnable document exactly once with the logger transport and matching operation name", async () => {
  const directory = new URL("../tools/graphql/", pathToFileURL(__filename));
  const files = fs.readdirSync(directory).filter(file => file.endsWith(".graphql")).sort();
  const strip = source => source.replace(/^#.*$/gm, "").replace(/\s/g, "");
  assert.equal(files.length, 9);
  let calls = 0;
  const { diagnostic, timer } = fixture(async (url, request) => {
    const file = files[calls++];
    const [operation, ...other] = JSON.parse(request.body);
    assert.deepEqual(other, []);
    assert.equal(url, endpoint);
    assert.equal(request.method, "POST");
    assert.equal(request.credentials, "include");
    assert.equal(request.mode, "cors");
    assert.equal(request.redirect, "error");
    assert.deepEqual(request.headers, {
      accept: "*/*",
      "accept-language": "en-US",
      "content-type": "application/json",
      "x-amzn-caller-package": "AlexaDCWebsiteAssets",
    });
    assert.match(operation.query, new RegExp("^query " + operation.operationName + "\\b"));
    assert.equal(strip(operation.query), strip(fs.readFileSync(new URL(file, directory), "utf8")));
    assert.deepEqual(operation.variables, file.startsWith("10") ? {} : { endpointId });
    return file.startsWith("10") ? ok({ listEndpoints: { endpoints: [] } }) : ok(batch([]));
  });
  for (const id of ["00", "01", "02", "03", "04", "10"]) {
    const outcome = await diagnostic.run(id, id === "10" ? {} : { endpointId });
    assert.equal(outcome.status, "ok");
    assert.equal(timer.size, 0);
  }
  assert.equal((await diagnostic.run("11", { endpointId })).status, "invalid_query");
  assert.equal((await diagnostic.run("12")).status, "invalid_query");
  assert.equal((await diagnostic.run("13", { endpointId })).status, "invalid_query");
  assert.equal((await diagnostic.run("10", { endpointId })).status, "invalid_endpoint_option");
  assert.equal(calls, 6);
});

test("surfaces safe property values, quality flags, nulls and partial errors", async () => {
  const data = batch([
    { __typename: "Setpoint", name: "upperSetpoint", setpoint: { value: 24, scale: "CELSIUS" } },
    { __typename: "Setpoint", name: "targetSetpoint", setpoint: { value: 20, scale: "CELSIUS" },
      deviceNativeScaleValue: "FAHRENHEIT", timeOfSample: clockTime, timeOfLastChange: clockTime,
      accuracy: "LOW", type: "ERROR", error: { type: endpointId, message: "synthetic-private-token" } },
    { __typename: "RelativeHumidity", relativeHumidityValue: null },
    { __typename: "HvacPrimaryHeaterStage", primaryHeaterStageValue: { value: "STAGE_2" } },
    { __typename: "HvacAuxiliaryHeaterStage", auxiliaryHeaterStageValue: { value: "ON" } },
    { __typename: "HvacFanStage", fanStageValue: { value: "UNKNOWN" } },
    { __typename: "HvacCoolerStage", coolerStageValue: { value: endpointId } },
    { __typename: "AdaptiveRecoveryStatus", adaptiveRecoveryStatusValue: { value: "PREHEATING" } },
    { __typename: "ThermostatMode", thermostatModeValue: "HEAT" },
    { __typename: "__proto__", name: endpointId },
  ]);
  data.endpoint.id = endpointId;
  data.endpoint.features[0].configuration = { __typename: "ThermostatConfiguration", supportedModes: ["HEAT", "OFF"] };
  data.endpoint.features.push({ configuration: {
    __typename: "HvacConfiguration", numberOfPrimaryHeaterStage: 2, numberOfFanStage: 1, numberOfCoolerStage: 0,
  } });
  const { diagnostic } = fixture(async () => ({ ok: true, json: async () => [{
    data, errors: [{ message: endpointId, path: ["endpoint", "features", 0, "properties", 2, "relativeHumidityValue"] }],
  }] }));
  const result = await diagnostic.run("04", { endpointId });
  assert.equal(result.status, "graphql_error");
  assert.equal(result.errorCount, 1);
  assert.deepEqual(result.properties.map(row => row.value), [24, 20, null, "STAGE_2", "ON", "UNKNOWN", null, "PREHEATING", "HEAT"]);
  const [upper, target, humidity] = result.properties;
  assert.equal(upper.setpoint, "upperSetpoint");
  assert.equal(target.setpoint, "targetSetpoint");
  assert.equal(target.propertyError, true);
  assert.equal(target.propertyErrorTypePresent, true);
  assert.equal(target.accuracy, "LOW");
  assert.equal(target.type, "ERROR");
  assert.equal(target.timeOfSample, clockTime);
  assert.equal(target.timeOfLastChange, clockTime);
  assert.equal(target.deviceNativeScale, "FAHRENHEIT");
  assert.equal(humidity.valueStatus, "null");
  assert.equal(humidity.graphqlError, true);
  assert.equal(result.properties[6].valueStatus, "unrecognized");
  assert.deepEqual(result.configurations[0].supportedModes, ["HEAT", "OFF"]);
  assert.equal(result.configurations[1].numberOfPrimaryHeaterStage, 2);
  assert.deepEqual(result.missingProperties, ["TemperatureSensor"]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private/);
});

test("renders a bounded thermostat candidate page without identifiers or paging tokens", async () => {
  const { diagnostic, timer } = fixture(async (_url, request) => {
    const [{ query }] = JSON.parse(request.body);
    assert.match(query, /displayCategory: "THERMOSTAT"/);
    assert.match(query, /includeHouseholdDevices: false/);
    assert.match(query, /pageSize: 25/);
    assert.doesNotMatch(query, /\b(id|friendlyName|endpointIds):?\b/);
    return ok({
      listEndpoints: {
        endpoints: [{ id: endpointId, friendlyName: "synthetic-name" }, null],
        paginationInfo: { nextToken: "synthetic-private-token" },
        completeResult: false,
      },
    });
  });
  assert.deepEqual(await diagnostic.run("10"), {
    status: "ok", dataStatus: "present", candidates: 1, hasNextPage: true, completeResult: false,
  });
  assert.equal(timer.size, 0);
});

test("distinguishes HTTP failures, network failures, invalid responses and GraphQL nulls", async () => {
  const replies = [
    ...[401, 403, 429, 500].map(status => [
      async () => ({ status, ok: false, json: () => assert.fail("HTTP error body was read") }),
      { status: "http_error", httpStatus: status },
    ]),
    [async () => { throw new Error(endpointId); }, { status: "network_error" }],
    [async () => ({ ok: true, json: async () => { throw new Error(endpointId); } }), { status: "invalid_response" }],
    [async () => ok({ endpoint: null }), { status: "null", dataStatus: "null" }],
    [async () => ({ ok: true, json: async () => [{ errors: [{ message: endpointId }] }] }),
      { status: "graphql_error", dataStatus: "missing", errorCount: 1 }],
  ];
  for (const [reply, expected] of replies) {
    let calls = 0;
    const { diagnostic, timer } = fixture((...args) => { calls++; return reply(...args); });
    assert.deepEqual(await diagnostic.run("00", { endpointId }), expected);
    assert.equal(calls, 1);
    assert.equal(timer.size, 0);
  }
});

test("passively detects the selected endpoint, restores observers and never runs on paste", async () => {
  const calls = [];
  const fetch = async (_url, request) => {
    calls.push(JSON.parse(request.body)[0]);
    return ok(batch([]));
  };
  const { browser, timer, messages } = fixture(fetch);
  const source = fs.readFileSync(require.resolve("../tools/thermostat-diagnostic.js"), "utf8");
  vm.runInNewContext(source, { window: browser, URL, AbortController });
  assert.equal(calls.length, 0);
  assert.equal(timer.size, 0);
  const pending = browser.thermostatDiagnostic.run("00");
  assert.equal((await browser.thermostatDiagnostic.run("00")).status, "busy");
  await browser.fetch(endpoint, { method: "POST", body: JSON.stringify([
    { operationName: "KoshuThermostatControlMolecule", variables: { endpointId } },
  ]) });
  assert.equal((await pending).status, "ok");
  assert.equal(browser.fetch, fetch);
  assert.equal(timer.size, 0);
  assert.deepEqual(calls.map(item => item.operationName), ["KoshuThermostatControlMolecule", "ReadEnvironment"]);
  assert.equal(calls[1].variables.endpointId, endpointId);
  assert.doesNotMatch(messages.join(" "), /synthetic-private/);

  const noDevice = browser.thermostatDiagnostic.run("00");
  timer.get(300_000)();
  assert.equal((await noDevice).status, "endpoint_not_detected");
  assert.equal(browser.fetch, fetch);
  assert.equal(calls.length, 2);
});

test("restores XHR observers after using the thermostat control request", async () => {
  function Xhr() {}
  Xhr.prototype.open = function () {};
  Xhr.prototype.send = function () {};
  const { browser, diagnostic, timer } = fixture(async (_url, request) => {
    assert.deepEqual(JSON.parse(request.body)[0].variables, { endpointId });
    return ok(batch([]));
  });
  browser.XMLHttpRequest = Xhr;
  const { open, send } = Xhr.prototype;
  const pending = diagnostic.run("01");
  const request = new Xhr();
  request.open("POST", "/nexus/v1/graphql");
  request.send(JSON.stringify({ operationName: "KoshuThermostatControlMolecule", variables: { endpointId } }));
  assert.equal((await pending).status, "ok");
  assert.equal(Xhr.prototype.open, open);
  assert.equal(Xhr.prototype.send, send);
  assert.equal(timer.size, 0);
});

test("aborts a timed-out request without scheduling retries", async () => {
  const { diagnostic, timer } = fixture((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error(endpointId)), { once: true });
  }));
  const pending = diagnostic.run("00", { endpointId });
  timer.get(30_000)();
  assert.deepEqual(await pending, { status: "timeout" });
  assert.equal(timer.size, 0);
});
