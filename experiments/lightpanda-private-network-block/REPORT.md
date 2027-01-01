# Lightpanda 私网限制验收（方案 1）

- 日期：2027-01-02
- Base commit：`deec52d0d1a9e5e81dbc86fba51dfb8baa37bf80`
- 实施 worktree：`/Users/svan/orca/workspaces/pi-web-access-light/bug-patrol-batch3-web-fix`
- 本机环境：Clash Verge / Mihomo 运行中，TUN + fake-IP（`fake-ip-range: 198.18.0.1/16`），当前 `~/.pi/agent/web-search.json` 仅含 `ssrf.allowRanges: ["198.18.0.0/15"]`、`toolExposure: "deferred"`。验证前后配置文件 SHA-256 未变。
- Lightpanda：`1.0.10`（`~/.local/bin/lightpanda`）

## 改动

- Lightpanda fetch 参数固定追加 `--block-private-networks`。
- 按 `ssrf.allowRanges` 动态追加 `--block-cidrs -<range>` 豁免；真实 1.0.10 对裸 IP 不接受（`InvalidCidr`），因此裸 IPv4/IPv6 分别规范化为 `/32`、`/128`，带前缀的 CIDR 原样传入。
- `resolveLightpandaSsrf` 一次读取配置并同时用于上游 SSRF/domainPolicy 校验与 Lightpanda 参数，保留原有校验、redirect 回退、上游回退和 #1/#3–4 行为。

## 真实 CLI 语法核验

- `lightpanda fetch --help`：`--block-private-networks` 为布尔开关；`--block-cidrs <CIDR>` 可重复，前缀 `-` 表示豁免，可与 `--block-private-networks` 组合。
- 实测 `-198.18.0.0/15`、`-10.0.0.7/32`、`-::1/128`、`-fd00::/8` 被接受；`-198.18.1.49`（裸 IP）返回 `InvalidCidr`。

## 验收结果

### 1. 正常 Clash fake-IP 抓取（真实 Lightpanda + 只读主机配置）

命令：`node experiments/lightpanda-private-network-block/acceptance-example.mjs`
结果：`after-example.json`（基线：`baseline-example.json`）

- `https://example.com` → HTTP 200，`title: Example Domain`，`totalChars: 957`，`mode: readable`，`upstreamCalls: 0`。
- 基线同条件同样 `upstreamCalls: 0`；修复未破坏正常 fake-IP 抓取。

### 2. 公开页面 302 到回环（真实 Lightpanda，隔离 IPv6 代理）

命令：`node experiments/lightpanda-private-network-block/redirect-e2e.mjs`
结果：`after-redirect.json`（同条件基线：`baseline-redirect.json`）

- 临时配置 `ssrf.allowRanges: ["198.18.0.0/15", "::1/128"]`（`::1/128` 仅用于允许隔离代理自身；未改主机配置）。
- `http://public.example/start` 解析为 `198.18.1.58`，经隔离代理 302 到 `http://127.0.0.1:<port>/secret`。
- 基线（`deec52d`）：本地目标命中 `/secret`（`targetHits.length === 1`）。
- 修复后：`targetHits: []`，代理只收到初始 `/start`，Lightpanda 因私网封锁无法连接回环，插件回退上游（`upstreamCalls: 1`）。
- `tests/lightpanda-network.test.mjs` 中同名回归用例同时验证：allowRanges 豁免实际放行（初始服务收到请求且不回退上游）与 302 到 `127.0.0.1` 本地零命中。

### 3. argv 映射回归

- `tests/facade.test.mjs` 现有 Lightpanda argv 断言更新为包含 `--block-private-networks`。
- 新增用例：配置 `allowRanges: ["198.18.0.0/15", "10.0.0.7", "fd00::1"]`，假 Lightpanda 记录完整 argv，断言依次出现 `--block-private-networks`、`--block-cidrs -198.18.0.0/15`、`--block-cidrs -10.0.0.7/32`、`--block-cidrs -fd00::1/128`。

### 4. 普通目标策略与全量检查

- 同条件复跑上游策略矩阵 `01-policy-matrix.mjs`，输出与基线 `experiments/ssrf-target-policy-verification/01-policy-matrix.json` 完全一致（`diff` 退出 0）。
- `npm run check`：typecheck 通过；37/37 测试通过（含真实 Lightpanda 网络用例），见 `npm-check.txt`。

## 已知限制（未覆盖）

- Clash TUN fake-IP 下，任意 hostname（包括真实 DNS 指向私网/回环的 hostname，如 `127.0.0.1.sslip.io`）在本地解析为 `198.18.x.x`；为保留正常公网抓取而豁免 `198.18.0.0/15` 后，Lightpanda 无法仅凭解析地址区分该 hostname 的真实目标是公网还是私网。基线报告已记录该环境当前未验证 `127.0.0.1.sslip.io` 能到达本地服务，本修复不改主机网络/Clash 规则，因此仍无法承诺覆盖此场景。
- 用户显式把内网/回环 CIDR 写入 `ssrf.allowRanges` 时，该范围会同时获得上游校验与 Lightpanda `--block-cidrs` 豁免；这是保留既有用户允许范围的预期行为。
- 隔离重定向脚本使用临时配置与 `::1` 代理；真实 Clash TUN 环境无本地 HTTP 代理，故未在主机配置上直接复测“公网 302 到回环”外网源。
- `trustEnvProxy`、curl 传输、认证抓取、IPv6 fake-IP 豁免、`fetchContent.domainPolicy` / `redirects` 主机未配置项沿用基线报告的覆盖边界，本修复未改动其上游逻辑。
- 真实 Lightpanda 网络回归用例在找不到 `lightpanda` 二进制时会跳过。
