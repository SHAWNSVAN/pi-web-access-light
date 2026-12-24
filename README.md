<div align="center">

# pi-web-access-lean

**Search, check and fetch the web from Pi, through one small tool.**

[简体中文](https://github.com/SHAWNSVAN/pi-web-access-light/blob/main/README_zh-CN.md) · Full setup: [My Lean Pi Setup](https://github.com/kunkun9527/my-lean-pi-setup)

</div>

<!-- token-benchmark:summary:start -->
<p align="center"><img src="assets/chart.svg" alt="Always-on context: 1,161 tokens upstream, 153 Lean, 86.8% less" width="800"></p>
<!-- token-benchmark:summary:end -->

A lean version of [`pi-web-access`](https://github.com/nicobailon/pi-web-access). It runs the upstream `0.48.0` engine as-is and folds its four tools into one `web_access` tool with a short schema.

## Install

```bash
pi install npm:@shawn-svan/pi-web-access-light
```

Requires Pi `>=0.84.1`, Node.js `>=22.19.0`, and optionally local [lightpanda](https://github.com/lightpanda-io/browser) (tested with 1.0.10) for plain page fetches. Don't install it alongside upstream or another `pi-web-access` wrapper, or the tools get registered twice.

## Compared with upstream

**Kept**: web search, result pagination, source checking and page fetching, all from upstream's engine.

**Trimmed**:

- `web_search`, `source_check`, `fetch_content` and `get_search_content` become one `web_access` tool.
- Everyday calls take a plain string `input`; full schemas and advanced parameters stay out of the prompt until the model asks with `help`.

**Added**:

- **Local PDFs**: `op: "fetch"` reads local PDF files (`R:/doc.pdf`, Windows paths, `file:///...` and relative paths), which upstream's SSRF guard blocks. The extracted Markdown is saved locally with page and character counts.
- **Local lightpanda fetch**: plain single-URL `http(s)` fetches use local `lightpanda` with `fetch --dump markdown --strip-mode clutter --fail-on-http-error --json --dump-max-bytes 3800 --wait-ms 5000 --terminate-ms 15000 <url>` with `LIGHTPANDA_DISABLE_TELEMETRY=true` after upstream SSRF/domain validation. The JSON `content` is returned only for HTML/XHTML pages whose final URL matches the requested URL with no error; media content types, redirects, JSON errors, or empty content fall back to upstream `fetch_content` for per-hop SSRF validation. Any spawn error, non-zero exit, timeout/abort (default 25s, override with `PI_WEB_ACCESS_LIGHTPANDA_TIMEOUT_MS`), or empty output also falls back upstream. It runs only when upstream fetch config defaults to readable mode and `maxInlineContentChars >= 3800`. GitHub, YouTube, PDFs, image/video links, batches, and calls with extra options stay on upstream. The binary is `PI_WEB_ACCESS_LIGHTPANDA_BIN`, then `~/.local/bin/lightpanda`, then `lightpanda` on `PATH`.
- **Forgiving arguments**: a missing `op` is inferred from unambiguous fields (`responseId`, `url`/`urls`, `claim`, `query`/`queries`, or a bare URL/PDF path versus plain text). An object `input` is serialized, and upstream fields placed at the top level are merged into `input`; a field that disagrees with `input` is rejected, never silently dropped.

## Usage

The model sees one tool, `web_access`:

| `op` | Purpose | `input` |
| --- | --- | --- |
| `search` | Search the web | Query |
| `check` | Check a claim or source | Claim |
| `fetch` | Fetch a URL or local PDF | URL or PDF path |
| `get` | Continue a stored result | Response ID |
| `help` | Show full parameters | Operation name |

```json
{ "op": "search", "input": "Pi coding agent extensions" }
```

For batches or advanced parameters, pass a JSON object encoded as the `input` string.

## Token comparison

<!-- token-benchmark:benchmark:start -->
With only this extension enabled, what the model reads on every turn:

| Variant | Breakdown | Total |
| --- | --- | ---: |
| Lean `@shawn-svan/pi-web-access-light@0.49.0` | `web_access` (153) | **153** |
| Upstream `pi-web-access@0.49.0` | `web_search` (337) + `source_check` (225) + `fetch_content` (372) + `get_search_content` (227) | **1,161** |

<sub>Method: Pi 1.4.0, each variant measured in its own temporary process with an empty working directory and configuration. Built-in tools, skills, context files, session history, user messages, other extensions, runtime UI and slash commands are not counted; `before_agent_start` additions are. Tokens are estimated as `ceil(characters / 4)`, not billed tokens.</sub>
<!-- token-benchmark:benchmark:end -->

## Development

```bash
npm ci
npm run check
```

## License

MIT. The runtime comes from [`pi-web-access`](https://github.com/nicobailon/pi-web-access) (MIT).
