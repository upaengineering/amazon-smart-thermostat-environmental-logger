(() => {
  "use strict";

  const version = "1.1.0";
  const alexaOrigin = "https://alexa.amazon.com";
  const endpoint = alexaOrigin + "/nexus/v1/graphql";
  const operationName = "ReadEnvironment";
  const query = `query ReadEnvironment($endpointId: String!) {
  endpoint(id: $endpointId) {
    features {
      name
      properties {
        __typename
        name
        ... on TemperatureSensor {
          timeOfSample
          temperature: value {
            value
            scale
          }
        }
        ... on RelativeHumidity {
          timeOfSample
          relativeHumidityValue {
            value
          }
        }
        ... on HvacPrimaryHeaterStage {
          primaryHeaterStageValue {
            value
          }
        }
        ... on HvacCoolerStage {
          coolerStageValue {
            value
          }
        }
      }
    }
  }
}`;
  const discoveryOperation = "DiscoverThermostats";
  const discoveryQuery = `query DiscoverThermostats {
  listEndpoints(listEndpointsInput: {
    displayCategory: "THERMOSTAT"
    includeHouseholdDevices: false
    paginationParams: {
      disablePagination: true
    }
  }) {
    endpoints {
      id
      endpointId
      friendlyName
      enablement
      displayCategories {
        primary { value }
        all { value }
      }
      features { name }
    }
    paginationInfo { nextToken }
    completeResult
  }
}`;
  const discoveryBody = JSON.stringify([{ operationName: discoveryOperation, query: discoveryQuery, variables: {} }]);
  const measurementLockName = "thermostat_environment_log";
  const tabInUseError = "Measurement storage is in use in another tab";
  const fields = [
    "timestamp", "temperature", "temperature_scale", "humidity", "heater",
    "temperature_sample", "humidity_sample", "heater_raw", "cooler", "cooler_raw",
  ];
  const minPollingIntervalMs = 60_000;
  const defaultIntervalMs = minPollingIntervalMs;
  const maxBackoffMs = 15 * 60_000;
  const requestTimeoutMs = 30_000;
  const discoveryTimeoutMs = 300_000;
  const maxTimerMs = 2_147_483_647;

  function requestGraphql(browser, body, signal) {
    return browser.fetch(endpoint, {
      method: "POST",
      credentials: "include",
      mode: "cors",
      headers: {
        accept: "*/*",
        "accept-language": "en-US",
        "content-type": "application/json",
        "x-amzn-caller-package": "AlexaDCWebsiteAssets",
      },
      body,
      redirect: "error",
      signal,
    });
  }

  function thermostatCandidates(page) {
    if (page?.completeResult !== true || !Array.isArray(page.endpoints)) return [];
    const pagination = page.paginationInfo;
    if (pagination != null && (typeof pagination !== "object" || Array.isArray(pagination)
        || (pagination.nextToken != null && pagination.nextToken !== ""))) return [];
    const candidates = new Map();
    for (const device of page.endpoints) {
      if (device?.enablement !== "ENABLED") continue;
      const categories = device.displayCategories;
      const all = Array.isArray(categories?.all) ? categories.all : [];
      if (categories?.primary?.value !== "THERMOSTAT" && !all.some(category => category?.value === "THERMOSTAT")) continue;
      const id = typeof device.id === "string" ? device.id.trim() : "";
      if (!id || (device.endpointId != null && device.endpointId !== id)) continue;
      const name = typeof device.friendlyName === "string" ? device.friendlyName.trim() : "";
      if (!candidates.get(id)) candidates.set(id, name);
    }
    return Array.from(candidates, ([id, name]) => ({ id, name }));
  }

  function graphqlResult(batch) {
    const result = Array.isArray(batch) && batch.length === 1 ? batch[0] : null;
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  }

  function graphqlErrorKind(errors, { discovery = false } = {}) {
    if (!Array.isArray(errors) || !errors.length) return { kind: null, rateLimited: false };
    let auth = false;
    let rateLimited = false;
    let invalid = 0;
    for (const error of errors) {
      const codes = [error?.extensions?.code, error?.extensions?.http?.status, error?.errorType]
        .filter(code => typeof code === "string" || typeof code === "number")
        .map(code => String(code).trim().toUpperCase());
      const message = typeof error?.message === "string" ? error.message.trimStart() : "";
      auth ||= codes.some(code => ["401", "403", "UNAUTHENTICATED", "UNAUTHORIZED", "FORBIDDEN", "ACCESS_DENIED"].includes(code))
        || /^(?:unauthorized|unauthenticated|forbidden|access denied)\b/i.test(message);
      rateLimited ||= codes.some(code => ["429", "THROTTLED", "RATE_LIMITED", "RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS"].includes(code))
        || /^(?:rate limit|too many requests|throttl)/i.test(message);
      if (codes.some(code => /^(?:GRAPHQL_)?(?:VALIDATION|PARSE)_?(?:FAILED|ERROR)$/.test(code))
          || /^(?:Cannot query field|Unknown argument|Syntax Error|Validation error of type)\b/i.test(message)) invalid++;
    }
    if (auth) return { kind: "auth", rateLimited };
    if (!discovery && invalid) return { kind: "invalid", rateLimited };
    if (rateLimited) return { kind: "rate", rateLimited };
    return { kind: invalid === errors.length ? "invalid" : "temporary", rateLimited };
  }

  async function listThermostats(browser, signal) {
    const response = await requestGraphql(browser, discoveryBody, signal);
    const retryAfter = response.headers?.get("Retry-After");
    if (response.status === 401 || response.status === 403) return { kind: "auth" };
    if (response.status === 429) return { kind: "rate", retryAfter };
    if ([404, 405, 501].includes(response.status)) return { kind: "fallback" };
    const payload = await response.json().catch(() => null);
    const result = graphqlResult(payload);
    const { kind, rateLimited } = graphqlErrorKind((result ?? payload)?.errors, { discovery: true });
    if (kind === "auth") return { kind, rateLimited, retryAfter };
    if (kind === "rate") return { kind, retryAfter };
    if ([400, 422].includes(response.status) || kind === "invalid") return { kind: "fallback" };
    if (!response.ok || !result?.data || (result.errors != null && (!Array.isArray(result.errors) || kind))) {
      return { kind: "failed" };
    }
    const candidates = thermostatCandidates(result.data.listEndpoints);
    return candidates.length ? { kind: "candidates", candidates } : { kind: "fallback" };
  }

  function isoTimestamp(value) {
    if (typeof value !== "string") return null;
    const parts = value.match(/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
    if (!parts || !Number.isFinite(Date.parse(value))) return null;
    const midnight = new Date(parts[1] + "T00:00:00Z");
    return midnight.toISOString().startsWith(parts[1]) ? value : null;
  }

  function scale(value) {
    if (typeof value !== "string") return null;
    return {
      C: "CELSIUS", "°C": "CELSIUS", CELSIUS: "CELSIUS",
      F: "FAHRENHEIT", "°F": "FAHRENHEIT", FAHRENHEIT: "FAHRENHEIT",
    }[value.trim().toUpperCase()] ?? null;
  }

  const activeStages = ["STAGE_1", "STAGE_2", "STAGE_3"];
  const rawStageValue = value => typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);

  function reportedStage(raw) {
    const code = typeof raw === "string" ? raw.trim() : raw;
    return code === "OFF" || activeStages.includes(code) ? code : null;
  }

  function heaterState(raw, recorded) {
    if (raw != null && (typeof raw !== "string" || raw.trim())) {
      const stage = reportedStage(raw);
      if (stage === "OFF") return "OFF";
      return stage ? "ON" : null;
    }
    const previous = typeof recorded === "string" ? recorded.trim().toUpperCase() : null;
    return previous === "ON" || previous === "OFF" ? previous : null;
  }

  class ThermostatNotFoundError extends Error {}
  class UnsupportedThermostatError extends Error {}
  class GraphqlResponseError extends Error {}

  function parseResponse(batch, timestamp, { requireMeasurementProperties = false } = {}) {
    const payload = graphqlResult(batch);
    if (!payload) {
      throw new GraphqlResponseError("Invalid GraphQL response");
    }
    if (payload.errors != null && (!Array.isArray(payload.errors) || payload.errors.length)) {
      throw new GraphqlResponseError("GraphQL returned errors");
    }
    if (!payload.data || typeof payload.data !== "object" || Array.isArray(payload.data)) {
      throw new GraphqlResponseError("GraphQL response is missing data");
    }

    const device = payload.data.endpoint;
    if (device === null) throw new ThermostatNotFoundError("GraphQL response is missing the thermostat endpoint");
    if (!device || typeof device !== "object" || Array.isArray(device)) {
      throw new GraphqlResponseError("GraphQL response is missing the thermostat endpoint");
    }
    if (!Array.isArray(device.features)) {
      throw new GraphqlResponseError("GraphQL response is missing thermostat features");
    }
    const properties = new Map();
    for (const feature of device.features) {
      if (!Array.isArray(feature?.properties)) continue;
      for (const property of feature.properties) {
        const type = property?.__typename;
        if (!properties.has(type)) properties.set(type, property);
      }
    }

    const temperature = properties.get("TemperatureSensor");
    const humidity = properties.get("RelativeHumidity");
    const primaryHeater = properties.get("HvacPrimaryHeaterStage");
    const coolerProperty = properties.get("HvacCoolerStage");
    if (requireMeasurementProperties && !temperature && !humidity && !primaryHeater && !coolerProperty) {
      throw new UnsupportedThermostatError("This thermostat does not provide temperature, humidity, heating, or cooling measurements. Use Change thermostat to select another device");
    }
    const heater = primaryHeater?.primaryHeaterStageValue?.value;
    const cooler = coolerProperty?.coolerStageValue?.value;
    const coolerRaw = rawStageValue(cooler) ? cooler : null;
    const temperatureValue = temperature?.temperature?.value;
    const temperatureScale = scale(temperature?.temperature?.scale);
    const humidityValue = humidity?.relativeHumidityValue?.value;
    const heaterRaw = rawStageValue(heater) ? heater : null;
    return {
      timestamp,
      temperature: temperatureScale && Number.isFinite(temperatureValue) ? temperatureValue : null,
      temperature_scale: temperatureScale,
      humidity: Number.isFinite(humidityValue) && humidityValue >= 0 && humidityValue <= 100
        ? humidityValue : null,
      heater: heaterState(heaterRaw),
      temperature_sample: isoTimestamp(temperature?.timeOfSample),
      humidity_sample: isoTimestamp(humidity?.timeOfSample),
      heater_raw: heaterRaw,
      ...(coolerProperty ? { cooler: heaterState(coolerRaw), cooler_raw: coolerRaw } : {}),
    };
  }

  function retryAfterMs(header) {
    if (!header) return 0;
    const value = header.trim();
    if (/^\d+$/.test(value)) {
      return Math.min(Number(value) * 1_000, Number.MAX_SAFE_INTEGER);
    }
    if (!/[a-z]/i.test(value)) return 0;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
  }

  function csvLine(row) {
    return fields.map(field => {
      const value = row[field];
      const formulaPrefix = typeof value === "string" &&
        /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u.test(value);
      const cell = (formulaPrefix ? "'" : "") + String(value ?? "");
      return formulaPrefix || /[",\r\n]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell;
    }).join(",");
  }

  function toCsv(rows) {
    return [fields.join(","), ...rows.map(csvLine)].join("\r\n") + "\r\n";
  }

  function sampleAge(collected, value) {
    if (!value) return "unknown";
    const seconds = (collected.getTime() - Date.parse(value)) / 1000;
    const sign = seconds < 0 ? "-" : "";
    const magnitude = Math.abs(seconds);
    const whole = Math.floor(magnitude);
    if (whole < 60) return seconds.toFixed(1) + " s";
    if (whole < 3_600) return sign + Math.floor(whole / 60) + " min " + whole % 60 + " s";
    return sign + Math.floor(whole / 3_600) + " h " + Math.floor(whole / 60) % 60 + " min";
  }

  function measurementLine(row, count) {
    const collected = new Date(row.timestamp);
    const temperature = row.temperature == null ? "unknown"
      : row.temperature + (row.temperature_scale === "CELSIUS" ? " °C" : " °F");
    const humidity = row.humidity == null ? "unknown" : row.humidity + " %RH";
    const raw = row.heater_raw == null ? "unknown" : JSON.stringify(row.heater_raw);
    const cooling = Object.hasOwn(row, "cooler")
      ? " | Cooler " + (row.cooler ?? "unknown") + " (raw " + (JSON.stringify(row.cooler_raw) ?? "unknown") + ")" : "";
    return collected.toLocaleString() + " | Temp " + temperature + " | Humidity " + humidity
      + " | Heater " + (row.heater ?? "unknown") + " (raw " + raw + ")"
      + cooling + " | Session #" + count
      + " | Temp sample age " + sampleAge(collected, row.temperature_sample) + " | Humidity sample age " + sampleAge(collected, row.humidity_sample);
  }

  function observeThermostats(browser, onEndpoint) {
    const originalFetch = browser.fetch;
    const xhr = browser.XMLHttpRequest?.prototype;
    const originalOpen = xhr?.open;
    const originalSend = xhr?.send;
    const matchingRequests = new WeakSet();
    let active = true;

    function matches(url, method) {
      return typeof method === "string" && method.toUpperCase() === "POST"
        && new URL(url, browser.location.href ?? browser.location.origin).href === endpoint;
    }

    function inspect(body) {
      if (!active || typeof body !== "string") return;
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        return;
      }
      for (const operation of Array.isArray(payload) ? payload : [payload]) {
        if (operation?.operationName !== "KoshuThermostatControlMolecule") continue;
        const id = operation.variables?.endpointId;
        if (typeof id === "string" && id.trim()) onEndpoint(id.trim());
      }
    }

    function observedFetch(input, init) {
      try {
        const request = browser.Request && input instanceof browser.Request ? input : null;
        if (matches(request?.url ?? input, init?.method ?? request?.method)) {
          if (typeof init?.body === "string") inspect(init.body);
          else if (init?.body == null && request) {
            request.clone().text().then(inspect).catch(() => {});
          }
        }
      } catch {
        // Observation must never interrupt Alexa Web's own requests.
      }
      return Reflect.apply(originalFetch, this, arguments);
    }

    function observedOpen(method, url) {
      const result = Reflect.apply(originalOpen, this, arguments);
      matchingRequests.delete(this);
      try {
        if (matches(url, method)) matchingRequests.add(this);
      } catch {
        // Leave unrelated requests alone.
      }
      return result;
    }

    function observedSend(body) {
      try {
        if (matchingRequests.has(this)) inspect(body);
      } catch {
        // Leave the original request in control of its own errors.
      }
      return Reflect.apply(originalSend, this, arguments);
    }

    browser.fetch = observedFetch;
    if (xhr) {
      xhr.open = observedOpen;
      xhr.send = observedSend;
    }
    return () => {
      active = false;
      if (browser.fetch === observedFetch) browser.fetch = originalFetch;
      if (xhr?.open === observedOpen) xhr.open = originalOpen;
      if (xhr?.send === observedSend) xhr.send = originalSend;
    };
  }

  const databaseName = "amazon_smart_thermostat_logger";
  const readingsStore = "readings";
  const metadataStore = "metadata";
  const timeIndex = "time";
  const backupFormat = "amazon-smart-thermostat-logger";
  const backupVersion = 3;
  const channelName = "thermostat_environment_updates";
  const dayMs = 86_400_000;

  function validatedRows(rows, version) {
    if (!Array.isArray(rows)) throw new Error("Measurements must be a JSON array");
    const allowedFields = version === backupVersion ? fields : fields.slice(0, -2);
    const valid = (value, check) => value == null || value === "" || check(value);
    const recordedState = value => typeof value === "string" && ["ON", "OFF", "UNKNOWN"].includes(value.trim().toUpperCase());
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== "object" || Array.isArray(row)
          || Object.keys(row).some(key => !allowedFields.includes(key)) || !isoTimestamp(row.timestamp)
          || !valid(row.temperature, Number.isFinite)
          || !valid(row.temperature_scale, scale)
          || !valid(row.humidity, value => Number.isFinite(value) && value >= 0 && value <= 100)
          || !valid(row.heater, recordedState)
          || !valid(row.temperature_sample, isoTimestamp) || !valid(row.humidity_sample, isoTimestamp)
          || !valid(row.heater_raw, rawStageValue) || !valid(row.cooler, recordedState) || !valid(row.cooler_raw, rawStageValue)) {
        throw new Error("Invalid measurement at row " + (index + 1));
      }
    }
    return rows;
  }

  function parseBackup(text) {
    let backup;
    try {
      backup = JSON.parse(text);
    } catch {
      throw new Error("Backup is not valid JSON");
    }
    if (backup?.format !== backupFormat || ![1, 2, backupVersion].includes(backup.version)
        || Object.keys(backup).some(key => !["format", "version", "measurements"].includes(key))) {
      throw new Error("Unsupported thermostat backup format");
    }
    const { measurements } = backup;
    if (backup.version === 1) return validatedRows(measurements, backup.version).map(row => ({ row }));
    if (!Array.isArray(measurements)) throw new Error("Measurements must be a JSON array");
    const rows = measurements.map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)
          || Object.keys(entry).some(key => key !== "row" && key !== "recording")
          || ("recording" in entry && !validRecording(entry.recording))) {
        throw new Error("Invalid backup entry at row " + (index + 1));
      }
      return entry.row;
    });
    validatedRows(rows, backup.version);
    return measurements;
  }

  function validRecording(recording) {
    return recording && typeof recording === "object" && !Array.isArray(recording)
      && Object.keys(recording).every(key => key === "intervalMs" || key === "session")
      && validInterval(recording.intervalMs) && typeof recording.session === "string"
      && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(recording.session);
  }

  function validInterval(value) {
    return Number.isInteger(value) && value >= 1_000 && value <= maxTimerMs;
  }

  function requestedRange({ from, to } = {}) {
    const bound = value => {
      if (value === undefined || value === "") return undefined;
      if (!isoTimestamp(value)) throw new Error("Use ISO 8601 timestamps with a time zone");
      return Date.parse(value);
    };
    const lower = bound(from);
    const upper = bound(to);
    if (lower !== undefined && upper !== undefined && lower > upper) throw new Error("Start must not be later than end");
    return { lower, upper };
  }

  function idbResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function createMeasurementStorage(browser) {
    let connection = null;
    const encoder = new TextEncoder();
    const countKey = "measurement-count";

    function open() {
      if (!connection) {
        connection = new Promise((resolve, reject) => {
          if (!browser.indexedDB) {
            reject(new Error("IndexedDB is unavailable"));
            return;
          }
          const request = browser.indexedDB.open(databaseName, 1);
          request.onupgradeneeded = () => {
            const db = request.result;
            db.createObjectStore(readingsStore, { keyPath: "id", autoIncrement: true })
              .createIndex(timeIndex, ["time", "id"]);
            db.createObjectStore(metadataStore).put(0, countKey);
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); connection = null; };
            db.onclose = () => { connection = null; };
            resolve(db);
          };
          request.onerror = () => reject(request.error);
          request.onblocked = () => browser.console?.warn?.("[roomLogger] Close other Alexa Web tabs to open measurement storage.");
        }).catch(error => {
          connection = null;
          throw error;
        });
      }
      return connection;
    }

    async function transaction(stores, mode, work) {
      const db = await open();
      const tx = mode === "readwrite" ? db.transaction(stores, mode, { durability: "strict" }) : db.transaction(stores);
      const finished = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
      // A request error may abort the transaction before work's rejection reaches this function.
      finished.catch(() => {});
      try {
        const result = await work(tx);
        await finished;
        return result;
      } catch (error) {
        try { tx.abort(); } catch { /* It may already have aborted. */ }
        await finished.catch(() => {});
        throw error;
      }
    }

    const stores = [readingsStore, metadataStore];
    const read = work => transaction(stores, "readonly", tx =>
      work(tx.objectStore(readingsStore), tx.objectStore(metadataStore)));
    const write = work => transaction(stores, "readwrite", tx =>
      work(tx.objectStore(readingsStore), tx.objectStore(metadataStore)));
    async function totalCount(store, meta) {
      const value = await idbResult(meta.get(countKey));
      return Number.isSafeInteger(value) && value >= 0 ? value : idbResult(store.count());
    }

    function stored(row, recording) {
      return { time: Date.parse(row.timestamp), row, ...(recording ? { recording } : {}) };
    }

    async function addRows(store, rows) {
      // Keep only a batch of queued requests while the single transaction remains active.
      let pending;
      for (const [index, { row, recording }] of rows.entries()) {
        pending = store.add(stored(row, recording));
        if ((index + 1) % 512 === 0) {
          await idbResult(pending);
          pending = null;
        }
      }
      if (pending) await idbResult(pending);
    }

    const keyRange = (lower, upper, excludeUpper = false) => {
      const keys = browser.IDBKeyRange;
      if (lower !== undefined && upper !== undefined) return keys.bound([lower], [upper, Number.MAX_SAFE_INTEGER]);
      if (lower !== undefined) return keys.lowerBound([lower]);
      if (upper !== undefined) return keys.upperBound(excludeUpper ? [upper] : [upper, Number.MAX_SAFE_INTEGER], excludeUpper);
      return null;
    };

    function firstEntry(store, range = null, direction = "next") {
      return idbResult(store.openCursor(range, direction)).then(cursor => cursor?.value);
    }

    async function scan(store, range, visit, chronological = false) {
      const source = chronological ? store.index(timeIndex) : store;
      const limit = 2048;
      let next = range;
      for (;;) {
        const batch = await idbResult(source.getAll(next, limit));
        visit(batch);
        if (batch.length < limit) return;
        const last = batch.at(-1);
        const key = chronological ? [last.time, last.id] : last.id;
        if (range?.upper && browser.indexedDB.cmp(key, range.upper) >= 0) return;
        next = range?.upper ? browser.IDBKeyRange.bound(key, range.upper, true, range.upperOpen)
          : browser.IDBKeyRange.lowerBound(key, true);
      }
    }

    const count = () => read(totalCount);
    const get = id => read(store => idbResult(store.get(id)));
    const append = (row, recording) => write(async (store, meta) => {
      const total = await totalCount(store, meta);
      const entry = stored(row, recording);
      const id = await idbResult(store.add(entry));
      await idbResult(meta.put(total + 1, countKey));
      return { ...entry, id };
    });

    function data(range) {
      const bounded = range.lower !== undefined || range.upper !== undefined;
      return read(async store => {
        const source = bounded ? store.index(timeIndex) : store;
        const entries = await idbResult(source.getAll(keyRange(range.lower, range.upper)));
        return entries.map(entry => entry.row);
      });
    }

    function recent(limit) {
      if (!limit) return Promise.resolve([]);
      return read(store => new Promise((resolve, reject) => {
        const request = store.index(timeIndex).openCursor(null, "prev");
        const rows = [];
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || rows.length === limit) { resolve(rows); return; }
          rows.push(cursor.value.row);
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
      }));
    }

    function window(hours, signal, selected) {
      return read(async (store, meta) => {
        signal?.throwIfAborted();
        const index = store.index(timeIndex);
        const [earliest, latest, lastId, total] = await Promise.all([
          firstEntry(index), firstEntry(index, null, "prev"), firstEntry(store, null, "prev"), totalCount(store, meta),
        ]);
        if (!latest) return { points: [], total: 0, firstTime: null, lastTime: null, lastId: 0, latestRow: null, selection: null, loaded: null };
        const selection = selected ? fitTimeRange(selected, earliest.time, latest.time) : null;
        const end = selection?.end ?? latest.time;
        const start = selection?.start ?? (hours === null ? earliest.time : Math.max(earliest.time, end - hours * 3_600_000));
        const [previous, following] = await Promise.all([
          start > earliest.time ? firstEntry(index, keyRange(undefined, start, true), "prev") : null,
          end < latest.time ? firstEntry(index, browser.IDBKeyRange.lowerBound([end, Number.MAX_SAFE_INTEGER], true)) : null,
        ]);
        const points = previous ? [dashboardPoint(previous)] : [];
        await scan(store, keyRange(start, end), batch => {
          signal?.throwIfAborted();
          for (const entry of batch) points.push(dashboardPoint(entry));
        }, true);
        if (following) points.push(dashboardPoint(following));
        return { points, total, firstTime: earliest.time, lastTime: latest.time, lastId: lastId.id, latestRow: latest.row,
          selection, loaded: { start, end } };
      });
    }

    function exportParts(range, json) {
      const bounded = range.lower !== undefined || range.upper !== undefined;
      return read(async store => {
        const parts = [json ? '{"format":"' + backupFormat + '","version":' + backupVersion + ',"measurements":['
          : fields.join(",") + "\r\n"];
        let count = 0;
        await scan(store, keyRange(range.lower, range.upper), batch => {
          if (!batch.length) return;
          if (json) parts.push((count ? "," : "") + batch.map(({ row, recording }) =>
            JSON.stringify({ row, ...(recording ? { recording } : {}) })).join(","));
          else parts.push(batch.map(entry => csvLine(entry.row)).join("\r\n") + "\r\n");
          count += batch.length;
        }, bounded);
        if (json) parts.push("]}\n");
        return parts;
      });
    }

    function capacity() {
      return read(async (store, meta) => {
        const index = store.index(timeIndex);
        const [first, last, total] = await Promise.all([
          firstEntry(index), firstEntry(index, null, "prev"), totalCount(store, meta),
        ]);
        let bytes = 2 + Math.max(0, total - 1);
        await scan(store, null, batch => {
          for (const { row } of batch) bytes += encoder.encode(JSON.stringify(row)).length;
        });
        const duration = total ? last.time - first.time : null;
        return { total, bytes, first: first?.row.timestamp ?? null, last: last?.row.timestamp ?? null,
          duration, daily: duration > 0 ? (bytes / total) * (total - 1) * dayMs / duration : null };
      });
    }

    function deletionPreview(before) {
      return read(async (store, meta) => {
        const total = await totalCount(store, meta);
        if (before === undefined) return { total, removed: total };
        const removed = await idbResult(store.index(timeIndex).count(keyRange(undefined, before, true)));
        return { total, removed };
      });
    }

    function remove(before) {
      return write(async (store, meta) => {
        if (before === undefined) {
          await idbResult(store.clear());
          await idbResult(meta.put(0, countKey));
          return;
        }
        const total = await totalCount(store, meta);
        const removed = await new Promise((resolve, reject) => {
          const request = store.index(timeIndex).openCursor(keyRange(undefined, before, true));
          let count = 0;
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { resolve(count); return; }
            cursor.delete();
            count++;
            cursor.continue();
          };
          request.onerror = () => reject(request.error);
        });
        await idbResult(meta.put(total - removed, countKey));
      });
    }

    const replace = rows => write(async (store, meta) => {
      await idbResult(store.clear());
      await addRows(store, rows);
      if (await idbResult(store.count()) !== rows.length) throw new Error("Restored measurement count did not match");
      await idbResult(meta.put(rows.length, countKey));
    });

    async function reset() {
      try {
        await remove();
        return;
      } catch {
        // Recovery may be needed when the existing database cannot be opened or written.
      }
      if (connection) {
        const db = await connection.catch(() => null);
        db?.close();
        connection = null;
      }
      const request = browser.indexedDB.deleteDatabase(databaseName);
      request.onblocked = () => browser.console?.warn?.("[roomLogger] Reset pending. Close other Alexa Web tabs to finish.");
      await idbResult(request);
    }

    return { data, recent, count, get, append, window, capacity, exportParts, deletionPreview, remove, replace, reset };
  }

  const dashboardGapMs = 120_000;
  const minimumZoomMs = 10_000;
  const zoomHistoryLimit = 24;
  const dashboardLayoutKey = "thermostat_dashboard_layout";
  const loggerIntervals = [60_000, 300_000, 600_000];
  const stageColors = { STAGE_1: "#c47c32", STAGE_2: "#a65426", STAGE_3: "#793718" };
  const unassignedHeatColor = "#ae662c";
  const coolStageColors = { STAGE_1: "#3785ba", STAGE_2: "#245e96", STAGE_3: "#163a6a" };
  const unassignedCoolColor = "#527b91";
  const timeTicksMinutes = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 7200, 10080];
  const defaultLayout = {
    version: 1, x: null, y: null, width: 560, height: 760, range: "1", minimized: false, maximized: false,
  };
  const displayRanges = new Map([
    ["1", "1h"], ["6", "6h"], ["12", "12h"], ["24", "24h"],
    ["72", "3 days"], ["168", "7 days"], ["720", "30 days"], ["all", "All"],
  ]);
  const clamp = (value, low, high) => Math.max(low, Math.min(value, high));

  function fitTimeRange(range, first, last) {
    const width = Math.min(range.end - range.start, last - first);
    const start = clamp(range.start, first, last - width);
    return { start, end: start + width };
  }

  function readDashboardLayout(browser) {
    try {
      const layout = JSON.parse(browser.localStorage.getItem(dashboardLayoutKey));
      if (layout?.version === defaultLayout.version && displayRanges.has(layout.range)
          && typeof layout.minimized === "boolean"
          && [layout.x, layout.y].every(value => value === null || Number.isFinite(value) && value >= 0)
          && Number.isFinite(layout.width) && layout.width > 0 && layout.width <= 1200
          && Number.isFinite(layout.height) && layout.height > 0 && layout.height <= 1100) {
        const { version, x, y, width, height, range, minimized } = layout;
        return { version, x, y, width, height, range, minimized, maximized: layout.maximized === true };
      }
    } catch {
      // The panel can open with its defaults when layout storage is unavailable.
    }
    return { ...defaultLayout };
  }

  function ageLabel(elapsed, forSample = false) {
    const seconds = Math.floor(Math.abs(elapsed) / 1000);
    const minutes = Math.floor(seconds / 60);
    const ahead = elapsed < 0;
    let value;
    if (minutes >= 60) value = Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
    else if (minutes) value = minutes + (forSample ? " min" : "m");
    else value = seconds + (forSample ? " sec" : "s");
    if (ahead) return value + " ahead" + (forSample ? " at capture" : " of clock");
    return value + (forSample ? " old at capture" : " ago");
  }

  const stageLabel = stage => "Stage " + stage.slice(-1);
  const heatingLabel = point => point?.state === "ON" && point.stage
    ? "ON · " + stageLabel(point.stage) : point?.state ?? "UNKNOWN";
  const displayTemperature = row => {
    const unit = scale(row?.temperature_scale);
    return unit && Number.isFinite(row.temperature) ? row.temperature + (unit === "FAHRENHEIT" ? "°F" : "°C") : "—";
  };
  const humidityValue = row => Number.isFinite(row?.humidity) && row.humidity >= 0 && row.humidity <= 100
    ? row.humidity : null;
  const displayHumidity = row => humidityValue(row) === null ? "—" : row.humidity + "%";

  function chartScale(values, minimumSpan, height) {
    let low = Infinity;
    let high = -Infinity;
    for (const value of values) {
      if (!Number.isFinite(value)) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    if (!Number.isFinite(low) || !Number.isFinite(high - low)) return null;
    const span = Math.max(minimumSpan, (high - low) * 1.12);
    const middle = low + (high - low) / 2;
    const intervals = clamp(Math.floor(height / 42), 2, 5);
    const ideal = span / intervals;
    const order = 10 ** Math.floor(Math.log10(ideal));
    const step = [1, 2, 2.5, 5, 10].find(value => value * order >= ideal) * order;
    low = Math.floor((middle - span / 2) / step) * step;
    high = Math.ceil((middle + span / 2) / step) * step;
    const count = Math.round((high - low) / step);
    if (!Number.isFinite(count) || count < 1 || count > 12) return null;
    return { low, high, ticks: Array.from({ length: count + 1 }, (_, i) => low + i * step) };
  }

  function consecutive(a, b, legacyGapMs) {
    if (!a || !b || b.time <= a.time) return false;
    const elapsed = b.time - a.time;
    const left = a.recording;
    const right = b.recording;
    if (!left && !right) return elapsed <= legacyGapMs;
    return Boolean(left && right && left.session === right.session && left.intervalMs === right.intervalMs
      && elapsed <= left.intervalMs + Math.min(left.intervalMs, 60_000));
  }

  function dashboardPointIndex(points, time, exclusive = false) {
    let lower = 0;
    let upper = points.length;
    while (lower < upper) {
      const middle = (lower + upper) >>> 1;
      if (points[middle].time < time || (exclusive && points[middle].time === time)) lower = middle + 1;
      else upper = middle;
    }
    return lower;
  }

  function nearestDashboardPoint(points, time, gapMs, pixelTolerance) {
    const index = dashboardPointIndex(points, time);
    const before = points[index - 1];
    const after = points[index];
    if (after?.time === time) return after;
    if (!before || !after) {
      const nearest = before ?? after;
      return nearest && Math.abs(nearest.time - time) <= pixelTolerance ? nearest : null;
    }
    const point = time - before.time <= after.time - time ? before : after;
    // A rendered point can land between pointer coordinates. Within a pixel,
    // display that observation even when the adjacent interval is a gap.
    return !consecutive(before, after, gapMs) && Math.abs(point.time - time) > pixelTolerance ? null : point;
  }

  function drawDashboardChart(browser, canvas, { points, preceding, following, start, end, loaded }, heater, cooler, temperatureScale, gapMs) {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (width < 100 || height < 130) return null;
    const pixelRatio = Math.min(browser.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.scale(pixelRatio, pixelRatio);
    ctx.font = "12px system-ui, sans-serif";

    const left = 58;
    const right = width - 13;
    const top = 28;
    const bottom = height - 30;
    const sectionHeight = (bottom - top - 72) / 2;
    const span = end - start;
    const x = time => left + (right - left) * (time - start) / Math.max(1, span);
    const first = points[0] ?? following;
    const last = points.at(-1) ?? preceding;
    const leading = first?.time > start && consecutive(preceding, first, gapMs);
    const trailing = last?.time < end && consecutive(last, following, gapMs);
    const unit = temperatureScale === "FAHRENHEIT" ? "°F" : temperatureScale ? "°C" : "";
    const temperature = ({ row }) => {
      const source = scale(row.temperature_scale);
      if (!Number.isFinite(row.temperature) || !source) return null;
      if (source === temperatureScale) return row.temperature;
      return source === "CELSIUS" ? row.temperature * 9 / 5 + 32 : (row.temperature - 32) * 5 / 9;
    };
    const series = [
      { name: "Temperature", unit, color: "#215f94", minimumSpan: unit === "°F" ? 4 : 2, read: temperature },
      { name: "Relative humidity", unit: "%", color: "#12756e", minimumSpan: 8, read: point => humidityValue(point.row) },
    ];

    const startDate = new Date(start);
    const endDate = new Date(end);
    const crossesDate = startDate.toDateString() !== endDate.toDateString();
    const dateFormat = { month: "short", day: "numeric",
      ...(startDate.getFullYear() !== endDate.getFullYear() ? { year: "numeric" } : {}) };
    const desired = span / 60_000 / Math.max(2, Math.floor((right - left) / 29));
    const step = span > 0 && span < 60_000
      ? [1_000, 2_000, 5_000, 10_000, 15_000, 30_000].find(value => value >= desired * 60_000)
      : (timeTicksMinutes.find(value => value >= desired) || Math.ceil(desired / 10080) * 10080) * 60_000;
    const ticks = [];
    for (let stamp = Math.ceil(start / step) * step; span > 0 && stamp <= end; stamp += step) ticks.push(stamp);
    if (!ticks.length) ticks.push(start);
    const format = step >= dayMs ? dateFormat
      : { ...(crossesDate ? dateFormat : {}), hour: "numeric", minute: "2-digit",
        ...(step < 60_000 ? { second: "2-digit" } : {}),
        ...(startDate.getTimezoneOffset() !== endDate.getTimezoneOffset() ? { timeZoneName: "short" } : {}) };
    const timeFormatter = new Intl.DateTimeFormat(undefined, format);
    const horizontal = (x1, x2, y) => {
      ctx.beginPath();
      ctx.moveTo(x1, y);
      ctx.lineTo(x2, y);
      ctx.stroke();
    };

    function trace(values, axisY, color, leftValue, rightValue) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      let bucket = null;
      let previousValue = Number.isFinite(leftValue) ? leftValue : null;
      let previousPoint = null;
      if (previousValue !== null) ctx.moveTo(left, axisY(previousValue));
      // Condense each visible pixel column while keeping discrete changes and extrema.
      function flush() {
        if (!bucket) return;
        const { column, first, last, minimum, maximum } = bucket;
        if (previousValue === null) {
          ctx.moveTo(column, axisY(first));
          ctx.lineTo(column + 0.45, axisY(first));
        } else {
          ctx.lineTo(column, axisY(previousValue));
          ctx.lineTo(column, axisY(first));
        }
        if (minimum !== maximum) {
          ctx.lineTo(column, axisY(minimum));
          ctx.lineTo(column, axisY(maximum));
        }
        ctx.lineTo(column, axisY(last));
        previousValue = last;
        bucket = null;
      }
      for (const [index, point] of points.entries()) {
        const value = values[index];
        if (!Number.isFinite(value) || previousPoint && !consecutive(previousPoint, point, gapMs)) {
          flush();
          previousValue = null;
        }
        previousPoint = point;
        if (!Number.isFinite(value)) continue;
        const column = Math.round(x(point.time));
        if (bucket?.column !== column) flush();
        if (!bucket) bucket = { column, first: value, last: value, minimum: value, maximum: value };
        bucket.last = value;
        bucket.minimum = Math.min(bucket.minimum, value);
        bucket.maximum = Math.max(bucket.maximum, value);
      }
      flush();
      if (previousValue !== null && Number.isFinite(rightValue)) ctx.lineTo(right, axisY(rightValue));
      ctx.stroke();
    }

    for (const [index, track] of series.entries()) {
      const rowTop = top + index * (sectionHeight + 34);
      const rowBottom = rowTop + sectionHeight;
      ctx.textAlign = "left";
      ctx.fillStyle = "#263e4c";
      ctx.font = "650 15px system-ui, sans-serif";
      ctx.fillText(track.name, left, rowTop - 9);
      ctx.font = "12px system-ui, sans-serif";
      ctx.fillStyle = "#f7faf9";
      ctx.fillRect(left, rowTop, right - left, sectionHeight);
      ctx.fillStyle = "#f8ecdb";
      for (const interval of heater.spans) {
        if (interval.state === "ON") {
          ctx.fillRect(x(interval.start), rowTop, x(interval.end) - x(interval.start), sectionHeight);
        }
      }

      ctx.fillStyle = "#3785ba26";
      for (const interval of cooler.spans) {
        if (interval.state === "ON") ctx.fillRect(x(interval.start), rowTop, x(interval.end) - x(interval.start), sectionHeight);
      }
      const values = points.map(track.read);
      const leftValue = leading && Number.isFinite(track.read(first)) ? track.read(preceding) : null;
      const rightValue = trailing && Number.isFinite(track.read(following)) ? track.read(last) : null;
      const domain = Number.isFinite(leftValue) ? [leftValue, ...values] : values;
      const axis = chartScale(domain, track.minimumSpan, sectionHeight);
      if (!axis) {
        ctx.fillStyle = "#606f77";
        ctx.fillText("No readings", left + 8, rowTop + 17);
        continue;
      }
      const y = value => rowBottom - sectionHeight * (value - axis.low) / (axis.high - axis.low);
      ctx.strokeStyle = "#dae4e3";
      ctx.lineWidth = 1;
      ctx.textAlign = "right";
      ctx.fillStyle = "#4d626c";
      const intervals = axis.ticks.length - 1;
      const minTickSpacing = Math.max(1, Math.ceil(15 * intervals / sectionHeight));
      const labelIntervals = Math.max(1, Math.floor(intervals / minTickSpacing));
      // Divide the full axis into nearly equal groups of ticks, keeping both endpoints.
      for (let i = 0; i <= labelIntervals; i++) {
        const tick = axis.ticks[Math.round(i * intervals / labelIntervals)];
        const tickY = y(tick);
        horizontal(left, right, tickY);
        ctx.fillText(String(Number(tick.toFixed(2))) + track.unit, left - 7, tickY + 4, left - 12);
      }
      trace(values, y, track.color, leftValue, rightValue);
    }

    function drawActivity(summary, cooling, timelineY) {
      const stateKey = cooling ? "coolerState" : "state";
      const stageKey = cooling ? "coolerStage" : "stage";
      const colors = cooling ? coolStageColors : stageColors;
      ctx.font = "12px system-ui, sans-serif";
      ctx.fillStyle = "#4d626c";
      ctx.textAlign = "left";
      ctx.fillText(cooling ? "Cool" : "Heat", 10, timelineY + 4);
      ctx.strokeStyle = "#dce5e4";
      ctx.lineWidth = 5;
      horizontal(left, right, timelineY);
      const activityColor = (state, stage) => state === "ON" ? colors[stage] ?? (cooling ? unassignedCoolColor : unassignedHeatColor)
        : state === "OFF" ? "#819598" : "#526774";
      for (const interval of summary.spans) {
        ctx.strokeStyle = interval.recorded ? activityColor(interval.state, interval.stage) : "#9aadae";
        ctx.lineWidth = interval.recorded ? 5 : 2;
        ctx.setLineDash(interval.state ? [] : interval.recorded ? [2, 3] : [1, 4]);
        horizontal(x(interval.start), x(interval.end), timelineY);
      }
      ctx.setLineDash([]);
      for (const [index, point] of points.entries()) {
        if (cooling && !point.coolerObserved) continue;
        const next = points[index + 1] ?? following;
        const previous = points[index - 1] ?? preceding;
        if (consecutive(point, next, gapMs)) continue;
        if (consecutive(previous, point, gapMs) && (!cooling || previous.coolerObserved)
            && point[stateKey] === previous[stateKey] && point[stageKey] === previous[stageKey]) continue;
        ctx.fillStyle = activityColor(point[stateKey], point[stageKey]);
        ctx.fillRect(Math.round(x(point.time)) - 1, timelineY - 3, 2, 6);
      }
      if (cooling && !summary.observed && !(loaded && (start < loaded.start || end > loaded.end))) {
        const label = "Not recorded";
        const labelWidth = Math.min(ctx.measureText(label).width, right - left - 16);
        if (labelWidth > 0) {
          ctx.fillStyle = "#fff";
          ctx.fillRect(left + 5, timelineY - 7, labelWidth + 6, 15);
          ctx.fillStyle = "#4d626c";
          ctx.fillText(label, left + 8, timelineY + 4, labelWidth);
        }
      }
    }
    drawActivity(heater, false, bottom - 23);
    drawActivity(cooler, true, bottom - 7);

    if (loaded && span > 0) {
      const from = x(clamp(loaded.start, start, end));
      const to = x(clamp(loaded.end, start, end));
      ctx.fillStyle = "#e2eae8b8";
      if (from > left) ctx.fillRect(left, top, from - left, bottom - top);
      if (to < right) ctx.fillRect(to, top, right - to, bottom - top);
    }
    ctx.font = "12px system-ui, sans-serif";
    ctx.fillStyle = "#4d626c";
    const shownLabels = new Set();
    let labelRight = -Infinity;
    for (const stamp of ticks) {
      ctx.strokeStyle = "#b7c9c8";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x(stamp), bottom);
      ctx.lineTo(x(stamp), bottom + 4);
      ctx.stroke();
      const label = timeFormatter.format(stamp);
      const half = ctx.measureText(label).width / 2;
      const center = clamp(x(stamp), left + half, right - half);
      if (shownLabels.has(label) || center - half < labelRight + 8 || half * 2 > right - left) continue;
      shownLabels.add(label);
      labelRight = center + half;
      ctx.textAlign = "center";
      ctx.fillText(label, center, height - 6);
    }
    return { left, right, top, bottom, start, end };
  }

  function dashboardActivity(points, start, end, gapMs, channel) {
    const cooling = channel === "cooler";
    const stateKey = cooling ? "coolerState" : "state";
    const stageKey = cooling ? "coolerStage" : "stage";
    const stageTime = new Map([["OFF", 0], ...activeStages.map(stage => [stage, 0])]);
    const spans = [];
    let known = 0;
    let on = 0;
    let stageChanges = 0;
    let observed = !cooling;
    let unrecorded = false;
    let unassigned = false;
    const stages = new Set();
    let runStart = null;
    let onStart = null;
    const runs = { ON: [], OFF: [] };
    const cycles = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[i + 1];
      const state = a[stateKey];
      const stage = a[stageKey];
      const recorded = !cooling || a.coolerObserved;
      const adjacent = consecutive(a, b, gapMs);
      const from = Math.max(a.time, start);
      const to = adjacent ? Math.min(b.time, end) : from;
      if (to > from || (a.time >= start && a.time <= end)) {
        observed ||= recorded;
        unrecorded ||= !recorded;
        if (state === "ON" && stage) stages.add(stage);
        if (state === "ON" && !stage) unassigned = true;
      }
      if (to > from) {
        const elapsed = to - from;
        if (stage) stageTime.set(stage, stageTime.get(stage) + elapsed);
        if (state) known += elapsed;
        if (state === "ON") on += elapsed;
        const previous = spans.at(-1);
        if (previous?.state === state && previous.stage === stage && previous.recorded === recorded && previous.end === from) previous.end = to;
        else spans.push({ start: from, end: to, state, stage, recorded });
      }
      if (!adjacent || !state || !b[stateKey] || a.time < start || b.time > end) {
        runStart = onStart = null;
        continue;
      }
      if (state === "ON" && b[stateKey] === "ON" && stage && b[stageKey] && stage !== b[stageKey]) stageChanges++;
      if (state === b[stateKey]) continue;
      if (runStart !== null) runs[state].push(b.time - runStart);
      runStart = b.time;
      if (b[stateKey] === "ON") {
        if (onStart !== null) cycles.push(b.time - onStart);
        onStart = b.time;
      }
    }
    const mean = times => times.length ? times.reduce((sum, value) => sum + value, 0) / times.length : null;
    const stageKnown = [...stageTime.values()].reduce((sum, value) => sum + value, 0);
    return {
      spans, known, on, stageTime, stageKnown, stageChanges, observed, unrecorded, stages, unassigned,
      duty: known ? on / known : null,
      coverage: observed && end > start ? known / (end - start) : null,
      cycleCount: cycles.length, meanOn: mean(runs.ON), meanOff: mean(runs.OFF), meanCycle: mean(cycles),
    };
  }

  const dashboardDateFormat = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  });

  function formatDashboardDate(value) {
    const time = typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(time) ? dashboardDateFormat.format(time) : "—";
  }

  function formatHeatingTime(value) {
    if (value === null) return "—";
    if (value < 3_600_000) return (value / 60_000).toFixed(1) + " min";
    const total = Math.round(value / 60_000);
    const days = Math.floor(total / 1440);
    const hours = Math.floor(total / 60) % 24;
    return (days ? days + " d " : "") + hours + " h " + total % 60 + " min";
  }

  const infoButton = (label, text) =>
    `<button type="button" class="info-button" aria-label="About ${label}" data-info="${text}">i</button>`;
  const latestReadingsInfo = [
    "Polling interval — How often the logger asks Alexa for readings. Alexa may return the same report.",
    "Sensor reading age — Time from the sensor report to capture.",
    "HVAC status — Primary heating and cooling states reported by Alexa. Not recorded marks readings without cooling data.",
  ].join("\n");
  const heatingStatisticsInfo = [
    "Duty cycle — Share of known time spent ON for the selected heating or cooling channel.",
    "Estimated ON time — Estimated active time in the selected range.",
    "Avg. ON/OFF duration — Mean time in each fully observed ON or OFF run.",
    "Completed cycles — Count of continuous intervals between observed ON starts.",
  ].join("\n");
  const coverageInfo = "Share of the displayed time range for which the selected heating or cooling state can be estimated. Gaps, unrecorded values and unknown states contribute no known time.";
  const stageCoverageInfo = "Share of the displayed time range covered by a recognized raw OFF or active stage.";
  const stageDutyInfo = "Share of known raw stage time spent in this stage. The denominator includes recognized OFF and active stages.";
  const waveformInfo = [
    "Drag to zoom. Shift + drag to pan. Scroll to zoom. Double-click to reset zoom. Zoom back restores the previous range.",
    "Live view follows the latest saved reading. Historical view stays fixed.",
    "Heat and Cool are separate reported states. Orange and blue show activity. Gray shows OFF, dark dashes show unknown state, and light dots show unrecorded cooling. Blank gaps mark interrupted observations. Hover shows actual observations.",
  ].join("\n\n");
  const storageSummaryInfo = [
    "Estimated data size — Measurement JSON only, excluding metadata and disk usage.",
    "History span — Time from first to last record, including gaps.",
    "Estimated daily growth — Data added per day at the observed recording rate.",
  ].join("\n");
  const websiteStorageInfo = [
    "Website storage used — Storage used by this site, including Alexa Web data.",
    "Website storage limit — Browser estimate for this site. The limit can change.",
  ].join("\n");

  const managementMarkup = `
    <div id="management" class="dashboard-panel" role="tabpanel" aria-labelledby="tab-management" hidden>
      <div class="management-content">
        <div class="storage-summary">
          <div class="storage-heading">
            <div class="section-heading"><h3>Storage Summary</h3>${infoButton("Storage Summary", storageSummaryInfo)}</div>
            <button id="refreshStorage" type="button">Refresh</button>
          </div>
          <dl>
            <div><dt>Storage status</dt><dd id="dbStatus">Not checked</dd></div>
            <div><dt>Saved readings</dt><dd id="dbCount">—</dd></div>
            <div><dt>Estimated data size</dt><dd id="dbBytes">—</dd></div>
            <div><dt>First recorded</dt><dd id="dbFirst">—</dd></div>
            <div><dt>Last recorded</dt><dd id="dbLast">—</dd></div>
            <div><dt>History span</dt><dd id="dbDuration">—</dd></div>
            <div><dt>Estimated daily growth</dt><dd id="dbDaily">—</dd></div>
          </dl>
          <p id="storageMessage" class="data-message" role="status"></p>
        </div>
        <div class="data-operations">
          <h3>Data operations</h3>
          <details id="exportOperation" class="data-operation">
            <summary>Export CSV</summary>
            <div class="data-form">
              <small>Download measurements for a spreadsheet or external analysis.</small>
              <label>From <input id="exportFrom" type="datetime-local"></label>
              <label>To <input id="exportTo" type="datetime-local"></label>
              <small>Use browser-local time. Leave both blank for all dates.</small>
              <button id="exportCsv" type="button">Export CSV</button>
            </div>
            <p id="csvMessage" class="data-message" role="status"></p>
          </details>
          <details id="backupOperation" class="data-operation">
            <summary>Backup / Restore</summary>
            <div class="data-form">
              <small>Save all measurements to a JSON backup file.</small>
              <button id="backupJson" type="button">Download backup</button>
              <p id="backupMessage" class="data-message" role="status"></p>
            </div>
            <div class="data-form">
              <small id="restoreDescription">Restoring a JSON backup replaces all existing measurements after confirmation.</small>
              <label>Backup file <input id="restoreFile" type="file" accept=".json,application/json"></label>
              <button id="restoreJson" type="button" aria-describedby="restoreDescription restoreAvailability" disabled>Restore from backup</button>
              <small id="restoreAvailability" hidden></small>
              <p id="restoreMessage" class="data-message" role="status"></p>
            </div>
          </details>
          <details id="deleteOperation" class="data-operation">
            <summary>Delete measurements</summary>
            <div class="data-form">
              <label>Delete for this operation
                <select id="keepDays">
                  <option value="7">Keep last 7 days</option><option value="30">Keep last 30 days</option>
                  <option value="90">Keep last 90 days</option><option value="date">Delete before date</option>
                </select>
              </label>
              <small>This choice applies when you review and confirm this deletion.</small>
              <label id="cutoffLabel" hidden>Before <input id="cutoffDate" type="date"></label>
              <div class="data-actions">
                <button id="deleteOld" type="button">Review deletion</button>
                <button id="clearMeasurements" class="destructive" type="button">Clear all measurements</button>
              </div>
            </div>
            <p id="deleteMessage" class="data-message" role="status"></p>
          </details>
        </div>
        <details id="recovery" class="data-operation">
          <summary>Advanced / Recovery ${infoButton("website storage in Advanced / Recovery", websiteStorageInfo)}</summary>
          <dl>
            <div><dt>Storage type</dt><dd>IndexedDB</dd></div>
            <div><dt>Website storage used</dt><dd id="originUsage">—</dd></div>
            <div><dt>Website storage limit (estimated)</dt><dd id="originQuota">—</dd></div>
          </dl>
          <small>Back up any readable measurements before resetting the database.</small>
          <div class="data-actions">
            <button id="resetStorage" class="destructive" type="button">Reset logger IndexedDB</button>
          </div>
          <p id="recoveryMessage" class="data-message" role="status"></p>
        </details>
      </div>
    </div>`;

  function bindDataManagement(browser, shadow, operations, getStatus, listen, signal) {
    const element = id => shadow.getElementById(id);
    const deleteAndResetButtons = ["deleteOld", "clearMeasurements", "resetStorage"].map(element);
    const backupFile = element("restoreFile");
    const restore = element("restoreJson");
    const availability = element("restoreAvailability");
    const actions = [...element("management").querySelectorAll("button:not(.info-button), input, select")]
      .filter(action => action !== restore && !deleteAndResetButtons.includes(action));
    const timers = new Map();
    let busy = false;
    let refreshOnIdle = false;

    function set(id, text) {
      if (!signal.aborted) element(id).textContent = text;
    }

    function message(id, text, kind) {
      browser.clearTimeout(timers.get(id));
      timers.delete(id);
      if (signal.aborted) return;
      element(id).dataset.kind = kind;
      set(id, text);
      if (text && kind === "success") {
        const timer = browser.setTimeout(() => {
          if (timers.get(id) !== timer) return;
          timers.delete(id);
          set(id, "");
        }, 5000);
        timers.set(id, timer);
      }
    }

    signal.addEventListener("abort", () => {
      for (const timer of timers.values()) browser.clearTimeout(timer);
      timers.clear();
    }, { once: true });

    function bytes(value) {
      if (!Number.isFinite(value)) return "Unavailable";
      if (value < 1024) return value.toLocaleString() + " B";
      if (value < 1_048_576) return (value / 1024).toFixed(1) + " KiB";
      return (value / 1_048_576).toFixed(1) + " MiB";
    }

    function updateControls() {
      for (const action of actions) action.disabled = busy;
      const { phase = "idle", otherTabBusy } = getStatus();
      const localActivity = phase !== "idle";
      for (const button of deleteAndResetButtons) button.disabled = busy || localActivity || otherTabBusy === true;
      let reason = "";
      if (busy) reason = "Wait for the current data operation to finish.";
      else if (localActivity) {
        reason = ["finding", "selecting", "discovering"].includes(phase)
          ? "Finish or cancel thermostat detection before restoring."
          : "Stop logging before restoring.";
      } else if (otherTabBusy) reason = "Measurement storage is in use in another tab.";
      else if (!backupFile.files.length) reason = "Choose a JSON backup file.";
      restore.disabled = Boolean(reason);
      availability.hidden = !reason;
      if (availability.textContent !== reason) availability.textContent = reason;
    }

    async function refresh() {
      const info = await operations.storageInfo();
      const data = info.capacity;
      set("dbStatus", info.storage);
      if (!signal.aborted) element("dbStatus").classList.toggle("coverage", info.storage !== "Ready");
      set("dbCount", data?.total.toLocaleString() ?? "Unavailable");
      set("dbBytes", bytes(data?.bytes));
      set("dbFirst", formatDashboardDate(data?.first));
      set("dbLast", formatDashboardDate(data?.last));
      set("dbDuration", data?.duration == null ? "—" : (data.duration / dayMs).toFixed(2) + " days");
      set("dbDaily", data?.daily == null ? "—" : bytes(data.daily) + "/day");
      set("originUsage", bytes(info.originUsage));
      set("originQuota", bytes(info.originQuota));
    }

    async function run(region, pending, action, resultMessage, shouldRefresh) {
      if (busy || signal.aborted) return;
      busy = true;
      updateControls();
      message(region, pending, "pending");
      try {
        const result = await action();
        if (shouldRefresh?.(result)) await refresh();
        message(region, result === false ? "" : resultMessage?.(result) ?? "", "success");
      } catch (error) {
        message(region, error.message, "error");
      } finally {
        busy = false;
        if (!signal.aborted) {
          updateControls();
          if (refreshOnIdle) {
            refreshOnIdle = false;
            refreshSummary();
          }
        }
      }
    }

    function refreshSummary() {
      if (busy) refreshOnIdle = true;
      else run("storageMessage", "Reading storage information…", refresh);
    }

    function localDate(id, dateOnly = false) {
      const value = element(id).value;
      return value ? new Date(dateOnly ? value + "T00:00" : value).toISOString() : undefined;
    }

    function bind(id, region, pending, action, resultMessage, shouldRefresh) {
      listen(element(id), "click", () => run(region, pending, action, resultMessage, shouldRefresh));
    }

    const deletionMessage = count => count === 0 ? "No matching measurements" : count.toLocaleString() + " measurements deleted";
    const committed = result => result !== false;
    const deleted = count => count > 0;
    listen(element("keepDays"), "change", () => { element("cutoffLabel").hidden = element("keepDays").value !== "date"; });
    listen(backupFile, "change", updateControls);
    listen(backupFile, "cancel", updateControls);
    listen(element("refreshStorage"), "click", refreshSummary);
    bind("exportCsv", "csvMessage", "Preparing CSV…", () =>
      operations.download({ from: localDate("exportFrom"), to: localDate("exportTo") }), () => "CSV download initiated");
    bind("backupJson", "backupMessage", "Preparing backup…", operations.backup,
      () => "JSON backup download initiated");
    bind("restoreJson", "restoreMessage", "Reading backup…", () => {
      const file = backupFile.files[0];
      if (!file) throw new Error("Choose a thermostat JSON backup");
      return operations.restore(file);
    }, count => count.toLocaleString() + " measurements restored", committed);
    bind("deleteOld", "deleteMessage", "Checking measurements to delete…", () => {
      const days = element("keepDays").value;
      const before = days === "date" ? localDate("cutoffDate", true) : new Date(Date.now() - Number(days) * dayMs).toISOString();
      return operations.deleteBefore(before);
    }, deletionMessage, deleted);
    bind("clearMeasurements", "deleteMessage", "Checking measurements to delete…", operations.clear, deletionMessage, deleted);
    bind("resetStorage", "recoveryMessage", "Resetting logger storage…", operations.resetStorage, () => "Logger IndexedDB reset", committed);
    return { refreshSummary, updateControls };
  }

  function dashboardPoint(entry) {
    const { temperature, temperature_scale, humidity, heater, heater_raw, cooler, cooler_raw } = entry.row;
    return { time: entry.time, recording: entry.recording, row: { temperature, temperature_scale, humidity },
      state: heaterState(heater_raw, heater), stage: reportedStage(heater_raw),
      coolerObserved: Object.hasOwn(entry.row, "cooler") || Object.hasOwn(entry.row, "cooler_raw"),
      coolerState: heaterState(cooler_raw, cooler), coolerStage: reportedStage(cooler_raw) };
  }

  function coolingLabel(point) {
    if (!point?.coolerObserved) return "Not recorded";
    return heatingLabel({ state: point.coolerState, stage: point.coolerStage });
  }

  function intervalLabel(ms) {
    const [amount, unit] = ms % 60_000 === 0 ? [ms / 60_000, "minute"] : [ms / 1_000, "second"];
    return amount + " " + unit + (amount === 1 ? "" : "s");
  }

  function loggerStatusLabel(status) {
    if (status.backingOff) return "Waiting to retry";
    if ((status.phase === "starting" || status.phase === "running") && status.lastError) return "Acquisition failed · Retrying";
    if (status.phase === "idle") {
      if (status.storageFailure) return "Storage error";
      if (status.failure === "auth") return "Sign-in required";
      if (status.failure === "rate") return "Alexa rate limited";
      if (status.failure === "thermostat") return "Thermostat unavailable";
      if (status.failure === "unsupported") return "Thermostat unsupported";
      if (status.failure === "query") return "Measurement query rejected";
      if (status.failure) return "Start failed";
      if (status.otherTabBusy) return "In use in another tab";
    }
    return {
      finding: "Finding thermostat", selecting: "Choose a thermostat",
      discovering: "Detecting thermostat", starting: "Starting…",
      running: "Recording", stopping: "Stopping…",
    }[status.phase] ?? "Stopped";
  }

  function createLauncher(browser, show) {
    const host = browser.document.createElement("div");
    host.dataset.roomLoggerLauncher = "";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; position: fixed; z-index: 2147483647; inset: auto 12px 12px auto; }
        button { box-sizing: border-box; max-width: calc(100vw - 24px); padding: 6px 10px;
          border: 1px solid #bacfca; border-radius: 7px; background: #f1f7f5; color: #17343a;
          box-shadow: 0 2px 10px #203d4d24; font: 12px/1.35 system-ui, sans-serif; cursor: pointer; }
        button:hover { background: #e7f2ee; }
        button:focus-visible { outline: 2px solid #12756e; outline-offset: 2px; }
      </style>
      <button type="button" title="Open the thermostat logger dashboard">Thermostat logger · <strong aria-live="polite"></strong></button>`;
    const button = shadow.querySelector("button");
    const label = shadow.querySelector("strong");
    const open = () => show();
    button.addEventListener("click", open);
    browser.document.body.append(host);
    return {
      update(status) {
        const text = loggerStatusLabel(status);
        if (label.textContent !== text) label.textContent = text;
      },
      destroy() {
        button.removeEventListener("click", open);
        host.remove();
      },
    };
  }

  function bindInfoTooltips(browser, shadow, listen) {
    const tip = shadow.getElementById("dashboardInfo");
    let trigger = null;
    let pinned = false;

    function close() {
      if (!trigger) return false;
      trigger.removeAttribute("aria-describedby");
      trigger = null;
      pinned = false;
      tip.hidden = true;
      return true;
    }

    function open(button) {
      if (trigger === button) return;
      close();
      trigger = button;
      tip.replaceChildren();
      for (const line of button.dataset.info.split(/\n+/)) {
        const paragraph = browser.document.createElement("p");
        const separator = line.indexOf(" — ");
        if (separator >= 0) {
          const label = browser.document.createElement("strong");
          label.textContent = line.slice(0, separator);
          paragraph.append(label, line.slice(separator));
        } else {
          paragraph.textContent = line;
        }
        if (tip.firstChild) tip.append("\n");
        tip.append(paragraph);
      }
      tip.hidden = false;
      button.setAttribute("aria-describedby", tip.id);
      const viewport = browser.visualViewport;
      const viewWidth = viewport?.width ?? browser.innerWidth;
      const viewHeight = viewport?.height ?? browser.innerHeight;
      const margin = Math.min(8, viewWidth / 10, viewHeight / 10);
      const left = (viewport?.offsetLeft ?? 0) + margin;
      const top = (viewport?.offsetTop ?? 0) + margin;
      const right = left + viewWidth - 2 * margin;
      const bottom = top + viewHeight - 2 * margin;
      const box = button.getBoundingClientRect();
      tip.style.maxWidth = Math.min(380, right - left) + "px";
      tip.style.maxHeight = bottom - top + "px";
      const scrollable = tip.scrollHeight > tip.clientHeight;
      tip.toggleAttribute("data-scrollable", scrollable);
      // Leave the trigger reachable when there is room for a readable scroll area beside it.
      const sideHeight = Math.max(box.top - top, bottom - box.bottom);
      if (scrollable && sideHeight >= 48) tip.style.maxHeight = sideHeight + "px";
      tip.scrollTop = 0;
      const { width, height } = tip.getBoundingClientRect();
      const gap = scrollable ? 0 : 6;
      const below = box.bottom + gap;
      tip.style.left = clamp(box.left + (box.width - width) / 2, left, right - width) + "px";
      tip.style.top = clamp(below + height <= bottom ? below : box.top - height - gap, top, bottom - height) + "px";
    }

    for (const button of shadow.querySelectorAll(".info-button")) {
      listen(button, "pointerenter", () => { if (!pinned) open(button); });
      listen(button, "pointerleave", event => {
        if (trigger === button && event.relatedTarget !== tip && !pinned && shadow.activeElement !== button) close();
      });
      listen(button, "focus", () => open(button));
      listen(button, "blur", event => { if (trigger === button && event.relatedTarget !== tip) close(); });
      listen(button, "keydown", event => {
        if (trigger !== button || !tip.hasAttribute("data-scrollable")) return;
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        tip.scrollTop += event.key === "ArrowDown" ? 24 : -24;
      });
      listen(button, "click", () => {
        if (trigger === button && pinned) close();
        else {
          open(button);
          pinned = true;
        }
      });
    }
    listen(tip, "pointerleave", event => {
      if (event.relatedTarget !== trigger && !pinned && shadow.activeElement !== trigger && shadow.activeElement !== tip) close();
    });
    listen(tip, "blur", event => { if (event.relatedTarget !== trigger) close(); });
    listen(browser.document, "pointerdown", event => {
      if (trigger && !event.composedPath().some(node => node === trigger || node === tip)) close();
    }, { capture: true });
    listen(browser.document, "keydown", event => {
      if (event.key === "Escape" && close()) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, { capture: true });
    listen(shadow, "scroll", event => { if (event.target !== tip) close(); }, { capture: true });
    listen(browser, "resize", close);
    if (browser.visualViewport) {
      listen(browser.visualViewport, "resize", close);
      listen(browser.visualViewport, "scroll", close);
    }
    return close;
  }

  function createDashboard(browser, hide, initialGapMs, loadRange, operations) {
    const host = browser.document.createElement("aside");
    host.dataset.roomLoggerDashboard = "";
    const shadow = host.attachShadow({ mode: "open" });
    // The template contains only fixed labels. Saved readings are rendered with textContent.
    const stageRows = prefix => activeStages.map(stage => `
      <tr id="${prefix}-${stage}"><th scope="row">${stageLabel(stage)}</th>
      <td id="${prefix}-${stage}-time"></td><td id="${prefix}-${stage}-duty"></td></tr>`).join("");
    const stageHeading = `<thead><tr><th scope="col">Stage</th><th scope="col">Estimated ON time</th>
      <th scope="col">Stage duty ${infoButton("stage duty", stageDutyInfo)}</th></tr></thead>`;
    shadow.innerHTML = `
      <style>
        :host { all: initial; position: fixed; z-index: 2147483647; display: block;
          color: #17343a; font: 14px/1.4 system-ui, sans-serif; --muted: #435b61; --line: #dce7e5; }
        * { box-sizing: border-box; }
        .dashboard-shell { position: relative; display: flex; flex-direction: column; height: 100%; max-height: inherit;
          overflow: hidden; border: 1px solid #c7d8d4; border-radius: 12px; background: #fff;
          box-shadow: 0 9px 30px #203d4d32; }
        header { flex: none; display: flex; align-items: center; justify-content: space-between;
          gap: 8px; padding: 7px 10px 7px 14px; border-bottom: 1px solid var(--line);
          background: #eff7f4; touch-action: none; cursor: move; user-select: none; }
        h2 { margin: 0; font-size: 16px; font-weight: 680; }
        .window-buttons { display: flex; flex: none; gap: 2px; }
        button, select { font: inherit; color: inherit; background: #fff; border: 1px solid #bacfca;
          border-radius: 6px; min-height: 30px; padding: 3px 9px; cursor: pointer; }
        .window-buttons button { display: grid; place-items: center; width: 34px; height: 30px;
          padding: 0; background: transparent; border-color: transparent; border-radius: 5px; color: #304d51; }
        .window-buttons button:disabled { background: transparent; }
        .window-buttons button:enabled:hover { background: #dfede8; border-color: #cadfd8; }
        .window-buttons #close:enabled:hover { background: #fce4e2; border-color: #f1c3be; color: #a3312d; }
        .window-glyph { position: relative; width: 14px; height: 14px; pointer-events: none; }
        .window-glyph::before, .window-glyph::after { position: absolute; box-sizing: border-box; }
        #minimize .window-glyph::before { content: ""; inset: auto 2px 3px; height: 1px; background: currentColor; }
        :host([data-minimized]) #minimize .window-glyph::before {
          inset: 5px auto auto 4px; width: 6px; height: 6px; background: transparent;
          border: solid currentColor; border-width: 1px 0 0 1px; transform: rotate(45deg); }
        #maximize .window-glyph::before { content: ""; inset: 2px; border: 1px solid currentColor; }
        :host([data-maximized]) #maximize .window-glyph::before {
          inset: 1px 1px auto auto; width: 9px; height: 9px; border-width: 1px 1px 0 0; }
        :host([data-maximized]) #maximize .window-glyph::after {
          content: ""; inset: auto auto 1px 1px; width: 9px; height: 9px; border: 1px solid currentColor; }
        #close .window-glyph::before, #close .window-glyph::after {
          content: ""; top: 6px; left: 0; width: 14px; height: 1px; background: currentColor; }
        #close .window-glyph::before { transform: rotate(45deg); }
        #close .window-glyph::after { transform: rotate(-45deg); }
        button:hover, select:hover { background: #e7f2ee; }
        button:disabled, select:disabled { opacity: .55; cursor: default; }
        :is(button, select, summary):focus-visible { outline: 2px solid #12756e; outline-offset: 2px; }
        #dashboard-tabs { display: flex; flex: none; gap: 4px; padding: 0 10px; border-bottom: 1px solid var(--line); }
        #dashboard-tabs button { padding: 6px 8px; border: 0; border-bottom: 2px solid transparent;
          border-radius: 0; color: var(--muted); }
        #dashboard-tabs [aria-selected="true"] { border-bottom-color: #12756e; color: #17343a; font-weight: 680; }
        .dashboard-panel { display: flex; flex: 1; flex-direction: column; gap: 9px; min-height: 0;
          overflow: auto; padding: 12px 14px 14px; overscroll-behavior: contain; container-type: inline-size; }
        .readings { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2px 8px; }
        .reading { display: grid; grid-template-rows: subgrid; grid-row: span 3; min-width: 0;
          padding: 8px 10px; background: #f1f7f5; border: 1px solid #dce9e5; border-radius: 7px; }
        .reading .value { display: block; font-size: clamp(17px, 4vw, 24px); font-weight: 700;
          font-variant-numeric: tabular-nums; line-height: 1.22; letter-spacing: -.02em; overflow-wrap: anywhere; }
        #heater[data-state="ON"] { color: #8c4b24; }
        .hvac-readings { display: grid; gap: 2px; align-self: start; }
        .hvac-readings > div { display: grid; grid-template-columns: 2.5em minmax(0, 1fr); align-items: baseline; gap: 3px; }
        .reading .hvac-readings .value { font-size: 14px; letter-spacing: 0; }
        #cooler[data-state="ON"] { color: #245e96; }
        #statisticsChannel { margin-left: auto; }
        .label, small { display: block; color: var(--muted); font-size: 13px; }
        .reading .label { color: #29484c; font-size: 15px; font-weight: 650; line-height: 1.25; overflow-wrap: anywhere; }
        .reading small { line-height: 1.3; }
        .status { color: var(--muted); font-size: 13px; }
        .section-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px;
          margin: 0; font-size: 15px; font-weight: 680; }
        .section-heading h3 { margin: 0; font: inherit; }
        .section-heading small { font-weight: 500; }
        button.info-button { display: inline-grid; place-items: center; vertical-align: middle;
          flex: none; width: 18px; height: 18px; min-height: 0; padding: 0; border: 1px solid #8aa9a2;
          border-radius: 50%; background: transparent; color: #275b55; font: 650 12px/1 system-ui, sans-serif; }
        button.info-button:hover, button.info-button[aria-describedby] { background: #e1eeea; }
        #dashboardInfo { position: fixed; z-index: 5; width: max-content; max-width: min(380px, calc(100vw - 16px));
          padding: 10px 12px; border-radius: 6px; background: #17343a; color: #fff;
          box-shadow: 0 3px 12px #17343a30; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere;
          overflow: auto; overscroll-behavior: contain; pointer-events: none; }
        #dashboardInfo p { margin: 0; }
        #dashboardInfo p + p { margin-top: 8px; }
        #dashboardInfo[data-scrollable] { pointer-events: auto; }
        #loggerState { display: flex; flex-wrap: wrap; align-items: baseline; gap: 1px 8px;
          margin-top: 2px; font-variant-numeric: tabular-nums; }
        #phase { color: #225b56; font-weight: 700; }
        #runningInterval { color: #3e5b60; }
        #savedAge::before { content: "·"; margin-right: 7px; color: #627b7e; }
        .logger-controls { flex: none; padding: 7px 9px; background: #f6faf8;
          border: 1px solid var(--line); border-radius: 7px; }
        .logger-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 7px; }
        .logger-actions select { margin-left: 3px; }
        #startLogging { color: #fff; border-color: #225b56; background: #225b56; }
        #startLogging:enabled:hover { background: #184943; }
        #changeThermostat { border-color: transparent; background: transparent; text-decoration: underline; }
        #loggerFeedback { padding: 4px 14px; overflow-wrap: anywhere; }
        #loggerFeedback[data-error] { color: #7c471e; }
        .discovery-notice { display: flex; flex: none; flex-wrap: wrap; align-items: flex-end; gap: 8px 12px;
          margin: 8px 13px 4px; padding: 10px 12px; border: 1px solid #e5ce83; border-radius: 7px;
          background: #fff6d9; color: #493713; }
        .discovery-notice > div { flex: 1 1 215px; min-width: 0; }
        .discovery-notice p, .discovery-notice h3 { margin: 0; }
        .discovery-notice .discovery-label { font-size: 13px; font-weight: 700; }
        .discovery-notice h3 { margin: 2px 0 4px; font-size: 17px; line-height: 1.2; font-weight: 750; }
        #cancelDiscovery { margin-left: auto; border-color: #bda261; background: #fffdf7; }
        #cancelDiscovery:hover { background: #f8e8b9; }
        :host([data-minimized]) .discovery-notice { margin: 7px 7px 0; }
        #automaticDiscovery { margin: 8px 13px 4px; }
        #thermostatChoices { min-width: 0; }
        #thermostatChoice { max-width: 100%; }
        :host([data-minimized]) #automaticDiscovery { margin: 7px 7px 0; }
        .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px;
          flex: none; border-top: 1px solid var(--line); padding-top: 6px; }
        .legend { display: flex; flex-wrap: wrap; gap: 3px 9px; color: var(--muted); font-size: 12px; }
        .legend span { white-space: nowrap; }
        .legend i { display: inline-block; width: 9px; height: 4px; margin-right: 4px;
          vertical-align: 2px; background: var(--swatch); border-radius: 1px; }
        .legend .unknown { background: repeating-linear-gradient(90deg, #526774 0 2px, transparent 2px 4px); }
        .legend .unrecorded { height: 2px; background: repeating-linear-gradient(90deg, #9aadae 0 1px, transparent 1px 4px); }
        .range { color: var(--muted); white-space: nowrap; }
        .range select { margin-left: 3px; }
        .range-controls { display: flex; align-items: center; gap: 6px; flex: none; margin-left: auto; }
        .zoom-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 7px; flex: none;
          padding: 5px 7px; background: #f1f7f5; border-radius: 5px; }
        .zoom-controls strong { margin-right: auto; }
        #viewBounds { flex-basis: 100%; }
        .chart { position: relative; flex: 1 0 218px; min-height: 218px; }
        canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; cursor: crosshair; }
        canvas:focus-visible { outline: 2px solid #12756e; outline-offset: -2px; }
        #empty { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; color: var(--muted); }
        #zoomSelection { position: absolute; pointer-events: none; background: #188b8040;
          border: solid #12756e; border-width: 0 1px; }
        #crosshair { position: absolute; width: 1px; background: #36565f; opacity: .72; pointer-events: none; }
        #tooltip { position: absolute; z-index: 1; max-width: min(246px, 100%); pointer-events: none;
          overflow-wrap: anywhere; background: #17343a; color: #fff; padding: 6px 9px; border-radius: 6px;
          font-size: 13px; line-height: 1.45; box-shadow: 0 3px 12px #17343a30; }
        #tooltip strong { display: block; }
        #heatingSection { container-type: inline-size; border-top: 1px solid var(--line); padding-top: 7px; }
        #heatingResults { display: flex; flex-direction: column; gap: 7px; margin-top: 6px; }
        #heatingResults[aria-busy="true"] { visibility: hidden; }
        .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
        .stats > div { display: grid; grid-template-rows: subgrid; grid-row: span 2; }
        @container (max-width: 460px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
        .stats .value { display: block; font-size: 18px; font-weight: 680; font-variant-numeric: tabular-nums; }
        .note { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; }
        .coverage { color: #7c471e; }
        table { width: 100%; border-collapse: collapse; color: inherit; font: inherit; text-align: left;
          font-variant-numeric: tabular-nums; }
        th, td { padding: 4px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
        td, th[scope="col"]:not(:first-child) { text-align: right; }
        details { border-top: 1px solid var(--line); padding-top: 5px; }
        summary { color: #275b55; cursor: pointer; width: max-content; max-width: 100%; font-weight: 600; }
        dl { margin: 7px 0; }
        dl div { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; padding: 5px 0; }
        dl div + div { border-top: 1px solid var(--line); }
        dt { color: var(--muted); }
        dd { margin: 0; overflow-wrap: anywhere; text-align: right; font-variant-numeric: tabular-nums; }
        .management-content { width: 100%; max-width: 800px; align-self: center; flex: none; display: grid; gap: 14px; }
        #management dl div { grid-template-columns: minmax(0, min(44%, 210px)) minmax(0, 1fr); }
        #management dd { text-align: left; }
        #management h3 { font-size: 15px; margin: 0; }
        .storage-summary { border: 1px solid var(--line); border-radius: 7px; padding: 10px 12px; background: #f6faf8; }
        .storage-summary dl { margin: 5px 0 0; }
        .storage-heading { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .data-operation { border-top: 1px solid var(--line); padding: 8px 0; }
        #management .data-operations h3 { margin-bottom: 7px; }
        .data-form { display: grid; justify-items: start; gap: 7px; margin-top: 8px; min-width: 0; }
        .data-form + .data-form { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 10px; }
        .data-form label { max-width: 100%; }
        #management input { max-width: 100%; font: inherit; }
        #restoreFile { display: block; margin-top: 3px; }
        .data-actions { display: flex; flex-wrap: wrap; gap: 4px; margin: 5px 0; }
        button.destructive { color: #85463b; border-color: #d6b4ab; }
        button.destructive:enabled:hover { background: #f8ece8; }
        .data-message { margin: 0; overflow-wrap: anywhere; }
        .data-message:not(:empty) { margin-top: 5px; }
        .data-message[data-kind="pending"] { color: var(--muted); }
        .data-message[data-kind="success"] { color: #225b56; }
        .data-message[data-kind="error"] { color: #7c471e; }
        .resize-handle { position: absolute; touch-action: none; user-select: none; }
        [data-resize="n"], [data-resize="s"] { left: 9px; right: 9px; height: 6px; cursor: ns-resize; }
        [data-resize="w"], [data-resize="e"] { top: 9px; bottom: 9px; width: 6px; cursor: ew-resize; }
        [data-resize="n"] { top: -5px; }
        [data-resize="s"] { bottom: -5px; }
        [data-resize="w"] { left: -5px; }
        [data-resize="e"] { right: -5px; }
        /* The corner targets follow the border and leave the scrollable content clear. */
        .resize-corner { width: 14px; height: 14px;
          clip-path: polygon(0 0, 100% 0, 100% 6px, 6px 6px, 6px 100%, 0 100%); }
        [data-resize="nw"] { left: -5px; top: -5px; cursor: nwse-resize; }
        [data-resize="ne"] { right: -5px; top: -5px; transform: rotate(90deg); cursor: nesw-resize; }
        [data-resize="se"] { right: -5px; bottom: -5px; transform: rotate(180deg); cursor: nwse-resize; }
        [data-resize="sw"] { left: -5px; bottom: -5px; transform: rotate(270deg); cursor: nesw-resize; }
        :host([data-maximized]) .dashboard-shell { border-radius: 0; }
        :host([data-minimized]) .resize-handle, :host([data-maximized]) .resize-handle { display: none; }
        :host([data-minimized]) { font-size: 12px; }
        :host([data-minimized]) .dashboard-shell { overflow: auto; }
        :host([data-minimized]) header { padding-block: 4px; }
        :host([data-minimized]) h2 { font-size: 14px; }
        :host([data-minimized]) .window-buttons button { width: 30px; height: 26px; min-height: 26px; }
        :host([data-minimized]) #loggerState { margin-top: 1px; }
        :host([data-minimized]) :is(.status, small) { font-size: 11px; }
        :host([data-minimized]) #monitor { padding: 5px 7px; }
        :host([data-minimized]) #savedAge::before { content: none; }
        :host([data-minimized]) .readings { grid-template-columns: 1fr 1fr minmax(0, 1.25fr); }
        :host([data-minimized]) .reading { grid-row: span 2; padding: 3px 7px; }
        :host([data-minimized]) .reading .label { font-size: 11px; }
        :host([data-minimized]) .value { font-size: 17px; }
        :host([data-minimized]) .hvac-readings > div { grid-template-columns: 25px minmax(0, 1fr); }
        :host([data-minimized]) .hvac-readings .value { font-size: 11px; }
        @container (max-width: 400px) {
          .reading { padding-inline: 6px; }
          .reading .label { font-size: 14px; }
        }
        @container (max-width: 310px) {
          .readings { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .reading:last-child { grid-column: 1 / -1; }
          .reading .label { font-size: 13px; }
          .hvac-readings { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 8px; }
          .hvac-readings > div { display: block; }
          .storage-heading { flex-wrap: wrap; }
        }
        @media (max-width: 290px) {
          header { padding: 4px 6px; gap: 4px; }
          header h2 { font-size: 12px; }
          #loggerState { font-size: 11px; line-height: 1.25; }
          #loggerState #savedAge::before { content: none; }
          .window-buttons button { width: 24px; height: 25px; min-height: 25px; }
          #dashboard-tabs { padding-inline: 4px; }
          #dashboard-tabs button { min-height: 25px; padding: 3px 6px; font-size: 12px; }
          .dashboard-panel { padding: 6px 8px 8px; }
          .dashboard-shell:has(.discovery-notice:not([hidden])) { overflow: auto; }
        }
        [hidden] { display: none !important; }
      </style>
      <section class="dashboard-shell" aria-label="Thermostat logger dashboard">
        <header>
          <div>
            <h2>Thermostat logger</h2>
            <div id="loggerState" class="status">
              <span role="status"><strong id="phase">Stopped</strong><span id="runningInterval"></span></span>
              <span id="savedAge">No saved readings</span>
            </div>
          </div>
          <div class="window-buttons">
            <button id="minimize" type="button" aria-label="Minimize dashboard"><span class="window-glyph" aria-hidden="true"></span></button>
            <button id="maximize" type="button" aria-label="Maximize dashboard"><span class="window-glyph" aria-hidden="true"></span></button>
            <button id="close" type="button" aria-label="Close dashboard" title="Close dashboard. Logging continues."><span class="window-glyph" aria-hidden="true"></span></button>
          </div>
        </header>
        <div id="automaticDiscovery" class="logger-controls logger-actions" hidden>
          <label id="thermostatChoices" hidden>Thermostat
            <select id="thermostatChoice"><option value="">Select a thermostat</option></select>
          </label>
          <button id="useThermostat" type="button" hidden disabled>Use thermostat</button>
          <button id="cancelAutomaticDiscovery" type="button">Cancel</button>
        </div>
        <section id="discoveryNotice" class="discovery-notice" aria-labelledby="discoveryTitle" hidden>
          <div role="status">
            <p class="discovery-label">Action required</p>
            <h3 id="discoveryTitle">Open your thermostat controls</h3>
            <p>Open the control screen in this same Alexa Web tab. If it’s already open, go back and reopen it. Logging starts automatically.</p>
          </div>
          <button id="cancelDiscovery" type="button">Cancel</button>
        </section>
        <small id="loggerFeedback" role="status" hidden></small>
        <div id="dashboard-tabs" role="tablist" aria-label="Dashboard views">
          <button id="tab-monitor" type="button" role="tab" aria-selected="true" aria-controls="monitor">Monitor</button>
          <button id="tab-management" type="button" role="tab" aria-selected="false" aria-controls="management"
            tabindex="-1">Data Management</button>
        </div>
        <main id="monitor" class="dashboard-panel" role="tabpanel" aria-labelledby="tab-monitor">
          <div id="loggerControls" class="logger-controls logger-actions">
            <div id="intervalLabel"><label>Polling interval<select id="pollingInterval" aria-label="Polling interval">
              ${loggerIntervals.map(ms => `<option value="${ms}">${intervalLabel(ms)}</option>`).join("")}
            </select></label></div>
            <button id="startLogging" type="button">Start logging</button>
            <button id="changeThermostat" type="button" hidden>Change thermostat</button>
            <button id="stopLogging" type="button" hidden>Stop logging</button>
          </div>
          <div id="latestLabel" class="section-heading"><h3>Latest readings</h3>${infoButton("Latest readings", latestReadingsInfo)}</div>
          <div class="readings">
            <div class="reading"><span class="label">Temperature</span><b id="temp" class="value"></b>
              <small id="tempAgeRow"><span id="tempAge"></span></small></div>
            <div class="reading"><span class="label">Relative humidity</span><b id="humidity" class="value"></b>
              <small id="humidityAgeRow"><span id="humidityAge"></span></small></div>
            <div class="reading"><span class="label">HVAC status</span><div class="hvac-readings">
              <div><small>Heat</small><b id="heater" class="value"></b></div>
              <div><small>Cool</small><b id="cooler" class="value"></b></div>
            </div></div>
          </div>
          <div id="status" class="status"><span id="total"></span> saved readings</div>
          <h3 id="historyHeading" class="section-heading">Measurement history <small id="historyPending" hidden>Loading history…</small></h3>
          <div id="toolbar" class="toolbar">
            <div class="legend" aria-label="Heating and cooling timeline legend">
              <span id="heatOn"><i></i><span id="heatOnLabel">Heat ON</span></span>
              ${activeStages.map(stage => `<span id="legend-${stage}" hidden><i style="--swatch: ${stageColors[stage]}"></i>${stageLabel(stage)}</span>`).join("")}
              <span id="coolOn"><i style="--swatch: #3785ba"></i>Cool ON</span>
              <span><i style="--swatch: #819598"></i>OFF</span>
              <span><i class="unknown"></i>Unknown</span>
              <span id="coolUnrecorded" hidden><i class="unrecorded"></i>Not recorded</span>
            </div>
            <div class="range-controls">
              <label class="range">Range<select aria-label="Display range">
                ${[...displayRanges].map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}
              </select></label>
              ${infoButton("Waveform Viewer", waveformInfo)}
            </div>
          </div>
          <div id="zoomControls" class="zoom-controls" hidden>
            <strong>Historical view</strong>
            <button id="zoomBack" type="button">Zoom back</button>
            <button id="resetZoom" type="button">Reset zoom</button>
            <small id="viewBounds"><time id="viewStart"></time> – <time id="viewEnd"></time></small>
          </div>
          <div id="chart" class="chart">
            <canvas role="img" tabindex="0" aria-label="Synchronized temperature, humidity, heating and cooling history"></canvas>
            <div id="empty" hidden>No saved readings</div>
            <div id="crosshair" hidden></div>
            <div id="zoomSelection" hidden></div>
            <div id="tooltip" role="tooltip" hidden><strong id="hoverTime"></strong>
              <div id="hoverValues"></div><div id="hoverHeat"></div><div id="hoverCool"></div></div>
          </div>
          <section id="heatingSection" aria-labelledby="heatingHeading">
            <div class="section-heading">
              <h3 id="heatingHeading">Heating statistics</h3>${infoButton("HVAC statistics", heatingStatisticsInfo)}
              <small id="statsPending" hidden>Updating…</small>
               <select id="statisticsChannel" aria-label="Statistics type"><option value="heater">Heating</option><option value="cooler">Cooling</option></select>
            </div>
            <div id="heatingResults" aria-busy="false">
              <small id="coolingNotRecorded" hidden>Cooling not recorded in this range.</small>
              <div id="stats" class="stats">
                <div><span class="label" id="dutyLabel">Heating duty cycle</span><b id="duty" class="value"></b></div>
                <div><span class="label" id="runtimeLabel">Estimated heating time</span><b id="on" class="value"></b></div>
                <div><span class="label">Avg. ON duration</span><b id="meanOn" class="value"></b></div>
                <div><span class="label">Avg. OFF duration</span><b id="meanOff" class="value"></b></div>
              </div>
              <div id="notes" class="note">
                <small><span id="cycleCountLabel">Completed heating cycles</span> <b id="cycleCount"></b></small>
                <small id="coverageWarning" class="coverage" hidden><span id="coverageLabel">Heating data coverage</span> <b id="coverage"></b> ${infoButton("heating data coverage", coverageInfo)}</small>
              </div>
              <table id="observedStages" aria-label="Observed active stages" hidden>
                ${stageHeading}<tbody>${stageRows("visible")}</tbody>
              </table>
              <details id="details">
                <summary>Measurement Details</summary>
                <dl>
                  <div><dt>Temperature report</dt><dd id="tempTime"></dd></div>
                  <div><dt>Humidity report</dt><dd id="humidityTime"></dd></div>
                  <div><dt>Last recorded</dt><dd id="last"></dd></div>
                  <div><dt>Heater raw value</dt><dd id="raw"></dd></div>
                  <div id="detailsCoverage"><dt><span id="detailsCoverageLabel">Heating data coverage</span> ${infoButton("heating data coverage", coverageInfo)}</dt><dd id="fullCoverage"></dd></div>
                  <div id="detailsStageCoverage"><dt>Known-stage coverage ${infoButton("known-stage coverage", stageCoverageInfo)}</dt><dd id="stageCoverage"></dd></div>
                  <div id="stageChangesRow" hidden><dt>Active stage changes</dt><dd id="stageChanges"></dd></div>
                  <div><dt id="cycleLengthLabel">Average heating cycle length</dt><dd id="cycles"></dd></div>
                   <div><dt>Cooler raw value</dt><dd id="coolerRaw"></dd></div>
                </dl>
                <table id="detailsStages" aria-label="Observed primary heater stages" hidden>
                  ${stageHeading}<tbody>${stageRows("details")}</tbody>
                </table>
              </details>
            </div>
          </section>
        </main>
        ${managementMarkup}
      </section>
      <div id="dashboardInfo" role="tooltip" tabindex="-1" hidden></div>
      <div aria-hidden="true">
        <div class="resize-handle" data-resize="n"></div>
        <div class="resize-handle" data-resize="e"></div>
        <div class="resize-handle" data-resize="s"></div>
        <div class="resize-handle" data-resize="w"></div>
        <div class="resize-handle resize-corner" data-resize="nw"></div>
        <div class="resize-handle resize-corner" data-resize="ne"></div>
        <div class="resize-handle resize-corner" data-resize="se"></div>
        <div class="resize-handle resize-corner" data-resize="sw"></div>
      </div>`;

    const element = id => shadow.getElementById(id);
    const set = (id, value) => {
      const node = element(id);
      const text = String(value);
      if (node.textContent !== text) node.textContent = text;
    };
    const hideElement = (id, hidden) => { element(id).hidden = hidden; };
    const titlebar = shadow.querySelector("header");
    const canvas = shadow.querySelector("canvas");
    const range = shadow.querySelector(".range select");
    const interval = element("pollingInterval");
    const startButton = element("startLogging");
    const stopButton = element("stopLogging");
    const changeButton = element("changeThermostat");
    const thermostatChoice = element("thermostatChoice");
    const useThermostat = element("useThermostat");
    const tooltip = element("tooltip");
    const crosshair = element("crosshair");
    const zoomSelection = element("zoomSelection");
    const minimize = element("minimize");
    const maximize = element("maximize");
    const handles = shadow.querySelectorAll("[data-resize]");
    const events = new AbortController();
    const listen = (target, name, callback, options) => target.addEventListener(name, callback, { ...options, signal: events.signal });
    const closeInfo = bindInfoTooltips(browser, shadow, listen);
    const percent = value => value === null ? "—" : (value * 100).toFixed(1) + "%";
    const minutes = value => value === null ? "—" : (value / 60_000).toFixed(1) + " min";
    const tabNames = ["monitor", "management"];
    const scrollPositions = { monitor: 0, management: 0 };
    let activeTab = "monitor";
    let layout = readDashboardLayout(browser);
    let gapMs = initialGapMs;
    let gesture = null;
    let points = [];
    let count = 0;
    let firstTime = null;
    let lastTime = null;
    let loaded = null;
    let rangePending = false;
    let latestRow = null;
    let lastId = 0;
    let hasHistory = false;
    let status = {};
    let displayedThermostats;
    let storageError = null;
    let frame = null;
    let hover = null;
    let selection = null;
    const zoomHistory = [];
    let chartGesture = null;
    let panPreview = null;
    let wheel = null;
    let wheelTimer = null;

    function saveLayout() {
      try {
        browser.localStorage.setItem(dashboardLayoutKey, JSON.stringify(layout));
      } catch {
        // The current panel remains usable if site storage rejects its preferences.
      }
    }

    const discoveryCompact = () => layout.maximized && !layout.minimized && status.phase === "discovering";
    const isMinimized = () => layout.minimized || discoveryCompact();
    const isMaximized = () => layout.maximized && !isMinimized();

    function rememberPanelScroll() {
      if (!isMinimized()) scrollPositions[activeTab] = element(activeTab).scrollTop;
    }

    function showActivePanel() {
      const minimized = isMinimized();
      hideElement("dashboard-tabs", minimized);
      hideElement("monitor", activeTab !== "monitor" && !minimized);
      hideElement("management", activeTab !== "management" || minimized);
    }

    function restorePanelScroll() {
      if (!isMinimized()) element(activeTab).scrollTop = scrollPositions[activeTab];
    }

    function selectTab(name) {
      if (name === activeTab) return;
      closeInfo();
      rememberPanelScroll();
      activeTab = name;
      for (const tabName of tabNames) {
        const tab = element("tab-" + tabName);
        tab.setAttribute("aria-selected", String(activeTab === tabName));
        tab.tabIndex = activeTab === tabName ? 0 : -1;
      }
      hideHover();
      showActivePanel();
      restorePanelScroll();
      if (name === "management") management.refreshSummary();
      else queueRender();
    }

    function layoutBounds() {
      const view = browser.visualViewport;
      const viewWidth = view?.width || browser.innerWidth;
      const viewHeight = view?.height || browser.innerHeight;
      const margin = isMaximized() ? 0 : Math.min(10, viewWidth / 10, viewHeight / 10);
      const left = (view?.offsetLeft ?? 0) + margin;
      const top = (view?.offsetTop ?? 0) + margin;
      const roomWidth = Math.max(1, viewWidth - margin * 2);
      const roomHeight = Math.max(1, viewHeight - margin * 2);
      return {
        x: { start: left, end: left + roomWidth, min: Math.min(320, roomWidth), max: Math.min(1200, roomWidth) },
        y: { start: top, end: top + roomHeight, min: Math.min(345, roomHeight), max: Math.min(1100, roomHeight) },
      };
    }

    function fitLayout({ x, y } = layoutBounds()) {
      if (isMaximized()) {
        host.style.left = x.start + "px";
        host.style.top = y.start + "px";
        host.style.width = (x.end - x.start) + "px";
        host.style.height = host.style.maxHeight = (y.end - y.start) + "px";
        return;
      }
      const preferred = clamp(layout.width, x.min, x.max);
      const minimized = isMinimized();
      const width = minimized ? Math.min(preferred, 345) : preferred;
      const height = clamp(layout.height, y.min, y.max);
      host.style.width = width + "px";
      host.style.maxHeight = y.max + "px";
      host.style.height = minimized ? "auto" : height + "px";
      const visibleHeight = minimized ? host.getBoundingClientRect().height : height;
      const fittedX = clamp(layout.x ?? (x.end - width), x.start, x.end - width);
      const fittedY = clamp(layout.y ?? y.start, y.start, y.end - visibleHeight);
      host.style.left = fittedX + "px";
      host.style.top = fittedY + "px";
    }

    function applyWindowState() {
      closeInfo();
      const maximized = isMaximized();
      const minimized = isMinimized();
      host.toggleAttribute("data-minimized", minimized);
      host.toggleAttribute("data-maximized", maximized);
      if (minimized) {
        clearChartGesture();
        clearWheel();
      }
      for (const id of ["tempAgeRow", "humidityAgeRow", "status", "historyHeading", "toolbar", "chart", "heatingSection"]) {
        hideElement(id, minimized);
      }
      hideElement("zoomControls", minimized || !selection);
      hideElement("latestLabel", minimized);
      if (minimized) hideElement("observedStages", true);
      minimize.disabled = maximize.disabled = discoveryCompact();
      minimize.title = minimized ? "Restore dashboard" : "Minimize dashboard";
      minimize.setAttribute("aria-label", minimize.title);
      maximize.title = maximized ? "Restore window size" : "Maximize dashboard";
      maximize.setAttribute("aria-label", maximize.title);
      showActivePanel();
      renderStatus();
      fitLayout();
      restorePanelScroll();
      queueRender();
    }

    function toggleMaximized() {
      if (gesture || discoveryCompact()) return;
      rememberPanelScroll();
      const expand = !isMaximized();
      if (expand && !layout.minimized) {
        const { left, top, width, height } = host.getBoundingClientRect();
        Object.assign(layout, { x: left, y: top, width, height });
      }
      layout.maximized = expand;
      layout.minimized = false;
      applyWindowState();
      saveLayout();
    }

    function beginGesture(event, direction) {
      if (!event.isPrimary || event.button !== 0 || gesture || discoveryCompact() || event.target.closest("button")) return;
      if (direction && isMaximized()) return;
      const target = event.currentTarget;
      target.setPointerCapture(event.pointerId);
      const box = host.getBoundingClientRect();
      const horizontal = direction.includes("w") ? -1 : Number(direction.includes("e"));
      const vertical = direction.includes("n") ? -1 : Number(direction.includes("s"));
      gesture = { id: event.pointerId, target, box, horizontal, vertical,
        x: event.clientX, y: event.clientY, changed: false };
      event.preventDefault();
    }

    function resizeAxis(start, end, delta, direction, bounds) {
      // Keep the opposite edge fixed unless the viewport changed during the gesture.
      const anchor = direction < 0
        ? clamp(end, bounds.start + bounds.min, bounds.end)
        : clamp(start, bounds.start, bounds.end - bounds.min);
      const available = direction < 0 ? anchor - bounds.start : bounds.end - anchor;
      const size = clamp(end - start + direction * delta, bounds.min, Math.min(bounds.max, available));
      return [direction < 0 ? anchor - size : anchor, size];
    }

    function moveGesture(event) {
      if (gesture?.id !== event.pointerId || discoveryCompact()) return;
      if (isMaximized()) {
        const { box, x, y } = gesture;
        if (Math.max(Math.abs(event.clientX - x), Math.abs(event.clientY - y)) < 4) return;
        const grip = clamp((x - box.left) / box.width, 0, 1);
        rememberPanelScroll();
        layout.maximized = false;
        applyWindowState();
        const { width } = host.getBoundingClientRect();
        // Keep the grabbed part of the title bar under the pointer as the panel shrinks.
        gesture.box = { left: event.clientX - width * grip, top: event.clientY - (y - box.top) };
        gesture.x = event.clientX;
        gesture.y = event.clientY;
        gesture.changed = true;
      }
      const { box, horizontal, vertical } = gesture;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      const bounds = layoutBounds();
      if (!horizontal && !vertical) {
        if (!dx && !dy && !gesture.changed) return;
        layout.x = box.left + dx;
        layout.y = box.top + dy;
      } else {
        if (!(horizontal && dx) && !(vertical && dy) && !gesture.changed) return;
        if (horizontal) [layout.x, layout.width] = resizeAxis(box.left, box.right, dx, horizontal, bounds.x);
        if (vertical) [layout.y, layout.height] = resizeAxis(box.top, box.bottom, dy, vertical, bounds.y);
      }
      gesture.changed = true;
      fitLayout(bounds);
    }

    function endGesture(event) {
      if (gesture?.id !== event.pointerId) return;
      const { horizontal, vertical, target, id, changed } = gesture;
      gesture = null;
      if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
      if (!changed || discoveryCompact()) return;
      const box = host.getBoundingClientRect();
      const moving = !horizontal && !vertical;
      if (moving || horizontal) layout.x = box.left;
      if (moving || vertical) layout.y = box.top;
      if (horizontal) layout.width = box.width;
      if (vertical) layout.height = box.height;
      saveLayout();
    }

    function hideHover() {
      tooltip.hidden = true;
      crosshair.hidden = true;
    }

    function hours() {
      return layout.range === "all" ? null : Number(layout.range);
    }

    function currentTimeRange() {
      if (lastTime === null) return null;
      const span = hours();
      return selection ?? {
        start: span === null ? firstTime : Math.max(firstTime, lastTime - span * 3_600_000),
        end: lastTime,
      };
    }

    function changeSelection(next, remember = true) {
      if (next) next = fitTimeRange(next, firstTime, lastTime);
      const current = currentTimeRange();
      if (next && next.start === current?.start && next.end === current.end) {
        queueRender();
        return;
      }
      if (remember) {
        zoomHistory.push(selection);
        if (zoomHistory.length > zoomHistoryLimit) zoomHistory.shift();
      }
      selection = next;
      closeInfo();
      hideHover();
      loadRange();
    }

    function trimLivePoints() {
      if (!loaded || selection || rangePending || chartGesture || wheel) return;
      const start = currentTimeRange().start;
      const visible = dashboardPointIndex(points, start);
      if (visible > 1) points.splice(0, visible - 1);
      loaded.start = Math.max(loaded.start, start);
    }

    function clearChartGesture() {
      const id = chartGesture?.id;
      chartGesture = null;
      panPreview = null;
      zoomSelection.hidden = true;
      if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    }

    function clearWheel() {
      browser.clearTimeout(wheelTimer);
      wheelTimer = null;
      wheel = null;
    }

    function resetZoom(force = false) {
      clearChartGesture();
      clearWheel();
      zoomHistory.length = 0;
      if (selection || force) changeSelection(null, false);
      else queueRender();
    }

    function beginChartGesture(event) {
      const span = hover && { start: hover.start, end: hover.end };
      if (event.button !== 0 || !event.isPrimary || !hover || !span || span.end <= span.start || chartGesture) return;
      finishWheel();
      const bounds = canvas.getBoundingClientRect();
      const origin = event.clientX - bounds.left;
      if (origin < hover.left || origin > hover.right || event.clientY - bounds.top < hover.top
          || event.clientY - bounds.top > hover.bottom) return;
      chartGesture = {
        id: event.pointerId, pan: event.shiftKey, origin, bounds, axes: hover, span, delta: 0,
        first: firstTime, last: lastTime,
      };
      closeInfo();
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      hideHover();
      event.preventDefault();
    }

    function moveChartGesture(event) {
      const active = chartGesture;
      if (active?.id !== event.pointerId) return;
      const { origin, bounds, axes, span } = active;
      const x = event.clientX - bounds.left;
      const pixels = axes.right - axes.left;
      const delta = active.pan ? x - origin : clamp(x, axes.left, axes.right) - origin;
      active.delta = delta;
      if (active.pan) {
        const shift = Math.round(-delta / pixels * (span.end - span.start));
        const shifted = fitTimeRange({ start: span.start + shift, end: span.end + shift }, active.first, active.last);
        if ((panPreview ?? span).start !== shifted.start) {
          panPreview = shifted;
          queueRender();
        }
      } else {
        const left = origin + Math.min(delta, 0);
        zoomSelection.style.left = left + "px";
        zoomSelection.style.top = axes.top + "px";
        zoomSelection.style.width = Math.abs(delta) + "px";
        zoomSelection.style.height = axes.bottom - axes.top + "px";
        zoomSelection.hidden = Math.abs(delta) < 4;
      }
    }

    function endChartGesture(event) {
      if (chartGesture?.id !== event.pointerId) return;
      moveChartGesture(event);
      const { pan, origin, axes, span, delta } = chartGesture;
      const preview = panPreview;
      clearChartGesture();
      queueRender();
      if (Math.abs(delta) < 4) {
        if (pan) queueRender();
        return;
      }
      if (pan) {
        if (preview) changeSelection(preview);
        return;
      }
      const timeAt = x => span.start + (x - axes.left) / (axes.right - axes.left) * (span.end - span.start);
      const start = timeAt(origin + Math.min(delta, 0));
      const end = timeAt(origin + Math.max(delta, 0));
      const width = Math.max(end - start, minimumZoomMs);
      const center = (start + end) / 2;
      changeSelection({ start: Math.round(center - width / 2), end: Math.round(center + width / 2) });
    }

    function wheelRange() {
      if (!wheel.delta) return wheel.range;
      const { range, anchor, delta, first, last } = wheel;
      const width = range.end - range.start;
      const total = last - first;
      const nextWidth = clamp(Math.round(width * Math.exp(clamp(delta / 400, -3, 3))), Math.min(total, minimumZoomMs), total);
      const start = Math.round(range.start + anchor * (width - nextWidth));
      wheel.range = fitTimeRange({ start, end: start + nextWidth }, first, last);
      wheel.delta = 0;
      return wheel.range;
    }

    function finishWheel() {
      if (!wheel) return;
      const range = wheelRange();
      clearWheel();
      changeSelection(range);
    }

    function zoomWithWheel(event) {
      const span = hover && { start: hover.start, end: hover.end };
      if (!hover || !span || span.end <= span.start || chartGesture) return;
      event.preventDefault();
      closeInfo();
      hideHover();
      const x = event.clientX - canvas.getBoundingClientRect().left;
      wheel ??= { range: span, anchor: 0, delta: 0, first: firstTime, last: lastTime };
      wheel.anchor = clamp((x - hover.left) / (hover.right - hover.left), 0, 1);
      wheel.delta += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      browser.clearTimeout(wheelTimer);
      wheelTimer = browser.setTimeout(finishWheel, 120);
      queueRender();
    }

    function moveHover(event) {
      if (!hover || chartGesture || wheel || rangePending) return;
      const rect = canvas.getBoundingClientRect();
      const moveX = event.clientX - rect.left;
      const moveY = event.clientY - rect.top;
      if (moveX < hover.left || moveX > hover.right || moveY < hover.top || moveY > hover.bottom) {
        hideHover();
        return;
      }
      const timePerPixel = (hover.end - hover.start) / (hover.right - hover.left);
      const time = hover.start + timePerPixel * (moveX - hover.left);
      const point = nearestDashboardPoint(hover.points, time, gapMs, timePerPixel * 0.6);
      crosshair.style.left = moveX + "px";
      crosshair.style.top = hover.top + "px";
      crosshair.style.height = (hover.bottom - hover.top) + "px";
      crosshair.hidden = false;
      set("hoverTime", point ? formatDashboardDate(point.time) : "No observations in this gap");
      set("hoverValues", point ? "Temperature " + displayTemperature(point.row) + " · RH " + displayHumidity(point.row) : "");
      const staged = point?.state === "ON" && point.stage;
      set("hoverHeat", point ? "Heating: " + heatingLabel(point) + (staged ? "" : " · Stage —") : "");
      set("hoverCool", point ? "Cooling: " + coolingLabel(point) : "");
      tooltip.hidden = false;
      const rightSide = moveX + 12 + tooltip.offsetWidth <= rect.width;
      tooltip.style.left = Math.max(0, rightSide ? moveX + 12 : moveX - 12 - tooltip.offsetWidth) + "px";
      tooltip.style.top = clamp(moveY + 8, 0, rect.height - tooltip.offsetHeight) + "px";
    }

    function refreshSavedAge() {
      const savedTime = latestRow?.timestamp;
      set("savedAge", savedTime ? "Last recorded " + ageLabel(Date.now() - Date.parse(savedTime)) : "No saved readings");
    }

    function syncInterval(value) {
      const custom = interval.querySelector("[data-custom]");
      if (custom && Number(custom.value) !== value) custom.remove();
      if (!loggerIntervals.includes(value) && !interval.querySelector("[data-custom]")) {
        const option = browser.document.createElement("option");
        option.dataset.custom = "";
        option.value = value;
        option.textContent = intervalLabel(value);
        interval.append(option);
      }
      interval.value = String(value);
    }

    function renderStatus() {
      const { phase, otherTabBusy, intervalMs, lastError, feedback, selectedInterval, canChangeThermostat, thermostatNames } = status;
      const idle = phase === "idle";
      const discovering = phase === "discovering";
      const selecting = phase === "selecting";
      const running = phase === "running";
      const canStop = phase === "starting" || running;
      const message = lastError || storageError || feedback || "";
      set("phase", loggerStatusLabel(status));
      set("runningInterval", running ? " · Every " + intervalLabel(intervalMs) : "");
      if (displayedThermostats !== thermostatNames) {
        displayedThermostats = thermostatNames;
        thermostatChoice.options.length = 1;
        thermostatChoice.value = "";
        thermostatNames?.forEach((name, index) => {
          const option = browser.document.createElement("option");
          option.value = String(index);
          option.textContent = name;
          thermostatChoice.append(option);
        });
      }
      hideElement("automaticDiscovery", phase !== "finding" && !selecting);
      hideElement("thermostatChoices", !selecting);
      hideElement("useThermostat", !selecting);
      useThermostat.disabled = thermostatChoice.value === "";
      hideElement("discoveryNotice", !discovering);
      hideElement("loggerControls", isMinimized() || (!idle && !canStop));
      hideElement("intervalLabel", !idle);
      hideElement("startLogging", !idle);
      hideElement("changeThermostat", !idle || !canChangeThermostat);
      startButton.disabled = interval.disabled = changeButton.disabled = !idle || otherTabBusy !== false;
      if (idle) syncInterval(selectedInterval);
      hideElement("stopLogging", !canStop);
      hideElement("loggerFeedback", !message || discovering || isMinimized());
      set("loggerFeedback", message);
      element("loggerFeedback").toggleAttribute("data-error", Boolean(lastError || storageError));
      management.updateControls();
    }

    function renderStatistics(heater, span, cooling) {
      const { stages } = heater;
      set("duty", percent(heater.duty));
      const on = heater.known ? heater.on : null;
      set("on", formatHeatingTime(on));
      if (on === null) element("on").removeAttribute("data-duration-ms");
      else element("on").dataset.durationMs = on;
      set("meanOn", minutes(heater.meanOn));
      set("meanOff", minutes(heater.meanOff));
      set("cycleCount", heater.known ? heater.cycleCount : "—");
      set("cycles", minutes(heater.meanCycle));
      const coverage = percent(heater.coverage);
      const warning = heater.coverage !== null && heater.coverage < 1;
      set("coverage", coverage);
      set("fullCoverage", coverage);
      hideElement("coverageWarning", !warning);
      hideElement("detailsCoverage", warning || !heater.observed);
      set("stageCoverage", percent(span > 0 && heater.observed ? heater.stageKnown / span : null));
      hideElement("detailsStageCoverage", !heater.observed || span <= 0 || heater.known === heater.stageKnown);
      const multipleStages = stages.size > 1;
      const single = stages.size === 1 ? stages.values().next().value : null;
      // The same duration and denominator make a single row redundant. Equal rounded percentages do not.
      const identicalStage = single && heater.known > 0 && heater.known === heater.stageKnown
        && heater.stageTime.get(single) === heater.on;
      set("stageChanges", heater.stageChanges);
      hideElement("stageChangesRow", !multipleStages);
      hideElement("observedStages", !multipleStages);
      hideElement("detailsStages", cooling || !single || identicalStage);
      for (const stage of activeStages) {
        hideElement("visible-" + stage, !stages.has(stage));
        hideElement("details-" + stage, !stages.has(stage));
        const duration = heater.stageKnown ? heater.stageTime.get(stage) : null;
        for (const prefix of ["visible-", "details-"]) {
          set(prefix + stage + "-time", formatHeatingTime(duration));
          set(prefix + stage + "-duty", percent(duration === null ? null : duration / heater.stageKnown));
        }
      }
    }

    function render() {
      frame = null;
      if (!isMinimized() && activeTab !== "monitor") return;
      hideHover();
      const row = latestRow;
      const latest = row ? dashboardPoint({ row, time: lastTime }) : null;
      set("temp", displayTemperature(row));
      set("humidity", displayHumidity(row));
      set("heater", heatingLabel(latest));
      element("heater").dataset.state = latest?.state ?? "unknown";
      set("cooler", coolingLabel(latest));
      element("cooler").dataset.state = latest?.coolerState ?? "unknown";
      if (isMinimized()) {
        hover = null;
        return;
      }
      const reportAge = time => time && latest ? ageLabel(latest.time - Date.parse(time), true) : "Age unavailable";
      const tempTime = isoTimestamp(row?.temperature_sample);
      const humidityTime = isoTimestamp(row?.humidity_sample);
      set("tempAge", reportAge(tempTime));
      set("humidityAge", reportAge(humidityTime));
      set("total", count.toLocaleString());
      set("tempTime", formatDashboardDate(tempTime));
      set("humidityTime", formatDashboardDate(humidityTime));
      set("last", formatDashboardDate(row?.timestamp));
      const raw = row?.heater_raw;
      set("raw", ["string", "number", "boolean"].includes(typeof raw) ? String(raw) : "—");
      const coolRaw = row?.cooler_raw;
      set("coolerRaw", ["string", "number", "boolean"].includes(typeof coolRaw) ? String(coolRaw) : "—");

      trimLivePoints();
      const range = panPreview ?? (wheel ? wheelRange() : chartGesture?.span ?? currentTimeRange());
      const { start, end } = range ?? { start: 0, end: 0 };
      const unloaded = Boolean(range && (!loaded || start < loaded.start || end > loaded.end));
      const updating = Boolean(range && (unloaded || rangePending || panPreview || wheel));
      if (updating && element("heatingResults").contains(shadow.querySelector("[aria-describedby='dashboardInfo']"))) closeInfo();
      hideElement("historyPending", !rangePending && !unloaded);
      hideElement("statsPending", !updating);
      element("heatingResults").setAttribute("aria-busy", String(updating));
      hideElement("zoomControls", !selection);
      element("zoomBack").disabled = !zoomHistory.length;
      if (selection && range) {
        set("viewStart", formatDashboardDate(start));
        set("viewEnd", formatDashboardDate(end));
        element("viewStart").dateTime = new Date(start).toISOString();
        element("viewEnd").dateTime = new Date(end).toISOString();
      }

      const left = dashboardPointIndex(points, start);
      const right = dashboardPointIndex(points, end, true);
      const preceding = points[left - 1];
      const following = points[right];
      const plotPoints = left > 0 || right < points.length ? points.slice(left, right) : points;
      const statPoints = left > 1 || right + 1 < points.length ? points.slice(Math.max(0, left - 1), right + 1) : points;
      const heater = dashboardActivity(statPoints, start, end, gapMs, "heater");
      const cooler = dashboardActivity(statPoints, start, end, gapMs, "cooler");
      const { stages: timelineStages, unassigned } = heater;
      const separateStages = timelineStages.size > 1 || (timelineStages.size > 0 && unassigned);
      const cooling = element("statisticsChannel").value === "cooler";
      const channelTitle = cooling ? "Cooling" : "Heating";
      const channelLower = channelTitle.toLowerCase();
      set("heatingHeading", channelTitle + " statistics");
      set("dutyLabel", channelTitle + " duty cycle");
      set("runtimeLabel", "Estimated " + channelLower + " time");
      set("cycleCountLabel", "Completed " + channelLower + " cycles");
      set("coverageLabel", channelTitle + " data coverage");
      set("detailsCoverageLabel", channelTitle + " data coverage");
      set("cycleLengthLabel", "Average " + channelLower + " cycle length");
      for (const id of ["coverageWarning", "detailsCoverage"]) {
        element(id).querySelector(".info-button").setAttribute("aria-label", "About " + channelLower + " data coverage");
      }
      if (!updating) {
        renderStatistics(cooling ? cooler : heater, end - start, cooling);
        hideElement("coolingNotRecorded", !cooling || cooler.observed);
      }
      hideElement("coolOn", !cooler.observed);
      hideElement("coolUnrecorded", !cooler.unrecorded);
      hideElement("heatOn", separateStages && !unassigned);
      set("heatOnLabel", separateStages && unassigned ? "Heat ON, stage unknown" : "Heat ON");
      element("heatOn").style.setProperty("--swatch", !separateStages && timelineStages.size
        ? stageColors[timelineStages.values().next().value] : unassignedHeatColor);
      for (const stage of activeStages) {
        hideElement("legend-" + stage, !separateStages || !timelineStages.has(stage));
      }

      canvas.hidden = !range;
      hideElement("empty", Boolean(unloaded || (range && rangePending) || plotPoints.length || consecutive(preceding, following, gapMs)));
      set("empty", storageError || (range ? "No observations in this range" : hasHistory ? "No saved readings" : "Loading saved readings…"));
      const displayScale = scale(row?.temperature_scale)
        ?? scale(statPoints.find(point => scale(point.row.temperature_scale))?.row.temperature_scale);
      const axes = range
        ? drawDashboardChart(browser, canvas, { points: plotPoints, preceding, following, start, end, loaded }, heater, cooler, displayScale, gapMs)
        : null;
      hover = axes ? { ...axes, points: statPoints } : null;
    }

    function queueRender() {
      if (frame === null && (isMinimized() || activeTab === "monitor")) frame = browser.requestAnimationFrame(render);
    }

    for (const target of [titlebar, ...handles]) {
      listen(target, "pointerdown", event => beginGesture(event, target.dataset.resize ?? ""));
      listen(target, "pointermove", moveGesture);
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) listen(target, type, endGesture);
    }
    listen(element("close"), "click", hide);
    listen(element("statisticsChannel"), "change", () => { closeInfo(); queueRender(); });
    listen(interval, "change", () => operations.setInterval(Number(interval.value)));
    listen(startButton, "click", () => operations.start(Number(interval.value)));
    listen(changeButton, "click", () => operations.changeThermostat(Number(interval.value)));
    for (const button of [stopButton, element("cancelDiscovery"), element("cancelAutomaticDiscovery")]) {
      listen(button, "click", event => { if (event.detail < 2) operations.stop(); });
    }
    listen(thermostatChoice, "change", () => { useThermostat.disabled = thermostatChoice.value === ""; });
    listen(useThermostat, "click", () => {
      if (thermostatChoice.value !== "") operations.selectThermostat(Number(thermostatChoice.value));
    });
    listen(minimize, "click", () => {
      rememberPanelScroll();
      layout.minimized = !layout.minimized;
      applyWindowState();
      saveLayout();
    });
    listen(maximize, "click", toggleMaximized);
    listen(titlebar, "dblclick", event => {
      if (!event.target.closest("button")) toggleMaximized();
    });
    range.value = layout.range;
    listen(range, "change", () => {
      if (!displayRanges.has(range.value)) return;
      layout.range = range.value;
      saveLayout();
      resetZoom(true);
    });
    listen(element("zoomBack"), "click", () => {
      clearChartGesture();
      clearWheel();
      if (zoomHistory.length) changeSelection(zoomHistory.pop(), false);
    });
    listen(element("resetZoom"), "click", () => resetZoom());
    listen(canvas, "dblclick", () => resetZoom());
    listen(canvas, "pointerdown", beginChartGesture);
    listen(canvas, "pointermove", event => {
      if (chartGesture) moveChartGesture(event);
      else moveHover(event);
    });
    listen(canvas, "pointerup", endChartGesture);
    for (const type of ["pointercancel", "lostpointercapture"]) {
      listen(canvas, type, event => {
        if (chartGesture?.id !== event.pointerId) return;
        clearChartGesture();
        queueRender();
      });
    }
    canvas.addEventListener("wheel", zoomWithWheel, { passive: false, signal: events.signal });
    listen(canvas, "pointerleave", hideHover);
    listen(shadow, "keydown", event => {
      if (event.key !== "Escape") return;
      if (!chartGesture && !wheel) hide();
      else {
        clearChartGesture();
        clearWheel();
        queueRender();
        event.stopPropagation();
      }
    });
    const refitLayout = () => fitLayout();
    listen(browser, "resize", refitLayout);
    if (browser.visualViewport) {
      listen(browser.visualViewport, "resize", refitLayout);
      listen(browser.visualViewport, "scroll", refitLayout);
    }
    const management = bindDataManagement(browser, shadow, operations, () => status, listen, events.signal);
    for (const name of tabNames) listen(element("tab-" + name), "click", () => selectTab(name));
    listen(element("dashboard-tabs"), "keydown", event => {
      let name;
      if (event.key === "Home") name = tabNames[0];
      if (event.key === "End") name = tabNames.at(-1);
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") name = tabNames.find(tab => tab !== activeTab);
      if (!name) return;
      event.preventDefault();
      selectTab(name);
      element("tab-" + name).focus();
    });
    browser.document.body.append(host);
    applyWindowState();
    const resize = new browser.ResizeObserver(() => {
      if (isMinimized()) fitLayout();
      queueRender();
    });
    resize.observe(canvas);
    resize.observe(host);
    const clock = browser.setInterval(refreshSavedAge, 1000);
    return {
      hours,
      selection() { return selection; },
      beginLoad() {
        rangePending = true;
        queueRender();
      },
      update(snapshot, nextStatus, error) {
        const passiveChanged = (status.phase === "discovering") !== (nextStatus.phase === "discovering");
        const phaseChanged = status.phase !== nextStatus.phase;
        if (passiveChanged) rememberPanelScroll();
        status = nextStatus;
        if (snapshot !== undefined) {
          ({ points, total: count, firstTime, lastTime, lastId, latestRow, selection, loaded } = snapshot);
          rangePending = false;
          if (firstTime === lastTime) {
            selection = null;
            zoomHistory.length = 0;
            clearChartGesture();
            clearWheel();
          }
          hasHistory = !error;
          storageError = error;
          refreshSavedAge();
          queueRender();
        }
        if ((passiveChanged && layout.maximized) || (phaseChanged && layout.minimized)) applyWindowState();
        else renderStatus();
      },
      append(entry) {
        if (!hasHistory) return false;
        if (entry.id <= lastId) return true;
        if (count && (entry.id !== lastId + 1 || entry.time < lastTime)) return false;
        if (!selection || entry.time <= selection.end) points.push(dashboardPoint(entry));
        if (!selection) {
          loaded ??= { start: entry.time, end: entry.time };
          loaded.end = entry.time;
        }
        lastTime = entry.time;
        latestRow = entry.row;
        refreshSavedAge();
        lastId = entry.id;
        count++;
        firstTime ??= entry.time;
        trimLivePoints();
        queueRender();
        return true;
      },
      setGap(value) {
        gapMs = value;
        queueRender();
      },
      destroy() {
        closeInfo();
        events.abort();
        clearChartGesture();
        clearWheel();
        if (gesture?.target.hasPointerCapture(gesture.id)) gesture.target.releasePointerCapture(gesture.id);
        browser.clearInterval(clock);
        if (frame !== null) browser.cancelAnimationFrame(frame);
        resize.disconnect();
        host.remove();
      },
    };
  }

  function createLogger(browser, storage = createMeasurementStorage(browser)) {
    let current = null;
    let phase = "idle";
    let lastError = null;
    let lastSuccess = null;
    let lastHeaterRaw = null;
    let storageFailure = false;
    let failure = null;
    let historyError = null;
    let feedback = null;
    let otherTabBusy = null;
    let savedEndpointId = null;
    let rateLimitUntil = 0;
    let dashboardIntervalMs = defaultIntervalMs;
    let dashboard = null;
    let launcher = null;
    let dashboardLoad = null;
    let dashboardRevision = 0;
    let tabWatch = null;

    function report(message, level = "info") {
      browser.console?.[level]?.("[roomLogger] " + message);
    }

    function observeEndpoint(run) {
      phase = "discovering";
      return new Promise(resolve => {
        let complete = false;
        const restore = observeThermostats(browser, finish);
        const timer = browser.setTimeout(() => {
          failure = "start";
          lastError = "Thermostat detection timed out after five minutes. Select Start logging to try again.";
          report(lastError, "warn");
          finish(null);
        }, discoveryTimeoutMs);

        function finish(endpointId) {
          if (complete) return;
          complete = true;
          browser.clearTimeout(timer);
          restore();
          resolve(endpointId);
        }

        run.cancelDiscovery = () => finish(null);
        refreshPresentation();
        report("Open the thermostat control screen in this tab within five minutes. Logging starts automatically.");
      });
    }

    async function findThermostats(run) {
      const controller = new AbortController();
      let timeout;
      const interrupted = new Promise(resolve => {
        run.cancelDiscovery = () => {
          resolve({ kind: "canceled" });
          controller.abort();
        };
        timeout = browser.setTimeout(() => {
          resolve({ kind: "timeout" });
          controller.abort();
        }, requestTimeoutMs);
      });
      try {
        return await Promise.race([interrupted,
          listThermostats(browser, controller.signal).catch(() => ({ kind: "network" }))]);
      } finally {
        browser.clearTimeout(timeout);
      }
    }

    function selectEndpoint(run, candidates) {
      phase = "selecting";
      const names = candidates.map(candidate => candidate.name);
      run.thermostatNames = names.map((name, index) => {
        if (!name) return "Thermostat " + (index + 1);
        return names.indexOf(name) === names.lastIndexOf(name) ? name : name + " (" + (index + 1) + ")";
      });
      const selection = new Promise(resolve => {
        run.cancelDiscovery = () => resolve(null);
        run.selectThermostat = index => {
          if (!run.stopped && candidates[index]?.id) resolve(candidates[index].id);
        };
      });
      refreshPresentation();
      return selection;
    }

    function rateLimitPreventsStart() {
      const seconds = Math.ceil((rateLimitUntil - browser.performance.now()) / 1_000);
      if (seconds <= 0) return false;
      failure = "rate";
      lastError = "Alexa rate limited. Wait " + seconds + " s before starting again.";
      refreshPresentation();
      return true;
    }

    async function discoverEndpoint(run) {
      phase = "finding";
      refreshPresentation();
      const result = await findThermostats(run);
      if (run.stopped) return null;
      if (result.kind === "fallback") return observeEndpoint(run);
      if (result.kind === "candidates") {
        return result.candidates.length === 1 ? result.candidates[0].id : selectEndpoint(run, result.candidates);
      }
      if (result.kind === "rate" || result.rateLimited) {
        const delay = Math.max(defaultIntervalMs * 2, retryAfterMs(result.retryAfter));
        rateLimitUntil = Math.max(rateLimitUntil, browser.performance.now() + delay);
      }
      if (result.kind === "rate") {
        rateLimitPreventsStart();
      } else {
        failure = result.kind === "auth" ? "auth" : "start";
        const messages = {
          auth: "Alexa authorization failed during thermostat discovery. Check that you are signed in.",
          timeout: "Thermostat discovery request timed out. Select Start logging to try again.",
          network: "Thermostat discovery could not reach Alexa. Check your connection and try again.",
          failed: "Alexa could not complete thermostat discovery. Reload Alexa Web and try again.",
        };
        lastError = messages[result.kind];
      }
      report(lastError, "warn");
      return null;
    }

    function idleStorage(operation) {
      if (current || !browser.navigator.locks) {
        return Promise.reject(new Error("Stop the logger in every tab before changing measurement storage"));
      }
      let acquired = false;
      return browser.navigator.locks.request(measurementLockName, { ifAvailable: true }, lock => {
        if (!lock) throw new Error("Measurement storage is in use. Stop the logger in every tab and retry.");
        acquired = true;
        broadcast({ type: "logger-lock" });
        return operation();
      }).finally(() => {
        if (acquired) broadcast({ type: "logger-lock" });
      });
    }

    async function data(options) {
      return storage.data(requestedRange(options));
    }

    async function count() {
      return storage.count();
    }

    async function recent(limit = 5) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Recent count must be a nonnegative integer");
      return storage.recent(limit);
    }

    function downloadFile(parts, name, type) {
      const url = browser.URL.createObjectURL(new Blob(parts, { type }));
      const link = browser.document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      browser.setTimeout(() => browser.URL.revokeObjectURL(url), 30_000);
    }

    async function download(options) {
      const range = requestedRange(options);
      downloadFile(await storage.exportParts(range, false), "thermostat_environment_log.csv", "text/csv;charset=utf-8");
    }

    async function backup() {
      downloadFile(await storage.exportParts({}, true), "thermostat_measurements.json", "application/json");
    }

    async function storageInfo() {
      const estimate = async () => {
        try { return await browser.navigator.storage?.estimate?.(); } catch { return undefined; }
      };
      const [capacity, origin] = await Promise.allSettled([
        storage.capacity(), estimate(),
      ]);
      return {
        storage: capacity.status === "fulfilled" ? "Ready" : capacity.reason.message,
        capacity: capacity.value,
        originUsage: origin.value?.usage, originQuota: origin.value?.quota,
      };
    }

    function refreshAfterChange() {
      if (dashboard) loadDashboard();
      broadcast({ type: "reload" });
    }

    function restoreMeasurements(input) {
      return idleStorage(async () => {
        const entries = parseBackup(typeof input === "string" ? input : await input.text());
        const total = await storage.count();
        if (!browser.confirm("Replace " + total + " saved measurements with " + entries.length
            + " measurements from this backup? Export your current history first.")) return false;
        await storage.replace(entries);
        refreshAfterChange();
        return entries.length;
      });
    }

    async function restore(input) {
      return (await restoreMeasurements(input)) !== false;
    }

    function deleteMeasurements(before) {
      return idleStorage(async () => {
        const { total, removed } = await storage.deletionPreview(before);
        if (!removed) return 0;
        const period = before === undefined ? "all measurement dates" : "dates before " + formatDashboardDate(before);
        if (!browser.confirm("Delete " + removed + " measurements for " + period + "? "
            + (total - removed) + " measurements will remain. Export a backup first.")) return false;
        await storage.remove(before);
        refreshAfterChange();
        return removed;
      });
    }

    function deleteBefore(value) {
      const { upper } = requestedRange({ to: value });
      if (upper === undefined) throw new Error("Specify a deletion cutoff");
      return deleteMeasurements(upper);
    }

    function resetStorage() {
      return idleStorage(async () => {
        if (!browser.confirm("Reset the logger's IndexedDB and delete all readable measurements in it? "
            + "Back up any readable measurements first. Dashboard settings will be kept.")) return false;
        await storage.reset();
        lastError = lastSuccess = lastHeaterRaw = null;
        feedback = historyError = failure = null;
        storageFailure = false;
        refreshAfterChange();
        refreshPresentation();
        return true;
      });
    }

    function refreshPresentation(snapshot, error) {
      if (snapshot !== undefined) historyError = error ?? null;
      if (!dashboard && !launcher) return;
      try {
        const backingOff = current && !current.stopped && current.retryAt > browser.performance.now();
        const viewStatus = { ...status(), backingOff, feedback, otherTabBusy, failure,
          selectedInterval: dashboardIntervalMs,
          canChangeThermostat: Boolean(savedEndpointId) || failure === "thermostat" || failure === "unsupported",
          thermostatNames: phase === "selecting" ? current?.thermostatNames : undefined,
          storageFailure: storageFailure || Boolean(historyError) };
        dashboard?.update(snapshot, viewStatus, error);
        launcher?.update(viewStatus);
      } catch {
        report("Logger controls could not update", "warn");
      }
    }

    async function loadDashboard() {
      const view = dashboard;
      if (!view) return;
      dashboardRevision++;
      dashboardLoad?.controller.abort();
      const request = { appends: [], controller: new AbortController() };
      dashboardLoad = request;
      view.beginLoad();
      try {
        request.controller.signal.throwIfAborted();
        const snapshot = await storage.window(view.hours(), request.controller.signal, view.selection());
        if (dashboardLoad !== request) return;
        refreshPresentation(snapshot);
        dashboardLoad = null;
        for (const entry of request.appends.sort((a, b) => a.id - b.id)) addToDashboard(entry);
      } catch (error) {
        if (dashboardLoad !== request) return;
        dashboardLoad = null;
        refreshPresentation({ points: [], total: 0, firstTime: null, lastTime: null, lastId: 0, latestRow: null, selection: null, loaded: null },
          "Cannot read measurements: " + error.message);
      }
    }

    function addToDashboard(entry) {
      if (!dashboard) return;
      if (dashboardLoad) dashboardLoad.appends.push(entry);
      else if (!dashboard.append(entry)) loadDashboard();
    }

    function broadcast(message) {
      try {
        if (!browser.BroadcastChannel) return;
        const channel = new browser.BroadcastChannel(channelName);
        channel.postMessage(message);
        channel.close();
      } catch {
        report("Cannot notify other dashboard tabs", "warn");
      }
    }

    function watchTabs() {
      const events = new AbortController();
      const options = { signal: events.signal };
      let channel;
      let timer;
      let revision = 0;
      async function check() {
        const requested = ++revision;
        browser.clearTimeout(timer);
        if (phase !== "idle") return;
        let held = false;
        try {
          const locks = await browser.navigator.locks?.query?.();
          held = locks?.held.some(lock => lock.name === measurementLockName) ?? false;
        } catch {
          // The actual start still requires the exclusive Web Lock.
        }
        if (events.signal.aborted || requested !== revision || phase !== "idle") return;
        otherTabBusy = held;
        if (!held && lastError === tabInUseError) lastError = null;
        refreshPresentation();
        // A crashed or closed tab may never send a release notification.
        if (held) timer = browser.setTimeout(check, 5_000);
      }
      try {
        if (browser.BroadcastChannel) channel = new browser.BroadcastChannel(channelName);
      } catch {
        report("Cannot subscribe to other dashboard tabs", "warn");
      }
      if (channel) {
        channel.onmessage = async ({ data: message }) => {
          if (message?.type === "logger-lock") {
            check();
          } else if (message?.type === "append" && Number.isSafeInteger(message.id)) {
            if (!otherTabBusy) check();
            if (!dashboard) return;
            const load = dashboardRevision;
            const currentView = () => !events.signal.aborted && load === dashboardRevision;
            try {
              const entry = await storage.get(message.id);
              if (entry && currentView()) addToDashboard(entry);
            } catch {
              if (currentView()) loadDashboard();
            }
          } else if (message?.type === "reload") {
            loadDashboard();
          }
        };
      }
      browser.addEventListener("focus", check, options);
      browser.document.addEventListener("visibilitychange", () => {
        if (!browser.document.hidden) check();
      }, options);
      check();
      return {
        check,
        close() {
          events.abort();
          browser.clearTimeout(timer);
          channel?.close();
        },
      };
    }

    function startFromDashboard(intervalMs, changeThermostat = false) {
      if (otherTabBusy !== false || current || rateLimitPreventsStart()) return;
      if (changeThermostat) savedEndpointId = null;
      const usePassiveDiscovery = changeThermostat && failure === "unsupported";
      start({ intervalMs }, usePassiveDiscovery).catch(error => {
        failure = "start";
        lastError = error.message;
        refreshPresentation();
      });
    }

    function show({ gapMinutes } = {}) {
      const gapMs = gapMinutes === undefined ? dashboardGapMs : gapMinutes * 60_000;
      if (gapMinutes !== undefined && (!Number.isFinite(gapMinutes) || !Number.isFinite(gapMs) || gapMs <= 0)) {
        throw new Error("gapMinutes must be a positive finite number");
      }
      if (dashboard) {
        if (gapMinutes !== undefined) dashboard.setGap(gapMs);
        return false;
      }
      tabWatch?.close();
      launcher?.destroy();
      launcher = null;
      dashboard = createDashboard(browser, hide, gapMs, loadDashboard, {
        setInterval: value => { dashboardIntervalMs = value; },
        start: startFromDashboard, changeThermostat: intervalMs => startFromDashboard(intervalMs, true), stop,
        selectThermostat: index => current?.selectThermostat?.(index),
        storageInfo, download, backup, restore: restoreMeasurements, deleteBefore,
        clear: () => deleteMeasurements(), resetStorage,
      });
      tabWatch = watchTabs();
      refreshPresentation();
      loadDashboard();
      return true;
    }

    function hide() {
      if (!dashboard) return false;
      tabWatch?.close();
      tabWatch = null;
      dashboardLoad?.controller.abort();
      dashboardLoad = null;
      dashboard.destroy();
      dashboard = null;
      if (browser.location.origin === alexaOrigin) {
        launcher = createLauncher(browser, show);
        tabWatch = watchTabs();
        refreshPresentation();
      }
      return true;
    }

    function confirmBeforeUnload(event) {
      event.preventDefault();
      event.returnValue = true;
    }

    function stopRun(run) {
      phase = "stopping";
      run.stopped = true;
      browser.removeEventListener("beforeunload", confirmBeforeUnload);
      refreshPresentation();
      if (run.cancelDiscovery) {
        run.cancelDiscovery();
        return;
      }
      browser.clearTimeout(run.timer);
      run.controller?.abort();
      run.release?.();
    }

    function stopOnError(run, message) {
      lastError = message;
      stopRun(run);
      report(message + ". Logging stopped", "warn");
    }

    function thermostatUnavailable(run) {
      if (savedEndpointId === run.endpointId) savedEndpointId = null;
      failure = "thermostat";
      stopOnError(run, "Alexa could not find the thermostat. Use Change thermostat to select it again.");
    }

    function backoff(run, reason, retryAfter, { rateLimited = false } = {}) {
      run.backoffMs = Math.min(maxBackoffMs, (run.backoffMs || defaultIntervalMs) * 2);
      const delay = Math.max(run.intervalMs, run.backoffMs, retryAfterMs(retryAfter));
      run.retryAt = browser.performance.now() + delay;
      if (rateLimited) rateLimitUntil = Math.max(rateLimitUntil, run.retryAt);
      return new Error(reason + ". Backoff: retrying in " + Math.ceil(delay / 1_000) + " s");
    }

    async function poll(run) {
      const controller = new AbortController();
      run.controller = controller;
      let expired = false;
      let retryAfter;
      const timeout = browser.setTimeout(() => {
        expired = true;
        controller.abort();
      }, requestTimeoutMs);
      try {
        const response = await requestGraphql(browser, run.body, controller.signal).catch(() => {
          if (run.stopped) return;
          throw backoff(run, expired ? "Request timed out" : "Network request failed");
        });
        if (run.stopped) return;
        if (expired) throw backoff(run, "Request timed out");
        retryAfter = response.headers?.get("Retry-After");
        if (response.status === 401 || response.status === 403) {
          failure = "auth";
          stopOnError(run, "Alexa authorization failed (HTTP " + response.status + "). Check that you are signed in");
          return;
        }
        if (response.status === 404) {
          thermostatUnavailable(run);
          return;
        }
        // An HTTP 429 sets a deadline even if reading the body is interrupted.
        let rateError = response.status === 429
          ? backoff(run, "Alexa HTTP 429 (rate limit)", retryAfter, { rateLimited: true }) : null;
        const timestamp = new Date().toISOString();
        let payload;
        let bodyError;
        try {
          payload = await response.json();
        } catch (error) {
          bodyError = error;
        }
        if (run.stopped) return;
        if (expired) throw rateError ?? backoff(run, "Request timed out", retryAfter);
        // Error responses may contain a single result even though the request was batched.
        const { kind, rateLimited } = graphqlErrorKind((graphqlResult(payload) ?? payload)?.errors);
        if (rateLimited && !rateError) {
          rateError = backoff(run, "Alexa GraphQL rate limit", retryAfter, { rateLimited: true });
        }
        if (kind === "auth") {
          failure = "auth";
          stopOnError(run, "Alexa authorization failed (GraphQL). Check that you are signed in");
          return;
        }
        if (kind === "invalid" || (!rateError && [400, 422].includes(response.status))) {
          failure = "query";
          const status = response.ok ? "" : " (HTTP " + response.status + ")";
          stopOnError(run, "Alexa rejected the measurement query" + status + ". Check for a logger update");
          return;
        }
        if (rateError) throw rateError;
        if (!response.ok) {
          const reason = "Alexa HTTP " + response.status;
          if ((response.status >= 500 && response.status < 600) || kind === "temporary") {
            throw backoff(run, reason, retryAfter);
          }
          throw new Error("Alexa HTTP error " + response.status);
        }
        if (bodyError instanceof TypeError) throw backoff(run, "Network request failed while reading response");
        if (bodyError) throw new Error("Alexa returned invalid JSON");
        const firstSample = run.samples === 0;
        const row = parseResponse(payload, timestamp, { requireMeasurementProperties: firstSample });
        let entry;
        try {
          entry = await storage.append(row, run.recording);
        } catch {
          storageFailure = true;
          stopOnError(run, "Cannot save measurements to IndexedDB. Check storage permissions and space");
          return;
        }
        lastSuccess = timestamp;
        lastHeaterRaw = row.heater_raw;
        if (row.temperature !== null || row.humidity !== null || row.heater !== null || row.cooler != null) savedEndpointId = run.endpointId;
        feedback = null;
        run.backoffMs = 0;
        run.retryAt = 0;
        lastError = null;
        storageFailure = false;
        run.samples++;
        if (firstSample && !run.stopped) {
          phase = "running";
          report("Logging started (interval " + run.intervalMs / 1000 + " s).");
        }
        refreshPresentation();
        addToDashboard(entry);
        broadcast({ type: "append", id: entry.id });
        if (run.verbose) report(measurementLine(row, run.samples));
      } catch (error) {
        if (!run.stopped) {
          if (error instanceof UnsupportedThermostatError) {
            if (savedEndpointId === run.endpointId) savedEndpointId = null;
            failure = "unsupported";
            stopOnError(run, error.message);
            return;
          }
          if (error instanceof ThermostatNotFoundError) {
            thermostatUnavailable(run);
            return;
          }
          if (error instanceof GraphqlResponseError) {
            error = backoff(run, error.message, retryAfter);
          }
          lastError = error.message;
          refreshPresentation();
          report(lastError, "warn");
        }
      } finally {
        browser.clearTimeout(timeout);
        run.controller = null;
      }
    }

    function schedule(run) {
      if (run.stopped) return;
      const started = browser.performance.now();
      const retryAt = Math.max(run.retryAt, rateLimitUntil);
      if (retryAt > started) {
        // Long Retry-After values may exceed the browser's timer range.
        run.timer = browser.setTimeout(() => schedule(run), Math.min(maxTimerMs, retryAt - started));
        return;
      }
      refreshPresentation();
      run.pending = poll(run).then(() => {
        if (!run.stopped) {
          const nextPoll = Math.max(started + run.intervalMs, run.retryAt);
          const remaining = nextPoll - browser.performance.now();
          run.timer = browser.setTimeout(() => schedule(run), Math.min(maxTimerMs, Math.max(0, remaining)));
        }
      });
    }

    async function start(options = {}, usePassiveDiscovery = false) {
      if (current) return false;
      if (browser.location.origin !== alexaOrigin) {
        throw new Error("Run this logger on " + alexaOrigin);
      }
      if (!browser.navigator.locks) throw new Error("This browser does not support Web Locks");
      const intervalMs = options.intervalMs ?? defaultIntervalMs;
      if (!validInterval(intervalMs) || intervalMs < minPollingIntervalMs) {
        throw new Error("intervalMs must be an integer between " + minPollingIntervalMs + " and " + maxTimerMs);
      }
      const suppliedId = typeof options.endpointId === "string" ? options.endpointId.trim() : "";
      if (options.endpointId !== undefined && (!suppliedId || suppliedId === "YOUR_DEVICE_ENDPOINT_ID")) {
        throw new Error("Provide your thermostat endpointId");
      }
      if (rateLimitPreventsStart()) return false;
      const recording = { session: crypto.randomUUID(), intervalMs };
      const run = { recording, intervalMs, stopped: false, backoffMs: 0, retryAt: 0, samples: 0, verbose: options.verbose !== false };
      current = run;
      lastError = null;
      feedback = failure = null;
      storageFailure = false;
      let endpointId = suppliedId || savedEndpointId;
      if (!endpointId) {
        try {
          endpointId = await (usePassiveDiscovery ? observeEndpoint(run) : discoverEndpoint(run));
        } catch {
          failure = "start";
          lastError = "Cannot detect the thermostat on this page. Reload Alexa Web and try again.";
          report(lastError, "warn");
        }
        run.cancelDiscovery = null;
        run.selectThermostat = null;
        run.thermostatNames = null;
        if (!endpointId || run.stopped) {
          current = null;
          phase = "idle";
          refreshPresentation();
          tabWatch?.check();
          return false;
        }
        feedback = "Thermostat detected.";
        report("Thermostat detected.");
      }
      phase = "starting";
      refreshPresentation();
      run.endpointId = endpointId;
      run.body = JSON.stringify([{ operationName, query, variables: { endpointId } }]);
      let started;
      const ready = new Promise(resolve => { started = resolve; });
      browser.navigator.locks.request(measurementLockName, { ifAvailable: true }, async lock => {
        if (!lock || run.stopped) {
          if (!lock) {
            lastError = tabInUseError;
            otherTabBusy = true;
            report(lastError, "warn");
          }
          return;
        }
        try {
          await storage.count();
        } catch (error) {
          storageFailure = true;
          throw error;
        }
        if (run.stopped) return;
        browser.addEventListener("beforeunload", confirmBeforeUnload);
        await new Promise(resolve => {
          run.release = resolve;
          dashboardIntervalMs = intervalMs;
          broadcast({ type: "logger-lock" });
          schedule(run);
          started(true);
        });
        await run.pending;
      }).catch(error => {
        failure = "start";
        lastError = error.message;
        report(lastError, "warn");
      }).finally(() => {
        browser.removeEventListener("beforeunload", confirmBeforeUnload);
        current = null;
        phase = "idle";
        refreshPresentation();
        tabWatch?.check();
        if (run.release) broadcast({ type: "logger-lock" });
        started(false);
      });
      return ready;
    }

    function stop() {
      if (!current || current.stopped) return false;
      const discovering = Boolean(current.cancelDiscovery);
      feedback = discovering ? "Thermostat detection canceled." : null;
      stopRun(current);
      report(discovering ? "Thermostat discovery stopped."
        : "Logging stopped. Session samples: " + current.samples + ".");
      return true;
    }

    function status() {
      return { phase, intervalMs: current?.intervalMs ?? null, lastSuccess, lastError, lastHeaterRaw };
    }

    return { version, start, stop, status, data, count, recent, download, show, hide,
      storageInfo, backup, restore, deleteBefore, clear: () => deleteMeasurements(), resetStorage };
  }

  if (typeof window !== "undefined") {
    const existing = window.roomLogger;
    if (existing == null) {
      window.roomLogger = createLogger(window);
      if (window.location?.origin === alexaOrigin) {
        if (window.document?.body) window.roomLogger.show();
        else window.document?.addEventListener("DOMContentLoaded", () => window.roomLogger.show(), { once: true });
        window.console?.info?.("[roomLogger] v" + version + " loaded. Select Start logging in the dashboard.");
      } else {
        window.console?.warn?.("[roomLogger] Open " + alexaOrigin + " and paste the logger there.");
      }
    } else if (existing.version === version) {
      window.console?.info?.("[roomLogger] v" + version + " is already loaded.");
    } else {
      const loaded = typeof existing.version === "string" ? "v" + existing.version : "unversioned";
      window.console?.warn?.("[roomLogger] Current: " + loaded + ". Update available in pasted code: v" + version
        + ". Run roomLogger.stop(), wait for idle, reload Alexa Web, then paste the new code again."
        + " Saved measurements are kept on reload.");
    }
  } else if (typeof module !== "undefined") {
    module.exports = { createLogger, createMeasurementStorage, parseResponse, toCsv };
  }
})();
