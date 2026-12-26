# Dawnstack 客户端

Dawnstack 是一个基于 Electron 的本地多 Agent 协作桌面客户端：在本机管理多个编码 Agent CLI、模型配置、会话、群聊、工作流、Bot 调度与统计，并可选连接自托管服务进行团队协作。桌面端使用 Electron 45、React 18、TypeScript 5，会话数据保存在本机 SQLite（`sql.js`）。

本目录是公开源码快照中的 `code/` 客户端工程；`../server/` 是可选的云端协作服务端，两者可独立运行。

## 运行环境

- Node.js 22.12+ 与 npm（当前 Electron 45 / Vitest 5 依赖要求；本次公开快照验证使用 Node.js v24.15.0）
- Git（运行发布/仓库相关的单元测试时需要）
- 可用的图形桌面（`npm run dev`、`npm start`、`npm run smoke` 需要 Electron 窗口）
- 本次验证环境为 Windows x64；其他桌面系统未在本次公开快照中逐一验证

## 安装、构建与运行

```bash
cd code
npm ci                 # 按 package-lock.json 安装依赖（锁文件使用 registry.npmjs.org）
npm run dev            # 开发模式启动 Electron
npm run typecheck      # TypeScript 类型检查（主进程 + 渲染层）
npm test               # Vitest 单元/集成测试
npm run build          # 构建主进程、preload 与渲染层到 out/
npm start              # 运行已构建的客户端（electron-vite preview）
```

其他可选验证：

```bash
npm run smoke          # 需先 build；启动应用、执行界面断言并截图到 smoke-output/main.png
npm run test:e2e       # 需先 build；执行另一组界面冒烟断言
npm run test:watch     # 监听模式的单元测试
node scripts/probe-agent.cjs --help   # Agent CLI 协议探测脚本，见 docs/AGENT-ADAPTERS.md
```

- `npm run smoke` / `npm run test:e2e` 需要可交互的图形桌面；在无显示器的 CI 中请至少运行 `npm test`、`npm run typecheck` 与 `npm run build`。
- 本公开快照不包含 Windows/macOS 安装包构建、发布上传或内部签名脚本；`electron-builder.yml` 仅保留为参考配置。`npm run build` 生成的 `out/` 可直接用 Electron 运行。
- 不需要内置测试账号、真实模型 API Key 或联网发布服务即可构建和运行单元测试；大多数测试使用临时目录、假 CLI 与本地 mock。

## 首次登录

客户端不再内置任何可登录的固定账号或口令。

全新用户数据目录（尚不存在 `accounts.json`，也没有管理员投放的 `initial-account.ini`）首次启动时：

1. 客户端自动创建本机管理员，用户名为 `admin`；
2. 生成一个高熵随机初始口令。口令只以 scrypt 摘要写入 `accounts.json`，明文只写入用户数据目录下的 `first-login.txt`；启动日志会打印该文件的完整路径；
3. 用 `admin` 和 `first-login.txt` 中的初始口令登录；首次成功登录后，`first-login.txt` 会自动删除。

`first-login.txt` 位于 Electron 的用户数据目录（`app.getPath('userData')`）：Windows 通常为 `%APPDATA%\dawnstack\first-login.txt`，macOS 通常为 `~/Library/Application Support/dawnstack/first-login.txt`，Linux 通常为 `~/.config/dawnstack/first-login.txt`。实际位置以启动日志 `[auth]` 行为准，不要将 `first-login.txt` 提交到版本库或发送给他人。

- 未登录就重启：账号与 `first-login.txt` 会保留。
- 忘记口令：退出应用，删除用户数据目录中的 `accounts.json` 与 `first-login.txt`，再次启动会重新生成随机初始口令（这会重置本机登录账号；业务数据库不会被删除）。
- 管理员预置账号：可在用户数据目录或 `%ProgramData%\dawnstack\` 放置 `initial-account.ini`，格式如下。启动时会被导入为 scrypt 摘要并删除原明文文件；不要提交真实凭据。

  ```ini
  [account]
  username=your-admin
  password=replace-with-a-strong-password
  displayname=系统管理员
  ```

### 可选在线账号服务

登录窗口另有“注册账号”入口，但公开版默认不连接任何在线账号服务，也不依赖下载站：

- `DAWNSTACK_DOWNLOAD_AUTH_URL`：可选的在线账号校验接口（POST `{ identifier, password }`，返回 `{ ok, user }` 格式）。
- `DAWNSTACK_DOWNLOAD_REGISTER_URL`：可选的在线账号注册接口。

两者均未设置时，只接受本机账号；注册入口会明确提示未配置注册服务，不会回退到固定账号。接入自己的账号服务时，请确认其属于你信任的部署方。

云端协作（“协作”页）使用所连接服务端的独立账号体系，与上述本机登录相互独立；客户端不内置云端默认账号或口令，请由服务端部署者初始化账号。

## 网络与安全默认值

- **更新**：默认检查公开仓库 `ydlixd/Dawnstack` 的 GitHub Releases API，可用 `DAWNSTACK_UPDATE_URL` 指向自己的 HTTPS 更新清单。更新包必须提供合法的 SHA-256；默认不内置更新签名公钥，如部署者通过 `DAWNSTACK_UPDATE_SIGNING_PUBLIC_KEY`（PEM，可用字面量 `\n` 表示换行）与可选的 `DAWNSTACK_UPDATE_SIGNING_KEY_ID` 配置了公钥，则还会强制校验清单的 Ed25519 签名。客户端不包含签名私钥。
- **安装包来源校验**：公开源码构建默认不启用，不要求签名清单，也不会因此阻止登录。只有部署者显式启用并配置验证服务时才进行校验；`auth_expires` 仅作为清单信息展示，不作为登录门禁。
- **API Key**：自定义模型 API Key 通过 Electron `safeStorage` 保存；不可用时使用用户数据目录中的本机随机密钥。可移植备份使用本机随机密钥（前缀 `p2:`），不随 `config.json` 跨设备解密；旧版使用固定应用级密钥的 `p1:` 备份已不再解密，换机后请重新输入 API Key。
- **外部链接**：主窗口只允许受信任的 HTTPS 域名、当前更新源同源地址，以及部署者通过 `DAWNSTACK_VERIFY_BASE` 指定的验证域名。
- **演示模式**：默认开启模拟引擎，可在设置中关闭；也可用 `DAWNSTACK_DEMO=0` 修改默认值。真实 Agent CLI 的行为取决于本机安装的 CLI 版本与登录状态。

可选环境变量还包括：

| 变量 | 作用 |
| --- | --- |
| `DAWNSTACK_ARGS_<AGENT>` | 覆盖对应 Agent 的启动参数（空格分隔或 JSON 数组），详见 `docs/AGENT-ADAPTERS.md` |
| `DAWNSTACK_DEMO=0` | 默认关闭模拟引擎 |
| `DAWNSTACK_DOWNLOAD_AUTH_URL` / `DAWNSTACK_DOWNLOAD_REGISTER_URL` | 接入自托管的在线账号校验 / 注册服务 |
| `DAWNSTACK_UPDATE_URL` | 自定义 HTTPS 更新清单地址 |
| `DAWNSTACK_UPDATE_SIGNING_PUBLIC_KEY` / `DAWNSTACK_UPDATE_SIGNING_KEY_ID` | 可选：启用更新清单签名校验 |
| `DAWNSTACK_VERIFY_BASE` | 可选：安装包来源校验的验证页基础地址 |
| `DAWNSTACK_GITHUB_TOKEN` / `GH_TOKEN` | 可选：提升 GitHub Releases API 限流额度（用于可选的发布服务） |

## 代码结构

- `src/main/`：Electron 主进程、IPC、服务（认证、设置、更新、协作、工作流等）
- `src/preload/`：预加载脚本与类型声明
- `src/renderer/`：React 18 界面
- `src/shared/`：共享类型、事件、模型/Agent 配置与工具函数
- `tests/`：Vitest 单元与集成测试，以及假 CLI 夹具
- `scripts/`：冒烟/e2e 脚本与 Agent 协议探测脚本
- `out/`：`npm run build` 的输出（不提交）

Agent CLI 适配、事件归一化、启动参数覆盖与协议探测说明见 [docs/AGENT-ADAPTERS.md](docs/AGENT-ADAPTERS.md)。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
