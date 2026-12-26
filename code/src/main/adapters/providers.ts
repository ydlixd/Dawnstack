import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENTS } from '@shared/agents'
import type { AgentEvent } from '@shared/events'
import { cliModelFor } from '@shared/model-presets'
import type { AgentKey, AgentManifest } from '@shared/types'
import { BaseAdapter } from './base-adapter'
import type { AdapterEnv, AgentRun, BuiltCommand, StartRequest } from './types'

/** 读取 Codex 顶层配置（只解析第一个 [section] 之前的内容）。 */
function readCodexConfig(): { model?: string; modelProvider?: string } {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
    const text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8')
    const result: { model?: string; modelProvider?: string } = {}
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('[')) break
      const model = /^model\s*=\s*["']([^"']+)["']/.exec(trimmed)
      if (model) result.model = model[1]
      const provider = /^model_provider\s*=\s*["']([^"']+)["']/.exec(trimmed)
      if (provider) result.modelProvider = provider[1]
    }
    return result
  } catch {
    return {}
  }
}

function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/** Grok / MiniMax CLI 的用户级设置：第三方 baseURL 时使用该网关自己的默认模型。 */
function customGatewayModel(agentKey: 'grok' | 'minimax'): string | undefined {
  const dir = agentKey === 'grok' ? '.grok' : '.minimax'
  const override = process.env[agentKey === 'grok' ? 'DAWNSTACK_GROK_USER_SETTINGS' : 'DAWNSTACK_MINIMAX_USER_SETTINGS']
  const settings = readJsonFile(override || path.join(os.homedir(), dir, 'user-settings.json'))
  if (!settings) return undefined
  const baseURL = typeof settings.baseURL === 'string' ? settings.baseURL : typeof settings.baseUrl === 'string' ? settings.baseUrl : ''
  const model = typeof settings.defaultModel === 'string' ? settings.defaultModel.trim() : ''
  if (!baseURL || !model) return undefined
  if (/api\.(?:x\.ai|minimax|minimaxi)/i.test(baseURL)) return undefined
  return model
}

/** 读取 Aider 的 YAML 配置中与第三方网关相关的顶层键（无需引入完整 YAML 依赖）。 */
function readAiderGatewayConfig(): { model?: string; apiBase?: string } {
  const candidates = process.env.DAWNSTACK_AIDER_CONFIG
    ? [process.env.DAWNSTACK_AIDER_CONFIG]
    : [
        path.join(os.homedir(), '.aider.conf.yml'),
        path.join(os.homedir(), '.aider.conf.yaml'),
        path.join(process.cwd(), '.aider.conf.yml'),
        path.join(process.cwd(), '.aider.conf.yaml')
      ]
  const result: { model?: string; apiBase?: string } = {}
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const match = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(trimmed)
      if (!match) continue
      const key = match[1]
      const value = match[2].trim().replace(/^["']|["']$/g, '')
      if (key === 'model' && value) result.model = value
      if ((key === 'openai-api-base' || key === 'openai_api_base') && value) result.apiBase = value
    }
  }
  return result
}

/**
 * Qwen Code 非交互模式必须显式指定 --auth-type。
 * 优先沿用 CLI 自己保存的登录方式；没有配置时按环境变量推断，最后回退 qwen-oauth，
 * 让 CLI 给出“请先 /auth 登录/免费额度已停用”的明确提示，而不是笼统的 No auth type。
 */
export function resolveQwenAuthType(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  if (env.DAWNSTACK_QWEN_AUTH_TYPE) return env.DAWNSTACK_QWEN_AUTH_TYPE
  const roots = env.QWEN_HOME ? [env.QWEN_HOME] : [path.join(homeDir, '.qwen')]
  const mergedEnv: Record<string, string | undefined> = { ...env }
  for (const root of roots) {
    const settings = readJsonFile(path.join(root, 'settings.json'))
    if (!settings) continue
    const security = settings.security as { auth?: { selectedType?: unknown } } | undefined
    const selected = security?.auth?.selectedType
    if (typeof selected === 'string' && selected.trim()) return selected.trim()
    const settingsEnv = settings.env as Record<string, unknown> | undefined
    if (settingsEnv && typeof settingsEnv === 'object') {
      for (const [key, value] of Object.entries(settingsEnv)) {
        if (typeof value === 'string' && value.trim() && !mergedEnv[key]) mergedEnv[key] = value
      }
    }
  }
  if (mergedEnv.OPENAI_API_KEY || mergedEnv.OPENAI_BASE_URL) return 'openai'
  if (mergedEnv.ANTHROPIC_API_KEY) return 'anthropic'
  if (mergedEnv.GEMINI_API_KEY || mergedEnv.GOOGLE_API_KEY) return 'gemini'
  return 'qwen-oauth'
}

/**
 * Qwen Code 走 OpenAI 兼容网关时，模型名由该网关的配置决定（例如本机 Wetokens 的 ep-...），
 * 不能继续把 Qwen 官方模型名发给网关。仅在 baseURL 明确是第三方地址且配置了 model.name 时覆盖。
 */
export function resolveQwenModel(
  modelId: string,
  authType: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  const preset = cliModelFor('qwen', modelId)
  if (!/^openai(?:-responses)?$/.test(authType)) return preset
  if (env.DAWNSTACK_QWEN_GATEWAY_MODEL) return env.DAWNSTACK_QWEN_GATEWAY_MODEL
  const roots = env.QWEN_HOME ? [env.QWEN_HOME] : [path.join(homeDir, '.qwen')]
  for (const root of roots) {
    const settings = readJsonFile(path.join(root, 'settings.json'))
    if (!settings) continue
    const settingsEnv = settings.env as Record<string, unknown> | undefined
    const baseUrl = String(
      settingsEnv?.OPENAI_BASE_URL || settingsEnv?.OPENAI_API_BASE || env.OPENAI_BASE_URL || env.OPENAI_API_BASE || ''
    )
    if (!baseUrl || /api\.openai\.com/i.test(baseUrl)) continue
    const model = settings.model as { name?: unknown; id?: unknown } | undefined
    const gatewayModel =
      (typeof model?.name === 'string' && model.name) ||
      (typeof model?.id === 'string' && model.id) ||
      (typeof settingsEnv?.OPENAI_MODEL === 'string' && settingsEnv.OPENAI_MODEL) ||
      ''
    if (gatewayModel.trim()) return gatewayModel.trim()
  }
  return preset
}

/** 各 Agent 引擎适配器：继承 BaseAdapter，差异体现在 manifest、启动参数与输出解析。 */
export class DevEcoAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.deveco
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // DevEco Code CLI 与 OpenCode CLI 同源：deveco run --format json --model <provider/model>，提示词经 stdin 传入
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['run', '--format', 'json', '--model', cliModelFor('deveco', req.model)]
    }
  }
}

export class KimiAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.kimi
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    const override = this.argsFromEnv()
    if (override) return { cmd: this.executable(), args: override }
    // Kimi Code 2.x 用 -p/--prompt 进入单次模式，输出格式为 text/stream-json（没有 --print/jsonl）。
    return {
      cmd: this.executable(),
      args: ['--prompt', this.inlinePrompt(req), '--output-format', 'text', '--model', cliModelFor('kimi', req.model)],
      promptInArgs: true
    }
  }
}

export class WorkBuddyAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.workbuddy
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // 预置应用型 Agent：默认走内置模拟引擎；保留真实 OpenCode 兼容 CLI 的参数。
    return { cmd: this.executable(), args: this.argsFromEnv() ?? ['run', '--format', 'json', '--model', req.model] }
  }
}

export class HermesAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.hermes
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    return { cmd: this.executable(), args: this.argsFromEnv() ?? ['--non-interactive', '--model', req.model, '--jsonl'] }
  }
}

export class DeepSeekAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.deepseek
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    return { cmd: this.executable(), args: this.argsFromEnv() ?? ['eval', '--model', req.model, '--stream-json'] }
  }
}

export class OpenCodeAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.opencode
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // 真实 OpenCode CLI：opencode run --format json --model <provider/model>，提示词经 stdin 传入
    return { cmd: this.executable(), args: this.argsFromEnv() ?? ['run', '--format', 'json', '--model', cliModelFor('opencode', req.model)] }
  }
  /** 使用独立数据目录，避免与本机旧版 OpenCode Desktop 的 opencode.db 结构冲突 */
  protected buildEnv(req: StartRequest): Record<string, string> {
    void req
    return { XDG_DATA_HOME: process.env.DAWNSTACK_OPENCODE_DATA_DIR || path.join(os.homedir(), '.dawnstack', 'opencode-data') }
  }
}

export class ClaudeAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.claude
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // Claude Code 必须带 -p/--print 才走非交互模式；模型使用 opus/sonnet/haiku 官方别名。
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['-p', '--output-format', 'text', '--model', cliModelFor('claude', req.model)]
    }
  }
}

export class CodexAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.codex
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    const override = this.argsFromEnv()
    if (override) return { cmd: this.executable(), args: override }
    const args = ['exec', '--skip-git-repo-check', '--color', 'never']
    const cfg = readCodexConfig()
    // Codex 登录官方 OpenAI 账号时使用预置模型（GPT-6.3 Astra 等）。
    // 若 config.toml 配置了第三方 model_provider（例如 Ark 网关），模型 ID 由该网关决定，
    // 此时沿用 Codex 自己配置的默认模型，避免把官方 slug 发给不认识的网关而 404。
    const isPreset = AGENTS.codex.models.includes(req.model) || req.model.startsWith('codex/')
    const useConfiguredModel = !!cfg.modelProvider && cfg.modelProvider !== 'openai' && isPreset
    if (!useConfiguredModel) args.push('--model', cliModelFor('codex', req.model))
    args.push('-')
    return { cmd: this.executable(), args }
  }
}

export class GeminiAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.gemini
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // Gemini CLI：-p - 从 stdin 读取提示词；非交互运行需显式跳过工作区信任提示。
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['--skip-trust', '-p', '-', '--output-format', 'text', '--model', cliModelFor('gemini', req.model)]
    }
  }
}

export class QwenAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.qwen
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    const override = this.argsFromEnv()
    if (override) return { cmd: this.executable(), args: override }
    const authType = resolveQwenAuthType()
    // Qwen Code 0.30+：位置参数即单次提示词；非交互必须提供 --auth-type，模型名不能带 qwen/ 前缀。
    return {
      cmd: this.executable(),
      args: [
        this.inlinePrompt(req),
        '--model',
        resolveQwenModel(req.model, authType),
        '--output-format',
        'text',
        '--auth-type',
        authType
      ],
      promptInArgs: true
    }
  }
}

export class GrokAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.grok
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    const model = customGatewayModel('grok') ?? cliModelFor('grok', req.model)
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['-p', this.inlinePrompt(req), '--model', model],
      promptInArgs: !this.argsFromEnv()
    }
  }
}

export class MiniMaxAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.minimax
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    const model = customGatewayModel('minimax') ?? cliModelFor('minimax', req.model)
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['-p', this.inlinePrompt(req), '--model', model],
      promptInArgs: !this.argsFromEnv()
    }
  }
}

export class AiderAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.aider
  private readonly answerState = new Map<string, 'preamble' | 'thinking' | 'answer'>()
  constructor(env: AdapterEnv) { super(env) }
  async start(req: StartRequest): Promise<AgentRun> {
    // Aider 没有登录命令，缺少模型 API Key 时会停在交互式输入里；先快速失败，避免界面一直转圈。
    const hasKey =
      !!this.argsFromEnv() ||
      ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'OPENROUTER_API_KEY', 'AZURE_API_KEY'].some(
        (key) => !!process.env[key]
      ) ||
      ['.aider.conf.yml', '.aider.conf.yaml'].some(
        (name) => fs.existsSync(path.join(os.homedir(), name)) || fs.existsSync(path.join(process.cwd(), name))
      )
    if (!hasKey && this.status.online && !this.status.simulated) {
      const message =
        'Aider 尚未配置模型 API Key。请设置 ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY 等环境变量，或在 ~/.aider.conf.yml 中配置后重试。'
      return {
        runId: req.runId,
        events: (async function* (): AsyncIterable<AgentEvent> {
          yield { type: 'failed', runId: req.runId, code: 'CLI_AUTH_REQUIRED', message }
        })(),
        stop: async () => undefined
      }
    }
    return super.start(req)
  }
  protected buildEnv(req: StartRequest): Record<string, string> {
    void req
    return {
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      AIDER_ANALYTICS_DISABLE: '1'
    }
  }
  /** Aider 会输出横幅、思考与回答分段；只把 ANSWER 段（或直接回答的正文）交给界面。 */
  protected parseLine(
    line: string,
    req: StartRequest,
    seq: { n: number; started: Map<string, { tool: string; args: string; at: number }> }
  ): AgentEvent[] {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim()
    if (!clean) return []
    const state = this.answerState.get(req.runId) || 'preamble'
    if (/^►\s*\*\*THINKING\*\*/.test(clean)) {
      this.answerState.set(req.runId, 'thinking')
      return []
    }
    if (/^►\s*\*\*ANSWER\*\*/.test(clean)) {
      this.answerState.set(req.runId, 'answer')
      return []
    }
    if (/^Tokens:\s/.test(clean)) {
      this.answerState.delete(req.runId)
      return []
    }
    if (/^(Aider v|Model:|Git repo:|Repo-map:|HTTPSConnectionPool\(|Warning:|Use --|Analytics have been permanently disabled)/.test(clean)) return []
    if (/^[-─]{4,}$/.test(clean)) return []
    if (state === 'thinking') return []
    if (state === 'preamble') this.answerState.set(req.runId, 'answer')
    return super.parseLine(line, req, seq)
  }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // Aider 通过 --message 执行单轮任务；关闭交互确认与花哨输出，便于按行解析。
    const gateway = readAiderGatewayConfig()
    const useGatewayModel = gateway.model && gateway.apiBase && !/api\.openai\.com/i.test(gateway.apiBase) ? gateway.model : undefined
    const stateDir = path.join(os.homedir(), '.dawnstack', 'aider')
    try {
      fs.mkdirSync(stateDir, { recursive: true })
    } catch {
      // 目录创建失败时 Aider 仍可运行，只是历史文件可能落到工作目录
    }
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? [
        '--message',
        this.inlinePrompt(req),
        '--model',
        useGatewayModel || cliModelFor('aider', req.model),
        '--yes-always',
        '--no-stream',
        '--no-pretty',
        '--no-fancy-input',
        '--no-multiline',
        '--no-git',
        '--no-check-update',
        '--no-show-model-warnings',
        '--analytics-disable',
        '--input-history-file',
        path.join(stateDir, 'input.history'),
        '--chat-history-file',
        path.join(stateDir, 'chat.history.md'),
        '--llm-history-file',
        path.join(stateDir, 'llm.history')
      ],
      promptInArgs: !this.argsFromEnv()
    }
  }
}

export class DoubaoAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.doubao
  constructor(env: AdapterEnv) { super(env) }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // 豆包 CLI 2.x：-p <提示词> 单次执行，--output-format text 输出纯文本；不接受仅 stdin + --model。
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? [
        '-p',
        this.inlinePrompt(req),
        '--model',
        cliModelFor('doubao', req.model),
        '--output-format',
        'text'
      ],
      promptInArgs: !this.argsFromEnv()
    }
  }
}

export class ComateAdapter extends BaseAdapter {
  readonly manifest: AgentManifest = AGENTS.comate
  constructor(env: AdapterEnv) { super(env) }
  protected buildEnv(req: StartRequest): Record<string, string> {
    void req
    // 默认按公有云 saas 平台启动，可由 DAWNSTACK_COMATE_PLATFORM 覆盖。
    return { PLATFORM: process.env.DAWNSTACK_COMATE_PLATFORM || process.env.PLATFORM || 'saas' }
  }
  /** Zulu delta-stream 输出 NDJSON：只把最终 completed 的正文交给界面。 */
  protected parseLine(
    line: string,
    req: StartRequest,
    seq: { n: number; started: Map<string, { tool: string; args: string; at: number }> }
  ): AgentEvent[] {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>
      if (obj.kind === 'completed' && typeof obj.content === 'string') {
        return obj.content ? [{ type: 'text_delta', runId: req.runId, delta: obj.content }] : []
      }
      if (obj.kind === 'failed' || obj.status === 'exception') {
        const message = typeof obj.content === 'string' && obj.content ? obj.content : '文心快码任务执行失败'
        return [{ type: 'failed', runId: req.runId, code: String(obj.code || 'COMATE_FAILED'), message }]
      }
      return []
    } catch {
      return super.parseLine(line, req, seq)
    }
  }
  protected buildCommand(req: StartRequest): BuiltCommand {
    // 文心快码 Zulu CLI：zulu run --query <prompt> --model <name>，delta-stream 输出逐行 JSON。
    return {
      cmd: this.executable(),
      args: this.argsFromEnv() ?? ['run', '--query', this.inlinePrompt(req), '--model', cliModelFor('comate', req.model), '--display', 'delta-stream'],
      promptInArgs: !this.argsFromEnv()
    }
  }
}

/** 免本机安装的主流大模型引擎：预置在线，未配置自定义模型时使用内置模拟引擎 */
function presetAdapter(key: AgentKey): new (env: AdapterEnv) => BaseAdapter {
  return class extends BaseAdapter {
    readonly manifest: AgentManifest = AGENTS[key]
    constructor(env: AdapterEnv) {
      super(env)
    }
  }
}

export const ADAPTER_CLASSES: Record<AgentKey, new (env: AdapterEnv) => BaseAdapter> = {
  deveco: DevEcoAdapter,
  kimi: KimiAdapter,
  workbuddy: WorkBuddyAdapter,
  hermes: HermesAdapter,
  deepseek: DeepSeekAdapter,
  opencode: OpenCodeAdapter,
  claude: ClaudeAdapter,
  codex: CodexAdapter,
  gemini: GeminiAdapter,
  copilot: presetAdapter('copilot'),
  cursor: presetAdapter('cursor'),
  grok: GrokAdapter,
  aider: AiderAdapter,
  qwen: QwenAdapter,
  doubao: DoubaoAdapter,
  glm: presetAdapter('glm'),
  comate: ComateAdapter,
  spark: presetAdapter('spark'),
  hunyuan: presetAdapter('hunyuan'),
  minimax: MiniMaxAdapter
}
