// Calls tools through the real deepl-node client against a local DeepL API stand-in, so that
// a deepl-node update which changes requests, responses or error handling fails here. The
// other tests replace the client with a fake and cannot notice that.

import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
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

/**
 * The API takes the same parameters as JSON or as form fields, where a boolean is "1" or "0".
 * Both encodings are reduced to the form values, so a client that switches between them passes.
 */
function asFormValues(value) {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(asFormValues);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asFormValues(v)]));
  }
  return value;
}

/** Reads a JSON or form body; form keys such as `dictionaries[0].source_lang` become nested values. */
function parseBody(headers, raw) {
  if (!raw) return {};
  const contentType = headers["content-type"] ?? "";
  if (contentType.startsWith("application/json")) return asFormValues(JSON.parse(raw));
  if (contentType.startsWith("multipart/form-data")) return parseMultipart(contentType, raw);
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

function parseMultipart(contentType, raw) {
  const boundary = contentType.match(/boundary=(.+)$/)[1];
  const body = {};
  for (const part of raw.split(`--${boundary}`).slice(1, -1)) {
    const [head, ...rest] = part.replace(/^\r\n/, "").split("\r\n\r\n");
    const name = head.match(/name="([^"]+)"/)[1];
    const filename = head.match(/filename="([^"]+)"/)?.[1];
    const value = rest.join("\r\n\r\n").replace(/\r\n$/, "");
    body[name] = filename ? { filename, content: value } : value;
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
      const {
        status = 200,
        body,
        raw: rawBody,
      } = route ? route(request) : { status: 404, body: { message: "Not found" } };
      if (rawBody !== undefined) {
        res.writeHead(status, { "content-type": "application/octet-stream" });
        res.end(rawBody);
        return;
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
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

// Every tool with every optional argument set. The requests that reach the API and the text
// the tool returns are pinned, so a deepl-node update that silently drops a parameter or
// changes the output users see fails here.
describe("every tool through the real deepl-node client", () => {
  const glossary = {
    glossary_id: "glossary-1",
    name: "Terms",
    dictionaries: [{ source_lang: "en", target_lang: "de", entry_count: 2 }],
    creation_time: "2026-01-02T03:04:05Z",
  };
  const styleRule = {
    style_id: "style-1",
    name: "House style",
    creation_time: "2026-01-02T03:04:05Z",
    updated_time: "2026-01-03T03:04:05Z",
    language: "en",
    version: 3,
    configured_rules: {
      dates_and_times: { calendar_era: "use_bc_and_ad" },
      punctuation: { quotation_mark: "use_double_quotation_marks" },
    },
    custom_instructions: [
      { id: "instruction-1", label: "Short", prompt: "Keep it short", source_language: "en" },
    ],
  };

  /** Calls a tool and returns its texts and the API requests it caused, language lookups aside. */
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const apiRequests = requests.filter(({ path }) => !/^\/v[23]\/languages$/.test(path));
    for (const request of apiRequests) {
      expect(request.headers.authorization).toBe(`DeepL-Auth-Key ${API_KEY}`);
    }
    return {
      isError: result.isError ?? false,
      texts: texts(result),
      requests: apiRequests.map(({ method, path, query, body }) => ({
        method,
        path,
        query: Object.fromEntries(query),
        body,
      })),
    };
  }

  it("get-source-languages", async () => {
    expect(await call("get-source-languages")).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [],
        "texts": [
          "{"name":"German","code":"de"}",
          "{"name":"English","code":"en"}",
        ],
      }
    `);
  });

  it("get-target-languages", async () => {
    expect(await call("get-target-languages")).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [],
        "texts": [
          "{"name":"German","code":"de"}",
          "{"name":"English (American)","code":"en-us"}",
        ],
      }
    `);
  });

  it("translate-text", async () => {
    routes["POST /v2/translate"] = () => ({
      body: {
        translations: [
          { text: "Hallo", detected_source_language: "EN" },
          { text: "Welt", detected_source_language: "EN" },
        ],
      },
    });
    expect(
      await call("translate-text", {
        text: ["Hello", "World"],
        sourceLangCode: "en",
        targetLangCode: "de",
        formality: "prefer_more",
        glossaryId: "glossary-1",
        styleId: "style-1",
        context: "A greeting",
        preserveFormatting: true,
        splitSentences: "nonewlines",
        customInstructions: ["Be brief", "Be kind"],
      }),
    ).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {
              "context": "A greeting",
              "custom_instructions": [
                "Be brief",
                "Be kind",
              ],
              "formality": "prefer_more",
              "glossary_id": "glossary-1",
              "preserve_formatting": "1",
              "show_billed_characters": "1",
              "source_lang": "en",
              "split_sentences": "nonewlines",
              "style_id": "style-1",
              "target_lang": "de",
              "text": [
                "Hello",
                "World",
              ],
            },
            "method": "POST",
            "path": "/v2/translate",
            "query": {},
          },
        ],
        "texts": [
          "Hallo",
          "Welt",
          "Detected source language: en",
          "Target language used: de",
        ],
      }
    `);
  });

  it("get-writing-styles", async () => {
    expect(await call("get-writing-styles")).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [],
        "texts": [
          "academic",
          "business",
          "casual",
          "default",
          "prefer_academic",
          "prefer_business",
          "prefer_casual",
          "prefer_simple",
          "simple",
        ],
      }
    `);
  });

  it("get-writing-tones", async () => {
    expect(await call("get-writing-tones")).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [],
        "texts": [
          "confident",
          "default",
          "diplomatic",
          "enthusiastic",
          "friendly",
          "prefer_confident",
          "prefer_diplomatic",
          "prefer_enthusiastic",
          "prefer_friendly",
        ],
      }
    `);
  });

  it.each([
    ["style", { style: "business" }],
    ["tone", { tone: "friendly" }],
  ])("rephrase-text with a %s", async (_, option) => {
    routes["POST /v2/write/rephrase"] = () => ({
      body: {
        improvements: [
          { text: "Hello there", detected_source_language: "en", target_language: "en-US" },
          { text: "Hi world", detected_source_language: "en", target_language: "en-US" },
        ],
      },
    });
    expect(
      await call("rephrase-text", {
        text: ["Hello", "World"],
        targetLangCode: "en-US",
        ...option,
      }),
    ).toMatchSnapshot();
  });

  it("translate-document", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "deepl-mcp-test-"));
    try {
      const inputFile = path.join(dir, "input.txt");
      const outputFile = path.join(dir, "output.docx");
      await fs.writeFile(inputFile, "Hello world");
      routes["POST /v2/document"] = () => ({
        body: { document_id: "doc-1", document_key: "key-1" },
      });
      routes["POST /v2/document/doc-1"] = () => ({
        body: { document_id: "doc-1", status: "done", billed_characters: 11 },
      });
      routes["POST /v2/document/doc-1/result"] = () => ({ raw: "Hallo Welt" });

      const result = await call("translate-document", {
        inputFile,
        outputFile,
        sourceLangCode: "en",
        targetLangCode: "de",
        formality: "more",
        glossaryId: "glossary-1",
        styleId: "style-1",
        outputFormat: "docx",
      });

      expect(await fs.readFile(outputFile, "utf8")).toBe("Hallo Welt");
      expect(JSON.parse(JSON.stringify(result).replaceAll(dir, "<dir>"))).toMatchInlineSnapshot(`
        {
          "isError": false,
          "requests": [
            {
              "body": {
                "file": {
                  "content": "Hello world",
                  "filename": "input.txt",
                },
                "formality": "more",
                "glossary_id": "glossary-1",
                "output_format": "docx",
                "source_lang": "en",
                "style_id": "style-1",
                "target_lang": "de",
              },
              "method": "POST",
              "path": "/v2/document",
              "query": {},
            },
            {
              "body": {
                "document_key": "key-1",
              },
              "method": "POST",
              "path": "/v2/document/doc-1",
              "query": {},
            },
            {
              "body": {
                "document_key": "key-1",
              },
              "method": "POST",
              "path": "/v2/document/doc-1/result",
              "query": {},
            },
          ],
          "texts": [
            "Document translated successfully! Status: done",
            "Target language used: de",
            "Characters billed: 11",
            "Output file: <dir>/output.docx",
          ],
        }
      `);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("list-glossaries", async () => {
    routes["GET /v3/glossaries"] = () => ({ body: { glossaries: [glossary] } });
    expect(await call("list-glossaries")).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/glossaries",
            "query": {},
          },
        ],
        "texts": [
          "{
        "id": "glossary-1",
        "name": "Terms",
        "dictionaries": [
          {
            "sourceLangCode": "en",
            "targetLangCode": "de",
            "entryCount": 2
          }
        ],
        "creationTime": "2026-01-02T03:04:05.000Z"
      }",
        ],
      }
    `);
  });

  it("get-glossary-info", async () => {
    routes["GET /v3/glossaries/glossary-1"] = () => ({ body: glossary });
    expect(await call("get-glossary-info", { glossaryId: "glossary-1" })).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/glossaries/glossary-1",
            "query": {},
          },
        ],
        "texts": [
          "{
        "id": "glossary-1",
        "name": "Terms",
        "dictionaries": [
          {
            "sourceLangCode": "en",
            "targetLangCode": "de",
            "entryCount": 2
          }
        ],
        "creationTime": "2026-01-02T03:04:05.000Z"
      }",
        ],
      }
    `);
  });

  it("get-glossary-info for an unknown glossary", async () => {
    routes["GET /v3/glossaries/glossary-1"] = () => ({
      status: 404,
      body: { message: "Glossary not found" },
    });
    expect(await call("get-glossary-info", { glossaryId: "glossary-1" })).toMatchInlineSnapshot(`
      {
        "isError": true,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/glossaries/glossary-1",
            "query": {},
          },
        ],
        "texts": [
          "Failed to get glossary: Glossary not found, message: Glossary not found",
        ],
      }
    `);
  });

  it("get-glossary-dictionary-entries", async () => {
    routes["GET /v3/glossaries/glossary-1/entries"] = () => ({
      body: {
        dictionaries: [
          {
            source_lang: "en",
            target_lang: "de",
            entries: "cloud\tWolke\nkey\tSchlüssel",
            entries_format: "tsv",
          },
        ],
      },
    });
    expect(
      await call("get-glossary-dictionary-entries", {
        glossaryId: "glossary-1",
        sourceLangCode: "en",
        targetLangCode: "de",
      }),
    ).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/glossaries/glossary-1/entries",
            "query": {
              "source_lang": "en",
              "target_lang": "de",
            },
          },
        ],
        "texts": [
          "Language pair: en → de",
          "",
          "Entries:",
          "{
        "cloud": "Wolke",
        "key": "Schlüssel"
      }",
        ],
      }
    `);
  });

  it.each(["tsv", "csv"])("create-glossary from %s", async (entriesFormat) => {
    routes["POST /v3/glossaries"] = () => ({ status: 201, body: glossary });
    expect(
      await call("create-glossary", {
        name: "Terms",
        sourceLangCode: "en",
        targetLangCode: "de",
        entries:
          entriesFormat === "csv" ? "cloud,Wolke\nkey,Schlüssel" : "cloud\tWolke\nkey\tSchlüssel",
        entriesFormat,
      }),
    ).toMatchSnapshot();
  });

  it("rename-glossary", async () => {
    routes["PATCH /v3/glossaries/glossary-1"] = () => ({ body: { ...glossary, name: "Words" } });
    expect(await call("rename-glossary", { glossaryId: "glossary-1", name: "Words" }))
      .toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {
              "name": "Words",
            },
            "method": "PATCH",
            "path": "/v3/glossaries/glossary-1",
            "query": {},
          },
        ],
        "texts": [
          "{
        "id": "glossary-1",
        "name": "Words",
        "dictionaries": [
          {
            "sourceLangCode": "en",
            "targetLangCode": "de",
            "entryCount": 2
          }
        ],
        "creationTime": "2026-01-02T03:04:05.000Z"
      }",
        ],
      }
    `);
  });

  it.each(["tsv", "csv"])("update-glossary-entries from %s", async (entriesFormat) => {
    routes["PATCH /v3/glossaries/glossary-1"] = () => ({ body: glossary });
    expect(
      await call("update-glossary-entries", {
        glossaryId: "glossary-1",
        sourceLangCode: "en",
        targetLangCode: "de",
        entries: entriesFormat === "csv" ? "cloud,Wolke" : "cloud\tWolke",
        entriesFormat,
      }),
    ).toMatchSnapshot();
  });

  it.each(["tsv", "csv"])("replace-glossary-dictionary from %s", async (entriesFormat) => {
    routes["PUT /v3/glossaries/glossary-1/dictionaries"] = () => ({
      body: { source_lang: "en", target_lang: "de", entry_count: 1 },
    });
    expect(
      await call("replace-glossary-dictionary", {
        glossaryId: "glossary-1",
        sourceLangCode: "en",
        targetLangCode: "de",
        entries: entriesFormat === "csv" ? "cloud,Wolke" : "cloud\tWolke",
        entriesFormat,
      }),
    ).toMatchSnapshot();
  });

  it("delete-glossary-dictionary", async () => {
    routes["DELETE /v3/glossaries/glossary-1/dictionaries"] = () => ({ status: 204 });
    expect(
      await call("delete-glossary-dictionary", {
        glossaryId: "glossary-1",
        sourceLangCode: "en",
        targetLangCode: "de",
      }),
    ).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "DELETE",
            "path": "/v3/glossaries/glossary-1/dictionaries",
            "query": {
              "source_lang": "en",
              "target_lang": "de",
            },
          },
        ],
        "texts": [
          "Deleted the en → de dictionary of glossary-1",
        ],
      }
    `);
  });

  it("delete-glossary", async () => {
    routes["DELETE /v3/glossaries/glossary-1"] = () => ({ status: 204 });
    expect(await call("delete-glossary", { glossaryId: "glossary-1" })).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "DELETE",
            "path": "/v3/glossaries/glossary-1",
            "query": {},
          },
        ],
        "texts": [
          "Deleted glossary glossary-1",
        ],
      }
    `);
  });

  it("list-style-rules", async () => {
    routes["GET /v3/style_rules"] = () => ({ body: { style_rules: [styleRule] } });
    expect(await call("list-style-rules", { page: 1, pageSize: 5, detailed: true }))
      .toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/style_rules",
            "query": {
              "detailed": "true",
              "page": "1",
              "page_size": "5",
            },
          },
        ],
        "texts": [
          "{
        "styleId": "style-1",
        "name": "House style",
        "creationTime": "2026-01-02T03:04:05.000Z",
        "updatedTime": "2026-01-03T03:04:05.000Z",
        "language": "en",
        "version": 3,
        "configuredRules": {
          "datesAndTimes": {
            "calendar_era": "use_bc_and_ad"
          },
          "punctuation": {
            "quotation_mark": "use_double_quotation_marks"
          }
        },
        "customInstructions": [
          {
            "id": "instruction-1",
            "label": "Short",
            "prompt": "Keep it short",
            "sourceLanguage": "en"
          }
        ]
      }",
        ],
      }
    `);
  });

  it("get-style-rule", async () => {
    routes["GET /v3/style_rules/style-1"] = () => ({ body: styleRule });
    expect(await call("get-style-rule", { styleId: "style-1" })).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/style_rules/style-1",
            "query": {},
          },
        ],
        "texts": [
          "{
        "styleId": "style-1",
        "name": "House style",
        "creationTime": "2026-01-02T03:04:05.000Z",
        "updatedTime": "2026-01-03T03:04:05.000Z",
        "language": "en",
        "version": 3,
        "configuredRules": {
          "datesAndTimes": {
            "calendar_era": "use_bc_and_ad"
          },
          "punctuation": {
            "quotation_mark": "use_double_quotation_marks"
          }
        },
        "customInstructions": [
          {
            "id": "instruction-1",
            "label": "Short",
            "prompt": "Keep it short",
            "sourceLanguage": "en"
          }
        ]
      }",
        ],
      }
    `);
  });

  it("get-custom-instruction", async () => {
    routes["GET /v3/style_rules/style-1/custom_instructions/instruction-1"] = () => ({
      body: styleRule.custom_instructions[0],
    });
    expect(
      await call("get-custom-instruction", { styleId: "style-1", instructionId: "instruction-1" }),
    ).toMatchInlineSnapshot(`
      {
        "isError": false,
        "requests": [
          {
            "body": {},
            "method": "GET",
            "path": "/v3/style_rules/style-1/custom_instructions/instruction-1",
            "query": {},
          },
        ],
        "texts": [
          "{
        "id": "instruction-1",
        "label": "Short",
        "prompt": "Keep it short",
        "sourceLanguage": "en"
      }",
        ],
      }
    `);
  });
});
