<div align="center">
  <img src="code/src/renderer/src/assets/dawnstack-256.png" width="88" alt="Dawnstack icon">
  <h1>Dawnstack</h1>
  <p><strong>多 Agent 协作桌面客户端 · 可自托管团队协作服务</strong></p>
  <p>会话 · 模型配置 · Bot 任务 · 汇智群聊 · 编排工作流 · 统计</p>
  <p>
    <a href="https://github.com/ydlixd/Dawnstack/releases/latest"><img src="https://img.shields.io/github/v/release/ydlixd/Dawnstack?style=flat-square&label=release" alt="Latest release"></a>
    <a href="https://github.com/ydlixd/Dawnstack/actions/workflows/ci.yml"><img src="https://github.com/ydlixd/Dawnstack/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License"></a>
    <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 45">
    <img src="https://img.shields.io/badge/Java-21-ED8B00?style=flat-square&logo=openjdk&logoColor=white" alt="Java 21">
  </p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#功能概览">功能概览</a> ·
    <a href="#架构与目录">架构</a> ·
    <a href="https://xustack-download.pages.dev/">官网</a> ·
    <a href="https://github.com/ydlixd/Dawnstack/releases/latest">Release 下载</a> ·
    <a href="#english">English</a>
  </p>
</div>

> **公开源码快照**：Release 提供源码归档与服务端可执行 JAR，**不包含已签名的 Electron 安装包**；桌面客户端需从源码构建。本仓库不提供固定默认口令。

Dawnstack 是一个多 Agent 协作桌面客户端，配套可自托管的 Java 云端协作服务。

客户端基于 Electron、React 与 TypeScript，在本地管理会话、本机 Agent 进程、模型配置、任务与统计；服务端基于 Java 21 与 Spring Boot，提供账号、团队、共享、同步和实时协作接口。本仓库是公开源码快照，包含：

- [`code/`](code/)：桌面客户端（Electron 主进程、preload 与 React 渲染层）；
- [`server/`](server/)：云端协作服务（Maven 多模块工程、Dockerfile、Compose 与部署示例）；
- [`docs/`](docs/)：公开架构与配置文档；
- [`.github/`](.github/)：CI、标签发布流程与 Issue / PR 模板。

内部发布控制台、下载页、产品说明文档和私有签名 / 发布脚本不在公开范围内。本仓库不提供任何默认登录口令，也不发布已签名的 Electron 安装包。

![Dawnstack 会话工作台（演示模式）](docs/screenshots/workspace.png)

<details>
<summary>更多界面截图：统计视图、登录窗口（演示模式）</summary>

![Dawnstack 统计视图](docs/screenshots/analytics.png)

![Dawnstack 登录窗口](docs/screenshots/login.png)

</details>

*界面截图由仓库自带的 smoke 场景在模拟引擎与隔离演示数据下生成，不代表真实账户或业务数据。*

## 功能概览

- **多 Agent 会话**：适配多种本机 Agent CLI，支持流式对话、思考与工具调用过程展示、停止、重新生成、会话分支、搜索、分组及 Markdown 导出；支持添加图片与普通附件。
- **模型配置**：可配置自定义模型（OpenAI 兼容、Anthropic、Gemini、Ollama 接口），支持连通性测试、启用 / 停用及所属引擎范围；内置模型预设与 `DAWNSTACK_ARGS_<AGENT>` 启动参数覆盖。
- **任务与协作**：Bot 任务调度、汇智厅多 Agent 群聊、编排工作流（节点提示词、变量、顺序执行与运行历史）。
- **本地数据与诊断**：使用本地 SQLite 持久化会话、消息、统计等数据；提供通知、主题、统计视图、日志与诊断信息导出等能力。
- **云端协作**：账号注册 / 登录、团队与成员角色（OWNER / ADMIN / MEMBER）、邀请码、会话共享、只读分享链接、评论与 STOMP 实时事件、增量同步、文件预签名上传、审计日志。服务端还实现团队知识库接口（检索、版本历史、恢复与编辑策略）；当前客户端快照的团队知识库界面开关为关闭状态，不将其视为可见界面功能。
- **可自托管部署**：服务端开发默认使用 H2 文件库，默认端口 8080；生产环境可使用 PostgreSQL、Redis，可选 MinIO 与 OIDC / SSO。

> 功能以本仓库当前源码为准。第三方 Agent CLI、模型服务、OIDC 提供商或对象存储需要由使用者自行安装、配置并遵守其许可与条款；本仓库不附带这些外部服务。

## 架构与目录

```text
Dawnstack/
├── code/                    Electron 桌面客户端
│   ├── src/main/            主进程：生命周期、服务、Agent 适配器、IPC、本地数据库
│   ├── src/preload/         contextBridge 白名单桥接（window.opc）
│   ├── src/renderer/        React 渲染层（会话、Bot、汇智、编排、统计、引擎、模型）
│   ├── src/shared/          跨进程共享类型、IPC 通道与预设
│   └── tests/               单元与集成测试
├── server/                  Java 21 + Spring Boot 云端协作服务
│   ├── dawnstack-auth/      认证、RS256 JWT、OIDC
│   ├── dawnstack-team/      团队、成员、邀请码与审计
│   ├── dawnstack-share/     共享会话、分享链接、评论、团队知识库
│   ├── dawnstack-sync/      增量同步与冲突返回
│   ├── dawnstack-realtime/  STOMP over WebSocket
│   ├── dawnstack-files/     本地磁盘或 MinIO 预签名文件
│   ├── dawnstack-common/    公共响应、异常与安全上下文
│   └── dawnstack-boot/      启动类、配置、Flyway 迁移与集成测试
├── docs/                    架构、配置与其他公开文档
└── .github/                 CI、Release 工作流与协作模板
```

桌面端渲染层只通过 preload 暴露的 `window.opc` 与主进程通信；主进程负责数据库、服务与工具进程，并在创建窗口时启用 `contextIsolation`、`sandbox`，禁用 `nodeIntegration`。云端服务不参与本地会话的存储。更完整的模块职责、数据流与信任边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 环境要求

- **客户端**：Node.js **22.12 或更高版本**、npm。当前锁定的 Electron 45 与 Vitest 5 依赖要求 Node.js 22.12+，因此 Node 20 不受支持。
- **服务端**：JDK 21、Maven 3.6.3+（建议使用 3.9+）。
- 可选：Docker 与 Docker Compose，用于 `server/` 自带的部署示例。
- 构建客户端需要可下载 Electron 二进制的网络环境；构建服务端需要解析 Maven 依赖。

## 快速开始

以下命令均从本仓库根目录开始执行，先启动服务端，再启动客户端。服务端默认使用 H2 文件库，不需要事先安装数据库。

### 1. 启动云端服务

```bash
cd server

# 编译并运行服务端测试
mvn -B test

# 打包，产物为 dawnstack-boot/target/dawnstack-boot-1.0.0.jar
mvn -B -DskipTests package

# 启动（默认 H2 文件库 ./data/dawnstack，端口 8080）
java -jar dawnstack-boot/target/dawnstack-boot-1.0.0.jar
```

首次启动时，若用户表为空，服务端会创建初始管理员 `admin`：

- 启动前已设置 `DAWNSTACK_ADMIN_PASSWORD`（至少 12 个字符，UTF-8 不超过 72 字节）时，使用该口令；
- 未设置时，服务端随机生成初始口令，**只在服务端日志中输出一次**。请立即查看启动日志并妥善保存；
- 已有任何用户时不会重置口令或再次创建管理员。默认不创建可用演示账号。

请勿把启动日志当作公开内容传播。健康检查为 `GET http://localhost:8080/actuator/health`。首次启动与生产配置的完整说明见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

> 可选 Docker 部署：`server/` 提供 [docker-compose.yml](server/docker-compose.yml)、[docker-compose.prod.yml](server/docker-compose.prod.yml)、Dockerfile 与部署示例。请先按 [server/README.md](server/README.md) 设置必填的数据库口令，并按部署场景提供 JWT 密钥与 MinIO 凭据；不要直接沿用示例值。本仓库不额外维护根目录 Compose 文件。

### 2. 构建并启动客户端

另开一个终端：

```bash
cd code
npm ci
npm run dev
```

`npm run dev` 启动 Electron 开发模式。全新用户数据目录首次启动时，客户端会创建本地用户名 `admin`，生成高熵随机初始口令并写入 `<userData>/first-login.txt`（Windows 通常为 `%APPDATA%\dawnstack\first-login.txt`）；启动日志会打印该文件路径。首次成功登录后，该文件会自动删除。公开源码不提供任何固定可登录账号。云端协作账号与本机账号相互独立，由所连接的服务端部署者初始化或提供。如需连接本机服务端，在客户端的协作设置中填写 `http://localhost:8080`；非本机回环地址必须使用 HTTPS（对应 WebSocket 为 WSS）。

仅构建客户端产物（输出到 `code/out/`，不是签名安装包）：

```bash
npm run typecheck
npm run build
```

### 3. 运行检查

```bash
# 客户端：单元与集成测试、类型检查、构建
cd code
npm test
npm run typecheck
npm run build

# 服务端：测试、打包
cd ../server
mvn -B test
mvn -B -DskipTests package
```

CI 使用 GitHub 托管的 Ubuntu runner，在 Node.js 22 与 JDK 21 上执行同一组公开命令；不调用私有签名、打包或发布脚本。详见 [.github/workflows/ci.yml](.github/workflows/ci.yml)。

## 下载与 Release

推送形如 `v*` 的 Git 标签会触发 [.github/workflows/release.yml](.github/workflows/release.yml)，在 GitHub Releases 中生成并上传：

- `Dawnstack-<tag>-source.zip`：该标签的公开源码归档；
- `dawnstack-server-<version>.jar`：服务端可执行 JAR；
- `SHA256SUMS`：以上资产的 SHA-256 校验值。

源码归档只包含该标签下由 Git 跟踪的源码，不包含 `node_modules`、Maven `target` 目录、Electron 安装器、Agent 引擎包或本地数据。Release 不包含 Electron 安装器、签名资产、自动更新清单或私有发布工具。客户端请按上面的步骤从源码构建。下载后可在 Linux 或 macOS 上校验：

```bash
sha256sum -c SHA256SUMS
```

服务端 JAR 的运行方式与源码构建产物相同，例如：`java -jar dawnstack-server-1.0.0.jar`。请使用 `SHA256SUMS` 核对下载完整性，并按 [docs/CONFIGURATION.md](docs/CONFIGURATION.md) 完成首次管理员引导和生产安全配置。

## 安全与隐私

- **没有默认口令**：服务端首次管理员口令由部署者设置或随机生成；默认不初始化可用的演示账号。不要将口令、私钥或 `.env` 提交到 Git。
- **本地数据**：客户端的会话、设置等数据保存在 Electron 的 `userData` 目录中（运行系统不同，路径不同）。自定义模型的 API Key 由 Electron `safeStorage` 与本地密钥设施保护；导出的会话、日志与诊断信息可能包含敏感内容，分享前请脱敏。
- **外部服务**：使用第三方模型、本机 Agent CLI、对象存储或 OIDC 提供商时，相关数据会按你的配置发往这些服务，请自行评估合规与隐私要求。
- **云端传输**：客户端拒绝向非回环地址使用明文 HTTP；生产服务端应在反向代理处终止 TLS。生产环境请配置固定的 JWT RSA 密钥（至少 2048 位）、Redis、强数据库口令，并收紧 `ALLOWED_ORIGINS` / `WS_ALLOWED_ORIGINS`。
- **漏洞报告**：请不要在公开 Issue 中披露漏洞细节或凭据；报告方式见 [SECURITY.md](SECURITY.md)。

更多配置与边界见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md) 和 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 授权。第三方组件与相关许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [NOTICE](NOTICE)。商标、产品名称和第三方组件的权利归各自所有者。

## 参与贡献

欢迎提交 Issue 与 Pull Request。开始之前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)、[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) 和 [SECURITY.md](SECURITY.md)。提交前请运行与你的改动相关的测试和构建命令，并确保不包含真实凭据、私有代码或用户数据。

## 文档索引

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：客户端与服务端架构、数据流与信任边界
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md)：开发默认配置、生产环境变量与首次启动引导
- [CONTRIBUTING.md](CONTRIBUTING.md)：开发、测试与贡献流程
- [SECURITY.md](SECURITY.md)：安全报告政策
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)：社区行为准则
- [CHANGELOG.md](CHANGELOG.md)：公开变更记录
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)：第三方组件说明

## English

**Dawnstack** is a local-first multi-agent desktop workspace for developers, with an optional self-hostable Java collaboration service. The Electron + React + TypeScript client manages local sessions, agent CLI processes, model configuration, bot tasks, group chats, orchestration workflows, and usage statistics. A Java 21 / Spring Boot server adds accounts, teams, sharing, sync, real-time events, and audit logs.

The repository is an Apache-2.0 source snapshot containing the client and server source, architecture and configuration docs, CI, and a v1.3.26 release with a server JAR, source archive, and SHA-256 checksums. It does **not** include a signed Electron installer, default credentials, or private release tooling; build the desktop client from source with Node.js 22.12+ and npm. See [Quick start](#快速开始) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Issues and contributions are welcome.
