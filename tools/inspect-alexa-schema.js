// Paste into the Alexa Web Console. To inspect a named return type, set
// typeName below and run it again. This script reads schema metadata only.
(async () => {
  "use strict";
  const typeName = ""; // Optional GraphQL type name from the first run.
  const endpoint = "https://alexa.amazon.com/nexus/v1/graphql";
  if (location.origin !== new URL(endpoint).origin) {
    throw new Error("Run this script on https://alexa.amazon.com");
  }

  const operationName = "InspectAlexaReadSchema";
  const query = `query InspectAlexaReadSchema($typeName: String!, $inspectType: Boolean!) {
    __schema { queryType { ...TypeFields } }
    selected: __type(name: $typeName) @include(if: $inspectType) { ...TypeFields }
  }
  fragment TypeFields on __Type {
    name
    fields {
      name
      args { name type { ...TypeRef } }
      type { ...TypeRef }
    }
  }
  fragment TypeRef on __Type {
    kind name ofType { kind name ofType { kind name ofType { kind name } } }
  }`;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      credentials: "include",
      mode: "cors",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "*/*",
        "accept-language": "en-US",
        "content-type": "application/json",
        "x-amzn-caller-package": "AlexaDCWebsiteAssets",
      },
      body: JSON.stringify([{
        operationName, query, variables: { typeName, inspectType: Boolean(typeName) },
      }]),
    });
    if (!response.ok) {
      console.warn("Schema inspection failed (HTTP " + response.status + ").");
      return;
    }
    const batch = await response.json();
    const result = Array.isArray(batch) ? batch[0] : null;
    if (!result?.data?.__schema?.queryType || result.errors?.length) {
      console.warn("Alexa did not return the requested schema metadata.");
      return;
    }

    function typeLabel(type) {
      if (!type) return "?";
      if (type.kind === "NON_NULL") return typeLabel(type.ofType) + "!";
      if (type.kind === "LIST") return "[" + typeLabel(type.ofType) + "]";
      return type.name ?? "?";
    }
    for (const type of [result.data.__schema.queryType, result.data.selected]) {
      if (!type) continue;
      console.info("Alexa schema type: " + type.name);
      console.table((type.fields ?? []).map(field => ({
        field: field.name,
        arguments: field.args.map(arg => arg.name + ": " + typeLabel(arg.type)).join(", "),
        returns: typeLabel(field.type),
      })));
    }
  } catch {
    console.warn("Schema inspection failed. Check the Alexa session and connection.");
  }
})();
