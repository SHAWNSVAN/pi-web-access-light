import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: true });
const { createWebAccessFacade } = await jiti.import("../../index.ts");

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

process.env.PI_WEB_ACCESS_LIGHTPANDA_BIN = process.env.HOME + "/.local/bin/lightpanda";
const url = process.argv[2] ?? "https://example.com";
const startedAt = Date.now();
const result = await tool.execute("acceptance", { op: "fetch", input: url }, undefined, undefined, { cwd: "/tmp" });
console.log(JSON.stringify({
  url,
  upstreamCalls: upstreamCalls.length,
  elapsedMs: Date.now() - startedAt,
  title: result.details?.title,
  totalChars: result.details?.totalChars,
  mode: result.details?.mode,
  successful: result.details?.successful,
  textSnippet: result.content[0].text.slice(0, 120),
}, null, 2));
