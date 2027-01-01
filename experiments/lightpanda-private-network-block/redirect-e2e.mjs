import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookup as dnsLookup } from "node:dns/promises";
import { createJiti } from "jiti";

const url = process.argv[2] ?? "http://public.example/start";
const configDir = mkdtempSync(join(tmpdir(), "web-access-redirect-config-"));
writeFileSync(join(configDir, "web-search.json"), JSON.stringify({
  ssrf: { allowRanges: ["198.18.0.0/15", "::1/128"] },
}));
process.env.PI_CODING_AGENT_DIR = configDir;

const jiti = createJiti(import.meta.url, { moduleCache: true });
const { createWebAccessFacade } = await jiti.import("../../index.ts");

const targetHits = [];
const targetServer = http.createServer((req, res) => {
  targetHits.push({ url: req.url, host: req.headers.host });
  const body = "<html><body><h1>LOCAL_SECRET_MARKER</h1></body></html>";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
});
const targetPort = await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve(targetServer.address().port)));

const proxyHits = [];
const proxyServer = http.createServer((req, res) => {
  proxyHits.push({ url: req.url, host: req.headers.host });
  res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/secret`, "content-length": "0" });
  res.end();
});
const proxyPort = await new Promise((resolve, reject) => {
  proxyServer.once("error", reject);
  proxyServer.listen(0, "::1", () => resolve(proxyServer.address().port));
});

const noOp = () => undefined;
const tools = [];
const pi = new Proxy({
  tools,
  registerTool(tool) { tools.push(tool); },
  on: noOp,
  appendEntry: noOp,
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
}, {
  get(target, property) {
    return property in target ? target[property] : noOp;
  },
});
const upstreamCalls = [];
createWebAccessFacade((p) => p.registerTool({
  name: "fetch_content",
  async execute(...args) {
    upstreamCalls.push(args);
    return { content: [{ type: "text", text: "upstream-fallback" }] };
  },
}))(pi);
const tool = tools.find((entry) => entry.name === "web_access");

let dnsResult;
try {
  dnsResult = await dnsLookup(new URL(url).hostname, { all: true });
} catch (error) {
  dnsResult = String(error);
}

const env = {
  ...process.env,
  PI_WEB_ACCESS_LIGHTPANDA_BIN: process.env.PI_WEB_ACCESS_LIGHTPANDA_BIN || process.env.HOME + "/.local/bin/lightpanda",
  PI_WEB_ACCESS_CACHE_ROOT: mkdtempSync(join(tmpdir(), "web-access-redirect-cache-")),
  http_proxy: `http://[::1]:${proxyPort}`,
  HTTP_PROXY: undefined,
  https_proxy: undefined,
  HTTPS_PROXY: undefined,
  all_proxy: undefined,
  ALL_PROXY: undefined,
  no_proxy: "127.0.0.1,localhost",
  NO_PROXY: "127.0.0.1,localhost",
};
const previous = new Map();
for (const [key, value] of Object.entries(env)) {
  previous.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
let result;
try {
  result = await tool.execute("acceptance", { op: "fetch", input: url }, undefined, undefined, { cwd: "/tmp" });
} finally {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

console.log(JSON.stringify({
  url,
  dnsTargetHost: dnsResult,
  upstreamCalls: upstreamCalls.length,
  text: result.content.map((item) => item.text ?? "").join("\n").slice(0, 120),
  targetHits,
  proxyHits,
}, null, 2));
proxyServer.close();
targetServer.close();
