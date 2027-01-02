import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
function makePdf(pageCount = 5, pageText = (index) => `Page ${index + 1}`) {
  const pageObjectStart = 3;
  const contentObjectStart = pageObjectStart + pageCount;
  const fontObject = contentObjectStart + pageCount;
  const pageRefs = Array.from({ length: pageCount }, (_, index) => `${pageObjectStart + index} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageRefs}] /Count ${pageCount} >>`,
    ...Array.from({ length: pageCount }, (_, index) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObjectStart + index} 0 R >>`),
    ...Array.from({ length: pageCount }, (_, index) => {
      const stream = `BT /F1 24 Tf 72 720 Td (${pageText(index)}) Tj ET`;
      return `<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream`;
    }),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const chunks = [Buffer.from("%PDF-1.4\n%\xFF\xFF\xFF\xFF\n", "binary")];
  const offsets = [0];
  let offset = chunks[0].length;
  objects.forEach((object, index) => {
    offsets[index + 1] = offset;
    const chunk = Buffer.from(`${index + 1} 0 obj\n${object}\nendobj\n`, "binary");
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xrefOffset = offset;
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((value) => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}`;
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`, "binary"));
  return Buffer.concat(chunks);
}

const fixturePath = join(mkdtempSync(join(tmpdir(), "pi-web-access-lean-")), "fixture.pdf");
writeFileSync(fixturePath, makePdf());

const fakeLightpandaPath = join(mkdtempSync(join(tmpdir(), "fake-lightpanda-")), "fake-lightpanda.mjs");
writeFileSync(fakeLightpandaPath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const log = process.env.FAKE_LIGHTPANDA_LOG;
if (log) writeFileSync(log, JSON.stringify(process.argv.slice(2)));
const envLog = process.env.FAKE_LIGHTPANDA_ENV_LOG;
if (envLog) writeFileSync(envLog, process.env.LIGHTPANDA_DISABLE_TELEMETRY ?? "");
const url = process.argv[process.argv.length - 1];
const behavior = process.env.FAKE_LIGHTPANDA_BEHAVIOR ?? "success";
const htmlHeaders = [{ name: "content-type", value: "text/html; charset=utf-8" }];
if (behavior === "fail") {
  process.stdout.write(JSON.stringify({ url, headers: htmlHeaders, content: "# failed fetch\\n", error: null }));
  process.exit(22);
}
if (behavior === "empty") {
  process.stdout.write("   \\n");
  process.exit(0);
}
if (behavior === "hang") {
  setInterval(() => {}, 1000);
} else if (behavior === "json-error") {
  process.stdout.write(JSON.stringify({ url, headers: htmlHeaders, content: "# error", error: "boom" }));
} else if (behavior === "image") {
  process.stdout.write(JSON.stringify({ url, headers: [{ name: "Content-Type", value: "image/png" }], content: "# image" }));
} else if (behavior === "redirect") {
  process.stdout.write(JSON.stringify({ url: "https://93.184.216.34/moved", headers: htmlHeaders, content: "# moved" }));
} else if (behavior === "truncated") {
  process.stdout.write(JSON.stringify({
    url,
    title: "Fake Long Page",
    headers: htmlHeaders,
    content: "\\n# Fake Long Page\\n\\n" + "Long body text. ".repeat(300) + "\\n\\n[truncated]\\n",
    error: null,
  }));
} else {
  process.stdout.write(JSON.stringify({
    url,
    title: "Fake Page",
    headers: htmlHeaders,
    content: "\\n# Fake Page\\n\\nFetched body.\\n",
    error: null,
  }));
}
`);
chmodSync(fakeLightpandaPath, 0o755);

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-web-access-test-config-"));

function freshLightpandaLog() {
  return join(mkdtempSync(join(tmpdir(), "fake-lightpanda-log-")), "argv.json");
}

function readSpawnLog(log) {
  return existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : null;
}

async function withEnv(vars, run) {
  const previous = new Map();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: true });
const extensionModule = await jiti.import("../index.ts");
const extension = extensionModule.default ?? extensionModule;
const { createWebAccessFacade } = extensionModule;
const storage = await jiti.import("pi-web-access/storage.ts");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function createPi() {
  const tools = [];
  const handlers = new Map();
  const entries = [];
  const noOp = () => undefined;
  const pi = new Proxy(
    {
      tools,
      handlers,
      entries,
      registerTool(tool) {
        tools.push(tool);
      },
      on(event, handler) {
        const listeners = handlers.get(event) ?? [];
        listeners.push(handler);
        handlers.set(event, listeners);
      },
      appendEntry(customType, data) {
        entries.push({ type: "custom", customType, data });
      },
      registerCommand: noOp,
      registerShortcut: noOp,
      registerMessageRenderer: noOp,
      registerProvider: noOp,
      registerFlag: noOp,
      getFlag: () => undefined,
      getActiveTools: () => [],
      getAllTools: () => [],
      setActiveTools: noOp,
      sendMessage: noOp,
      events: { on: noOp, emit: noOp },
    },
    {
      get(target, property) {
        return property in target ? target[property] : noOp;
      },
    },
  );
  return pi;
}

function facadeTool(pi) {
  return pi.tools.find((tool) => tool.name === "web_access");
}

test("registers one web_access facade instead of four provider tools", () => {
  const pi = createPi();

  extension(pi);

  assert.deepEqual(
    pi.tools.map((tool) => tool.name),
    ["web_access"],
  );
});

test("real upstream help exposes the 0.46 search parameter surface", async () => {
  const pi = createPi();
  extension(pi);
  const result = await facadeTool(pi).execute("help-search", { op: "help", input: "search" });
  const text = result.content.map((item) => item.text ?? "").join("\n");
  const schema = JSON.parse(text.slice(text.indexOf("{")));
  // Since 0.45 provider is one string (comma-separated names) and model picks a per-call model.
  assert.equal(schema.properties.provider.type, "string");
  assert.match(schema.properties.provider.description, /comma-separated/);
  assert.equal(schema.properties.model.type, "string");
});

test("search shorthand forwards the original execution context", async () => {
  const calls = [];
  const expected = {
    content: [{ type: "text", text: "search result" }],
    details: { responseId: "response-1" },
  };
  const upstream = (pi) => {
    pi.registerTool({
      name: "web_search",
      async execute(...args) {
        calls.push(args);
        return expected;
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const signal = new AbortController().signal;
  const onUpdate = () => undefined;
  const context = { cwd: "C:/work" };

  const result = await facadeTool(pi).execute(
    "call-1",
    { op: "search", input: "Pi coding agent" },
    signal,
    onUpdate,
    context,
  );

  assert.deepEqual(result, expected);
  assert.deepEqual(calls, [
    ["call-1", { query: "Pi coding agent" }, signal, onUpdate, context],
  ]);
});

test("routes check, fetch, and get shorthands to their upstream tools", async () => {
  const cases = [
    ["check", "source_check", "Claim to verify", { claim: "Claim to verify" }],
    ["fetch", "fetch_content", "https://github.com/acme/widgets", { url: "https://github.com/acme/widgets" }],
    ["get", "get_search_content", "response-7", { responseId: "response-7" }],
  ];

  for (const [op, toolName, input, expectedParams] of cases) {
    const calls = [];
    const upstream = (pi) => {
      pi.registerTool({
        name: toolName,
        async execute(...args) {
          calls.push(args);
          return { content: [{ type: "text", text: `${op} result` }] };
        },
      });
    };
    const pi = createPi();
    createWebAccessFacade(upstream)(pi);

    await facadeTool(pi).execute(
      `call-${op}`,
      { op, input },
      undefined,
      undefined,
      { cwd: "C:/work" },
    );

    assert.deepEqual(calls[0][1], expectedParams);
  }
});

test("advanced JSON input is forwarded as the original parameter object", async () => {
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute(...args) {
        calls.push(args);
        return { content: [{ type: "text", text: "batch result" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);

  await facadeTool(pi).execute(
    "call-json",
    {
      op: "fetch",
      input: JSON.stringify({
        urls: ["https://example.com/a", "https://example.com/b"],
        mode: "raw",
      }),
    },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.deepEqual(calls[0][1], {
    urls: ["https://example.com/a", "https://example.com/b"],
    mode: "raw",
  });
});

test("help returns an upstream operation schema without executing it", async () => {
  let executions = 0;
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      description: "Fetch full content",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          forceClone: { type: "boolean" },
        },
      },
      async execute() {
        executions += 1;
        return { content: [] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);

  const result = await facadeTool(pi).execute(
    "call-help",
    { op: "help", input: "fetch" },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.equal(executions, 0);
  assert.match(result.content[0].text, /fetch_content/);
  assert.match(result.content[0].text, /forceClone/);
});

test("invalid advanced JSON fails clearly before upstream execution", async () => {
  let executions = 0;
  const upstream = (pi) => {
    pi.registerTool({
      name: "web_search",
      async execute() {
        executions += 1;
        return { content: [] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);

  await assert.rejects(
    facadeTool(pi).execute(
      "call-invalid",
      { op: "search", input: "{not valid JSON}" },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ),
    /web_access input is invalid JSON/,
  );
  assert.equal(executions, 0);
});

test("fetch on nonexistent local PDF fails with clear error", async () => {
  const pi = createPi();
  createWebAccessFacade(() => {})(pi);

  await assert.rejects(
    facadeTool(pi).execute(
      "call-nonexistent-pdf",
      { op: "fetch", input: "./nonexistent-test-file-12345.pdf" },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ),
    /File not found/,
  );
});

test("fetch on local PDF with raw mode returns unsupported content type", async () => {
  const pi = createPi();
  createWebAccessFacade(() => {})(pi);

  const result = await facadeTool(pi).execute(
    "call-raw-pdf",
    {
      op: "fetch",
      input: JSON.stringify({
        url: fixturePath,
        mode: "raw",
      }),
    },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.match(result.content[0].text, /Unsupported content type in raw mode/);
});

test("fetch on valid local PDF extracts markdown directly", async () => {
  const pi = createPi();
  createWebAccessFacade(() => {})(pi);

  const result = await facadeTool(pi).execute(
    "call-local-pdf",
    { op: "fetch", input: fixturePath },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.match(result.content[0].text, /PDF extracted and saved to:/);
  for (let page = 1; page <= 5; page++) assert.match(result.content[0].text, new RegExp(`Page ${page}\\b`));
  assert.equal(result.details.totalChars > 0, true);
  assert.equal(result.details.truncated, false);
  assert.equal(typeof result.details.responseId, "string");
  assert.match(result.content[1].text, /responseId/);
});

test("local PDF paths resolve against session cwd for relative, bare, absolute, and file URLs", async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "pi-web-access-session-"));
  const nestedDir = join(sessionDir, "nested dir");
  mkdirSync(nestedDir);
  const relativePdf = join(sessionDir, "relative.pdf");
  const barePdf = join(sessionDir, "bare paper.pdf");
  const nestedPdf = join(nestedDir, "paper.pdf");
  const pdf = makePdf(2);
  writeFileSync(relativePdf, pdf);
  writeFileSync(barePdf, pdf);
  writeFileSync(nestedPdf, pdf);
  const otherCwd = mkdtempSync(join(tmpdir(), "pi-web-access-other-"));
  const cases = [
    ["./relative.pdf", sessionDir],
    ["bare paper.pdf", sessionDir],
    ["nested dir/paper.pdf", sessionDir],
    [relativePdf, otherCwd],
    [pathToFileURL(relativePdf).href, otherCwd],
    [pathToFileURL(relativePdf).href.replace(/^file:/, "FILE:"), otherCwd],
  ];

  for (const [input, cwd] of cases) {
    const pi = createPi();
    createWebAccessFacade(() => {})(pi);
    const result = await facadeTool(pi).execute(
      "call-local-path",
      { op: "fetch", input },
      undefined, undefined,
      { cwd },
    );
    assert.match(result.content[0].text, /Page 1\b/, input);
    assert.match(result.content[0].text, /Page 2\b/, input);
  }
});

test("batch keeps a missing local PDF and a successful remote fetch in separate results", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-access-batch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const missing = join(cwd, "example.com", "paper.pdf");
  const remote = "https://93.184.216.34/page";
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), remote);
    return new Response("Remote page", { headers: { "Content-Type": "text/plain" } });
  });
  const { createStandaloneWebToolCore } = await jiti.import("pi-web-access/web-tool-core.ts");
  const upstream = createStandaloneWebToolCore();
  const pi = createPi();
  createWebAccessFacade((host) => {
    host.registerTool({
      name: "fetch_content",
      execute(_id, params) {
        assert.deepEqual(params.urls, [missing, remote]);
        return upstream.fetchContent(params);
      },
    });
  })(pi);
  const result = await facadeTool(pi).execute(
    "call-mixed-pdf-batch",
    { op: "fetch", input: JSON.stringify({ urls: ["example.com/paper.pdf", remote] }) },
    undefined, undefined,
    { cwd },
  );
  assert.match(result.content[0].text, /Local file not found/);
  assert.ok(result.content[0].text.includes(missing));
  assert.equal(storage.getResult(result.details.responseId).urls[1].content, "Remote page");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.details.successful, 1);
  assert.equal(result.details.mimeType, undefined);
});

test("local PDF rejects invalid or unsupported fetch modes instead of echoing them", async () => {
  const pi = createPi();
  createWebAccessFacade(() => {})(pi);

  const result = await facadeTool(pi).execute(
    "call-local-invalid-mode",
    { op: "fetch", input: JSON.stringify({ url: fixturePath, mode: "bogus" }) },
    undefined, undefined,
    { cwd: "C:/work" },
  );
  assert.match(result.content[0].text, /mode must be/);
  assert.doesNotMatch(result.content[0].text, /Page 1\b/);
  assert.equal(result.details.mode, undefined);
});

test("long local PDF bounds inline content and keeps full text retrievable through get", () => {
  const longPdf = join(mkdtempSync(join(tmpdir(), "pi-web-access-long-")), "long.pdf");
  writeFileSync(longPdf, makePdf(12, (index) => `Page ${index + 1} ` + "Long PDF body text. ".repeat(12)));
  const configDir = mkdtempSync(join(tmpdir(), "web-access-pdf-config-"));
  writeFileSync(join(configDir, "web-search.json"), JSON.stringify({
    maxInlineContentChars: 1000,
    fetch: { defaultMode: "readable", allowedModes: ["readable", "raw"] },
  }));
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-pdf-cache-"));
  const script = `
import { createJiti } from "jiti";
const jiti = createJiti(process.cwd() + "/pdf-config-test.mjs", { moduleCache: false });
const mod = await jiti.import("./index.ts");
const tools = [];
const entries = [];
const noop = () => undefined;
const pi = new Proxy({ tools, entries, registerTool(t) { tools.push(t); }, on: noop, appendEntry(customType, data) { entries.push({ customType, data }); }, registerCommand: noop, registerShortcut: noop, registerMessageRenderer: noop, registerProvider: noop, registerFlag: noop, getFlag: () => undefined, getActiveTools: () => [], getAllTools: () => [], setActiveTools: noop, sendMessage: noop, events: { on: noop, emit: noop } }, { get(t, p) { return p in t ? t[p] : noop; } });
mod.createWebAccessFacade()(pi);
const tool = tools.find((t) => t.name === "web_access");
const ctx = { cwd: process.env.PDF_SESSION_CWD };
const fetched = await tool.execute("pdf-fetch", { op: "fetch", input: process.env.PDF_PATH }, undefined, undefined, ctx);
const chunks = [];
let offset = 0;
let got;
for (;;) {
  got = await tool.execute("pdf-get", { op: "get", input: JSON.stringify({ responseId: fetched.details.responseId, urlIndex: 0, offset }) }, undefined, undefined, ctx);
  chunks.push(got.content.map((item) => item.text ?? "").join("\\n"));
  if (got.details.nextOffset === null || got.details.nextOffset === undefined) break;
  offset = got.details.nextOffset;
}
process.stdout.write(JSON.stringify({
  inlineText: fetched.content.map((item) => item.text ?? "").join("\\n"),
  fetchedDetails: fetched.details,
  fetchedContentCount: fetched.content.length,
  getText: chunks.join("\\n"),
  journalId: entries.find((entry) => entry.customType === "web-search-results")?.data.id,
}));
`;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: configDir,
      PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
      PDF_PATH: "long.pdf",
      PDF_SESSION_CWD: fileURLToPath(new URL(".", pathToFileURL(longPdf))),
    },
    encoding: "utf8",
    timeout: 20000,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.fetchedDetails.truncated, true);
  assert.equal(result.fetchedDetails.mode, "readable");
  assert.equal(result.fetchedContentCount, 1);
  assert.ok(result.inlineText.length <= 1000, `inline text length ${result.inlineText.length}`);
  assert.doesNotMatch(result.inlineText, /Page 12\b/);
  assert.match(result.inlineText, /responseId/);
  assert.equal(result.fetchedDetails.responseId, result.journalId);
  assert.match(result.getText, /Page 1\b/);
  assert.match(result.getText, /Page 12\b/);
});

test("provider-facing facade metadata stays within the context budget", () => {
  const pi = createPi();
  extension(pi);
  const tool = facadeTool(pi);
  const providerMetadata = JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    promptSnippet: tool.promptSnippet,
    promptGuidelines: tool.promptGuidelines,
  });

  assert.ok(
    providerMetadata.length <= 700,
    `web_access metadata grew to ${providerMetadata.length} characters`,
  );
});

test("drops upstream web_enable and never lets upstream change active tools", async () => {
  const activeCalls = [];
  const upstream = (pi) => {
    pi.registerTool({ name: "web_search", async execute() { return { content: [] }; } });
    pi.registerTool({ name: "web_enable", async execute() { return { content: [] }; } });
    pi.on("session_start", () => pi.setActiveTools(["web_enable"]));
  };
  const pi = createPi();
  pi.setActiveTools = (names) => activeCalls.push(names);
  createWebAccessFacade(upstream)(pi);
  for (const handler of pi.handlers.get("session_start") ?? []) await handler({}, {});

  assert.deepEqual(pi.tools.map((tool) => tool.name), ["web_access"]);
  assert.deepEqual(activeCalls, []);
  const help = await facadeTool(pi).execute("help", { op: "help", input: "" });
  assert.doesNotMatch(help.content[0].text, /web_enable/);
});

test("applies upstream prepareArguments before execution", async () => {
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "web_search",
      prepareArguments: (args) => ({ ...args, queries: JSON.parse(args.queries) }),
      async execute(_callId, params) {
        calls.push(params);
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  await facadeTool(pi).execute("call-prep", { op: "search", input: '{"queries":"[\\"alpha\\"]"}' });
  assert.deepEqual(calls, [{ queries: ["alpha"] }]);

  // The real pinned upstream still restores stringified arrays through this hook.
  const { default: realUpstream } = await jiti.import("pi-web-access/index.ts");
  const real = createPi();
  realUpstream(real);
  const search = real.tools.find((tool) => tool.name === "web_search");
  assert.deepEqual(search.prepareArguments({ queries: '["alpha"]' }), { queries: ["alpha"] });
});

test("rewrites upstream retrieval hints to the facade call", async () => {
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute() {
        return {
          content: [
            { type: "text", text: 'Use get_search_content({ responseId: "r-1", urlIndex: 0, offset: 0, limit: 30000 }) for the next slice. Enable get_search_content to retrieve more.' },
            { type: "image", data: "x" },
          ],
          details: { responseId: "r-1" },
        };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const result = await facadeTool(pi).execute("call-hint", { op: "fetch", input: "https://github.com/acme/widgets" });
  assert.equal(result.content[0].text,
    'Use web_access({ op: "get", input: \'{"responseId":"r-1","urlIndex":0,"offset":0,"limit":30000}\' }) for the next slice. Enable web_access op "get" to retrieve more.');
  assert.deepEqual(result.content[1], { type: "image", data: "x" });
  assert.deepEqual(result.details, { responseId: "r-1" });
});

test("rewrites upstream 404 guidance to facade operations", async () => {
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute() {
        return { content: [{ type: "text", text: "Error: HTTP 404\n\nThe page may have moved or been renamed. Use web_search to find the current URL, then retry fetch_content with it." }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const result = await facadeTool(pi).execute("call-404", { op: "fetch", input: "https://github.com/acme/widgets" });
  assert.equal(result.content[0].text,
    'Error: HTTP 404\n\nThe page may have moved or been renamed. Use web_access op "search" to find the current URL, then retry web_access op "fetch" with it.');
});

test("leaves fetched page text that mentions the upstream tool unchanged", async () => {
  const page = 'The get_search_content tool returns slices.\nget_search_content({ responseId: id })\nget_search_content({ responseId: "x", query: "a, b" })';
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute() {
        return { content: [{ type: "text", text: `${page}\n\n---\nUse get_search_content({ responseId: "r-2", urlIndex: 0, offset: 10 }) for the next slice.` }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const result = await facadeTool(pi).execute("call-page", { op: "fetch", input: "https://github.com/acme/widgets" });
  assert.equal(result.content[0].text,
    `${page}\n\n---\nUse web_access({ op: "get", input: '{"responseId":"r-2","urlIndex":0,"offset":10}' }) for the next slice.`);
});

test("plain single-URL fetch uses lightpanda and returns a stored result", async () => {
  const log = freshLightpandaLog();
  const envLog = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute(...args) {
        calls.push(args);
        return { content: [{ type: "text", text: "upstream result" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const signal = new AbortController().signal;
  const onUpdate = () => undefined;
  const context = { cwd: "C:/work" };
  const url = "https://93.184.216.34/article";

  const result = await withEnv({
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_ENV_LOG: envLog,
    FAKE_LIGHTPANDA_BEHAVIOR: "success",
  }, () => facadeTool(pi).execute(
    "call-lightpanda",
    { op: "fetch", input: url },
    signal,
    onUpdate,
    context,
  ));

  assert.equal(calls.length, 0);
  assert.equal(readFileSync(envLog, "utf8"), "true");
  assert.deepEqual(readSpawnLog(log), [
    "fetch",
    "--dump", "markdown",
    "--strip-mode", "clutter",
    "--fail-on-http-error",
    "--json",
    "--dump-max-bytes", "3800",
    "--wait-ms", "5000",
    "--terminate-ms", "15000",
    "--block-private-networks",
    url,
  ]);
  assert.equal(result.content[0].text, "# Fake Page\n\nFetched body.");
  const responseId = result.details.responseId;
  assert.match(responseId, /^[a-z0-9]+$/);
  assert.equal(result.content[1].text,
    `\n---\nFull content is stored as responseId "${responseId}". Use web_access({ op: "get", input: '{"responseId":"${responseId}","urlIndex":0,"offset":0}' }) to retrieve it.`);
  assert.deepEqual(result.details.urls, [url]);
  assert.equal(result.details.urlCount, 1);
  assert.equal(result.details.successful, 1);
  assert.equal(result.details.totalChars, result.content[0].text.length);
});

test("truncated lightpanda fetch marks partial content instead of claiming full content", async () => {
  const log = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute(...args) {
        calls.push(args);
        return { content: [{ type: "text", text: "upstream result" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const url = "https://93.184.216.34/long-article";

  const result = await withEnv({
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_BEHAVIOR: "truncated",
  }, () => facadeTool(pi).execute(
    "call-lightpanda-truncated",
    { op: "fetch", input: url },
    undefined,
    undefined,
    { cwd: "C:/work" },
  ));

  assert.equal(calls.length, 0);
  assert.deepEqual(readSpawnLog(log), [
    "fetch",
    "--dump", "markdown",
    "--strip-mode", "clutter",
    "--fail-on-http-error",
    "--json",
    "--dump-max-bytes", "3800",
    "--wait-ms", "5000",
    "--terminate-ms", "15000",
    "--block-private-networks",
    url,
  ]);
  assert.equal(result.details.truncated, true);
  assert.match(result.content[0].text, /Fake Long Page/);
  assert.match(result.content[0].text, /\[truncated\]\nOnly the first 3800 bytes were saved; the remaining content was not saved\.$/);
  const responseId = result.details.responseId;
  assert.match(responseId, /^[a-z0-9]+$/);
  assert.equal(result.content[1].text,
    `\n---\nOnly the first 3800 bytes were saved as responseId "${responseId}". Use web_access({ op: "get", input: '{"responseId":"${responseId}","urlIndex":0,"offset":0}' }) to read the saved portion.`);
  assert.equal(result.details.totalChars, result.content[0].text.length);
});

test("lightpanda argv maps ssrf allowRanges to block-cidrs exemptions", () => {
  const dir = mkdtempSync(join(tmpdir(), "web-access-allow-ranges-"));
  writeFileSync(join(dir, "web-search.json"), JSON.stringify({
    ssrf: { allowRanges: ["198.18.0.0/15", "10.0.0.7", "fd00::1"] },
  }));
  const log = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const script = `
import { createJiti } from "jiti";
const jiti = createJiti(process.cwd() + "/argv-test.mjs", { moduleCache: false });
const mod = await jiti.import("./index.ts");
const tools = [];
const noop = () => undefined;
const pi = new Proxy({ tools, registerTool(t) { tools.push(t); }, on: noop, appendEntry: noop, registerCommand: noop, registerShortcut: noop, registerMessageRenderer: noop, registerProvider: noop, registerFlag: noop, getFlag: () => undefined, getActiveTools: () => [], getAllTools: () => [], setActiveTools: noop, sendMessage: noop, events: { on: noop, emit: noop } }, { get(t, p) { return p in t ? t[p] : noop; } });
mod.createWebAccessFacade((p) => p.registerTool({ name: "fetch_content", async execute() { return { content: [{ type: "text", text: "upstream" }] }; } }))(pi);
const tool = tools.find((t) => t.name === "web_access");
const result = await tool.execute("call", { op: "fetch", input: "https://93.184.216.34/article" }, undefined, undefined, { cwd: process.cwd() });
process.stdout.write(result.content[0].text);
`;
  const text = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: dir,
      PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
      PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
      FAKE_LIGHTPANDA_LOG: log,
      FAKE_LIGHTPANDA_BEHAVIOR: "success",
    },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(text, "# Fake Page\n\nFetched body.");
  assert.deepEqual(readSpawnLog(log), [
    "fetch",
    "--dump", "markdown",
    "--strip-mode", "clutter",
    "--fail-on-http-error",
    "--json",
    "--dump-max-bytes", "3800",
    "--wait-ms", "5000",
    "--terminate-ms", "15000",
    "--block-private-networks",
    "--block-cidrs", "-198.18.0.0/15",
    "--block-cidrs", "-10.0.0.7/32",
    "--block-cidrs", "-fd00::1/128",
    "https://93.184.216.34/article",
  ]);
});

test("truncated lightpanda content is retrievable through get with a partial-content notice", async () => {
  const log = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const pi = createPi();
  extension(pi);
  const url = "https://93.184.216.34/long-article";
  const env = {
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_BEHAVIOR: "truncated",
  };

  const fetched = await withEnv(env, () => facadeTool(pi).execute(
    "call-long-fetch",
    { op: "fetch", input: url },
    undefined,
    undefined,
    { cwd: "C:/work" },
  ));
  assert.equal(fetched.details.truncated, true);

  const got = await withEnv(env, () => facadeTool(pi).execute(
    "call-long-get",
    { op: "get", input: JSON.stringify({ responseId: fetched.details.responseId, urlIndex: 0 }) },
    undefined,
    undefined,
    { cwd: "C:/work" },
  ));
  const text = got.content.map((item) => item.text ?? "").join("\n");
  assert.match(text, /Fake Long Page/);
  assert.match(text, /\[truncated\]/);
  assert.match(text, /Only the first 3800 bytes were saved; the remaining content was not saved\./);
});

test("lightpanda failures fall back to upstream fetch_content with original arguments", async () => {
  const url = "https://93.184.216.34/article";
  const cases = [
    ["nonzero exit", { PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_BEHAVIOR: "fail" }, true],
    ["empty stdout", { PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_BEHAVIOR: "empty" }, true],
    ["timeout", { PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_BEHAVIOR: "hang", PI_WEB_ACCESS_LIGHTPANDA_TIMEOUT_MS: "100" }, true],
    ["missing binary", { PI_WEB_ACCESS_LIGHTPANDA_BIN: join(tmpdir(), "no-such-lightpanda-binary") }, false],
  ];

  for (const [name, env, shouldSpawn] of cases) {
    const log = freshLightpandaLog();
    const calls = [];
    const upstreamResult = {
      content: [{ type: "text", text: 'Use get_search_content({ responseId: "r-9", urlIndex: 0, offset: 0 }) for the next slice.' }],
      details: { responseId: "r-9" },
    };
    const upstream = (pi) => {
      pi.registerTool({
        name: "fetch_content",
        async execute(...args) {
          calls.push(args);
          return upstreamResult;
        },
      });
    };
    const pi = createPi();
    createWebAccessFacade(upstream)(pi);
    const signal = new AbortController().signal;
    const onUpdate = () => undefined;
    const context = { cwd: "C:/work" };

    const result = await withEnv({ ...env, FAKE_LIGHTPANDA_LOG: log }, () => facadeTool(pi).execute(
      "call-fallback",
      { op: "fetch", input: url },
      signal,
      onUpdate,
      context,
    ));

    assert.equal(calls.length, 1, name);
    assert.deepEqual(calls[0], ["call-fallback", { url }, signal, onUpdate, context], name);
    assert.equal(result.content[0].text,
      'Use web_access({ op: "get", input: \'{"responseId":"r-9","urlIndex":0,"offset":0}\' }) for the next slice.', name);
    assert.deepEqual(result.details, { responseId: "r-9" }, name);
    assert.equal(readSpawnLog(log) !== null, shouldSpawn, name);
  }
});

test("lightpanda JSON media content, redirects, and errors fall back to upstream", async () => {
  const url = "https://93.184.216.34/article";
  const cases = [
    ["extensionless image content-type", { url: "https://93.184.216.34/media/123", behavior: "image" }],
    ["redirected final URL", { url, behavior: "redirect" }],
    ["JSON error", { url, behavior: "json-error" }],
  ];

  for (const [name, entry] of cases) {
    const log = freshLightpandaLog();
    const calls = [];
    const upstream = (pi) => {
      pi.registerTool({
        name: "fetch_content",
        async execute(...args) {
          calls.push(args);
          return { content: [{ type: "text", text: `upstream ${name}` }] };
        },
      });
    };
    const pi = createPi();
    createWebAccessFacade(upstream)(pi);

    const result = await withEnv({
      PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
      FAKE_LIGHTPANDA_LOG: log,
      FAKE_LIGHTPANDA_BEHAVIOR: entry.behavior,
    }, () => facadeTool(pi).execute(
      "call-json-fallback",
      { op: "fetch", input: entry.url },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ));

    assert.equal(result.content[0].text, `upstream ${name}`, name);
    assert.equal(calls.length, 1, name);
    assert.deepEqual(calls[0][1], { url: entry.url }, name);
    assert.ok(readSpawnLog(log), name);
  }
});

test("lightpanda is gated by upstream readable fetch mode and inline content cap", () => {
  const cases = [
    ["default readable", null, true],
    ["non-readable default", { fetch: { defaultMode: "raw" } }, false],
    ["readable not allowed", { fetch: { defaultMode: "readable", allowedModes: ["raw"] } }, false],
    ["inline cap below 3800", { maxInlineContentChars: 3799 }, false],
    ["readable with cap 3800", { fetch: { defaultMode: "readable", allowedModes: ["readable", "raw"] }, maxInlineContentChars: 3800 }, true],
  ];

  for (const [name, config, enabled] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "web-access-config-"));
    if (config) writeFileSync(join(dir, "web-search.json"), JSON.stringify(config));
    const log = freshLightpandaLog();
    const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
    const script = `
import { createJiti } from "jiti";
const jiti = createJiti(process.cwd() + "/config-test.mjs", { moduleCache: false });
const mod = await jiti.import("./index.ts");
const tools = [];
const calls = [];
const noop = () => undefined;
const pi = new Proxy({ tools, registerTool(t) { tools.push(t); }, on: noop, appendEntry: noop, registerCommand: noop, registerShortcut: noop, registerMessageRenderer: noop, registerProvider: noop, registerFlag: noop, getFlag: () => undefined, getActiveTools: () => [], getAllTools: () => [], setActiveTools: noop, sendMessage: noop, events: { on: noop, emit: noop } }, { get(t, p) { return p in t ? t[p] : noop; } });
mod.createWebAccessFacade((p) => p.registerTool({ name: "fetch_content", async execute(...args) { calls.push(args); return { content: [{ type: "text", text: "upstream" }], details: {} }; } }))(pi);
const tool = tools.find((t) => t.name === "web_access");
const result = await tool.execute("call", { op: "fetch", input: "https://93.184.216.34/article" }, undefined, undefined, { cwd: process.cwd() });
process.stdout.write(JSON.stringify({ upstreamCalls: calls.length, text: result.content[0].text }));
`;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: dir,
        PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
        PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
        FAKE_LIGHTPANDA_LOG: log,
        FAKE_LIGHTPANDA_BEHAVIOR: "success",
      },
      encoding: "utf8",
      timeout: 15000,
    });
    const result = JSON.parse(stdout);
    assert.equal(existsSync(log), enabled, name);
    assert.equal(result.upstreamCalls, enabled ? 0 : 1, name);
    assert.equal(result.text, enabled ? "# Fake Page\n\nFetched body." : "upstream", name);
  }
});

test("aborted signal falls back to upstream without spawning lightpanda", async () => {
  const log = freshLightpandaLog();
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute(...args) {
        calls.push(args);
        return { content: [{ type: "text", text: "aborted" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const controller = new AbortController();
  controller.abort();

  await withEnv({ PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_LOG: log }, () => facadeTool(pi).execute(
    "call-abort",
    { op: "fetch", input: "https://93.184.216.34/article" },
    controller.signal,
    undefined,
    { cwd: "C:/work" },
  ));

  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], controller.signal);
  assert.equal(readSpawnLog(log), null);
});

test("aborting a running lightpanda fetch falls back to upstream", async () => {
  const log = freshLightpandaLog();
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute(...args) {
        calls.push(args);
        return { content: [{ type: "text", text: "aborted fallback" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const controller = new AbortController();

  const pending = withEnv({
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_BEHAVIOR: "hang",
  }, () => facadeTool(pi).execute(
    "call-abort-running",
    { op: "fetch", input: "https://93.184.216.34/article" },
    controller.signal,
    undefined,
    { cwd: "C:/work" },
  ));
  for (let attempt = 0; attempt < 100 && !existsSync(log); attempt++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  controller.abort();
  const result = await pending;

  assert.equal(readSpawnLog(log) !== null, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], controller.signal);
  assert.equal(calls[0][2].aborted, true);
  assert.equal(result.content[0].text, "aborted fallback");
});

test("special URLs and extra fetch options stay on upstream without spawning lightpanda", async () => {
  const cases = [
    ["github repo", { url: "https://github.com/acme/widgets" }],
    ["github issue", { url: "https://github.com/acme/widgets/issues/12" }],
    ["github pull", { url: "https://github.com/acme/widgets/pull/34" }],
    ["youtube", { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }],
    ["pdf", { url: "https://93.184.216.34/doc.pdf" }],
    ["image", { url: "https://93.184.216.34/pic.png" }],
    ["video", { url: "https://93.184.216.34/clip.mp4" }],
    ["batch", { urls: ["https://93.184.216.34/a", "https://93.184.216.34/b"] }],
    ["mode raw", { url: "https://93.184.216.34/a", mode: "raw" }],
    ["auth", { url: "https://93.184.216.34/a", auth: true }],
    ["redirects", { url: "https://93.184.216.34/a", redirects: "same-origin" }],
    ["forceClone", { url: "https://93.184.216.34/a", forceClone: true }],
    ["prompt", { url: "https://93.184.216.34/a", prompt: "question" }],
    ["fields", { url: "https://93.184.216.34/a", fields: { name: "text" } }],
  ];

  for (const [name, params] of cases) {
    const log = freshLightpandaLog();
    const calls = [];
    const upstream = (pi) => {
      pi.registerTool({
        name: "fetch_content",
        async execute(...args) {
          calls.push(args);
          return { content: [{ type: "text", text: `upstream ${name}` }] };
        },
      });
    };
    const pi = createPi();
    createWebAccessFacade(upstream)(pi);

    const result = await withEnv({ PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_LOG: log }, () => facadeTool(pi).execute(
      "call-special",
      { op: "fetch", input: JSON.stringify(params) },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ));

    assert.equal(result.content[0].text, `upstream ${name}`, name);
    assert.equal(calls.length, 1, name);
    assert.deepEqual(calls[0][1], params, name);
    assert.equal(readSpawnLog(log), null, name);
  }
});

test("SSRF validation failures stay on upstream without spawning lightpanda", async () => {
  for (const url of ["http://127.0.0.1/secret", "http://localhost/secret"]) {
    const log = freshLightpandaLog();
    const calls = [];
    const upstream = (pi) => {
      pi.registerTool({
        name: "fetch_content",
        async execute(...args) {
          calls.push(args);
          return { content: [{ type: "text", text: "blocked internal" }], details: { error: "blocked internal" } };
        },
      });
    };
    const pi = createPi();
    createWebAccessFacade(upstream)(pi);

    const result = await withEnv({ PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath, FAKE_LIGHTPANDA_LOG: log }, () => facadeTool(pi).execute(
      "call-ssrf",
      { op: "fetch", input: url },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ));

    assert.equal(result.content[0].text, "blocked internal", url);
    assert.equal(calls.length, 1, url);
    assert.deepEqual(calls[0][1], { url }, url);
    assert.equal(readSpawnLog(log), null, url);
  }
});

test("lightpanda results are retrievable through the real facade get operation", async () => {
  const log = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const pi = createPi();
  extension(pi);
  const url = "https://93.184.216.34/article";
  const env = {
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_BEHAVIOR: "success",
  };

  const fetched = await withEnv(env, () => facadeTool(pi).execute(
    "call-fetch",
    { op: "fetch", input: url },
    undefined,
    undefined,
    { cwd: "C:/work" },
  ));
  assert.deepEqual(readSpawnLog(log), [
    "fetch",
    "--dump", "markdown",
    "--strip-mode", "clutter",
    "--fail-on-http-error",
    "--json",
    "--dump-max-bytes", "3800",
    "--wait-ms", "5000",
    "--terminate-ms", "15000",
    "--block-private-networks",
    url,
  ]);
  const journal = pi.entries.filter((entry) => entry.type === "custom" && entry.customType === "web-search-results");
  assert.equal(journal.length, 1);
  assert.equal(journal[0].data.id, fetched.details.responseId);
  assert.equal(journal[0].data.type, "fetch");

  storage.clearResults();
  assert.equal(storage.getResult(fetched.details.responseId), null);
  const restored = storage.loadSessionResults({ sessionManager: { getBranch: () => pi.entries } });
  assert.equal(restored.some((data) => data.id === fetched.details.responseId), true);

  const got = await withEnv(env, () => facadeTool(pi).execute(
    "call-get",
    { op: "get", input: JSON.stringify({ responseId: fetched.details.responseId, urlIndex: 0 }) },
    undefined,
    undefined,
    { cwd: "C:/work" },
  ));
  const text = got.content.map((item) => item.text ?? "").join("\n");
  assert.match(text, /Fake Page/);
  assert.match(text, /Fetched body\./);
});

test("facade releases held lightpanda results on session shutdown", async () => {
  const log = freshLightpandaLog();
  const cacheRoot = mkdtempSync(join(tmpdir(), "web-access-cache-"));
  const upstream = (pi) => {
    pi.registerTool({
      name: "fetch_content",
      async execute() {
        return { content: [{ type: "text", text: "upstream" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const fetched = await withEnv({
    PI_WEB_ACCESS_LIGHTPANDA_BIN: fakeLightpandaPath,
    PI_WEB_ACCESS_CACHE_ROOT: cacheRoot,
    FAKE_LIGHTPANDA_LOG: log,
    FAKE_LIGHTPANDA_BEHAVIOR: "success",
  }, () => facadeTool(pi).execute("call-held", { op: "fetch", input: "https://93.184.216.34/article" }, undefined, undefined, { cwd: "C:/work" }));
  const id = fetched.details.responseId;
  assert.ok(storage.getResult(id));
  assert.equal(pi.entries.filter((entry) => entry.customType === "web-search-results").length, 1);
  const shutdownHandlers = pi.handlers.get("session_shutdown") ?? [];
  assert.equal(shutdownHandlers.length, 1);
  for (const handler of shutdownHandlers) await handler();
  assert.equal(storage.getResult(id), null);
});

const { Value } = await jiti.import("typebox/value");

function prepare(args) {
  const pi = createPi();
  createWebAccessFacade((p) => p.registerTool({ name: "web_search", async execute() { return { content: [] }; } }))(pi);
  const tool = facadeTool(pi);
  return { prepared: tool.prepareArguments(args), valid: (value) => Value.Check(tool.parameters, value) };
}

test("prepareArguments infers an omitted op only from unambiguous fields", () => {
  const cases = [
    [{ responseId: "r-1" }, "get"],
    [{ responseId: "r-1", query: "q", url: "https://a.test" }, "get"],
    [{ url: "https://a.test" }, "fetch"],
    [{ urls: ["https://a.test"] }, "fetch"],
    [{ claim: "x" }, "check"],
    [{ claim: "x", queries: ["y"] }, "check"],
    [{ query: "x" }, "search"],
    [{ queries: ["x"] }, "search"],
    [{ input: '{"urls":["https://a.test"]}' }, "fetch"],
    [{ input: "https://a.test/page" }, "fetch"],
    [{ input: String.raw`C:\docs\paper.PDF` }, "fetch"],
    [{ input: "./paper.pdf" }, "fetch"],
    [{ input: "paper.pdf" }, "fetch"],
    [{ input: "docs/paper.pdf" }, "fetch"],
    [{ input: "latest Pi release notes" }, "search"],
    [{ input: "see paper.pdf" }, "search"],
    [{ input: { claim: "x" } }, "check"],
  ];
  for (const [args, op] of cases) {
    const { prepared, valid } = prepare(args);
    assert.equal(prepared.op, op, JSON.stringify(args));
    assert.ok(valid(prepared), JSON.stringify(prepared));
  }

  // Ambiguous or empty signals stay as-is and still fail schema validation.
  const ambiguous = [
    { url: "https://a.test", query: "x" },
    { claim: "x", url: "https://a.test" },
    { query: "x", input: "y" },
    { input: "https://a.test", query: "x" },
    { input: "" },
    { input: "{not json" },
    { input: '{"mode":"raw"}' },
    {},
  ];
  for (const args of ambiguous) {
    const { prepared, valid } = prepare(args);
    assert.deepEqual(prepared, args);
    assert.ok(!valid(prepared), JSON.stringify(args));
  }
});

test("prepareArguments stringifies an object input and keeps explicit values", () => {
  const { prepared, valid } = prepare({ op: "fetch", input: { urls: ["https://a.test"], mode: "raw" } });
  assert.deepEqual(prepared, { op: "fetch", input: '{"urls":["https://a.test"],"mode":"raw"}' });
  assert.ok(valid(prepared));

  const explicit = { op: "fetch", input: "latest news" };
  assert.deepEqual(prepare(explicit).prepared, explicit);
  const help = { op: "help", query: "x", input: "search" };
  assert.deepEqual(prepare(help).prepared, help);
  const unknown = { op: "bogus", query: "x" };
  assert.deepEqual(prepare(unknown).prepared, unknown);
  assert.ok(!prepare(unknown).valid(unknown));
  assert.equal(prepare(null).prepared, null);
  assert.deepEqual(prepare(["x"]).prepared, ["x"]);
});

test("prepareArguments moves top-level upstream fields into input", () => {
  const cases = [
    [{ op: "search", query: "x", numResults: 5 }, { query: "x", numResults: 5 }],
    [{ op: "fetch", url: "https://a.test" }, { url: "https://a.test" }],
    [{ query: "x", numResults: 5 }, { query: "x", numResults: 5 }],
    // JSON input merges with top-level fields that agree with it.
    [{ op: "search", input: '{"queries":["a"]}', numResults: 3 }, { queries: ["a"], numResults: 3 }],
    [{ op: "search", input: '{"numResults":2}', numResults: 2, includeContent: true }, { numResults: 2, includeContent: true }],
    // A plain string input becomes the primary field.
    [{ op: "search", input: "x", numResults: 5 }, { query: "x", numResults: 5 }],
    [{ op: "search", input: "x", query: "x", numResults: 5 }, { query: "x", numResults: 5 }],
    [{ op: "check", input: "claim text", fetchContent: true }, { claim: "claim text", fetchContent: true }],
    [{ op: "get", input: "r-1", findText: "needle" }, { responseId: "r-1", findText: "needle" }],
  ];
  for (const [args, expected] of cases) {
    const { prepared, valid } = prepare(args);
    assert.equal(prepared.op, args.op ?? "search");
    assert.deepEqual(Object.keys(prepared).sort(), ["input", "op"]);
    assert.deepEqual(JSON.parse(prepared.input), expected, JSON.stringify(args));
    assert.ok(valid(prepared));
  }

  // A plain string input conflicting with the top-level primary field is left untouched.
  const conflict = { op: "search", input: "x", query: "y", numResults: 5 };
  assert.deepEqual(prepare(conflict).prepared, conflict);
  // So is a top-level field disagreeing with JSON input (execute then rejects it).
  const jsonConflict = { op: "search", input: '{"numResults":2}', numResults: 9 };
  assert.deepEqual(prepare(jsonConflict).prepared, jsonConflict);
  const inferredConflict = { input: '{"query":"a"}', query: "b" };
  assert.deepEqual(prepare(inferredConflict).prepared, { ...inferredConflict, op: "search" });

  // Pure and idempotent.
  const original = { op: "search", query: "x", numResults: 5 };
  const snapshot = structuredClone(original);
  const { prepared } = prepare(original);
  assert.deepEqual(original, snapshot);
  assert.deepEqual(prepare(prepared).prepared, prepared);
});

test("prepared top-level fields reach the upstream tool and local PDFs", async () => {
  const calls = [];
  const upstream = (pi) => {
    pi.registerTool({
      name: "web_search",
      prepareArguments: (args) => ({ ...args, queries: args.queries && JSON.parse(args.queries) }),
      async execute(_callId, params) {
        calls.push(params);
        return { content: [{ type: "text", text: "ok" }] };
      },
    });
  };
  const pi = createPi();
  createWebAccessFacade(upstream)(pi);
  const tool = facadeTool(pi);
  await tool.execute("call-top", tool.prepareArguments({ query: "x", numResults: 5 }));
  assert.deepEqual(calls[0], { query: "x", numResults: 5, queries: undefined });

  const result = await tool.execute("call-pdf", tool.prepareArguments({ url: fixturePath, mode: "raw" }));
  assert.match(result.content[0].text, /Unsupported content type in raw mode/);
  const pdf = await tool.execute("call-pdf-2", tool.prepareArguments({ input: fixturePath }));
  assert.match(pdf.content[0].text, /Page 5\b/);

  // A top-level field that disagrees with input is rejected, never silently dropped.
  for (const args of [{ op: "search", input: '{"numResults":2}', numResults: 9 }, { op: "search", input: "x", query: "y" }]) {
    await assert.rejects(tool.execute("call-conflict", tool.prepareArguments(args)), /top-level \w+ disagrees with input/);
  }
  assert.equal(calls.length, 1);
});
