# Dawnstack Agent CLI 适配指南

> 适用公开快照：客户端 v1.3.26　|　相关代码：`src/main/adapters/`、`scripts/probe-agent.cjs`

本文说明如何把本机已安装的 Agent CLI 接入 Dawnstack：运行模式、事件归一化、启动参数覆盖、协议探测脚本与契约测试。**各 CLI 的参数和输出格式会随版本变化；本文中的默认值以当前源码为准，不代表对所有 CLI 版本都做过实测。** 接入或升级后请以协议探测结果和测试为准。

## 1. 运行模式

| 模式 | 触发条件 | 说明 |
| --- | --- | --- |
| 模拟模式 | 设置中 `demoMode=true` 且未检测到可用 CLI，或显式启用模拟 | 使用内置模拟适配器产生标准事件流，不调用外部 CLI |
| 真实进程模式 | 检测到可执行文件（PATH、常见安装路径或 `customAgentPaths`） | `BaseAdapter` 启动 CLI，经 stdin 或命令行参数传入提示词；stdout/stderr 按行读取并归一化 |
| 纯文本降级 | 真实 CLI 输出不是 JSON 行 | 非 JSON 行按 `text_delta` 处理；工具调用/思考计数取决于实际输出 |

关闭演示模式：在设置中取消模拟模式，或设置环境变量 `DAWNSTACK_DEMO=0` 改变新安装的默认值。真实 CLI 的登录状态、套餐额度与可用模型由该 CLI 自身管理。

## 2. 标准事件与归一化

标准事件（`src/shared/events.ts`）：`session_started`、`thinking`、`tool_started`、`tool_finished`、`text_delta`、`completed`、`failed`、`raw_log`。

`src/main/adapters/protocol.ts` 的 `normalizeOutputLine()` 对每行输出做映射（类型名大小写不敏感，`.`/`-` 转为 `_`）：

| 输出中的 `type` / `event` / `kind` | 归一化为 | 关键字段（取第一个存在的） |
| --- | --- | --- |
| `session_started` / `init` / `system` / `start` | `session_started` | `session_id` / `sessionId` / `id` |
| `thinking` / `reasoning` / `thought` / `thinking_delta` | `thinking` | `text` / `content` / `delta` / `summary`；`title`；`duration_ms` |
| `tool_use` / `tool_call` / `tool_started` / `function_call` | `tool_started` | `id` / `call_id` / `tool_use_id`；`name` / `tool` / `tool_name`；`input` / `args` / `arguments` |
| `tool_result` / `tool_finished` / `function_result` | `tool_finished` | `id` / `call_id`；`content` / `result` / `output`；`is_error`；`duration_ms` |
| `text_delta` / `assistant_delta` / `content_delta` / `text` / `assistant` / `message` | `text_delta` | `delta` / `text` / `content`（数组时拼接各段 `text`） |
| `result` / `completed` / `done` / `finish` / `end` | `completed`（若带 `result` 文本会先输出一次 `text_delta`；`is_error=true` 转 `failed`） | `duration_ms`；`subtype` / `status` |
| `error` / `failed` / `exception` | `failed` | `code` / `error_code`；`message` / `error` / `detail` |
| 其他 JSON 对象 | `raw_log`（不进入正文，仅调试日志） | 原始行 |
| 非 JSON 行 | `text_delta`（追加换行） | 原始文本 |

若某引擎使用不同的字段名，请在 `protocol.ts` 中补充映射，并用探针录制样本、增加契约测试。OpenCode 的嵌套 `part` 事件由 `protocol.ts` 专门处理。

## 3. 默认启动参数与覆盖

每个适配器的默认命令在 `src/main/adapters/providers.ts` 中定义。常用摘要（**以当前代码为准**）：

| Agent | 提示词传递 / 默认命令摘要 | 覆盖变量 |
| --- | --- | --- |
| DevEco Code | stdin；`run --format json --model <provider/model>` | `DAWNSTACK_ARGS_DEVECO` |
| OpenCode | stdin；`run --format json --model <provider/model>` | `DAWNSTACK_ARGS_OPENCODE` |
| Kimi Code CLI | 参数；`--prompt <提示词> --output-format text --model <别名>` | `DAWNSTACK_ARGS_KIMI` |
| Claude Code | stdin；`-p --output-format text --model <别名>` | `DAWNSTACK_ARGS_CLAUDE` |
| Codex (OpenAI) | stdin；`exec --skip-git-repo-check --color never [--model <slug>] -` | `DAWNSTACK_ARGS_CODEX` |
| Gemini CLI | stdin；`--skip-trust -p - --output-format text --model <id>` | `DAWNSTACK_ARGS_GEMINI` |
| Qwen Code | 参数；位置参数为提示词，另有 `--model` / `--output-format text` / `--auth-type` | `DAWNSTACK_ARGS_QWEN` |
| Grok / MiniMax | 参数；`-p <提示词> --model <id>` | `DAWNSTACK_ARGS_GROK` / `DAWNSTACK_ARGS_MINIMAX` |
| Aider | 参数；`--message <提示词> --model <别名>` 及非交互、无 Git、UTF-8 等选项 | `DAWNSTACK_ARGS_AIDER` |
| 豆包 | 参数；`-p <提示词> --model <id> --output-format text` | `DAWNSTACK_ARGS_DOUBAO` |
| 文心快码 Zulu | 参数；`run --query <提示词> --model <id> --display delta-stream` | `DAWNSTACK_ARGS_COMATE` |
| WorkBuddy / Hermes / DeepSeek Harness | 默认参数见 `providers.ts`；是否可用取决于本机 CLI 及其版本 | `DAWNSTACK_ARGS_WORKBUDDY` / `DAWNSTACK_ARGS_HERMES` / `DAWNSTACK_ARGS_DEEPSEEK` |

- 覆盖格式：空格分隔或 JSON 数组。例如：

  ```bash
  export DAWNSTACK_ARGS_DEVECO="--print --model deepseek-v4 --output-format jsonl"
  export DAWNSTACK_ARGS_OPENCODE='["run","--model","opencode/default","--jsonl"]'
  ```

- 提示词可能经 stdin 传入，也可能作为命令行参数传入，取决于适配器（见 `promptInArgs` 或 `providers.ts` 的实现）。参数数组直接传给进程，不经过 shell。
- 预置模型 ID 会经 `src/shared/model-presets.ts` 映射为各 CLI 的原生模型名或别名。失效的旧模型 ID 会归一到该引擎的当前推荐模型。
- 可执行文件查找顺序：`settings.customAgentPaths[key]`（可在用户数据 `config.json` 中配置）→ 各 Agent 的常见安装路径 → PATH（`where` / `which`）。也可在“环境检测”弹窗查看实际路径与版本。
- 各部分对其他引擎（例如 Qwen 的第三方网关、Codex 的 `model_provider`、Aider 的 `.aider.conf.yml`）的兼容逻辑以实际源码为准。接入前请先实测。

## 4. 协议探测脚本

`scripts/probe-agent.cjs` 以非交互方式调用 CLI、采集 stdout/stderr，按标准事件分类并给出结论，同时可把原始输出保存为 JSONL 样本。

在 `code/` 目录执行：

```bash
# 探测真实 CLI（--args 为除可执行文件外的参数）
node scripts/probe-agent.cjs --agent deveco --cmd /path/to/deveco --args "--print --model xxx --output-format jsonl"

# 使用内置假 CLI 自测脚本本身
node scripts/probe-agent.cjs --agent deveco --cmd node --args "tests/fixtures/fake-cli.cjs"

# 查看参数
node scripts/probe-agent.cjs --help
```

报告包含：Agent/命令、耗时与退出码、stdout 行数与 JSON/纯文本行数、标准事件计数、结论、建议参数，以及样本保存路径。

| 结论 | 建议处理 |
| --- | --- |
| NDJSON 事件流 | 用 `DAWNSTACK_ARGS_<AGENT>` 验证，或在 `providers.ts` 更新默认参数；将样本放到 `tests/fixtures/<agent>/sample.jsonl` 并补充 `protocol.test.ts` 用例 |
| 混合输出 / 纯文本输出 | 优先寻找 CLI 的 JSON 输出开关；没有时接受文本降级，并明确该引擎无法统计深度思考/工具调用 |
| 未知 JSON 字段 | 在 `protocol.ts` 增加字段别名，或用该引擎的样本补充解析测试 |
| 无 stdout 输出 | 检查参数、是否必须 TTY、是否需要非交互确认、凭据是否有效（先看 stderr 摘要） |

脚本参数：`--agent <key>`、`--cmd <可执行文件>`、`--args "<参数>"`、`--prompt "<提示词>"`、`--timeout <毫秒>`、`--out <样本路径>`。具体默认值与扩展名以 `--help` 和脚本源码为准。

客户端内也有同类能力：主菜单 → 环境检测 → 对在线 Agent 点击“探测协议”，复用正式运行时的归一化逻辑展示结论与事件计数。

## 5. 契约测试

1. 将探针生成的 JSONL 整理到 `tests/fixtures/<agent>/sample.jsonl`（保留 session / thinking / tool_use / tool_result / delta / result 的典型顺序）。
2. 在 `tests/unit/protocol.test.ts` 增加用例：读取样本、`parseAll()` 后断言事件类型序列、工具配对、耗时与文本拼接。
3. 若调整了启动参数，补充对 `adapter` 生成命令的断言。
4. 真实子进程路径由 `tests/unit/real-process.test.ts` 与 `tests/fixtures/fake-cli.cjs` 覆盖：spawn、stdin、NDJSON 解析、`stop` 终止进程树、非零退出合成 `failed`。
5. 适配器/协议改动后至少运行 `npm test`；涉及 Electron 窗口或真实 CLI 的验证需要在本机图形环境中进行，未验证的能力不要写入文档或断言。

## 6. 常见问题

- **Windows 下中文乱码**：CLI 输出需为 UTF-8；`BaseAdapter` 已设置 `FORCE_COLOR=0`、`NO_COLOR=1`。若 CLI 强制 GBK 输出，需要在适配器中转码后再解析。
- **单行过长**：`BaseAdapter` 对超长行做截断保护，工具结果与思考文本也会截断；具体阈值见源码。
- **停止不彻底**：`stop()` 先尝试优雅终止，再对进程树执行强制结束（Windows 使用 `taskkill /PID <pid> /T /F`，POSIX 通过父子进程表自底向上结束），实现见 `src/main/utils/kill-tree.ts`。
- **退出码非 0 但已输出 result**：以 `completed` 事件为准；未输出 result 时合成 `failed(PROCESS_EXITED)`。
- **协议升级**：CLI 升级后重新运行探针并将新样本替换到 `tests/fixtures/<agent>/`，再执行 `npm test`。
