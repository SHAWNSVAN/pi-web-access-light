// pi-web-access-lean: one provider-facing facade over the full pi-web-access runtime.
// Detailed operation schemas stay local and are disclosed only through `help`.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { parseGitHubUrl } from "pi-web-access/github-extract.ts";
import { parseGitHubIssuePrUrl } from "pi-web-access/github-issue-pr.ts";
import webAccess from "pi-web-access/index.ts";
import { extractPDFToMarkdown, isPDF, loadPDFConfig } from "pi-web-access/pdf-extract.ts";
import { loadFetchContentDomainPolicy, loadSsrfConfig, type SsrfConfig, validateRemoteUrl } from "pi-web-access/ssrf-protection.ts";
import { generateId, holdResults, releaseResults, storeFetchedContentResult } from "pi-web-access/storage.ts";
import { getMaxInlineContentChars, loadConfig, resolveFetchModeConfig } from "pi-web-access/web-tool-core.ts";
import { isYouTubeURL } from "pi-web-access/youtube-extract.ts";
import { Type } from "typebox";
const COLLAPSED_DISPLAY_SERVICE = Symbol.for(
  "@local/pi-collapsed-tools.display-service.v1",
);

type CollapsedDisplayTool = { name: string };
type CollapsedDisplayService = {
  readonly version: 1;
  decorate<T extends CollapsedDisplayTool>(tool: T): T;
};

function decorateWithCollapsedDisplay<T extends CollapsedDisplayTool>(tool: T): T {
  const services = globalThis as unknown as Record<PropertyKey, unknown>;
  const candidate = services[COLLAPSED_DISPLAY_SERVICE];
  if (!candidate || typeof candidate !== "object") return tool;
  const service = candidate as Partial<CollapsedDisplayService>;
  return service.version === 1 && typeof service.decorate === "function"
    ? service.decorate(tool)
    : tool;
}

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;

const ROUTES = {
  search: { toolName: "web_search", inputName: "query" },
  check: { toolName: "source_check", inputName: "claim" },
  fetch: { toolName: "fetch_content", inputName: "url" },
  get: { toolName: "get_search_content", inputName: "responseId" },
} as const;

type Operation = keyof typeof ROUTES;
type FacadeOperation = Operation | "help";

const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: ["search", "check", "fetch", "get", "help"],
  }),
  input: Type.Optional(Type.String({
    description: "Main query, claim, URL, local PDF path, or responseId; use a JSON object string for advanced parameters",
  })),
});

// Upstream 0.31+ hides its tools behind `web_enable` and toggles the active tool set,
// which changes the tool list mid-session and breaks prompt caching. The facade is
// always active, so drop the loader and never let upstream change active tools.
const UPSTREAM_LOADER = "web_enable";

function capturePi(
  pi: ExtensionAPI,
  tools: Map<string, CapturedTool>,
): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          if (tool.name !== UPSTREAM_LOADER) tools.set(tool.name, tool);
        };
      }
      if (property === "setActiveTools") return () => undefined;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function parseInput(input: string, inputName: string): Record<string, unknown> {
  if (!input.trimStart().startsWith("{")) return { [inputName]: input };

  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`web_access input is invalid JSON: ${reason}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("web_access advanced input must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

// Fields that identify an operation. `also` lists fields the upstream tool accepts besides its own
// (get_search_content takes query/url; source_check takes queries), so they do not make it ambiguous.
const SIGNALS: Record<Operation, { own: string[]; also: string[] }> = {
  get: { own: ["responseId"], also: ["query", "url"] },
  check: { own: ["claim"], also: ["queries"] },
  fetch: { own: ["url", "urls"], also: [] },
  search: { own: ["query", "queries"], also: [] },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inferOpFromFields(fields: Record<string, unknown>): Operation | undefined {
  const ops = Object.keys(SIGNALS) as Operation[];
  const known = new Set(ops.flatMap((op) => SIGNALS[op].own));
  const present = Object.keys(fields).filter((key) => known.has(key));
  const matches = ops.filter((op) => {
    const { own, also } = SIGNALS[op];
    return present.some((key) => own.includes(key))
      && present.every((key) => own.includes(key) || also.includes(key));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

// Pure string check, no filesystem access: execute still validates that a PDF exists.
function inferOpFromText(text: string): Operation {
  const isUrl = /^https?:\/\/\S+$/i.test(text);
  return isUrl || (isLocalPath(text) && extname(text).toLowerCase() === ".pdf") ? "fetch" : "search";
}

// Runs before schema validation. Models often omit `op`, pass `input` as an object, or put
// upstream fields at the top level; fix only what is unambiguous and leave the rest to validation.
function prepareFacadeArguments(args: unknown): any {
  if (!isRecord(args)) return args;
  const { op, input: rawInput, ...extra } = args;
  if (rawInput !== undefined && typeof rawInput !== "string" && !isRecord(rawInput)) return args;
  const input = isRecord(rawInput) ? JSON.stringify(rawInput) : rawInput;
  const base = input === rawInput ? args : { ...args, input };
  if (op === "help" || (op !== undefined && !(typeof op === "string" && Object.hasOwn(ROUTES, op)))) {
    return base;
  }

  const text = input?.trim() ?? "";
  const isJson = text.startsWith("{");
  const json = isJson ? parseJsonObject(text) : undefined;
  if (isJson && !json) return base; // invalid JSON: execute reports it
  const hasExtra = Object.keys(extra).length > 0;

  let route = op as Operation | undefined;
  if (route === undefined) {
    route = text && !json
      ? (hasExtra ? undefined : inferOpFromText(text))
      : inferOpFromFields({ ...json, ...extra });
    if (route === undefined) return base;
  }
  if (!hasExtra) return op === undefined ? { ...base, op: route } : base;

  const name = ROUTES[route].inputName;
  let merged: Record<string, unknown>;
  if (!text) merged = extra;
  else if (json) {
    // A top-level field that disagrees with input is not resolved silently: leave it for validation.
    if (Object.keys(extra).some((key) => Object.hasOwn(json, key) && !isDeepStrictEqual(json[key], extra[key]))) {
      return op === undefined ? { ...base, op: route } : base;
    }
    merged = { ...json, ...extra };
  }
  else if (name in extra && extra[name] !== input) return op === undefined ? { ...base, op: route } : base;
  else merged = { ...extra, [name]: input };
  return { op: route, input: JSON.stringify(merged) };
}

// Upstream result hints name its hidden tools, e.g.
// get_search_content({ responseId: "id", urlIndex: 0 }); point them at the facade.
// Only exact upstream hint forms are rewritten so fetched page text stays intact.
const RETRIEVAL_TOOL = ROUTES.get.toolName;
const GET_CALL = 'web_access op "get"';
const RETRIEVAL_CALL = new RegExp(`\\b${RETRIEVAL_TOOL}\\(\\{([^{}]*)\\}\\)`, "g");
const HINT_ARG = /^\s*(responseId|urlIndex|queryIndex|offset|limit):\s*("[\w-]*"|\d+)\s*$/;
const RETRIEVAL_PHRASES: Array<[RegExp, string]> = [
  [new RegExp(`\\bEnable ${RETRIEVAL_TOOL} to retrieve\\b`, "g"), `Enable ${GET_CALL} to retrieve`],
  [new RegExp(`\\buse ${RETRIEVAL_TOOL} findText or offset\\b`, "g"), `use ${GET_CALL} with findText or offset`],
  [new RegExp(`\\buse \`${RETRIEVAL_TOOL}\` with\\b`, "g"), `use ${GET_CALL} with`],
  [new RegExp(`\\bretrieval with ${RETRIEVAL_TOOL}\\b`, "g"), `retrieval with ${GET_CALL}`],
  // HTTP 404/410 guidance from upstream extract.ts.
  [new RegExp(`\\bUse ${ROUTES.search.toolName} to find the current URL\\b`, "g"), 'Use web_access op "search" to find the current URL'],
  [new RegExp(`\\bthen retry ${ROUTES.fetch.toolName} with it\\b`, "g"), 'then retry web_access op "fetch" with it'],
];

function facadeGetCall(match: string, body: string): string {
  const args: Record<string, unknown> = {};
  for (const part of body.split(",")) {
    const pair = part.match(HINT_ARG);
    if (!pair) return match;
    args[pair[1]] = JSON.parse(pair[2]);
  }
  return `web_access({ op: "get", input: '${JSON.stringify(args)}' })`;
}

function rewriteRetrievalHints(text: string): string {
  let rewritten = text.replace(RETRIEVAL_CALL, facadeGetCall);
  for (const [pattern, replacement] of RETRIEVAL_PHRASES) {
    rewritten = rewritten.replace(pattern, replacement);
  }
  return rewritten;
}

function withFacadeHints<T>(result: T): T {
  const content = (result as { content?: unknown })?.content;
  if (!Array.isArray(content)) return result;
  return {
    ...result,
    content: content.map((entry) =>
      entry?.type === "text" && typeof entry.text === "string"
        ? { ...entry, text: rewriteRetrievalHints(entry.text) }
        : entry),
  };
}

function helpResult(
  operation: string,
  tools: Map<string, CapturedTool>,
) {
  const route = ROUTES[operation as Operation];
  if (!route) {
    return {
      content: [{
        type: "text" as const,
        text: "Operations: search(query), check(claim), fetch(URL or local PDF), get(responseId). For advanced parameters, call help with input set to one operation name.",
      }],
      details: { operation: "help" },
    };
  }

  const tool = tools.get(route.toolName);
  if (!tool) throw new Error(`web_access could not find upstream tool: ${route.toolName}`);
  const text = [
    `${operation} routes to ${route.toolName}`,
    tool.description,
    "Advanced input must be a JSON object string matching this schema:",
    JSON.stringify(tool.parameters, null, 2),
  ].filter(Boolean).join("\n\n");
  return {
    content: [{ type: "text" as const, text }],
    details: { operation, toolName: route.toolName },
  };
}
interface LocalPDFInfo {
  absolutePath: string;
  sizeBytes: number;
}

function isLocalPath(trimmed: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^file:/i.test(trimmed)) return false;
  return trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("file:") ||
    trimmed.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    (extname(trimmed).toLowerCase() === ".pdf" && !/\s/.test(trimmed));
}

function resolveLocalPDF(input: string, cwd?: string): LocalPDFInfo | null {
  const trimmed = input.trim();
  if (!isLocalPath(trimmed)) return null;

  let filePath = trimmed;
  if (trimmed.startsWith("file:")) {
    try {
      filePath = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }

  if (extname(filePath).toLowerCase() !== ".pdf") return null;

  const absolutePath = resolve(cwd ?? process.cwd(), filePath);
  if (!existsSync(absolutePath)) {
    throw new Error(`File not found: ${absolutePath}`);
  }
  const stat = statSync(absolutePath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${absolutePath}`);
  }
  return { absolutePath, sizeBytes: stat.size };
}

function localPDFError(error: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${error}` }],
    details: { error },
  };
}

function localPDFMode(parsed: Record<string, unknown>):
  | { mode: "readable" | "raw" | "answer" | "extract" }
  | { error: ReturnType<typeof localPDFError> } {
  const fetchModes = resolveFetchModeConfig(loadConfig());
  const requested = parsed.mode;
  if (requested !== undefined &&
    requested !== "readable" && requested !== "raw" && requested !== "answer" && requested !== "extract") {
    return { error: localPDFError('mode must be "readable", "raw", "answer", or "extract"') };
  }
  const mode = requested === undefined ? fetchModes.defaultMode : requested;
  if (!fetchModes.allowedModes.includes(mode)) {
    return { error: localPDFError(`Fetch mode "${mode}" is disabled by fetch.allowedModes.`) };
  }
  if (mode === "raw") {
    return { error: localPDFError("Unsupported content type in raw mode: application/pdf") };
  }
  if (mode === "extract" && parsed.fields === undefined) {
    return { error: localPDFError("mode extract requires fields") };
  }
  if (mode !== "extract" && parsed.fields !== undefined) {
    return { error: localPDFError("fields requires mode extract") };
  }
  if (mode === "answer" && !(typeof parsed.prompt === "string" && parsed.prompt.trim())) {
    return { error: localPDFError("mode answer requires prompt") };
  }
  return { mode };
}

function localPDFGetCall(responseId: string, offset = 0): string {
  return `web_access({ op: "get", input: '${JSON.stringify({ responseId, urlIndex: 0, offset })}' })`;
}

function localPDFPreview(content: string, maxChars: number, responseId: string): { text: string; endOffset: number } {
  const hintFor = (end: number) =>
    `\n\n---\nShowing chars 0-${end} of ${content.length}. Use ${localPDFGetCall(responseId, end)} for the next slice.`;
  let endOffset = Math.min(content.length, maxChars);
  let hint = hintFor(endOffset);
  while (endOffset > 0 && endOffset + hint.length > maxChars) {
    endOffset -= endOffset + hint.length - maxChars;
    hint = hintFor(endOffset);
  }
  return { text: content.slice(0, endOffset) + hint, endOffset };
}

function withLocalPDFMimeType<T>(result: T, local: boolean): T {
  if (!local) return result;
  const details = (result as { details?: unknown })?.details;
  if (!isRecord(details) || details.error) return result;
  return { ...result, details: { ...details, mimeType: "application/pdf" } };
}

async function executeLocalPDF(
  url: string,
  localPdf: LocalPDFInfo,
  signal: AbortSignal | undefined,
  publish: (data: StoredFetchResult) => void,
) {
  const pdfConfig = loadPDFConfig();
  if (!pdfConfig.enabled) {
    return localPDFError("PDF extraction is disabled by pdf.enabled");
  }

  const maxBytes = pdfConfig.maxSizeMB * 1024 * 1024;
  if (localPdf.sizeBytes > maxBytes) {
    return localPDFError(`PDF exceeds configured pdf.maxSizeMB limit (${pdfConfig.maxSizeMB} MB)`);
  }

  if (signal?.aborted) {
    return {
      content: [{ type: "text" as const, text: "Error: Request was aborted." }],
      details: { error: "Request was aborted" },
    };
  }

  const fileBuffer = readFileSync(localPdf.absolutePath);
  const buffer = fileBuffer.buffer.slice(
    fileBuffer.byteOffset,
    fileBuffer.byteOffset + fileBuffer.byteLength,
  );

  let result: Awaited<ReturnType<typeof extractPDFToMarkdown>>;
  try {
    result = await extractPDFToMarkdown(buffer, localPdf.absolutePath, { signal });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text" as const, text: `Error: PDF extraction failed: ${message}` }],
      details: { error: `PDF extraction failed: ${message}` },
    };
  }

  const fullContent = `PDF extracted and saved to: ${result.outputPath}\n\n${result.content}`;
  const responseId = generateId();
  const stored = storeFetchedContentResult(responseId, {
    id: responseId,
    type: "fetch",
    timestamp: Date.now(),
    urls: [{ url, title: result.title, content: fullContent, error: null }],
  });
  publish(stored);

  const maxInline = getMaxInlineContentChars(loadConfig());
  const truncated = fullContent.length > maxInline;
  const preview = truncated ? localPDFPreview(fullContent, maxInline, responseId) : undefined;
  const content = truncated
    ? [{ type: "text" as const, text: preview!.text }]
    : [
      { type: "text" as const, text: fullContent },
      {
        type: "text" as const,
        text: `\n---\nFull content is stored as responseId "${responseId}". Use ${localPDFGetCall(responseId)} to retrieve it.`,
      },
    ];

  return {
    content,
    structuredContent: {
      responseId,
      urls: [{ url, title: result.title, content: fullContent, error: null, mimeType: "application/pdf" }],
    },
    details: {
      urls: [url],
      urlCount: 1,
      successful: 1,
      totalChars: fullContent.length,
      title: result.title,
      outputPath: result.outputPath,
      responseId,
      truncated,
      hasImage: false,
      imageCount: 0,
      mode: "readable",
      mimeType: "application/pdf",
      ...(preview ? { shownChars: preview.endOffset } : {}),
    },
  };
}

const LIGHTPANDA_DUMP_MAX_BYTES = 3800;
const LIGHTPANDA_TRUNCATED_MARKER = "[truncated]";
const LIGHTPANDA_ARGS = [
  "fetch",
  "--dump", "markdown",
  "--strip-mode", "clutter",
  "--fail-on-http-error",
  "--json",
  "--dump-max-bytes", String(LIGHTPANDA_DUMP_MAX_BYTES),
  "--wait-ms", "5000",
  "--terminate-ms", "15000",
] as const;

function lightpandaArgs(allowRanges: readonly string[]): string[] {
  const exemptions = allowRanges.flatMap((range) => {
    const version = isIP(range);
    const suffix = version === 4 ? "/32" : version === 6 ? "/128" : "";
    return ["--block-cidrs", `-${range}${suffix}`];
  });
  return [...LIGHTPANDA_ARGS, "--block-private-networks", ...exemptions];
}

const LIGHTPANDA_TIMEOUT_MS = 25_000;
const LIGHTPANDA_MAX_BUFFER = 1024 * 1024;
const HTML_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const DIRECT_MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico", ".tiff", ".tif",
  ".mp4", ".m4v", ".mov", ".webm", ".avi", ".mkv", ".mpeg", ".mpg", ".wmv", ".flv", ".3gp", ".3gpp",
]);

type LightpandaJson = {
  url?: unknown;
  title?: unknown;
  headers?: unknown;
  content?: unknown;
  error?: unknown;
};
type StoredFetchResult = ReturnType<typeof storeFetchedContentResult>;

function resolveLightpandaTimeout(): number {
  const raw = process.env.PI_WEB_ACCESS_LIGHTPANDA_TIMEOUT_MS?.trim();
  if (!raw) return LIGHTPANDA_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : LIGHTPANDA_TIMEOUT_MS;
}

function lightpandaConfigAllows(): boolean {
  try {
    const config = loadConfig();
    const mode = resolveFetchModeConfig(config);
    return mode.defaultMode === "readable"
      && mode.allowedModes.includes("readable")
      && getMaxInlineContentChars(config) >= LIGHTPANDA_DUMP_MAX_BYTES;
  } catch {
    return false;
  }
}

function resolveLightpandaBin(): string {
  const override = process.env.PI_WEB_ACCESS_LIGHTPANDA_BIN?.trim();
  if (override) return override;
  const local = join(homedir(), ".local", "bin", "lightpanda");
  if (existsSync(local)) return local;
  return "lightpanda";
}

function isLightpandaEligible(parsed: Record<string, unknown>): boolean {
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "url" || typeof parsed.url !== "string") return false;
  const rawUrl = parsed.url;
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (parseGitHubUrl(rawUrl) || parseGitHubIssuePrUrl(rawUrl) || isYouTubeURL(rawUrl).isYouTube || isPDF(rawUrl)) return false;
  return !DIRECT_MEDIA_EXTENSIONS.has(extname(url.pathname).toLowerCase());
}

async function resolveLightpandaSsrf(url: string): Promise<SsrfConfig | undefined> {
  try {
    const ssrf = loadSsrfConfig();
    const domainPolicy = loadFetchContentDomainPolicy();
    await validateRemoteUrl(url, {
      allowRanges: ssrf.allowRanges,
      trustEnvProxy: ssrf.trustEnvProxy,
      domainPolicy,
    });
    return ssrf;
  } catch {
    return undefined;
  }
}

function runLightpanda(bin: string, url: string, allowRanges: readonly string[], signal?: AbortSignal): Promise<LightpandaJson | null> {
  return new Promise((resolveRun) => {
    try {
      execFile(
        bin,
        [...lightpandaArgs(allowRanges), url],
        {
          encoding: "utf8",
          timeout: resolveLightpandaTimeout(),
          maxBuffer: LIGHTPANDA_MAX_BUFFER,
          env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: "true" },
          ...(signal ? { signal } : {}),
        },
        (error, stdout) => {
          if (error) {
            resolveRun(null);
            return;
          }
          const raw = typeof stdout === "string" ? stdout.trim() : "";
          if (!raw) {
            resolveRun(null);
            return;
          }
          try {
            const parsed: unknown = JSON.parse(raw);
            resolveRun(isRecord(parsed) ? parsed : null);
          } catch {
            resolveRun(null);
          }
        },
      );
    } catch {
      resolveRun(null);
    }
  });
}

function lightpandaTitle(markdown: string, url: string): string {
  const heading = markdown.split(/\r?\n/, 20).find((line) => /^#{1,6}\s+\S/.test(line));
  return heading ? heading.replace(/^#{1,6}\s+/, "").trim() : url;
}

function lightpandaContentType(headers: unknown): string {
  if (!Array.isArray(headers)) return "";
  for (const header of headers) {
    if (!isRecord(header)) continue;
    if (typeof header.name === "string" && header.name.toLowerCase() === "content-type" && typeof header.value === "string") {
      return header.value.split(";", 1)[0].trim().toLowerCase();
    }
  }
  return "";
}

function acceptsLightpandaJson(url: string, json: LightpandaJson): { markdown: string; title: string; truncated: boolean } | undefined {
  if (json.error) return undefined;
  if (typeof json.content !== "string") return undefined;
  const rawMarkdown = json.content.trim();
  if (!rawMarkdown) return undefined;
  if (typeof json.url !== "string" || !json.url) return undefined;
  let finalUrl: URL;
  try {
    finalUrl = new URL(json.url);
  } catch {
    return undefined;
  }
  if (finalUrl.href !== new URL(url).href) return undefined;
  if (!HTML_CONTENT_TYPES.has(lightpandaContentType(json.headers))) return undefined;
  const truncated = rawMarkdown.endsWith(LIGHTPANDA_TRUNCATED_MARKER);
  const markdown = truncated
    ? `${rawMarkdown}\nOnly the first ${LIGHTPANDA_DUMP_MAX_BYTES} bytes were saved; the remaining content was not saved.`
    : rawMarkdown;
  const title = typeof json.title === "string" && json.title.trim() ? json.title.trim() : lightpandaTitle(markdown, url);
  return { markdown, title, truncated };
}

function buildLightpandaResult(url: string, markdown: string, title: string, truncated: boolean, publish: (data: StoredFetchResult) => void) {
  const responseId = generateId();
  const entry = { url, title, content: markdown, error: null };
  const stored = storeFetchedContentResult(responseId, {
    id: responseId,
    type: "fetch",
    timestamp: Date.now(),
    urls: [entry],
  });
  publish(stored);
  const hint = truncated
    ? `\n---\nOnly the first ${LIGHTPANDA_DUMP_MAX_BYTES} bytes were saved as responseId "${responseId}". Use get_search_content({ responseId: "${responseId}", urlIndex: 0, offset: 0 }) to read the saved portion.`
    : `\n---\nFull content is stored as responseId "${responseId}". Use get_search_content({ responseId: "${responseId}", urlIndex: 0, offset: 0 }) to retrieve it.`;
  return {
    content: [
      { type: "text" as const, text: markdown },
      { type: "text" as const, text: hint },
    ],
    structuredContent: {
      responseId,
      urls: [{ url, title, content: markdown, error: null }],
    },
    details: {
      urls: [url],
      urlCount: 1,
      successful: 1,
      totalChars: markdown.length,
      title,
      responseId,
      truncated,
      hasImage: false,
      imageCount: 0,
      mode: "readable",
    },
  };
}

async function tryLightpandaFetch(
  url: string,
  signal: AbortSignal | undefined,
  publish: (data: StoredFetchResult) => void,
) {
  if (signal?.aborted) return undefined;
  if (!lightpandaConfigAllows()) return undefined;
  const ssrf = await resolveLightpandaSsrf(url);
  if (!ssrf) return undefined;
  if (signal?.aborted) return undefined;
  const json = await runLightpanda(resolveLightpandaBin(), url, ssrf.allowRanges, signal);
  if (!json || signal?.aborted) return undefined;
  const accepted = acceptsLightpandaJson(url, json);
  if (!accepted) return undefined;
  return buildLightpandaResult(url, accepted.markdown, accepted.title, accepted.truncated, publish);
}

export function createWebAccessFacade(
  upstream: UpstreamExtension = webAccess,
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));
    const ownedResults = new Set<string>();
    const publishResult = (data: StoredFetchResult): void => {
      if (!ownedResults.has(data.id)) {
        ownedResults.add(data.id);
        holdResults([data.id]);
      }
      pi.appendEntry("web-search-results", data);
    };
    pi.on("session_shutdown", () => {
      if (ownedResults.size === 0) return;
      releaseResults(ownedResults);
      ownedResults.clear();
    });
    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, unknown, unknown> = {
      name: "web_access",
      label: "Web Access",
      description: "Search, verify, fetch web or local PDF content, or continue results through one router. Use help for advanced parameters.",
      promptGuidelines: [
        "web_access: input is the query, claim, URL, local PDF path, or responseId for search, check, fetch, or get. Pass a JSON object string for batch or advanced parameters; use help only when fields are unclear.",
      ],
      parameters: FACADE_PARAMETERS,
      prepareArguments: prepareFacadeArguments,
      async execute(callId, params, signal, onUpdate, ctx) {
        if (params.op === "help") {
          return helpResult((params.input ?? "").trim(), tools);
        }

        // prepareArguments merges every top-level field into input except one that disagrees with it.
        const stray = Object.keys(params).filter((key) => key !== "op" && key !== "input");
        if (stray.length > 0) {
          throw new Error(`web_access: top-level ${stray.join(", ")} disagrees with input; pass each value once, inside input`);
        }
        const route = ROUTES[params.op];
        if (!route) {
          throw new Error(`web_access operation is not implemented: ${params.op}`);
        }
        const parsed = parseInput(params.input ?? "", route.inputName);
        let localPdfForUpstream = false;
        if (params.op === "fetch") {
          const batchUrls = Array.isArray(parsed.urls) && parsed.urls.length > 0;
          if (!batchUrls && typeof parsed.url === "string") {
            const localPdf = resolveLocalPDF(parsed.url, ctx?.cwd);
            if (localPdf) {
              const modeResult = localPDFMode(parsed);
              if ("error" in modeResult) return modeResult.error;
              if (modeResult.mode === "readable") {
                return executeLocalPDF(parsed.url, localPdf, signal, publishResult);
              }
              parsed.url = localPdf.absolutePath;
              localPdfForUpstream = true;
            }
          } else if (batchUrls) {
            let foundLocal = false;
            parsed.urls = (parsed.urls as unknown[]).map((entry) => {
              if (typeof entry !== "string") return entry;
              const localPdf = resolveLocalPDF(entry, ctx?.cwd);
              if (!localPdf) return entry;
              foundLocal = true;
              return localPdf.absolutePath;
            });
            if (foundLocal) {
              const modeResult = localPDFMode(parsed);
              if ("error" in modeResult) return modeResult.error;
              localPdfForUpstream = true;
            }
          }
          if (isLightpandaEligible(parsed)) {
            const result = await tryLightpandaFetch(parsed.url as string, signal, publishResult);
            if (result) return withFacadeHints(result);
          }
        }
        const tool = tools.get(route.toolName);
        if (!tool) {
          throw new Error(`web_access could not find upstream tool: ${route.toolName}`);
        }
        const args = tool.prepareArguments ? tool.prepareArguments(parsed) : parsed;
        return withFacadeHints(withLocalPDFMimeType(await tool.execute(
          callId,
          args,
          signal,
          onUpdate,
          ctx,
        ), localPdfForUpstream));
      },
    };
    pi.registerTool(decorateWithCollapsedDisplay(facadeTool));
  };
}

export default createWebAccessFacade();
