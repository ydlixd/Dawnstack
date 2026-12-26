# 参与贡献

感谢你愿意改进 Dawnstack。无论是问题报告、文档修正、测试补充还是代码贡献，都欢迎参与。

## 开始之前

1. 阅读 [README.md](README.md)、[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 和 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。
2. 搜索已有 Issue，避免重复报告。
3. 安全问题不要通过公开 Issue 报告，请按 [SECURITY.md](SECURITY.md) 私下联系维护者。
4. 参与讨论和评审时请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。

## 开发环境

- 客户端：Node.js **22.12 或更高版本**、npm。当前锁定的 Electron 45 与 Vitest 5 不支持 Node 20。
- 服务端：JDK 21、Maven 3.6.3+（建议使用 3.9+）。
- 可选：Docker 与 Docker Compose，用于服务端自带的部署示例。

首次安装客户端依赖时会下载 Electron 二进制；首次构建服务端会下载 Maven 依赖。请为这些下载准备可用的网络与足够的磁盘空间。

## 本地运行

先构建并启动服务端（默认使用 H2 文件库，不需要预装数据库）：

```bash
cd server
mvn -B test
mvn -B -DskipTests package
java -jar dawnstack-boot/target/dawnstack-boot-1.0.0.jar
```

首次空库启动会创建管理员 `admin`。如果启动前设置了 `DAWNSTACK_ADMIN_PASSWORD`，使用该口令；否则随机生成的初始口令**只在服务端日志中显示一次**。服务端默认不会创建可用的演示账号。请查阅启动日志并按 [docs/CONFIGURATION.md](docs/CONFIGURATION.md) 妥善保存口令，不要把它提交到仓库或发到 Issue。

服务端健康检查为 `http://localhost:8080/actuator/health`。随后另开终端启动客户端：

```bash
cd code
npm ci
npm run dev
```

全新用户数据目录首次启动客户端时，会创建本地用户名 `admin` 并把随机初始口令写入 `<userData>/first-login.txt`（Windows 通常为 `%APPDATA%\dawnstack\first-login.txt`）；启动日志会打印该文件路径。首次成功登录后该文件会自动删除。公开源码不提供固定的可登录账号或演示口令。云端协作账号与本机账号相互独立，需在客户端的协作设置中填写服务端地址（本机开发默认 `http://localhost:8080`）；非本机回环地址必须使用 HTTPS。

服务端也可以通过 [`server/docker-compose.yml`](server/docker-compose.yml) 或 [`server/docker-compose.prod.yml`](server/docker-compose.prod.yml) 启动。请先阅读 [server/README.md](server/README.md)，设置必填的数据库口令和密钥；不要直接使用示例值或把本地 `.env` 提交到仓库。

## 测试与检查

提交改动前，至少运行与改动相关的检查。完整检查命令与 CI 相同：

```bash
# 客户端
cd code
npm test
npm run typecheck
npm run build

# 服务端
cd ../server
mvn -B test
mvn -B -DskipTests package
```

如果改动涉及客户端与服务端的协议、数据结构或配置，请同时运行两侧测试，并补充协议、迁移或兼容性测试。若检查未能运行，请在 Pull Request 中说明原因和已验证的范围，不要声称尚未运行的检查已通过。

CI 使用 GitHub 托管的 Ubuntu runner，在 Node.js 22 与 JDK 21 下执行上述命令。CI **不会**运行私有签名、安装包制作或发布脚本，贡献者也无需在公开 CI 中配置这些流程。

## 代码与文档约定

- 保持现有技术栈与目录结构；不要引入私有服务、凭据或内部下载 / 发布渠道。
- 客户端渲染层不能直接访问 Node.js 或任意 IPC；沿用 preload 中的白名单与主进程的 zod 校验，不扩大渲染层的权限边界。
- 新配置必须有安全的默认值，并在 `.env.example`（如有环境变量）和 [docs/CONFIGURATION.md](docs/CONFIGURATION.md) 中说明。
- 数据库结构变更使用新的 Flyway 迁移文件，不要修改已发布的迁移历史。
- 不提交真实令牌、私钥、口令、用户数据、日志中的敏感内容或本机绝对路径。需要示例时使用明显的占位符。
- 不新增没有源码依据的能力、性能或兼容性声明。用户可见文档使用简体中文，并保留必要的英文技术词。
- 尽量让每个 Pull Request 聚焦一个主题；避免无关格式化或大范围重排。

## Pull Request 流程

1. 从默认分支创建主题分支，完成最小且完整的改动。
2. 补充或更新测试、文档和 `.env.example`（如适用）。
3. 运行相关检查，并在 Pull Request 描述中写明改动、验证命令与结果、已知限制。
4. 通过仓库的 Pull Request 模板填写摘要、关联 Issue 与检查清单。
5. 回应评审意见，直到检查通过并获得维护者批准。

维护者可能会要求拆分过大的改动、补充测试或移除敏感信息。合并前请确保所有讨论已解决。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。除非你在贡献时明确声明，否则你提交的贡献将按该许可证授权。贡献前请确认你有权提交相关代码和文档，并保留必要的第三方版权与许可声明。
