# 第三方组件说明

Dawnstack 使用或依赖下列开源组件。本文件是便于查阅的概览，不是完整许可证文本，也不替代各组件随制品分发的许可证。确切版本以 [`code/package-lock.json`](code/package-lock.json)、[`server/pom.xml`](server/pom.xml)、各模块 POM 及其有效 POM 为准；传递依赖以锁文件和 Maven 依赖树为准。版权和完整许可证条款归各作者所有。

## 桌面客户端（`code/`）

| 组件 | 用途 | 许可证（依据锁文件元数据） |
| --- | --- | --- |
| Electron | 桌面应用运行时 | MIT |
| React / React DOM | 界面渲染 | MIT |
| Zustand | 渲染层状态管理 | MIT |
| TypeScript | 类型检查与编译 | Apache-2.0 |
| electron-vite / Vite | 构建与开发服务器 | MIT |
| @vitejs/plugin-react | React 构建插件 | MIT |
| Vitest | 单元与集成测试 | MIT |
| electron-builder | 应用打包配置与工具 | MIT |
| electron-log | 主进程日志 | MIT |
| markdown-it | Markdown 渲染 | MIT |
| highlight.js | 代码高亮 | BSD-3-Clause |
| qrcode | 二维码生成 | MIT |
| sql.js | 基于 WebAssembly 的 SQLite | MIT |
| ws | WebSocket 客户端 | MIT |
| zod | IPC 与配置校验 | MIT |
| @types/* | TypeScript 类型声明 | MIT |

锁文件中的传递依赖还包含其他开放源代码组件，主要使用 MIT、ISC、BSD 与 Apache-2.0 等许可证；其中可包括 `caniuse-lite`（CC-BY-4.0）、`lightningcss`（MPL-2.0）、`truncate-utf8-bytes`（WTFPL）等。完整列表和各包许可证字段可从锁文件（安装后亦可查看 `node_modules` 中各包的 LICENSE）核对。

应用运行时使用的 Node.js 与 OpenJDK 分别由其项目按其许可证分发，不在本仓库内再分发；使用前请遵守对应运行环境的许可证。

## 云端协作服务（`server/`）

| 组件 | 用途 | 许可证（常见发布形式） |
| --- | --- | --- |
| Spring Boot / Spring Framework | 应用框架 | Apache-2.0 |
| Spring Security | 认证、授权与密码哈希 | Apache-2.0 |
| Spring Data Redis / Spring WebSocket | Redis 集成与 STOMP WebSocket | Apache-2.0 |
| Spring Boot Actuator | 健康检查与指标端点 | Apache-2.0 |
| MyBatis-Plus | 数据访问 | Apache-2.0 |
| H2 Database Engine | 默认嵌入式数据库（运行时可替换） | MPL-2.0 或 EPL-1.0（双许可） |
| PostgreSQL JDBC Driver | PostgreSQL 连接驱动 | BSD-2-Clause |
| Flyway | 数据库结构迁移 | Apache-2.0（Community 版本） |
| JJWT（jjwt-api / impl / jackson） | JWT 生成与验证 | Apache-2.0 |
| Lombok | 编译期代码生成（仅构建期） | MIT |
| Jackson | JSON 序列化 | Apache-2.0 |
| springdoc-openapi / Swagger UI | 开发环境的 OpenAPI 与接口文档 | Apache-2.0 |
| Lettuce / Netty | Redis 客户端与网络运行时 | Apache-2.0 |
| JUnit 5 / Mockito / AssertJ / Spring Boot Test | 测试 | EPL-2.0 / MIT / Apache-2.0 / Apache-2.0（分别为对应组件） |

Spring Boot BOM 管理了多数传递依赖的版本；Maven 插件、内嵌容器和其他传递依赖同样分别适用其各自许可证。请以实际解析到的 JAR 元数据、POM 和随附的 LICENSE / NOTICE 文件为准。

## 外部工具与服务

本仓库不捆绑第三方 Agent CLI 或模型提供商的可执行程序。用户可以自行安装并连接 Claude Code、Codex、Gemini CLI、OpenCode、DeepSeek、Qwen、Kimi 等外部工具，但它们的代码、许可证、账号、额度和数据处理规则由各自提供方决定。模型厂商名称与图标等标识归各自权利人所有。

本项目不包含对这些第三方工具、模型提供方、OIDC 提供商或对象存储服务的认可或保证。使用或再分发第三方组件时，请保留其版权声明与许可证文本。

如果你认为某个组件或声明需要更正，请提交 Issue 或 Pull Request。
