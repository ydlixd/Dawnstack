# Dawnstack 云端协作服务（Java 21 + Spring Boot 3.5）

Dawnstack 的多模块云端后端，提供账号认证、团队与成员管理、会话共享与只读分享、离线增量同步、WebSocket 实时事件、文件上传下载、团队知识库和审计能力。默认使用 H2 文件库快速启动，`prod` profile 使用 PostgreSQL。

## 模块结构

```
server/
├── dawnstack-common    统一响应、错误处理、traceId、当前用户上下文
├── dawnstack-auth      Spring Security + RS256 JWT、注册/登录/刷新/注销/OIDC
├── dawnstack-team      团队、成员、邀请、审计与 RBAC
├── dawnstack-share     共享会话、分享链接、评论、团队知识库
├── dawnstack-sync      离线优先增量同步与冲突检测
├── dawnstack-realtime  STOMP over WebSocket
├── dawnstack-files     本地磁盘或兼容 S3 的对象存储预签名上传
└── dawnstack-boot      启动类、配置、Flyway 迁移、首次管理员引导、集成测试
```

## 本地构建与运行

要求：JDK 21、Maven 3.6.3+。以下命令从仓库根目录执行，首次构建需要能访问 Maven 仓库。

```bash
cd server

# 编译并运行全部自动化测试（内存 H2，不依赖外部数据库）
mvn -B test

# 打包，产物为 dawnstack-boot/target/dawnstack-boot-1.0.0.jar
mvn -B -DskipTests package

# 启动；默认 H2 文件库 ./data/dawnstack，HTTP 端口 8080
java -jar dawnstack-boot/target/dawnstack-boot-1.0.0.jar
```

健康检查：`GET http://localhost:8080/actuator/health`。本地默认写入 `./data/`，该目录和 `.env*`、本地密钥、证书均已被忽略，不应提交。

## 首次启动与管理员口令

**源码与初始化数据不包含任何可登录的固定口令。**

- 仅当用户表为空时，首次启动创建账号 `admin`（默认团队的 `OWNER`）。
- 若环境变量 `DAWNSTACK_ADMIN_PASSWORD` 非空，使用该口令；要求至少 12 个字符且 UTF-8 编码不超过 72 字节。该口令不会输出到日志。
- 若未设置或为空，服务端使用 `SecureRandom` 生成 24 位强口令，以 BCrypt 哈希写入数据库，并在事务提交后于服务端 `WARN` 日志中**仅输出一次**。请首次启动时查看并妥善保存日志；之后无法从哈希恢复该口令。
- 只要数据库中已有任何账号，初始化就完全跳过，不会重置或更新已有口令。首次启动之后再设置 `DAWNSTACK_ADMIN_PASSWORD` 不会改变已有管理员。
- `DAWNSTACK_SEED_DEMO` 默认 `false`。即使显式设为 `true`，也只会创建 `status=0` 的禁用 `demo` 账号并保存不可用的随机口令哈希，不提供可用口令，不能用于登录。

首次启动日志中的口令前缀如下（实际口令不会写入源码或本文档）：

```text
已创建首次管理员 admin。一次性初始口令（仅本次输出，请立即保存）：...
```

使用日志中的口令登录的示例（`<...>` 是占位符，请替换）：

```bash
curl --fail-with-body -X POST http://localhost:8080/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"<首次启动日志中的管理员口令>"}'
```

## 配置

| 配置项 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER_PORT` | `8080` | 服务端口 |
| `DB_URL` / `DB_USER` / `DB_PASSWORD` / `DB_DRIVER` | H2 文件库 `./data/dawnstack` | `prod` profile 使用 PostgreSQL，需显式提供连接信息 |
| `DAWNSTACK_ADMIN_PASSWORD` | 空 | 仅空用户库首次启动使用；留空则生成一次性随机强口令 |
| `DAWNSTACK_SEED_DEMO` | `false` | 可选创建禁用、无可用口令的演示账号 |
| `dawnstack.jwt.access-token-ttl` / `refresh-token-ttl` | `15m` / `7d` | JWT 与刷新令牌有效期 |
| `DAWNSTACK_JWT_KEY_DIRECTORY` | `./data/jwt` | 未配置显式密钥时，首次生成并持久化 RSA 密钥对的目录 |
| `DAWNSTACK_JWT_PRIVATE_KEY_PATH` / `DAWNSTACK_JWT_PUBLIC_KEY_PATH` | 空 | 成对的 PEM 文件路径，优先级高于本地自动密钥 |
| `DAWNSTACK_JWT_PRIVATE_KEY` / `DAWNSTACK_JWT_PUBLIC_KEY` | 空 | 成对的内联 PEM，适合由密钥管理注入 |
| `ALLOWED_ORIGINS` | `app://dawnstack,http://localhost:5173,http://127.0.0.1:5173` | REST CORS 明确来源，逗号分隔；不接受裸 `*` |
| `WS_ALLOWED_ORIGINS` | 同上 | WebSocket/STOMP 明确来源，逗号分隔；不接受裸 `*` |
| `UPLOAD_DIR` | `./data/uploads` | 本地文件存储目录 |
| `STORAGE_TYPE` / `MINIO_*` | `local` / 空 | `minio` 时使用 S3 兼容对象存储 |
| `OIDC_ENABLED` / `OIDC_*` | `false` / 空 | 可选的企业 OIDC 登录配置 |

JWT 默认密钥首次启动时生成并写入 `./data/jwt/jwt-private.pem` 与 `jwt-public.pem`，重启会复用，不会每次重启使已有令牌全部失效。自动密钥只适合单实例或开发环境；多实例或容器重建部署必须提供同一组固定密钥。密钥文件不完整时服务端会启动失败，而不会静默覆盖。生产环境不要把密钥、证书或 `.env` 提交到仓库。

本地前端开发默认从 Vite 的 `http://localhost:5173` 访问。若使用其他端口，请显式设置 `ALLOWED_ORIGINS` 和 `WS_ALLOWED_ORIGINS`。`application-prod.yml` 默认只允许 `app://dawnstack`，部署时按实际站点来源覆盖。

## API 一览

统一响应为 `{ code, message, data, traceId }`，`code=0` 表示成功。

### 认证 `/api/v1/auth`

`POST /register`、`POST /login`、`POST /refresh`、`POST /logout`、`GET /me`；OIDC 使用 `/oidc/status`、`/oidc/authorize`、`/oidc/callback`。除登录、注册、刷新和 OIDC 回调外均需 Bearer JWT。

### 团队 `/api/v1`

`GET /teams`、`POST /teams`、`GET /teams/{id}`、`GET /teams/{id}/members`、`POST /teams/{id}/members`、`DELETE /teams/{id}/members/{userId}`、`POST /teams/{id}/invites?ttlHours=24`、`POST /invites/{code}/accept`。角色为 `OWNER` / `ADMIN` / `MEMBER`，管理操作由服务端校验。

### 共享与分享 `/api/v1`

团队共享会话 `GET|POST /teams/{teamId}/sessions`、`GET /teams/{teamId}/sessions/{sharedId}`；只读分享 `POST /shares`、`GET /shares/{token}?password=`（公开只读，记录访问审计）、`DELETE /shares/{id}`；评论 `GET|POST /sessions/{sharedId}/comments`，并广播 `COMMENT_ADDED`。

### 同步 `/api/v1/sync`

`POST /sync/push` 和 `GET /sync/pull?since={cursor}&deviceId=`。推送项包含 `entityType`、`entityId`、`payload`、`updatedAt`、可选 `deleted`；服务端较新时返回冲突而不覆盖。

### 文件 `/api/v1/files`

`POST /presign` 返回 `fileId`、`uploadUrl`、`downloadUrl`、`method`、`expiresAt`；`PUT /files/{token}` 上传，`GET /files/{token}` 下载。上传属于所有者，文件大小默认上限 50 MB。

### 实时 `/ws`

STOMP over WebSocket（另提供 SockJS 端点），主题为 `/topic/team.{teamId}`、`/topic/session.{sharedId}`、`/topic/user.{userId}`。CONNECT 需要 Bearer JWT，SUBSCRIBE 在服务端校验团队成员关系。

### 团队知识库与审计

知识库接口位于 `/api/v1/teams/{teamId}/kb` 与 `/kb-policy`，支持带标题/标签/正文权重的检索、版本历史、恢复和删除；写操作会广播事件并记录审计。审计查询 `GET /api/v1/teams/{teamId}/audit?limit=50&action=...` 仅对团队管理员开放。

## 生产部署与外部依赖

- `docker-compose.yml`：server + PostgreSQL 16 + Redis 7，适合本地容器验证；必须先设置 `DB_PASSWORD`，无弱默认值。管理员口令留空时从 `docker compose logs server` 查看一次性输出。
- `docker-compose.prod.yml`：增加 Nginx TLS 与 MinIO，JWT 密钥通过 Compose secrets 以只读文件挂载。按 `DEPLOYMENT.md` 创建证书、密钥和 `.env` 后再启动。
- OIDC/SSO：支持 issuer 自动发现、授权码流程、外部身份到本地 `oidc_` 账号的映射。
- 对象存储：`STORAGE_TYPE=minio` 时启用 S3/MinIO SigV4 预签名；默认仍为本地磁盘。
- Nginx 反向代理配置示例见 `deploy/nginx/dawnstack.conf`，`server_name`、证书路径与来源必须按实际部署替换。
- 自托管客户端更新服务与发布方式见 `update-server/README.md`，不内置任何个人发布仓库地址。

详见 `DEPLOYMENT.md`。

## 测试

`mvn -B test` 共 **29** 项自动化测试，使用内存 H2、Flyway V1–V5 和真实 Spring Security 过滤链；WebSocket 用例使用真实 STOMP 客户端。覆盖：

- 注册/登录/刷新轮换/注销、JWT 固定密钥与本地持久密钥跨重启互认；
- 首次管理员：空库随机或环境口令 BCrypt、已有用户不重置、弱口令拒绝、禁用演示账号、日志只输出一次且不输出环境口令；
- 团队、成员、邀请、共享会话、密码分享、评论、知识库权限与版本保留、审计、同步冲突与游标、文件预签名传输；
- WebSocket JWT 鉴权、订阅越权、来源校验、实时广播、认证接口限流；
- CORS 仅接受明确配置的来源，拒绝未列出的来源。

测试配置只使用测试期随机管理员口令和 `target/` 下的密钥目录，不写入生产数据，也不输出真实部署密钥。

## 实现边界

- 默认刷新令牌和限流存储为单实例内存实现；多实例部署使用 Redis 存储（`dawnstack.jwt.refresh-store=redis`、`dawnstack.rate-limit.store=redis`，compose 已配置）。
- 文件默认存于本地磁盘；生产可切换到 MinIO，需自行备份存储卷。
- 生产 profile 关闭 Swagger UI 和 OpenAPI JSON；开发 profile 可用于本地查看接口。
- 当前没有修改密码的自助接口；首次引导口令保存在部署密钥管理/管理员手中，后续应补充改密与重置流程。
- 尚待补充：镜像 CI、灰度发布自动化、审计日志导出与保留策略。
