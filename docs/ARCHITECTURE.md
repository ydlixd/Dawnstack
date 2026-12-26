# 架构说明

Dawnstack 由两个可独立构建、独立部署的部分组成：

- **桌面客户端**（`code/`）：Electron 应用，负责本地界面、会话、Agent 进程、模型配置与本地持久化；
- **云端协作服务**（`server/`）：Java 21 + Spring Boot 服务，负责账号、团队、共享、同步、文件与实时事件。

桌面客户端可以在本地使用，也可以连接一个由使用者自行部署的云端服务。云端服务不保存客户端本地数据库；客户端本地数据库也不会自动上传到云端，只有用户触发或配置的共享、评论、文件与同步操作才会经过网络传输。

## 总览

```text
┌────────────────────── 桌面客户端 code/（Electron）──────────────────────┐
│  Renderer（React + Zustand）                                           │
│  会话 / Bot / 汇智 / 编排 / 统计 / 引擎 / 模型，以及协作与设置界面       │
│                              │                                         │
│              window.opc（contextBridge，白名单 IPC，zod 校验）           │
│                              │                                         │
│  Main Process                                                          │
│   ├─ 会话、编排、Bot、群聊、统计、通知、设置、导出等服务                 │
│   ├─ adapters：启动本机 Agent CLI 子进程，归一化输出事件                 │
│   ├─ 自定义模型：直连 OpenAI 兼容 / Anthropic / Gemini / Ollama 接口      │
│   ├─ 本地数据库：sql.js（SQLite）与 userData 目录中的文件                │
│   └─ cloud.service：HTTPS 请求 / STOMP over WebSocket                  │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │ REST（HTTPS）与 WebSocket（WSS）
┌──────────────────────────────────▼─────────────────────────────────────┐
│ 云端协作服务 server/（Spring Boot，Java 21）                            │
│  Spring Security / RS256 JWT / OIDC / REST Controllers                 │
│  STOMP over WebSocket（/ws）                                           │
│  MyBatis-Plus + Flyway：H2（默认）或 PostgreSQL                        │
│  本地磁盘或 MinIO 文件接口；可选 Redis（刷新令牌、限流）、OIDC           │
└────────────────────────────────────────────────────────────────────────┘
```

浏览器渲染层没有 Node.js 权限。主进程通过 preload 暴露的 `window.opc` 提供白名单 IPC（`invoke`）和事件订阅（`on`）；打开新窗口、导航和外部链接也由主进程与窗口配置控制。详见 [`code/src/preload/index.ts`](../code/src/preload/index.ts)、[`code/src/main/window.ts`](../code/src/main/window.ts)、[`code/src/main/ipc/handlers.ts`](../code/src/main/ipc/handlers.ts)。

## 桌面客户端

### 进程与界面

- **主进程**（`code/src/main/`）：应用生命周期、窗口管理、服务装配、IPC 路由、数据库迁移与存储、Agent 适配器、云端请求与后台同步。
- **preload**（`code/src/preload/`）：使用 `contextBridge` 暴露受限的 IPC 接口，不向渲染层开放任意通道。
- **渲染层**（`code/src/renderer/`）：React 18 + Zustand 4；当前导航包含 Bot、会话、汇智、编排、统计、引擎和模型，另有设置、通知和协作相关界面。
- **共享层**（`code/src/shared/`）：跨进程类型、IPC 通道、Agent 与模型预设。

窗口启用 `contextIsolation` 与 `sandbox`，禁用 `nodeIntegration`。IPC 入参在进入主进程后使用 zod 校验；模型外的工具调用、文件写入和命令执行受会话权限模式约束。

### 本地会话与 Agent

主进程的 `adapters/` 定义统一的 Agent 适配器协议，针对不同本机 Agent CLI 构造启动命令、传递提示词、读取标准输出并归一化为统一事件（思考、工具调用、文本增量、完成、失败等）。适配器可覆盖启动参数（例如 `DAWNSTACK_ARGS_<AGENT>`），具体可用项取决于对应 CLI 的安装与版本。内置模型预设之外，可配置自定义模型并选择接口协议。

`services/` 中的会话、编排、Bot、群聊与统计服务围绕同一套事件模型工作。会话、消息、附件元数据、统计和迁移后的数据通过本地 SQLite 持久化；本地数据库由 `sql.js` 驱动，数据库文件、设置、日志与应用缓存位于 Electron 的 `userData` 目录及其子目录中。不同操作系统的具体路径由 Electron 决定，本文不写死路径。

### 云端接入

`code/src/main/services/cloud.service.ts` 是客户端到云端服务的适配层：

- 在协作设置中配置服务端地址、登录 / 注册云端账号；
- 调用团队、成员、邀请码、共享会话、分享链接、评论、审计与同步等 REST 接口；
- 使用原生 WebSocket 承载 STOMP 帧，订阅会话评论主题；
- 对非回环地址强制 HTTPS，避免账号口令和令牌通过明文传输；
- 使用访问令牌调用受保护接口，并在设置中提供后台自动同步选项。

客户端本地账号与云端账号不是同一份数据。云端账号、团队关系和共享内容只保存在所连接的服务端；接入哪些能力以当前客户端界面为准。

## 云端协作服务

服务端是 Maven 多模块工程，父 POM 为 `com.dawnstack:dawnstack-server`，打包产物是 `dawnstack-boot` 模块的可执行 JAR。

| 模块 | 职责 |
| --- | --- |
| `dawnstack-common` | 统一响应结构与错误码、异常处理、traceId、认证用户上下文 |
| `dawnstack-auth` | Spring Security 配置、注册 / 登录 / 刷新 / 注销、RS256 JWT、可选 OIDC |
| `dawnstack-team` | 团队、成员角色、邀请码、团队成员权限，团队审计日志查询 |
| `dawnstack-share` | 团队共享会话、只读分享链接、评论、团队知识库及版本历史 |
| `dawnstack-sync` | push / pull 增量同步、游标与冲突返回 |
| `dawnstack-realtime` | STOMP over WebSocket 端点、JWT 握手与订阅权限校验 |
| `dawnstack-files` | 预签名上传 / 下载接口，本地磁盘或 MinIO 后端 |
| `dawnstack-boot` | 启动类、`application.yml`、Flyway 迁移、数据初始化与集成测试 |

### 数据与迁移

- 默认 profile 使用 H2 文件数据库（相对工作目录的 `./data/dawnstack`），无需安装数据库；适合本地开发和单机体验。
- `prod` profile 默认配置 PostgreSQL 连接，并使用 Redis 保存刷新令牌与限流计数。Redis、PostgreSQL 需要部署者提供。
- 数据库结构由 Flyway 迁移管理；应用启动时执行迁移。
- 文件默认写入本地磁盘的 `./data/uploads`；设置 `STORAGE_TYPE=minio` 后，上传走 S3/MinIO 兼容预签名接口。

### 认证与权限

- 账号口令使用 BCrypt 哈希保存。访问令牌为 RS256 JWT，默认访问令牌 15 分钟、刷新令牌 7 天；刷新令牌一次性消费并轮换。
- 默认刷新令牌与限流使用单实例内存实现；Redis 实现用于多实例部署，需要在生产 profile 或显式配置中启用。
- 未显式配置固定 RSA 密钥时，单实例会读取或首次生成本地持久密钥，重启后可继续验证旧令牌；多实例必须共享同一对固定密钥。固定密钥至少 2048 位，必须成对提供。
- 团队角色为 `OWNER`、`ADMIN`、`MEMBER`；涉及管理操作与审计查询的接口会进行角色校验。
- 认证接口（登录、注册、刷新）与只读分享链接访问按 IP 限流，具体阈值可配置。
- 可选 OIDC 采用授权码模式，包含状态查询、发起授权与回调接口，并可由 issuer 自动发现端点。该能力是服务端 API；当前客户端代码没有提供 OIDC 登录界面。

### 实时与同步

- WebSocket 端点为 `/ws`（同时提供 SockJS 端点）。STOMP broker 使用 `/topic`、`/queue`，应用前缀为 `/app`；会话评论与知识库更新通过主题广播。
- 连接与订阅需要携带有效 JWT；服务端校验用户是否属于相应团队或是否为本人主题。
- 同步接口为 `/api/v1/sync/push` 与 `/api/v1/sync/pull`，使用游标做增量读取；当服务端实体比推送更新时，服务端不覆盖并返回冲突记录。客户端不自动承诺合并策略，冲突的处理取决于当前调用场景。

### 文件与知识库接口

- 文件接口为 `/api/v1/files/presign`、`PUT /api/v1/files/{token}` 与 `GET /api/v1/files/{token}`；单个文件限制为 50 MB。默认本地存储，生产可配置 MinIO。
- 服务端提供团队知识库的共享、检索、版本历史、版本恢复、删除与编辑策略接口，并记录相应审计事件。当前客户端快照中团队知识库的 UI 开关（`SHOW_TEAM_KB`）为关闭状态，因此这些接口不应被描述为已经可用的客户端界面功能。

### 健康检查与接口文档

- Actuator 默认暴露 `health`、`info`、`metrics`；健康检查为 `GET /actuator/health`，不展示组件细节。
- 非 `prod` profile 下可访问 `/v3/api-docs` 与 `/swagger-ui.html`；`prod` profile 显式关闭 OpenAPI 文档与 Swagger UI。网关或反向代理仍应限制管理端点的访问范围。

## 数据流与信任边界

1. **本地对话**：渲染层经 `window.opc` 调用主进程；主进程创建会话、调用本机 Agent CLI 或模型 API，归一化事件后持久化并推回渲染层。模型或 CLI 看到的上下文由用户选择的模型、工作目录与权限模式决定。
2. **云端协作**：主进程直接向已配置的服务端发送 HTTPS 请求，并使用 JWT 访问受保护接口。客户端不内嵌服务端密钥；云端账号凭据只提交给所连接的服务端。
3. **实时评论**：客户端建立 STOMP WebSocket 连接，携带访问令牌并订阅允许的会话主题。
4. **服务端持久化**：控制器负责参数校验与鉴权，服务层处理业务规则，MyBatis-Plus 访问数据库；Flyway 管理结构迁移，文件内容落至本地磁盘或对象存储。
5. **运维边界**：数据库、Redis、MinIO、OIDC 提供商和反向代理由部署者管理。生产环境应通过 TLS 暴露 REST 与 WebSocket，并限制 Actuator、Swagger 与数据库端口的可达范围。

## 当前范围与限制

- 本仓库是公开源码快照，不包含内部发布控制台、下载页、产品文档与私有签名 / 发布流程，也不附带签名的桌面安装包。
- 不包含托管的公共云服务；云端协作需要使用者自行部署 `server/`。
- 服务端支持可选 OIDC 与团队知识库 API，但客户端相应界面是否出现以当前源码为准（本快照中 OIDC 无客户端界面，团队知识库 UI 开关关闭）。
- 本仓库不承诺第三方 Agent CLI 或任意自定义模型提供方均可用；其安装、账号、额度和协议兼容性由各自提供方决定。
- 没有性能数字、并发规模或可用性等级承诺；如需生产容量规划，请基于自己的部署环境进行测试。
