// Calls tools through the real deepl-node client against a local DeepL API stand-in, so that
// a deepl-node update which changes requests, responses or error handling fails here. The
// other tests replace the client with a fake and cannot notice that.

import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as deepl from "deepl-node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHandlers } from "../src/handlers.mjs";
import { registerTools } from "../src/tools.mjs";

const API_KEY = "test-key";

/** @type {{ method: string, path: string, query: URLSearchParams, headers: http.IncomingHttpHeaders, body: Record<string, unknown> }[]} */
let requests;
/** @type {Record<string, (request: (typeof requests)[number]) => { status?: number, body: unknown }>} */
let routes;
let apiServer;
let serverUrl;
let client;

const languagesV3 = [
  {
    lang: "de",
    name: "German",
    usable_as_source: true,
    usable_as_target: true,
    features: { formality: {} },
  },
  { lang: "en", name: "English", usable_as_source: true, usable_as_target: false, features: {} },
  {
    lang: "en-US",
    name: "English (American)",
    usable_as_source: false,
    usable_as_target: true,
    features: {},
  },
];
const sourceLanguages = languagesV3.filter(({ usable_as_source }) => usable_as_source);
const targetLanguages = languagesV3.filter(({ usable_as_target }) => usable_as_target);

/** Reads a JSON or form body; form keys such as `dictionaries[0].source_lang` become nested values. */
function parseBody(headers, raw) {
  if (!raw) return {};
  if (headers["content-type"]?.startsWith("application/json")) return JSON.parse(raw);
  const params = new URLSearchParams(raw);
  const body = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    const value = values.length > 1 ? values : values[0];
    const nested = key.match(/^(\w+)\[(\d+)\]\.(\w+)$/);
    if (nested) {
      const [, name, index, field] = nested;
      body[name] ??= [];
      body[name][Number(index)] = { ...body[name][Number(index)], [field]: value };
    } else {
      body[key] = value;
    }
  }
  return body;
}

beforeAll(async () => {
  apiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      const request = {
        method: req.method,
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body: parseBody(req.headers, raw),
      };
      requests.push(request);
      const route = routes[`${req.method} ${url.pathname}`];
      const { status = 200, body } = route
        ? route(request)
        : { status: 404, body: { message: "Not found" } };
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  serverUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => apiServer.close(resolve));
});

beforeEach(async () => {
  requests = [];
  // Both language endpoints of the real API, so the stand-in does not depend on which one
  // the installed deepl-node uses.
  routes = {
    "GET /v2/languages": ({ query }) => ({
      body: (query.get("type") === "target" ? targetLanguages : sourceLanguages).map(
        ({ lang, name }) => ({ language: lang.toUpperCase(), name }),
      ),
    }),
    "GET /v3/languages": () => ({ body: languagesV3 }),
  };

  const deeplClient = new deepl.DeepLClient(API_KEY, { serverUrl, maxRetries: 0 });
  const server = new McpServer({ name: "deepl", version: "0.0.0" });
  registerTools(server, createHandlers(deeplClient));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: "http-test", version: "1.0.0" });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client?.close();
});

function texts(result) {
  return result.content.map(({ text }) => text);
}

describe("tools through the real deepl-node client", () => {
  it("translate-text sends an authenticated translate request and returns its text", async () => {
    routes["POST /v2/translate"] = () => ({
      body: { translations: [{ text: "Hallo Welt", detected_source_language: "EN" }] },
    });

    const result = await client.callTool({
      name: "translate-text",
      arguments: { text: "Hello world", targetLangCode: "de", formality: "more" },
    });

    expect(result.isError).not.toBe(true);
    expect(texts(result)).toEqual([
      "Hallo Welt",
      "Detected source language: en",
      "Target language used: de",
    ]);

    const translate = requests.find(({ path }) => path === "/v2/translate");
    expect(translate.method).toBe("POST");
    expect(translate.headers.authorization).toBe(`DeepL-Auth-Key ${API_KEY}`);
    expect(translate.headers["user-agent"]).toMatch(/deepl-node/);
    expect([translate.body.text].flat()).toEqual(["Hello world"]);
    expect(String(translate.body.target_lang).toLowerCase()).toBe("de");
    expect(translate.body.formality).toBe("more");
  });

  it.each([
    [403, "Authorization failure"],
    [456, "Quota for this billing period has been exceeded"],
  ])("translate-text turns an HTTP %i into a tool error", async (status, message) => {
    routes["POST /v2/translate"] = () => ({ status, body: { message: "Rejected by test" } });

    const result = await client.callTool({
      name: "translate-text",
      arguments: { text: "Hello world", targetLangCode: "de" },
    });

    expect(result.isError).toBe(true);
    const [text] = texts(result);
    expect(text).toContain("Translation failed:");
    expect(text).toContain(message);
  });

  it("create-glossary sends the dictionary and returns the created glossary", async () => {
    routes["POST /v3/glossaries"] = () => ({
      status: 201,
      body: {
        glossary_id: "glossary-1",
        name: "Terms",
        dictionaries: [{ source_lang: "en", target_lang: "de", entry_count: 2 }],
        creation_time: "2026-01-02T03:04:05Z",
      },
    });

    const result = await client.callTool({
      name: "create-glossary",
      arguments: {
        name: "Terms",
        sourceLangCode: "en",
        targetLangCode: "de",
        entries: "cloud\tWolke\nkey\tSchlüssel",
      },
    });

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(texts(result)[0])).toMatchObject({
      id: "glossary-1",
      name: "Terms",
      dictionaries: [{ sourceLangCode: "en", targetLangCode: "de", entryCount: 2 }],
    });

    const create = requests.find(({ path }) => path === "/v3/glossaries");
    expect(create.method).toBe("POST");
    expect(create.headers.authorization).toBe(`DeepL-Auth-Key ${API_KEY}`);
    expect(create.body.name).toBe("Terms");
    expect(create.body.dictionaries).toEqual([
      {
        source_lang: "en",
        target_lang: "de",
        entries: "cloud\tWolke\nkey\tSchlüssel",
        entries_format: "tsv",
      },
    ]);
  });
});
