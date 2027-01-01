import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createJiti } from "jiti";

const configDir = mkdtempSync(join(tmpdir(), "web-access-lightpanda-network-config-"));
writeFileSync(join(configDir, "web-search.json"), JSON.stringify({
  ssrf: { allowRanges: ["::1/128"] },
}));
process.env.PI_CODING_AGENT_DIR = configDir;

function findLightpanda() {
  const override = process.env.PI_WEB_ACCESS_LIGHTPANDA_BIN?.trim();
  if (override) return existsSync(override) ? override : null;
  const local = join(homedir(), ".local", "bin", "lightpanda");
  if (existsSync(local)) return local;
  const executable = process.platform === "win32" ? "lightpanda.exe" : "lightpanda";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, executable);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const lightpandaBin = findLightpanda();
const jiti = createJiti(import.meta.url, { moduleCache: true });
const extensionModule = await jiti.import("../index.ts");
const { createWebAccessFacade } = extensionModule;

function createPi(tools) {
  const noOp = () => undefined;
  return new Proxy(
    {
      tools,
      registerTool(tool) {
        tools.push(tool);
      },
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
    },
    {
      get(target, property) {
        return property in target ? target[property] : noOp;
      },
    },
  );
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

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

async function fetchWithLightpanda(url) {
  const upstreamCalls = [];
  const tools = [];
  const pi = createPi(tools);
  createWebAccessFacade((p) => {
    p.registerTool({
      name: "fetch_content",
      async execute(...args) {
        upstreamCalls.push(args);
        return { content: [{ type: "text", text: "upstream-fallback" }] };
      },
    });
  })(pi);
  const tool = tools.find((entry) => entry.name === "web_access");
  const result = await withEnv({
    PI_WEB_ACCESS_LIGHTPANDA_BIN: lightpandaBin,
    PI_WEB_ACCESS_CACHE_ROOT: mkdtempSync(join(tmpdir(), "web-access-lightpanda-network-cache-")),
    HTTP_PROXY: undefined,
    http_proxy: undefined,
    HTTPS_PROXY: undefined,
    https_proxy: undefined,
    ALL_PROXY: undefined,
    all_proxy: undefined,
    NO_PROXY: undefined,
    no_proxy: undefined,
  }, () => tool.execute("call-lightpanda-network", { op: "fetch", input: url }, undefined, undefined, { cwd: tmpdir() }));
  return {
    text: result.content.map((item) => item.text ?? "").join("\n"),
    upstreamCalls: upstreamCalls.length,
  };
}

test(
  "lightpanda honors allowRanges exemptions and blocks redirects to loopback",
  { skip: lightpandaBin ? false : "lightpanda 1.0.10 binary not available" },
  async (t) => {
    const targetHits = [];
    const targetServer = http.createServer((req, res) => {
      targetHits.push(req.url);
      const body = "<html><body><h1>Local Secret</h1></body></html>";
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
    });
    const targetPort = await listen(targetServer, "127.0.0.1");

    const sourceHits = [];
    const sourceServer = http.createServer((req, res) => {
      sourceHits.push(req.url);
      if (req.url === "/redirect") {
        res.writeHead(302, {
          location: `http://127.0.0.1:${targetPort}/secret`,
          "content-length": "0",
        });
        res.end();
        return;
      }
      const body = "<html><head><title>Allowed Page</title></head><body><h1>Allowed Page</h1><p>Exemption works.</p></body></html>";
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(body),
      });
      res.end(body);
    });
    let sourcePort;
    try {
      sourcePort = await listen(sourceServer, "::1");
    } catch {
      targetServer.close();
      sourceServer.close();
      t.skip("IPv6 loopback is unavailable");
      return;
    }
    t.after(() => {
      targetServer.close();
      sourceServer.close();
    });

    const allowed = await fetchWithLightpanda(`http://[::1]:${sourcePort}/allowed`);
    assert.equal(allowed.upstreamCalls, 0);
    assert.match(allowed.text, /Allowed Page/);
    assert.match(allowed.text, /Exemption works\./);
    assert.deepEqual(sourceHits, ["/allowed"]);
    assert.deepEqual(targetHits, []);

    const redirected = await fetchWithLightpanda(`http://[::1]:${sourcePort}/redirect`);
    assert.equal(redirected.upstreamCalls, 1);
    assert.equal(redirected.text, "upstream-fallback");
    assert.deepEqual(sourceHits, ["/allowed", "/redirect"]);
    assert.deepEqual(targetHits, []);
  },
);
