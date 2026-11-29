(() => {
  "use strict";

  const endpoint = "https://alexa.amazon.com/nexus/v1/graphql";
  const queries = {
    "00": `query ReadEnvironment($endpointId: String!) {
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
      }
    }
  }
}`,
    "01": `query ReadEnvironmentMetadata($endpointId: String!) {
  endpoint(id: $endpointId) {
    features {
      name
      properties {
        __typename
        name
        accuracy
        type
        error { type }
        ... on TemperatureSensor {
          timeOfSample
          timeOfLastChange
          temperature: value { value scale }
        }
        ... on RelativeHumidity {
          timeOfSample
          timeOfLastChange
          relativeHumidityValue { value }
        }
        ... on HvacPrimaryHeaterStage {
          timeOfSample
          timeOfLastChange
          primaryHeaterStageValue { value }
        }
      }
    }
  }
}`,
    "02": `query ReadEnvironmentSetpoints($endpointId: String!) {
  endpoint(id: $endpointId) {
    features {
      name
      properties {
        __typename
        name
        accuracy
        type
        error { type }
        ... on TemperatureSensor {
          timeOfSample
          timeOfLastChange
          temperature: value { value scale }
        }
        ... on RelativeHumidity {
          timeOfSample
          timeOfLastChange
          relativeHumidityValue { value }
        }
        ... on Setpoint {
          timeOfSample
          timeOfLastChange
          deviceNativeScaleValue
          setpoint: value { value scale }
        }
        ... on ThermostatMode {
          timeOfSample
          timeOfLastChange
          thermostatModeValue
        }
        ... on HvacPrimaryHeaterStage {
          timeOfSample
          timeOfLastChange
          primaryHeaterStageValue { value }
        }
      }
    }
  }
}`,
    "03": `query ReadEnvironmentHvac($endpointId: String!) {
  endpoint(id: $endpointId) {
    features {
      name
      properties {
        __typename
        name
        accuracy
        type
        error { type }
        ... on TemperatureSensor {
          timeOfSample
          timeOfLastChange
          temperature: value { value scale }
        }
        ... on RelativeHumidity {
          timeOfSample
          timeOfLastChange
          relativeHumidityValue { value }
        }
        ... on Setpoint {
          timeOfSample
          timeOfLastChange
          deviceNativeScaleValue
          setpoint: value { value scale }
        }
        ... on ThermostatMode {
          timeOfSample
          timeOfLastChange
          thermostatModeValue
        }
        ... on HvacAuxiliaryHeaterStage {
          timeOfSample
          timeOfLastChange
          auxiliaryHeaterStageValue { value }
        }
        ... on HvacCoolerStage {
          timeOfSample
          timeOfLastChange
          coolerStageValue { value }
        }
        ... on HvacFanStage {
          timeOfSample
          timeOfLastChange
          fanStageValue { value }
        }
        ... on HvacPrimaryHeaterStage {
          timeOfSample
          timeOfLastChange
          primaryHeaterStageValue { value }
        }
      }
    }
  }
}`,
    "04": `query ReadEnvironmentConfiguration($endpointId: String!) {
  endpoint(id: $endpointId) {
    features {
      name
      configuration {
        __typename
        ... on HvacConfiguration {
          numberOfPrimaryHeaterStage
          numberOfFanStage
          numberOfCoolerStage
        }
        ... on ThermostatConfiguration {
          supportedModes
        }
      }
      properties {
        __typename
        name
        accuracy
        type
        error { type }
        ... on TemperatureSensor {
          timeOfSample
          timeOfLastChange
          temperature: value { value scale }
        }
        ... on RelativeHumidity {
          timeOfSample
          timeOfLastChange
          relativeHumidityValue { value }
        }
        ... on Setpoint {
          timeOfSample
          timeOfLastChange
          deviceNativeScaleValue
          setpoint: value { value scale }
        }
        ... on ThermostatMode {
          timeOfSample
          timeOfLastChange
          thermostatModeValue
        }
        ... on HvacAuxiliaryHeaterStage {
          timeOfSample
          timeOfLastChange
          auxiliaryHeaterStageValue { value }
        }
        ... on HvacCoolerStage {
          timeOfSample
          timeOfLastChange
          coolerStageValue { value }
        }
        ... on HvacFanStage {
          timeOfSample
          timeOfLastChange
          fanStageValue { value }
        }
        ... on AdaptiveRecoveryStatus {
          timeOfSample
          timeOfLastChange
          adaptiveRecoveryStatusValue { value }
        }
        ... on HvacPrimaryHeaterStage {
          timeOfSample
          timeOfLastChange
          primaryHeaterStageValue { value }
        }
      }
    }
  }
}`,
    "10": `query ListThermostatCandidates {
  listEndpoints(listEndpointsInput: {
    displayCategory: "THERMOSTAT"
    includeHouseholdDevices: false
    paginationParams: {
      disablePagination: false
      pageSize: 25
    }
  }) {
    endpoints { __typename }
    paginationInfo { nextToken }
    completeResult
  }
}`,
  };

  const scales = ["FAHRENHEIT", "CELSIUS", "KELVIN"];
  const stages = ["OFF", "STAGE_1", "STAGE_2", "STAGE_3", "UNKNOWN"];
  const modes = ["COOL", "HEAT", "OFF", "AUTO", "ECO", "EM_HEAT"];
  const setpointNames = ["targetSetpoint", "upperSetpoint", "lowerSetpoint"];
  const propertyFields = {
    TemperatureSensor: ["temperature", scales],
    RelativeHumidity: ["relativeHumidityValue"],
    HvacPrimaryHeaterStage: ["primaryHeaterStageValue", stages],
    Setpoint: ["setpoint", scales],
    ThermostatMode: ["thermostatModeValue", modes],
    HvacAuxiliaryHeaterStage: ["auxiliaryHeaterStageValue", ["ON", "OFF", "UNKNOWN"]],
    HvacCoolerStage: ["coolerStageValue", stages],
    HvacFanStage: ["fanStageValue", stages],
    AdaptiveRecoveryStatus: ["adaptiveRecoveryStatusValue", ["PREHEATING", "PRECOOLING", "INACTIVE", "UNKNOWN"]],
  };

  const enumValue = (value, choices) => choices.includes(value) ? value : null;
  const numericValue = value => Number.isFinite(value) ? value : null;
  const stageCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const list = value => Array.isArray(value) ? value : [];
  const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const time = value => typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : null;

  function relatedError(errors, path) {
    return errors.some(error => Array.isArray(error?.path) && error.path.length > 0
      && path.slice(0, error.path.length).every((key, index) => key === error.path[index]));
  }

  function propertyRow(property, feature, typename, path, errors, queryId) {
    const [field, choices] = propertyFields[typename];
    const raw = property[field];
    const rawValue = typename === "ThermostatMode" ? raw : raw?.value;
    const withScale = typename === "TemperatureSensor" || typename === "Setpoint";
    const value = choices && !withScale ? enumValue(rawValue, choices) : numericValue(rawValue);
    const valueStatus = raw === null || rawValue === null ? "null"
      : rawValue === undefined ? "missing" : value === null ? "unrecognized" : "present";
    const row = { property: typename, featureIndex: path[2], propertyIndex: path[4], value, valueStatus };
    if (withScale) row.scale = enumValue(raw?.scale, scales);
    if (typename === "Setpoint") {
      row.setpoint = feature.name === "thermostat" ? enumValue(property.name, setpointNames) : null;
      row.deviceNativeScale = enumValue(property.deviceNativeScaleValue, scales);
    }
    if (queryId !== "00" || typename !== "HvacPrimaryHeaterStage") row.timeOfSample = time(property.timeOfSample);
    if (queryId !== "00") {
      row.timeOfLastChange = time(property.timeOfLastChange);
      row.accuracy = enumValue(property.accuracy, ["HIGH", "LOW", "UNKNOWN"]);
      row.type = enumValue(property.type, ["RETRIEVABLE", "NOT_RETRIEVABLE", "ERROR"]);
      row.propertyError = property.error != null || row.type === "ERROR";
      if (row.propertyError) row.propertyErrorTypePresent = typeof property.error?.type === "string";
    }
    if (relatedError(errors, path)) row.graphqlError = true;
    return row;
  }

  function summarizeData(data, errors, queryId) {
    if (queryId === "10") {
      const page = data.listEndpoints;
      if (!isObject(page)) return { dataStatus: page === null ? "null" : "missing" };
      return {
        dataStatus: "present",
        candidates: Array.isArray(page.endpoints) ? page.endpoints.filter(isObject).length : null,
        hasNextPage: isObject(page.paginationInfo) && Object.hasOwn(page.paginationInfo, "nextToken")
          ? Boolean(page.paginationInfo.nextToken) : null,
        completeResult: typeof page.completeResult === "boolean" ? page.completeResult : null,
      };
    }
    const device = data.endpoint;
    if (!isObject(device)) return { dataStatus: device === null ? "null" : "missing" };
    const rows = [];
    const configurations = [];
    for (const [featureIndex, feature] of list(device.features).entries()) {
      const path = ["endpoint", "features", featureIndex];
      for (const [propertyIndex, property] of list(feature?.properties).entries()) {
        const typename = property?.__typename;
        if (!Object.hasOwn(propertyFields, typename)) continue;
        // The base selection returns other property entries without their inline-fragment fields.
        if (!expectedProperties[queryId].includes(typename)) continue;
        rows.push(propertyRow(property, feature, typename, [...path, "properties", propertyIndex], errors, queryId));
      }
      if (queryId !== "04") continue;
      const configuration = feature?.configuration;
      const kind = configuration?.__typename;
      const row = { configuration: kind, featureIndex };
      if (kind === "HvacConfiguration") {
        row.numberOfPrimaryHeaterStage = stageCount(configuration.numberOfPrimaryHeaterStage);
        row.numberOfFanStage = stageCount(configuration.numberOfFanStage);
        row.numberOfCoolerStage = stageCount(configuration.numberOfCoolerStage);
      } else if (kind === "ThermostatConfiguration") {
        row.supportedModes = Array.isArray(configuration.supportedModes)
          ? configuration.supportedModes.map(mode => enumValue(mode, modes)) : null;
      } else {
        continue;
      }
      if (relatedError(errors, [...path, "configuration"])) row.graphqlError = true;
      configurations.push(row);
    }
    const result = {
      dataStatus: Array.isArray(device.features) ? "present" : device.features === null ? "null" : "missing",
      properties: rows,
      missingProperties: expectedProperties[queryId].filter(name => !rows.some(row => row.property === name)),
    };
    if (queryId === "04") {
      result.configurations = configurations;
      result.missingConfigurations = ["HvacConfiguration", "ThermostatConfiguration"]
        .filter(kind => !configurations.some(row => row.configuration === kind));
    }
    return result;
  }

  const expectedProperties = Object.fromEntries(
    Object.entries(queries).map(([id, query]) => [
      id, Object.keys(propertyFields).filter(typename => query.includes("... on " + typename + " {")),
    ])
  );

  function summarize(batch, queryId) {
    if (!Array.isArray(batch) || batch.length !== 1 || !isObject(batch[0])) {
      return { status: "invalid_response" };
    }
    const { data, errors } = batch[0];
    if (errors != null && !Array.isArray(errors)) return { status: "invalid_response" };
    const graphqlErrors = errors ?? [];
    const result = isObject(data) ? summarizeData(data, graphqlErrors, queryId)
      : { dataStatus: data === null ? "null" : "missing" };
    return graphqlErrors.length ? { status: "graphql_error", errorCount: graphqlErrors.length, ...result }
      : { status: result.dataStatus === "present" ? "ok" : result.dataStatus, ...result };
  }

  // Observe the same Alexa Web operation as the logger, and restore hooks before sending the query.
  function discover(browser) {
    const originalFetch = browser.fetch;
    const xhr = browser.XMLHttpRequest?.prototype;
    const originalOpen = xhr?.open;
    const originalSend = xhr?.send;
    const matching = new WeakSet();
    const matches = (url, method) => String(method).toUpperCase() === "POST"
      && new URL(url, browser.location.href ?? browser.location.origin).href === endpoint;

    return new Promise(resolve => {
      let done = false;
      const timer = browser.setTimeout(() => finish(null), 300_000);

      function finish(id) {
        if (done) return;
        done = true;
        browser.clearTimeout(timer);
        if (browser.fetch === observedFetch) browser.fetch = originalFetch;
        if (xhr?.open === observedOpen) xhr.open = originalOpen;
        if (xhr?.send === observedSend) xhr.send = originalSend;
        resolve(id);
      }

      function inspect(body) {
        if (done || typeof body !== "string") return;
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          return;
        }
        for (const operation of Array.isArray(parsed) ? parsed : [parsed]) {
          const id = operation?.variables?.endpointId;
          if (operation?.operationName === "KoshuThermostatControlMolecule" && typeof id === "string" && id.trim()) {
            finish(id.trim());
            return;
          }
        }
      }

      function observedFetch(input, init) {
        try {
          const request = browser.Request && input instanceof browser.Request ? input : null;
          if (matches(request?.url ?? input, init?.method ?? request?.method)) {
            if (typeof init?.body === "string") inspect(init.body);
            else if (init?.body == null && request) request.clone().text().then(inspect).catch(() => {});
          }
        } catch {
          // Alexa Web retains control of its own request.
        }
        return Reflect.apply(originalFetch, this, arguments);
      }

      function observedOpen(method, url) {
        const result = Reflect.apply(originalOpen, this, arguments);
        matching.delete(this);
        try {
          if (matches(url, method)) matching.add(this);
        } catch {
          // Leave unrelated requests alone.
        }
        return result;
      }

      function observedSend(body) {
        if (matching.has(this)) inspect(body);
        return Reflect.apply(originalSend, this, arguments);
      }

      try {
        browser.fetch = observedFetch;
        if (xhr) {
          xhr.open = observedOpen;
          xhr.send = observedSend;
        }
        browser.console?.info?.("Open the thermostat controls in this tab within five minutes.");
      } catch {
        finish(null);
      }
    });
  }

  function createDiagnostic(browser) {
    let busy = false;

    async function run(queryId, { endpointId } = {}) {
      if (typeof queryId !== "string" || !Object.hasOwn(queries, queryId)) return { status: "invalid_query" };
      if (browser.location.origin !== new URL(endpoint).origin) return { status: "wrong_origin" };
      if (busy) return { status: "busy" };
      if (endpointId !== undefined && (queryId === "10" || typeof endpointId !== "string"
          || !endpointId.trim() || endpointId.trim() === "YOUR_DEVICE_ENDPOINT_ID")) {
        return { status: "invalid_endpoint_option" };
      }

      busy = true;
      try {
        const id = queryId === "10" ? null : endpointId?.trim() ?? await discover(browser);
        if (queryId !== "10" && !id) return { status: "endpoint_not_detected" };
        const query = queries[queryId];
        const [, operationName] = /^query (\w+)/.exec(query);
        const variables = queryId === "10" ? {} : { endpointId: id };
        const controller = new AbortController();
        const timer = browser.setTimeout(() => controller.abort(), 30_000);
        try {
          const response = await browser.fetch(endpoint, {
            method: "POST",
            credentials: "include",
            mode: "cors",
            headers: {
              accept: "*/*",
              "accept-language": "en-US",
              "content-type": "application/json",
              "x-amzn-caller-package": "AlexaDCWebsiteAssets",
            },
            body: JSON.stringify([{ operationName, query, variables }]),
            redirect: "error",
            signal: controller.signal,
          });
          if (controller.signal.aborted) return { status: "timeout" };
          if (!response.ok) return { status: "http_error", httpStatus: response.status };
          try {
            const batch = await response.json();
            return controller.signal.aborted ? { status: "timeout" } : summarize(batch, queryId);
          } catch {
            return { status: controller.signal.aborted ? "timeout" : "invalid_response" };
          }
        } catch {
          return { status: controller.signal.aborted ? "timeout" : "network_error" };
        } finally {
          browser.clearTimeout(timer);
        }
      } finally {
        busy = false;
      }
    }

    return { run };
  }

  if (typeof window !== "undefined") {
    window.thermostatDiagnostic ??= createDiagnostic(window);
  } else if (typeof module !== "undefined") {
    module.exports = { createDiagnostic };
  }
})();
