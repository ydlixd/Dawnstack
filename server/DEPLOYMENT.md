# Dawnstack 生产部署与运维手册

> 适用后端：`dawnstack-server`（Java 21 / Spring Boot 3.5）

## 1. 拓扑

```
客户端 ──HTTPS/WSS──> Nginx(TLS 终结) ──> dawnstack-server
                                            ├─ PostgreSQL 16（业务数据，Flyway 迁移）
                                            ├─ Redis 7（刷新令牌/限流）
                                            └─ MinIO（对象存储，预签名 PUT/GET）
```

生产编排使用 `docker-compose.prod.yml` 与 `deploy/nginx/dawnstack.conf`。示例中的 `dawnstack.example.com`、`sso.example.com` 是保留域名/占位符，上线前必须替换；不要使用示例值作为真实口令。

## 2. 首次部署

1. 准备环境文件并替换所有空值：
   ```bash
   cp .env.example .env
   ```
   在 `.env` 中设置由密钥管理生成的 `DB_PASSWORD`、`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY`。`.env` 已被 `.gitignore` 忽略，不能提交。`ALLOWED_ORIGINS` / `WS_ALLOWED_ORIGINS` 改为实际客户端和站点的明确来源；不支持裸 `*`。
2. 准备 TLS 证书：将证书放到 `deploy/certs/fullchain.pem` 与 `deploy/certs/privkey.pem`，并把 `deploy/nginx/dawnstack.conf` 的 `server_name` 改成真实域名。证书目录已被忽略，不要把真实私钥或证书提交到仓库。
3. 生成并放置固定的 JWT RSA 密钥对：
   ```bash
   mkdir -p deploy/secrets
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 \
     -out deploy/secrets/jwt-private.pem
   openssl pkey -in deploy/secrets/jwt-private.pem -pubout \
     -out deploy/secrets/jwt-public.pem
   chmod 600 deploy/secrets/jwt-private.pem
   ```
   `docker-compose.prod.yml` 通过 Compose secrets 把这两个文件只读挂载到 `/run/secrets/jwt_private`、`/run/secrets/jwt_public`，并设置标准环境变量 `DAWNSTACK_JWT_PRIVATE_KEY_PATH` / `DAWNSTACK_JWT_PUBLIC_KEY_PATH`；服务启动时会校验二者成对、有效且至少 2048 位。不要用自动生成的实例密钥替代多实例共享密钥。若只做单实例验证，也可不挂载 secrets，而使用持久卷保存 `./data/jwt`（`DAWNSTACK_JWT_KEY_DIRECTORY`）下的自动密钥；这会使实例重建时旧令牌失效。
4. 可选管理员引导口令：`DAWNSTACK_ADMIN_PASSWORD` 留空时，空用户库首次启动会生成 24 位强口令，在事务提交后仅由服务端 `WARN` 日志输出一次；请立即在日志中查看并保存。也可以先在 `.env` 配置由密钥管理生成的非空强口令（至少 12 字符、UTF-8 不超过 72 字节），该口令不会写入日志。一旦已有任何用户，引导不会再创建或重置管理员。空库的首次引导建议只启动一个实例完成；多个实例同时首启时数据库唯一约束可能使其中一个实例启动失败，重启后会跳过初始化且不会使用固定口令。
5. 启动：
   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   docker compose -f docker-compose.prod.yml logs server
   ```
   首次启动日志会显示管理员初始化的结果；留空口令时请保存该次显示的随机口令，之后无法从 BCrypt 哈希恢复。
6. 检查服务状态：确认日志出现 `Started DawnstackApplication`，从受信内网访问 `/actuator/health`（Nginx 只允许回环与私有网段访问该路径），并用客户端来源验证登录/WebSocket。不要把 Actuator 或 Swagger 暴露到公网。

本地容器验证可使用 `docker-compose.yml`，同样先从 `.env.example` 准备 `.env` 且必须设置 `DB_PASSWORD`，不再提供弱默认数据库口令。该编排默认把 8080 仅映射给本机，管理员日志用 `docker compose logs server` 查看。

## 3. OIDC / SSO

- 状态查询：`GET /api/v1/auth/oidc/status`
- 发起登录：`POST /api/v1/auth/oidc/authorize`（可选 `redirectUri`）→ 返回 `authorizeUrl`、`state`
- 回调登录：`POST /api/v1/auth/oidc/callback` `{ code, state, redirectUri? }` → 返回本地 JWT/刷新令牌
- 外部身份映射为本地 `oidc_<标识>` 账号（首次登录自动创建）并签发本地 RS256 JWT；本地注册禁止占用 `oidc_` 前缀。
- 配置 `OIDC_ISSUER` 后可自动发现 `/.well-known/openid-configuration`；也可显式配置授权、令牌和 userinfo 端点。客户端 secret、issuer、redirect URI 必须来自真实 IdP 和密钥管理，不要提交到仓库。

## 4. 对象存储（MinIO）

- 生产编排已将 `STORAGE_TYPE` 设为 `minio`、`MINIO_ENDPOINT` 指向内部 MinIO；应用密钥至少需要目标桶的读写权限。生产建议创建独立最小权限用户，不把管理控制台公开到公网。
- `POST /api/v1/files/presign` 返回预签名 PUT URL，客户端直传；下载由 `/api/v1/files/{token}` 由服务端代理读取。
- 默认 `STORAGE_TYPE=local` 便于开发调试；容器内 `UPLOAD_DIR=/data/uploads` 使用持久卷。备份上传卷，或在生产改用 MinIO 并备份桶数据。
- TLS 终结在 Nginx，MinIO 的 `MINIO_ENDPOINT` 是内部地址；客户端拿到的上传链接是否可访问取决于你的公网对象存储入口配置，上线前应验证。

## 5. 安全默认与运维要求

- REST/WS 来源只能配置为明确的来源；默认是 `app://dawnstack` 与本地 Vite 端口 5173，生产用 `ALLOWED_ORIGINS` / `WS_ALLOWED_ORIGINS` 设置为实际站点。空值或裸 `*` 会启动失败，不要通过放开通配来源绕过。
- 源码没有固定管理员或演示口令。随机管理员口令只在首次创建成功后输出一次；已有账号不重置。演示账号默认不创建，显式创建时也是禁用、无可用口令。
- JWT 未配置共享密钥时，本地持久化密钥目录默认是 `./data/jwt`；多实例必须固定使用同一组 RSA 密钥。
- 认证接口按 IP 限流；生产 `prod` profile 使用 Redis 共享计数，并按实际流量调节 `RATE_LIMIT_AUTH_PER_MINUTE` / `RATE_LIMIT_SHARE_PER_MINUTE`。
- 生产 profile 在代码级禁用 Swagger/OpenAPI，Nginx 也返回 404；Actuator 只暴露 health/info/metrics 并仅允许私有网络访问。
- 日志用于排障时须按敏感信息处理：随机管理员引导口令会出现在首次启动日志一次；不要把 `.env`、JWT 私钥、证书、数据库备份或原始日志上传到公共仓库/工单。

## 6. 发布、灰度与回滚

- 镜像使用不可变版本标签（如 `dawnstack/server:1.0.0`）；发布顺序：测试环境 → 预发布 → 灰度 → 全量。
- 先启动新版本实例并做健康检查，再切换 Nginx upstream 或负载均衡流量；异常时切回旧实例。
- 数据库迁移只向前兼容（Flyway 只增不删）。发布前备份 PostgreSQL：`pg_dump -Fc`；回滚应用版本通常无需回滚数据库结构。
- 客户端更新包由 `update-server/` 自托管，通过 `UPDATE_PUBLIC_URL=https://<更新域名>` 发布清单。发布前校验 SHA-256，保留上一稳定包以便回滚；不要把内网地址、个人仓库或令牌写入清单。详见 `update-server/README.md`。

## 7. 监控与告警（建议阈值）

- `/actuator/health`：连续 2 次非 UP 告警。
- `/actuator/metrics`：HTTP 5xx 比例 > 1% 持续 5 分钟；P95 接口时延 > 1s；JVM 堆使用 > 85%；数据库连接池等待 > 1s。
- 磁盘：上传目录/数据库卷/日志卷使用率 > 80%；备份任务失败即时告警。
- 日志：集中收集 `dawnstack-server` 日志（含 traceId），按敏感信息保护；不要打印密码、令牌或私钥。审计事件见 `qs_audit_log`。

## 8. 备份与恢复

- PostgreSQL 每日全量 + WAL 归档；恢复后运行 Flyway 校验。
- 备份 MinIO 桶；本地存储模式需备份 `UPLOAD_DIR`。
- 备份 `deploy/secrets/` 中的 JWT 密钥（通过密钥管理或离线加密备份），否则实例丢失后现有令牌全部失效。不要把备份提交到源码仓库。
- Redis 仅存刷新令牌/限流计数，故障时用户重新登录即可，无需备份。
