# Orca Board — 仓库约定

Orca Board 是本地优先的多项目任务板：一个 Node 进程、一个 SQLite 库、一个 bearer token，
默认只监听 loopback。给人和 agent 的接口分别是 Web Kanban 看板和一组 MCP 工具。

这份文件给在这个仓库里工作的 agent 和协作者看，包括 Orca 派发进来干活的 agent
（board 的默认 dispatch prompt 要求 agent 先读 `AGENTS.md`）。

## 环境

- Node.js 26 或更新（仓库直接用 Node 的 TypeScript 类型剥离跑源码；已在 v26.13.1 验证）
- pnpm 10（已在 10.28.0 验证）
- 真实 dispatch 需要 `orca` CLI 在 `PATH` 上；测试和验收用 fake adapter，不需要 Orca

## 常用命令

```bash
pnpm install
pnpm dev              # 前台跑 server（--watch）
pnpm dev:web          # Vite dev server :5173，/api 代理到 :4317
pnpm build            # esbuild 打包 dist/cli.js、dist/mcp.js，并拷贝 web/dist
pnpm board <cmd>      # 直接跑 CLI 源码（等价于 node src/cli/index.ts <cmd>）
```

## 提交前必须全绿

按顺序跑，任意一条失败就**不要提交**（见全局约定）：

```bash
pnpm typecheck        # tsc --noEmit
pnpm lint             # eslint
pnpm format:check     # prettier --check
pnpm test             # node --test tests/*.test.ts，当前 70 个用例
node scripts/verify.ts all   # 29 个验收检查
```

改动涉及打包产物或依赖时，再加：

```bash
pnpm build && pnpm package:check
```

跑 `verify.ts all` 时如果本机 4317 端口上正跑着 board，`m5.doctor-offline` 会误判失败
（它要的是"板子没在跑"）。换一个空闲端口：

```bash
ORCA_BOARD_PORT=4399 node scripts/verify.ts all
```

## 改动要带什么

| 改了什么                        | 必须同时更新                                                  |
| ------------------------------- | ------------------------------------------------------------- |
| `src/core/`、`src/server/` 行为 | `tests/` 里对应的用例                                         |
| HTTP 接口 / 错误码              | `docs/API.md`                                                 |
| MCP 工具                        | `docs/MCP.md`                                                 |
| 验收场景                        | `scripts/verify-lib.ts` 里的检查 + `acceptance/` 下的证据文件 |
| Web 看板行为                    | `web/e2e/` 下的 Playwright 用例                               |

- 新增验收场景时，编号沿用 `S1`–`S14`，并在 `acceptance/README.md` 的场景矩阵里补一行。
- 涉及真实 Orca / 真实 agent 的验证，写成 `acceptance/L*.md`：记下环境、命令、原始输出，
  并**清理掉创建的 worktree 和临时仓库**（参考 `acceptance/L3-real-orca.md`、
  `acceptance/L4-agent-e2e.md`）。
- `acceptance/*.txt` 是原始输出存档，改了实现要重新生成；`acceptance/*.md` 要手工维护。

## 提交约定

- 一次任务一次提交，提交信息用 Conventional Commits（`feat:`、`fix:`、`test:`、`docs:`、`chore:` …）。
- 提交前把不相关的改动留在工作区，用 `git add <path>` 精确暂存。
- `dist/`、`web/dist/` 是构建产物，不要手改也不要提交。

仓库装了 git hook（`.githooks/`），`pre-commit` 会跑上面那组门槛，`commit-msg` 会校验
提交信息格式。新克隆仓库要先装一次：

```bash
pnpm hooks:install    # git config core.hooksPath .githooks
```

临时跳过用 `SKIP_HOOKS=1 git commit ...`（只在确实知道自己在跳过什么时用）。

## 代码地图

| 目录                   | 职责                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `src/core/`            | 领域逻辑：ULID、项目 key、`KEY-42` 任务号、状态机、分数位置、prompt 渲染、zod schema、错误码 |
| `src/server/`          | Hono REST + SSE、`node:sqlite` 持久化、迁移、鉴权、dispatcher/poller、GitHub webhook         |
| `src/server/adapters/` | Orca CLI 适配器（`orca.ts`）与确定性假适配器（`fake-orca.ts`）                               |
| `src/mcp/`             | stdio MCP server，暴露 `board_*` 工具给 agent                                                |
| `src/cli/`             | `init`/`start`/`stop`/`open`/`project`/`task`/`prompt`/`doctor`/`config`/`verify`            |
| `web/`                 | React + Vite Kanban 看板（dnd-kit 拖拽、React Query、SSE）、Playwright e2e                   |
| `orca-plugin/`         | 可选插件：注册 MCP server、`board.open` 命令、状态栏项                                       |
| `scripts/`             | `verify.ts` 验收跑批、`bundle.mjs` 打包、`soak.ts` 压测、`migrate.ts` 迁移                   |
| `acceptance/`          | 里程碑证据（`M0`–`M5`、`WEB`、`L3`/`L4` 真实集成记录）                                       |

## 约定与坑

- `src/core/` 保持纯领域：不 import `src/server/`，只依赖 `node:` 内置模块和 `zod`。
- 状态机只写在 `src/core/ids.ts`：任务迁移和 run 迁移的唯一事实来源；非法迁移返回 `409 invalid_transition`。
- 错误码集中在 `src/core/errors.ts`；新增错误码要同步 `docs/API.md` 的错误码表。
- 数据库 schema 用版本化 SQL 迁移（`src/server/migrations.ts`），`up`/`down` 都要写；
  回滚是破坏性的，文档在 `docs/RUNBOOK.md`。
- 一个任务同时最多一个活跃 run（`queued`/`dispatching`/`running`/`blocked`），数据库用部分唯一索引兜底。
- Web UI 的实时更新走 SSE；轮询兜底在 `src/server/jobs/poller.ts`，注意 poll lease 避免多进程重复处理。
- 真实 Orca 远程环境（`--environment`）只在本地环境验证过，远程 dispatch 仍属未覆盖路径。
- `config.json` 里的 token 是 0600 权限的凭据，不要写进日志、文档或提交。
