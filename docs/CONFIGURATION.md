# 配置说明

本文档说明公开快照中实际使用的客户端与服务端配置。默认值来自 [`server/dawnstack-boot/src/main/resources/application.yml`](../server/dawnstack-boot/src/main/resources/application.yml) 与 [`application-prod.yml`](../server/dawnstack-boot/src/main/resources/application-prod.yml)；涉及安全引导的说明以服务端初始化和认证代码为准。若文档与源码不一致，以源码为准。

`.env.example` 只是环境变量模板，**不是可直接用于生产的配置**，也不含真实凭据。Spring Boot 不会自行读取 `.env` 文件：直接运行 JAR 时需要通过 shell、进程管理器、容器或 CI 注入环境变量；Docker Compose 会读取项目目录中的 `.env`。

## 配置来源

服务端遵循 Spring Boot 的常规配置优先级（命令行参数、环境变量、`application-{profile}.yml`、`application.yml`）：

- `application.yml`：开发与单机默认配置；
- `application-prod.yml`：通过 `SPRING_PROFILES_ACTIVE=prod`（或 `--spring.profiles.active=prod`）启用；
- 环境变量：`application.yml` 中的 `${NAME:...}` 占位符对应的名称可直接设置；
- Spring Boot 配置属性：也可以使用 `--dawnstack.jwt.access-token-ttl=30m` 或等价的 `DAWNSTACK_JWT_ACCESS_TOKEN_TTL` 环境变量。Spring Boot 的宽松绑定支持大写、下划线形式的环境变量名。

不要把真实口令、私钥或 OIDC 客户端密钥写入任何提交到 Git 的文件。

## 首次启动与初始管理员

服务端首次启动且用户表为空时，会创建一个名为 `admin` 的管理员（初始团队角色为 `OWNER`）：

- 如果在首次启动前设置了 `DAWNSTACK_ADMIN_PASSWORD`（非空、至少 12 个字符、UTF-8 编码不超过 72 字节），则使用该口令；
- 未设置或设为空值时，服务端使用安全的随机数生成器生成初始口令，将其 BCrypt 哈希写入数据库，并**只在服务端日志中显示一次**；
- 已有任何用户时，初始化流程会跳过，不会重置已有账号的口令，也不会再次创建初始管理员；
- 初始口令不会因为日志轮转而永久可得。请在首次启动后立即从服务端日志中读取并保存到安全的位置。

直接运行 JAR 时查看该终端的服务端日志；通过 Docker Compose 启动时，可在 `server/` 目录运行 `docker compose logs -f server` 查看服务日志。不要将包含初始口令的日志上传到 Issue、讨论区或 CI 产物中。

`DAWNSTACK_SEED_DEMO` 默认为 `false`，不会创建可用的演示账号。即使显式设置为 `true`，也只会创建一个处于禁用状态、没有可用口令的 `demo` 账号，不能用于登录；不建议在生产环境开启。公开源码中没有固定可登录账号。

## 服务端基础配置

下表列出 `application.yml` 中直接暴露的常用环境变量。默认值均为本地开发 / 单机场景的取值。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER_PORT` | `8080` | HTTP 服务端口 |
| `DB_URL` | `jdbc:h2:file:./data/dawnstack;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DEFAULT_NULL_ORDERING=HIGH` | JDBC 地址；默认 H2 文件库相对服务端工作目录 |
| `DB_USER` | `sa` | 数据库用户名 |
| `DB_PASSWORD` | 空 | 数据库口令；生产环境必须由部署者设置强口令 |
| `DB_DRIVER` | `org.h2.Driver` | JDBC 驱动类 |
| `DAWNSTACK_ADMIN_PASSWORD` | 空 | 仅首次空库初始化时用作管理员口令；为空则随机生成并仅在日志显示一次 |
| `DAWNSTACK_SEED_DEMO` | `false` | 是否创建禁用的演示账号；不代表提供可登录演示账号 |
| `STORAGE_TYPE` | `local` | `local` 或 `minio`（S3 / MinIO 兼容存储） |
| `UPLOAD_DIR` | `./data/uploads` | `local` 存储目录 |
| `MINIO_ENDPOINT` | 空 | MinIO 服务地址，仅在 `STORAGE_TYPE=minio` 时使用 |
| `MINIO_ACCESS_KEY` | 空 | MinIO 访问密钥；仅通过环境变量或密钥管理提供 |
| `MINIO_SECRET_KEY` | 空 | MinIO 私钥；仅通过环境变量或密钥管理提供 |
| `MINIO_BUCKET` | `dawnstack` | MinIO 存储桶 |
| `MINIO_REGION` | `us-east-1` | MinIO 区域 |
| `ALLOWED_ORIGINS` | `app://dawnstack,http://localhost:5173,http://127.0.0.1:5173` | REST CORS 允许来源（逗号分隔）；生产环境应收紧 |
| `WS_ALLOWED_ORIGINS` | `app://dawnstack,http://localhost:5173,http://127.0.0.1:5173` | WebSocket 允许来源（逗号分隔）；生产环境应收紧 |
| `RATE_LIMIT_AUTH_PER_MINUTE` | `60` | 每个 IP 每分钟可调用的登录、注册、刷新接口次数 |
| `RATE_LIMIT_SHARE_PER_MINUTE` | `20` | 每个 IP 与分享 token 每分钟可发起的只读分享访问次数 |
| `KB_VERSION_RETAIN` | `50` | 每篇团队知识库文档保留的版本数 |

默认情况下不需要设置任何 `DB_*` 变量，也不需要安装数据库：H2 文件库会在服务端启动时由 Flyway 自动迁移。

## JWT 与刷新令牌

### 固定 RSA 密钥（推荐，生产必需）

以下两种方式均可提供同一对 RSA 密钥（至少 2048 位）：

- 密钥文件路径：`DAWNSTACK_JWT_PRIVATE_KEY_PATH`、`DAWNSTACK_JWT_PUBLIC_KEY_PATH`。兼容旧变量名 `JWT_PRIVATE_KEY_PATH`、`JWT_PUBLIC_KEY_PATH`。
- 内联 PEM：`DAWNSTACK_JWT_PRIVATE_KEY`、`DAWNSTACK_JWT_PUBLIC_KEY`。

必须同时提供私钥和公钥；只配置其中一项，或公私钥不匹配、长度不足 2048 位时，服务端会启动失败。私钥文件只需具有运行服务端进程的用户可读权限即可。可以用 OpenSSL 生成 PKCS#8 PEM 密钥对：

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out jwt-private.pem
openssl pkey -in jwt-private.pem -pubout -out jwt-public.pem
```

未显式配置上述任何固定密钥时，服务端会在 `DAWNSTACK_JWT_KEY_DIRECTORY`（默认 `./data/jwt`）下生成并持久化 `jwt-private.pem` / `jwt-public.pem`，同一目录在重启后会复用。该方式适用于单实例或开发；**多实例部署必须共享同一对固定密钥**。不要把生成的私钥目录提交到 Git 或打入镜像。

### 令牌有效期

| Spring 属性 | 默认值 | 说明 |
| --- | --- | --- |
| `dawnstack.jwt.access-token-ttl` | `15m` | 访问令牌有效期 |
| `dawnstack.jwt.refresh-token-ttl` | `7d` | 刷新令牌有效期；刷新时旧刷新令牌被一次性消费并轮换 |
| `dawnstack.jwt.refresh-store` | 默认 `memory`；`prod` profile 默认 `redis` | 刷新令牌存储实现 |

例如，可通过 `DAWNSTACK_JWT_ACCESS_TOKEN_TTL=30m` 或 `--dawnstack.jwt.access-token-ttl=30m` 调整访问令牌有效期。

## 生产 profile

设置 `SPRING_PROFILES_ACTIVE=prod` 后，[`application-prod.yml`](../server/dawnstack-boot/src/main/resources/application-prod.yml) 会改变以下行为：

- 数据库默认地址改为 `jdbc:postgresql://localhost:5432/dawnstack`，用户名默认 `dawnstack`，驱动为 PostgreSQL；
- 通过 `REDIS_HOST` / `REDIS_PORT`（默认 `localhost:6379`）连接 Redis，默认使用 Redis 保存刷新令牌与限流计数；
- `ALLOWED_ORIGINS` / `WS_ALLOWED_ORIGINS` 的默认值收紧为 `app://dawnstack`；
- 关闭 springdoc OpenAPI JSON 与 Swagger UI；
- 文件存储仍默认是本地磁盘；需要对象存储时，请自行设置 `STORAGE_TYPE=minio` 及 `MINIO_*` 变量。

`prod` 不会自动安装或启动 PostgreSQL、Redis。若使用 [`server/docker-compose.prod.yml`](../server/docker-compose.prod.yml)，请先按 [server/README.md](../server/README.md) 的说明设置 `DB_PASSWORD`、JWT 密钥和 MinIO 凭据；不要使用示例值。仅调用 `docker-compose.yml` 时，它同样需要部署者提供数据库口令。

生产环境至少应完成：

1. 设置强数据库口令；条件允许时使用最小权限的专用数据库账号。
2. 使用独立的 Redis，并限制其网络可达范围。
3. 配置并安全保管固定 RSA 密钥（多实例共享）；不要提交私钥。
4. 将 `ALLOWED_ORIGINS` 与 `WS_ALLOWED_ORIGINS` 收紧到实际客户端来源。空值或不安全的空列表会导致启动失败，而不是回退到任意来源。
5. 通过 TLS 反向代理同时发布 HTTPS 与 WSS；限制 Actuator、Swagger / OpenAPI 和数据库端口的访问来源。
6. 先查看首次启动日志并保存初始管理员口令，再开放服务访问。
7. 定期备份 PostgreSQL、文件存储（`UPLOAD_DIR` 或 MinIO 存储桶）以及生产密钥。

## 限流、刷新令牌存储与其他属性

| Spring 属性 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `dawnstack.jwt.refresh-store` / `JWT_REFRESH_STORE` | 基础配置 `memory`；`prod` 为 `redis` | `memory` 仅适合单实例；生产多实例使用 `redis` |
| `dawnstack.rate-limit.store` / `RATE_LIMIT_STORE` | 基础配置 `memory`；`prod` 为 `redis` | 限流计数存储；`redis` 可跨实例共享 |
| `dawnstack.rate-limit.auth-per-minute` / `RATE_LIMIT_AUTH_PER_MINUTE` | `60` | 登录、注册、刷新接口按 IP 限流 |
| `dawnstack.rate-limit.share-per-minute` / `RATE_LIMIT_SHARE_PER_MINUTE` | `20` | 只读分享链接访问按 IP 与 token 限流 |
| `dawnstack.security.allowed-origins` / `ALLOWED_ORIGINS` | 见上表 | REST 来源白名单 |
| `dawnstack.security.ws-allowed-origins` / `WS_ALLOWED_ORIGINS` | 见上表 | STOMP / WebSocket 来源白名单 |
| `dawnstack.kb.version-retain` / `KB_VERSION_RETAIN` | `50` | 团队知识库文档版本保留数量 |
| `dawnstack.jwt.key-directory` / `DAWNSTACK_JWT_KEY_DIRECTORY` | `./data/jwt` | 未配置固定密钥时，自动密钥对的持久化目录 |
| `springdoc.api-docs.enabled`、`springdoc.swagger-ui.enabled` | 非 `prod` 开启；`prod` 关闭 | OpenAPI 与 Swagger UI |
| `management.endpoints.web.exposure.include` | `health,info,metrics` | Actuator 暴露的端点；健康检查为 `/actuator/health`，不显示细节 |

## OIDC / SSO（可选）

服务端在 `OIDC_ENABLED=true` 时提供 OIDC 授权码登录的 API（状态查询、发起授权、回调）。它不会自动配置客户端界面：当前客户端代码没有 OIDC 登录 UI。请先确认你的部署场景是否需要直接调用这些 API。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OIDC_ENABLED` | `false` | 是否启用 OIDC 登录流程 |
| `OIDC_ISSUER` | 空 | OIDC issuer；可用于自动发现端点 |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | 空 | 注册在 IdP 的客户端凭据；`CLIENT_SECRET` 仅通过密钥管理提供 |
| `OIDC_REDIRECT_URI` | 空 | 回调地址；需与 IdP 配置一致 |
| `OIDC_SCOPES` | `openid profile email` | 请求的 scope |
| `OIDC_AUTHORIZATION_ENDPOINT` | 空 | 可选手动指定授权端点 |
| `OIDC_TOKEN_ENDPOINT` | 空 | 可选手动指定令牌端点 |
| `OIDC_USERINFO_ENDPOINT` | 空 | 可选手动指定用户信息端点 |
| `DAWNSTACK_OIDC_JWKS_URI` | 空 | 可选，覆盖/补充 JWKS 地址；也可使用属性 `--dawnstack.oidc.jwks-uri=...` |

OIDC 端点、issuer 自动发现能力和回调参数以服务端实现为准；本仓库不提供 IdP，也不附带任何真实客户端凭据。

## Docker 与 Compose

`server/` 自带容器部署文件，本仓库不另外维护根目录的 Compose 文件。配置文件包括：

- [`server/Dockerfile`](../server/Dockerfile)；
- [`server/docker-compose.yml`](../server/docker-compose.yml)：PostgreSQL、Redis 与服务端的基础编排；
- [`server/docker-compose.prod.yml`](../server/docker-compose.prod.yml)：包含 Nginx、MinIO 等组件的生产示例；
- [`server/README.md`](../server/README.md)：服务端视角的运行与部署说明。

Compose 的必填变量（尤其数据库口令与 MinIO 凭据）必须由部署者在环境中提供。生产编排里的 JWT 路径使用 `DAWNSTACK_JWT_PRIVATE_KEY_PATH` / `DAWNSTACK_JWT_PUBLIC_KEY_PATH`，并应准备好真实私钥文件。不要将带有真实值的 `.env`、证书或 `deploy/secrets/` 下的文件提交到仓库中。

## 桌面客户端配置

客户端不需要 `.env` 才能启动。主要配置在应用界面中完成：

- **云端协作**：默认关闭，默认服务端地址为 `http://localhost:8080`，默认不开启后台自动同步；在协作设置中填写服务端地址、启用并登录云端账号。非回环地址必须使用 HTTPS（对应 WebSocket 为 WSS）。
- **模型与引擎**：模型页与引擎页中配置默认模型、自定义模型（OpenAI 兼容 / Anthropic / Gemini / Ollama 接口）、API Key、引擎路径与权限模式等；
- **本地设置**：主题、通知、日志、统计范围等保存在本机。

### 本机账号初始化

客户端本机账号与云端账号是两套独立凭据：

- **全新用户数据目录**：没有既有账号文件时，客户端首次启动会创建本地用户名 `admin`，并生成高熵随机初始口令。明文只写入 `<userData>/first-login.txt`（Windows 通常为 `%APPDATA%\dawnstack\first-login.txt`），启动日志会打印这个文件路径，不会打印口令本身。首次成功登录后，该文件会自动删除。
- **预先配置本机账号**：管理员可以在 `<userData>`（Windows 也可放在 `%ProgramData%\dawnstack`）准备 `initial-account.ini`，写入 `[account]`、`username`、`password`、`displayname`，启动时由客户端导入为 scrypt 密码摘要并删除明文文件。示例格式：

  ```ini
  [account]
  username=admin
  password=<自行生成的强口令>
  displayname=本机管理员
  ```

  这只用于本机初始化。请在导入前限制该文件与所在目录的访问权限，导入后确认明文文件已被移除；不要把带真实口令的 ini 提交到仓库。

如果忘记本机账号口令，可以退出应用，在 `<userData>` 中删除 `accounts.json` 与 `first-login.txt` 后重新启动，让客户端生成新的初始账号。此操作会清除本机账号数据；它不会主动删除会话数据库文件，但不会恢复旧的账号口令。执行前请按需要备份用户数据目录。

本机账号默认由本机账号文件校验，不依赖联网验证。云端协作账号由所连接的服务端部署者初始化或提供，客户端不内置云端默认账号。本文不提供固定可登录口令。

客户端本地数据位于 Electron 的 `userData` 目录：

- `<userData>/data/dawnstack.db`：本地 SQLite 数据库（`sql.js`），包括会话、消息、统计和迁移后的数据；
- `<userData>/config.json`：客户端设置（包括云端服务地址、模型配置等）；
- `<userData>/logs/`：运行日志；
- `<userData>/data/` 等目录还可能包含导出的文件与本地缓存。

具体根路径由 Electron 按操作系统和安装方式决定，本文不写死绝对路径。不要将整个 `userData` 目录提交到 Git 或公开发送；诊断包、导出的会话与日志可能包含对话内容、工作目录路径、模型信息或站点设置。API Key 由 Electron `safeStorage` 和本机密钥设施保护，但迁移到另一台机器后可能无法解密，这是系统密钥绑定的正常行为。

需要通过环境覆盖本机 Agent CLI 参数时，可使用 `DAWNSTACK_ARGS_<AGENT>`（例如 `DAWNSTACK_ARGS_OPENCODE`），值为空格分隔的参数或 JSON 数组。不同 CLI 的自定义参数可用性取决于对应适配器与 CLI 版本，本仓库不保证任意外部 CLI 的兼容性。

## 上线前检查

- [ ] 首次启动日志中的初始管理员口令已保存，日志访问已受限；
- [ ] 已设置强数据库口令，限制数据库、Redis 的网络访问；
- [ ] 生产使用固定 RSA 密钥；私钥不在镜像、Git 或日志中；
- [ ] `ALLOWED_ORIGINS` / `WS_ALLOWED_ORIGINS` 已按实际来源收紧；
- [ ] 对外只通过 HTTPS / WSS 提供服务，Actuator / Swagger 不直接暴露公网；
- [ ] MinIO、OIDC 等外部依赖使用自己的凭据，且已完成备份与恢复验证；
- [ ] 客户端已能连接服务端并完成登录，但未在日志或协作内容中暴露令牌、口令与私钥。
