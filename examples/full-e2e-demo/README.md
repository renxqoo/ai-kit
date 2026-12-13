# Full End-to-End Example (`full-e2e-demo`)

完全自包含、零外部依赖的可运行测试示例，内置本地 **OAuth 2.1 授权服务 + 动态工具网关 + 多租户 Remote HTTP MCP + 混合模式 CLI**，开箱即可验证：

- OAuth 2.1 登录（浏览器 PKCE `S256` / 设备码 RFC 8628 / Token 自动刷新 / RFC 7009 登出撤销）
- 按账号动态获取支持的 Tool 列表（`tools`、`describe`、后台热更新 `reports.summary`）
- 获取业务内容（统一 RPC `docs list` / `orders list` + 声明式 REST `docs get`）
- 写操作安全治理（未确认拦截退出码 10、`--dry-run`、`--yes`、`--idempotency-key`）
- 多租户 Remote Streamable HTTP MCP（ES256 JWKS 无状态验签 + Alice/Bob 工具隔离）

## 方式 A：一键运行完整自动演示

在仓库根目录执行以下命令。

```bash
bun install
bun run demo
```

该脚本会在本地随机空闲端口启动网关与 Remote MCP，自动跑完登录 → 拉取工具列表 → 获取文档/订单内容 → 写操作干跑与确认 → 401 自动刷新 → 后台动态新增工具 → Remote MCP 多租户调用 → 登出撤销 全流程，并在结束后自动清理临时目录。

## 方式 B：交互式体验（真实浏览器登录 + 手动敲 CLI 命令）

已有独立的 `acme` 安装包时，先解压，在解压目录运行 `./acme --install`。按终端提示设置 PATH，随后可以把下文中的 `bun run cli` 替换为 `acme`。本示例仍需启动本地模拟网关，默认地址为 `http://127.0.0.1:8787`。

两个终端都从仓库根目录运行。

**终端 1** — 启动本地 OAuth 2.1 网关与 Remote MCP 服务：

```bash
bun run server
```

**终端 2** — 直接用 CLI 登录、查看工具并获取内容：

```bash
# 1. 直接登录（默认浏览器 OAuth 2.1 PKCE，自动打开登录页，可选 Alice 管理员或 Bob 只读成员）
bun run cli auth login

# 2. 查看登录状态与当前账号支持的所有工具
bun run cli auth status
bun run cli tools
# 一次查看订单工具的参数、示例和写入要求
bun run cli tools orders --verbose
bun run cli describe docs.get

# 3. 获取业务内容
bun run cli docs list
bun run cli docs get --id doc-001
bun run cli orders list --status paid

# 每页一条，自动收集最多 50 页。可用 --all=5 指定最多 5 页
bun run cli orders list --status paid --limit 1 --all --json

# 手动分页时沿用筛选条件，将上一页的 meta.pagination.nextToken 传给 --next-token
bun run cli orders list --status paid --limit 1 --json
bun run cli orders list --status paid --limit 1 --next-token ord-1001 --json

# 4. 体验写操作干跑与确认（Alice 账号可用）
bun run cli orders refund --id ord-1001 --reason "测试退款" --dry-run
bun run cli orders refund --id ord-1001 --reason "测试退款" --yes

# 5. 模拟后台动态为 Alice 开通新工具 `reports.summary`，无需重登即可使用
curl -s -X POST http://127.0.0.1:8787/admin/tools/enable \
  -H 'content-type: application/json' \
  -d '{"subject":"alice","tool":"reports.summary"}'
bun run cli tools --refresh
bun run cli reports summary

# 6. 输出本地 MCP 客户端配置，可直接复制到客户端
bun run cli mcp config

# 7. 退出登录并撤销服务端 Token
bun run cli auth logout
```

直接调用网关时，请求体顶层只接受 `input` 和布尔值 `dryRun`。`X-Dry-Run` 请求头只接受 `true` 或 `false`，忽略大小写。两处任一为真就只预览。

示例只允许对已支付（`paid`）的订单发起退款或预览退款。预览不会修改订单，也不会写入幂等记录。对待支付或已退款订单发起新的退款请求会返回 422。

`orders.create` 需要幂等键，`orders.refund` 可选。提供幂等键时，网关按账号、操作和键在当前进程内记录首次成功结果。使用相同参数重试可拿到当时的快照，即使订单状态后来已改变。复用同一个键并更改参数会返回 409。

分页示例使用初始订单数据。实际调用请读取上次响应中的游标，直到 `meta.pagination.complete` 为真。
