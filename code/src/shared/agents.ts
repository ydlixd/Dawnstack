import type { AgentKey, AgentManifest } from './types'

export const AGENTS: Record<AgentKey, AgentManifest> = {
  deveco: {
    key: 'deveco',
    name: 'DevEco Code',
    short: 'D',
    description: '华为 DevEco 编程智能体，适合鸿蒙与全栈开发',
    gradient: 'linear-gradient(135deg,#9db4ff 0%,#7b8cff 45%,#8e6bff 100%)',
    models: ['deveco/DeepSeek V4.1 Flash', 'deveco/DeepSeek V4.1 Pro', 'deveco/GLM-5 Code'],
    defaultModel: 'deveco/DeepSeek V4.1 Flash',
    command: 'deveco',
    commonPaths: ['C:/Program Files/DevEco/Code/bin/deveco.exe', '/usr/local/bin/deveco', '/opt/homebrew/bin/deveco'],
    install: { kind: 'npm', package: '@deveco/deveco-code', bin: 'deveco' }
  },
  kimi: {
    key: 'kimi',
    name: 'Kimi Code CLI',
    short: 'K',
    description: 'Kimi 命令行编程智能体，长上下文理解',
    gradient: 'linear-gradient(135deg,#2b2f3a,#11131a)',
    models: ['kimi/kimi-for-coding', 'kimi/k3.1-pro', 'kimi/k3'],
    defaultModel: 'kimi/kimi-for-coding',
    command: 'kimi',
    commonPaths: ['%APPDATA%/npm/kimi.cmd', '%USERPROFILE%/.local/bin/kimi.cmd', '/usr/local/bin/kimi', '/opt/homebrew/bin/kimi'],
    install: { kind: 'npm', package: '@moonshot-ai/kimi-code', bin: 'kimi' }
  },
  workbuddy: {
    key: 'workbuddy',
    name: 'WorkBuddy',
    short: 'W',
    description: '办公协作智能体，擅长文档与流程处理',
    gradient: 'linear-gradient(135deg,#35d07f,#16a05a)',
    models: ['workbuddy/standard', 'workbuddy/pro', 'workbuddy/fast'],
    defaultModel: 'workbuddy/standard',
    command: 'workbuddy',
    commonPaths: ['%LOCALAPPDATA%/Programs/WorkBuddy/WorkBuddy.exe', '/usr/local/bin/workbuddy', '/opt/homebrew/bin/workbuddy'],
    simulatedOnly: true,
    bundleBin: 'WorkBuddy.exe'
  },
  hermes: {
    key: 'hermes',
    name: 'Hermes',
    short: 'H',
    description: '通用型智能体，覆盖问答、检索与工具调用',
    gradient: 'linear-gradient(135deg,#3d4654,#1b2028)',
    models: ['hermes/general', 'hermes/thinking', 'hermes/pro'],
    defaultModel: 'hermes/general',
    command: 'hermes',
    commonPaths: ['%APPDATA%/npm/hermes.cmd', '/usr/local/bin/hermes', '/opt/homebrew/bin/hermes'],
    install: { kind: 'npm', package: '@antt0481/hermes-cli', bin: 'hermes-cli' }
  },
  deepseek: {
    key: 'deepseek',
    name: 'DeepSeek Harness',
    short: 'DS',
    description: 'DeepSeek 实验与评测智能体',
    gradient: 'linear-gradient(135deg,#4b6bff,#243b9e)',
    models: ['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash'],
    defaultModel: 'deepseek/deepseek-flash',
    command: 'deepseek-harness',
    commonPaths: ['%LOCALAPPDATA%/Programs/DeepSeek Harness/DeepSeek Harness.exe', '/usr/local/bin/deepseek-harness', '/opt/homebrew/bin/deepseek-harness'],
    simulatedOnly: true,
    bundleBin: 'DeepSeek Harness.exe'
  },
  opencode: {
    key: 'opencode',
    name: 'OpenCode',
    short: 'O',
    description: '开源编程智能体，支持多模型后端',
    gradient: 'linear-gradient(135deg,#5b6472,#1d222b)',
    models: ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free', 'opencode/flint-v1.1-free', 'opencode/hy4-flash-free'],
    defaultModel: 'opencode/big-pickle',
    command: 'opencode',
    commonPaths: ['%APPDATA%/npm/opencode.cmd', '/usr/local/bin/opencode', '/opt/homebrew/bin/opencode'],
    install: { kind: 'npm', package: 'opencode-ai', bin: 'opencode' },
    bundleBin: 'opencode.exe'
  },
  claude: {
    key: 'claude',
    name: 'Claude Code',
    short: 'Cl',
    description: 'Anthropic Claude 编程智能体，擅长复杂推理与长上下文开发',
    gradient: 'linear-gradient(135deg,#e8956f,#d97757 55%,#b85c3e)',
    models: ['claude/claude-opus-5-5', 'claude/claude-sonnet-5-5', 'claude/claude-haiku-5-5'],
    defaultModel: 'claude/claude-sonnet-5-5',
    command: 'claude',
    commonPaths: ['%USERPROFILE%/.local/bin/claude.exe', '%APPDATA%/npm/claude.cmd'],
    install: { kind: 'npm', package: '@anthropic-ai/claude-code', bin: 'claude' },
    bundleBin: 'claude.exe'
  },
  codex: {
    key: 'codex',
    name: 'Codex (OpenAI)',
    short: 'Cx',
    description: 'OpenAI Codex 编程智能体，覆盖代码生成、重构与调试',
    gradient: 'linear-gradient(135deg,#19c39a,#10a37f 55%,#0b7a60)',
    models: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-astra', 'codex/gpt-6.2-sol'],
    defaultModel: 'codex/gpt-6.3-astra',
    command: 'codex',
    commonPaths: ['%USERPROFILE%/.local/bin/codex.cmd', '%APPDATA%/npm/codex.cmd'],
    install: { kind: 'npm', package: '@openai/codex', bin: 'codex' },
    bundleBin: 'codex.exe'
  },
  gemini: {
    key: 'gemini',
    name: 'Gemini CLI',
    short: 'G',
    description: 'Google Gemini 编程智能体，支持多模态与超大上下文',
    gradient: 'linear-gradient(135deg,#7ba7ff,#4285f4 50%,#9b72cb)',
    models: ['gemini/gemini-4-carbon', 'gemini/gemini-4-argon', 'gemini/gemini-3.6-flash'],
    defaultModel: 'gemini/gemini-4-carbon',
    command: 'gemini',
    commonPaths: ['%LOCALAPPDATA%/Programs/Gemini CLI/gemini.cmd', '%USERPROFILE%/.local/bin/gemini.cmd', '%APPDATA%/npm/gemini.cmd'],
    install: { kind: 'npm', package: '@google/gemini-cli', bin: 'gemini' },
    bundleBin: 'gemini.cmd'
  },
  copilot: {
    key: 'copilot',
    name: 'GitHub Copilot',
    short: 'GH',
    description: 'GitHub 官方 AI 编程助手，支持多主流模型',
    gradient: 'linear-gradient(135deg,#4b5563,#24292f)',
    models: ['copilot/gpt-5', 'copilot/claude-sonnet-5-5', 'copilot/gemini-3-pro'],
    defaultModel: 'copilot/gpt-5',
    command: 'copilot',
    commonPaths: ['%LOCALAPPDATA%/Programs/Microsoft VS Code/bin/copilot-shim/copilot.exe', '%APPDATA%/npm/copilot.cmd'],
    install: { kind: 'npm', package: '@github/copilot', bin: 'copilot' },
    bundleBin: 'copilot.exe'
  },
  cursor: {
    key: 'cursor',
    name: 'Cursor Agent',
    short: 'Cu',
    description: 'Cursor 编程智能体，面向 IDE 的代码编辑、补全与重构',
    gradient: 'linear-gradient(135deg,#3f4652,#0f1115)',
    models: ['cursor/auto', 'cursor/composer-1', 'cursor/gpt-5'],
    defaultModel: 'cursor/auto',
    command: 'cursor-agent',
    commonPaths: [],
    install: { kind: 'shim', bin: 'cursor-agent', version: '2026.12.15' }
  },
  grok: {
    key: 'grok',
    name: 'Grok (xAI)',
    short: 'X',
    description: 'xAI Grok 大模型智能体，擅长推理、代码与实时知识问答',
    gradient: 'linear-gradient(135deg,#52525b,#111114)',
    models: ['grok/grok-4-latest', 'grok/grok-code-fast-1', 'grok/grok-3-latest'],
    defaultModel: 'grok/grok-4-latest',
    command: 'grok',
    commonPaths: ['%APPDATA%/npm/grok.cmd', '%USERPROFILE%/.local/bin/grok.cmd'],
    install: { kind: 'npm', package: '@vibe-kit/grok-cli', bin: 'grok' }
  },
  aider: {
    key: 'aider',
    name: 'Aider',
    short: 'Ai',
    description: '开源结对编程智能体，基于 Git 精准修改代码',
    gradient: 'linear-gradient(135deg,#7c3aed,#14b8a6)',
    models: ['aider/claude-sonnet-5-5', 'aider/gpt-5', 'aider/deepseek-v3.2'],
    defaultModel: 'aider/claude-sonnet-5-5',
    command: 'aider',
    commonPaths: ['%USERPROFILE%/.local/bin/aider.exe', '%APPDATA%/Python/Python312/Scripts/aider.exe'],
    install: { kind: 'uv', package: 'aider-chat', bin: 'aider' }
  },
  qwen: {
    key: 'qwen',
    name: '通义千问 Qwen',
    short: '通',
    description: '阿里通义千问 Qwen 编程智能体，覆盖代码与全栈开发',
    gradient: 'linear-gradient(135deg,#8b7cf6,#615ced 55%,#4b3fd6)',
    models: ['qwen/qwen3.8-max', 'qwen/qwen3.8-flash', 'qwen/qwen3-coder-next'],
    defaultModel: 'qwen/qwen3.8-max',
    command: 'qwen',
    commonPaths: ['%APPDATA%/npm/qwen.cmd', '%USERPROFILE%/.local/bin/qwen.cmd'],
    install: { kind: 'npm', package: '@qwen-code/qwen-code', bin: 'qwen' }
  },
  doubao: {
    key: 'doubao',
    name: '豆包大模型',
    short: '豆',
    description: '字节跳动豆包大模型引擎，中文理解与代码生成',
    gradient: 'linear-gradient(135deg,#4f8cff,#2f6bff 55%,#1e4fd8)',
    models: ['doubao/seed-2-2-preview', 'doubao/seed-lite-7b', 'doubao/person-deepseek-v4-1-flash-261017'],
    defaultModel: 'doubao/seed-2-2-preview',
    command: 'doubao',
    commonPaths: [],
    install: { kind: 'npm', package: '@bytedance/doubao-cli', bin: 'doubao' }
  },
  glm: {
    key: 'glm',
    name: '智谱 GLM',
    short: 'GL',
    description: '智谱 GLM / CodeGeeX 编程智能体，代码补全与重构',
    gradient: 'linear-gradient(135deg,#4c7dff,#2f54eb 55%,#1d3bb8)',
    models: ['glm/glm-5.4', 'glm/glm-5.3', 'glm/glm-5.3-flash'],
    defaultModel: 'glm/glm-5.4',
    command: 'glm',
    commonPaths: [],
    install: { kind: 'npm', package: 'glm-acp-agent', bin: 'glm-acp-agent' }
  },
  comate: {
    key: 'comate',
    name: '文心快码',
    short: '文',
    description: '百度文心快码 Comate，中文研发场景 AI 编程助手',
    gradient: 'linear-gradient(135deg,#5b8dfd,#2932e1 55%,#1c24b8)',
    models: ['comate/ERNIE 5.5 Flash Preview', 'comate/GLM-5.4', 'comate/Deepseek V4.1 Flash'],
    defaultModel: 'comate/ERNIE 5.5 Flash Preview',
    command: 'comate',
    commonPaths: [],
    install: { kind: 'npm', package: '@comate/zulu', bin: 'zulu' }
  },
  spark: {
    key: 'spark',
    name: '讯飞星火',
    short: '星',
    description: '科大讯飞星火大模型编程助手，代码生成与问答',
    gradient: 'linear-gradient(135deg,#38bdf8,#1e9bff 55%,#0369a1)',
    models: ['spark/spark-x2', 'spark/spark-max', 'spark/spark-pro'],
    defaultModel: 'spark/spark-x2',
    command: 'spark',
    commonPaths: [],
    install: { kind: 'shim', bin: 'spark', version: '1.0.0' }
  },
  hunyuan: {
    key: 'hunyuan',
    name: '腾讯混元',
    short: '混',
    description: '腾讯混元大模型编程引擎，覆盖代码与办公场景',
    gradient: 'linear-gradient(135deg,#3b82f6,#0052d9 55%,#003a9e)',
    models: ['hunyuan/hunyuan-t1', 'hunyuan/hunyuan-turbos', 'hunyuan/hunyuan-code'],
    defaultModel: 'hunyuan/hunyuan-t1',
    command: 'hunyuan',
    commonPaths: [],
    install: { kind: 'shim', bin: 'hunyuan', version: '1.0.0' }
  },
  minimax: {
    key: 'minimax',
    name: 'MiniMax',
    short: 'MM',
    description: 'MiniMax 大模型智能体，长文本理解与代码推理',
    gradient: 'linear-gradient(135deg,#ff8a5c,#ff5a3c 55%,#d93a1e)',
    models: ['minimax/MiniMax-M4', 'minimax/MiniMax-M3.1-Flash', 'minimax/MiniMax-M2.7'],
    defaultModel: 'minimax/MiniMax-M4',
    command: 'minimax',
    commonPaths: ['%APPDATA%/npm/minimax.cmd'],
    install: { kind: 'npm', package: 'minimax-cli', bin: 'minimax' }
  }
}

/** 已移除的历史预置引擎：不再出现在新建会话中，仅用于兼容历史会话展示。 */
const LEGACY_AGENTS: Record<string, AgentManifest> = {
  idp: {
    key: 'idp' as AgentKey,
    name: '智能开发平台',
    short: '智',
    description: '已移除的预置引擎（历史会话仅可查看）',
    gradient: 'linear-gradient(135deg,#ff8a5c,#e8472b)',
    models: ['idp/default', 'idp/deepseek-v3', 'idp/qwen-max', 'idp/glm-4-plus'],
    defaultModel: 'idp/default',
    command: '智能开发平台-开发版',
    commonPaths: [],
    legacy: true
  },
  zhinengjiaofu: {
    key: 'zhinengjiaofu' as AgentKey,
    name: '智能交付',
    short: '交',
    description: '已移除的预置引擎（历史会话仅可查看）',
    gradient: 'linear-gradient(135deg,#ff7a7a,#e4002b 55%,#a80020)',
    models: ['zhinengjiaofu/default', 'zhinengjiaofu/deepseek-v3', 'zhinengjiaofu/qwen-max'],
    defaultModel: 'zhinengjiaofu/default',
    command: 'Bridge.exe',
    commonPaths: [],
    legacy: true
  },
  yonwork: {
    key: 'yonwork' as AgentKey,
    name: '历史工作台引擎',
    short: 'YW',
    description: '已移除的预置引擎（历史会话仅可查看）',
    gradient: 'linear-gradient(135deg,#38bdf8,#2563eb 55%,#1746c4)',
    models: ['yonwork/default', 'yonwork/claw', 'yonwork/openclaw'],
    defaultModel: 'yonwork/default',
    command: 'Workspace.exe',
    commonPaths: [],
    legacy: true
  }
}

/**
 * 解析会话/统计/工作流数据中的引擎展示信息。
 * 已移除引擎返回带 legacy 标记的展示清单，未知引擎返回通用占位，避免历史数据导致界面崩溃。
 */
export function resolveAgentManifest(key: string): AgentManifest {
  const active = (AGENTS as Record<string, AgentManifest | undefined>)[key]
  if (active) return active
  const legacy = LEGACY_AGENTS[key]
  if (legacy) return legacy
  return {
    key: key as AgentKey,
    name: key || '未知引擎',
    short: '?',
    description: '已移除或不可用的引擎',
    gradient: 'linear-gradient(135deg,#94a3b8,#475569)',
    models: [],
    defaultModel: '',
    command: key,
    commonPaths: [],
    legacy: true
  }
}

/** 自定义大模型 / 模拟引擎使用的 Agent 身份提示，确保引擎按对应产品身份回答 */
export function agentIdentityPrompt(manifest: AgentManifest): string {
  const name = manifest.name
    return `你是 Dawnstack 客户端中的「${name}」AI 引擎（${manifest.description}）。当用户询问你的身份、开发方或所属产品时，请以「${name}」的身份回答，不要声称自己是其他无关的通用大模型产品。`
}

export const AGENT_KEYS = Object.keys(AGENTS) as AgentKey[]
export const AGENT_LIST: AgentManifest[] = AGENT_KEYS.map((k) => AGENTS[k])
