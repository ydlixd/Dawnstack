# Dawnstack 自动更新服务端

零外部依赖的 Node.js HTTP 服务，用于托管客户端更新清单 `update.json` 和安装包。它不内置任何发布仓库地址，也不包含默认管理令牌。

## 1. 启动

环境：Node.js 20+。以下命令从 `server/` 根目录执行。管理令牌请从密码管理器获取至少 16 个字符的强随机值，不要写进源码、仓库或命令历史。

```bash
export UPDATE_ADMIN_TOKEN='<至少16位的强随机令牌>'
export UPDATE_PUBLIC_URL='http://127.0.0.1:8090'
node update-server/server.cjs
```

默认只监听 `127.0.0.1:8090`。若需要对外提供更新下载，让 Nginx 终结 TLS 并反代到本机服务，不要直接把管理端口暴露到公网。`UPDATE_ADMIN_TOKEN` 未设置时管理接口全部拒绝（进程仍提供公开的清单/下载接口）；设置但少于 16 个字符会启动失败。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `UPDATE_HOST` | `127.0.0.1` | 监听地址；对外服务时应经 Nginx 反代 |
| `UPDATE_PORT` | `8090` | 监听端口 |
| `UPDATE_DATA_DIR` | `update-server/data` | 清单、发布记录和安装包目录（相对源码位置，不随当前目录改变） |
| `UPDATE_ADMIN_TOKEN` | 无 | 上传/发布管理令牌；至少 16 个字符，未设置时管理接口拒绝访问 |
| `UPDATE_MAX_UPLOAD_MB` | `1024` | 单次上传上限（MB） |
| `UPDATE_PUBLIC_URL` | 请求的 Host | 反向代理后的对外 HTTPS 基地址，例如 `https://update.example.com`；生产必须设置 |

数据目录会包含安装包和发布清单，不得提交到 Git。`.gitignore` 已忽略 `update-server/data/`。

## 2. 接口

- `GET /health`：健康检查。
- `GET /update.json`（或 `/`）：最新更新清单；客户端「设置 → 软件更新清单 URL」填写公开的 `.../update.json`。
- `GET /download/<filename>`：下载安装包，支持 `Range` 断点续传。
- `GET /api/releases`：读取最新清单和最近 100 条发布记录，需要 `X-Update-Token` 或 `Authorization: Bearer <token>`。
- `POST /api/releases?version=...&filename=...&mandatory=false&notes=...`：上传安装包并发布，需要同样的管理令牌，请求体是二进制安装包。`version` 必填，`filename` 可省略；`notes` 最长 8000 字符并需 URL 编码，`mandatory` 接受 `true`/`1`/`yes`。仅接受 `.exe`、`.msi`、`.zip`、`.dmg`、`.pkg`、`.appimage`。

服务端在接收二进制流时计算 SHA-256，并更新发布清单与发布记录。上传不存在的版本号、为空或超过大小上限会返回错误；不会执行上传的二进制文件。

## 3. 发布一个安装包

先准备好已构建并测试的安装包（下面仅示例路径）：

```bash
curl --fail-with-body -X POST \
  -H "X-Update-Token: $UPDATE_ADMIN_TOKEN" \
  --data-binary @dist/Dawnstack-Setup-1.0.1.exe \
  "http://127.0.0.1:8090/api/releases?version=1.0.1&filename=Dawnstack-Setup-1.0.1.exe&mandatory=false"
```

查看公开清单并核对哈希：

```bash
curl -fsS http://127.0.0.1:8090/update.json
```

响应的 `url` 指向下载地址，`sha256` 是服务端计算出的安装包哈希，另有 `version`、`notes`、`publishedAt`、`mandatory`、`size`。客户端必须使用 HTTPS 获取清单并校验下载文件的 SHA-256。该服务本身不做代码签名；生产环境应使用团队自己的代码签名和发布审核流程。需要回滚时重新发布经过验证的上一稳定安装包，或在负载均衡/静态托管侧切回上一份清单。

## 4. 反向代理示例

```nginx
location = /update.json {
    proxy_pass http://127.0.0.1:8090/update.json;
    add_header Cache-Control "no-store";
}
location /download/ {
    proxy_pass http://127.0.0.1:8090/download/;
    proxy_buffering off;
}
location /api/releases {
    # 管理接口只允许可信内网；按实际出口地址调整
    allow 127.0.0.1;
    allow 10.0.0.0/8;
    deny all;
    proxy_pass http://127.0.0.1:8090/api/releases;
    client_max_body_size 4g;
}
```

在 Nginx 上配置真实域名的 TLS 证书，并将应用里的 `UPDATE_PUBLIC_URL` 设为该 HTTPS 地址，例如 `https://update.example.com`。如果使用其他静态托管（对象存储、CDN 或发布平台），只要保持相同的 `update.json` 字段、可访问的包 URL 和正确的 SHA-256 即可；本服务不绑定或预设任何托管仓库。
