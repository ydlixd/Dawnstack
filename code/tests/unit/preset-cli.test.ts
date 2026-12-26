import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENTS } from '@shared/agents'
import { canonicalPresetModel, cliModelFor, presetModelsFor } from '@shared/model-presets'
import {
  AiderAdapter,
  ClaudeAdapter,
  CodexAdapter,
  ComateAdapter,
  DoubaoAdapter,
  GeminiAdapter,
  GrokAdapter,
  KimiAdapter,
  MiniMaxAdapter,
  QwenAdapter,
  resolveQwenAuthType,
  resolveQwenModel
} from '@main/adapters/providers'

const req = (model: string) => ({ runId: 'r1', prompt: '请只回复 OK', model, mode: 'default' })
const tempDirs: string[] = []
const originalCodexHome = process.env.CODEX_HOME
const originalQwenHome = process.env.QWEN_HOME
const originalGrokSettings = process.env.DAWNSTACK_GROK_USER_SETTINGS
const originalMinimaxSettings = process.env.DAWNSTACK_MINIMAX_USER_SETTINGS
const originalAiderConfig = process.env.DAWNSTACK_AIDER_CONFIG
const originalComatePlatform = process.env.DAWNSTACK_COMATE_PLATFORM

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = originalCodexHome
  if (originalQwenHome === undefined) delete process.env.QWEN_HOME
  else process.env.QWEN_HOME = originalQwenHome
  if (originalGrokSettings === undefined) delete process.env.DAWNSTACK_GROK_USER_SETTINGS
  else process.env.DAWNSTACK_GROK_USER_SETTINGS = originalGrokSettings
  if (originalMinimaxSettings === undefined) delete process.env.DAWNSTACK_MINIMAX_USER_SETTINGS
  else process.env.DAWNSTACK_MINIMAX_USER_SETTINGS = originalMinimaxSettings
  if (originalAiderConfig === undefined) delete process.env.DAWNSTACK_AIDER_CONFIG
  else process.env.DAWNSTACK_AIDER_CONFIG = originalAiderConfig
  if (originalComatePlatform === undefined) delete process.env.DAWNSTACK_COMATE_PLATFORM
  else process.env.DAWNSTACK_COMATE_PLATFORM = originalComatePlatform
})

describe('预置模型与各 CLI 原生模型名映射', () => {
  it('Codex 推荐预置为 GPT-6.3 Astra，DeepSeek 预置为最新 DeepSeek-V4.1-Flash-1214', () => {
    expect(AGENTS.codex.defaultModel).toBe('codex/gpt-6.3-astra')
    const codex = presetModelsFor('codex')
    expect(codex.find((m) => m.recommended)).toMatchObject({ id: 'codex/gpt-6.3-astra', label: 'GPT-6.3 Astra', cliModel: 'gpt-6.3-astra' })
    expect(AGENTS.deepseek.defaultModel).toBe('deepseek/deepseek-flash')
    const deepseek = presetModelsFor('deepseek')
    expect(deepseek.find((m) => m.recommended)).toMatchObject({
      id: 'deepseek/deepseek-flash',
      label: 'DeepSeek-V4.1-Flash-1214',
      cliModel: 'deepseek-flash'
    })
    expect(deepseek.map((m) => m.label)).toContain('DeepSeek-V4-Pro')
  })

  it('Claude 预置传给 CLI 的是 opus/sonnet/haiku 官方别名，而不是带引擎前缀的展示 ID', () => {
    expect(cliModelFor('claude', 'claude/claude-opus-5-5')).toBe('opus')
    expect(cliModelFor('claude', 'claude/claude-sonnet-5-5')).toBe('sonnet')
    expect(cliModelFor('claude', 'claude/claude-haiku-5-5')).toBe('haiku')
    expect(presetModelsFor('claude').map((m) => m.cliModel)).toEqual(['opus', 'sonnet', 'haiku'])
  })

  it('OpenCode / DevEco 保留 provider/model，其余引擎去掉引擎前缀', () => {
    expect(cliModelFor('opencode', AGENTS.opencode.defaultModel)).toBe('opencode/big-pickle')
    expect(cliModelFor('deveco', AGENTS.deveco.defaultModel)).toBe('deveco/DeepSeek V4.1 Flash')
    expect(cliModelFor('gemini', AGENTS.gemini.defaultModel)).toBe('gemini-4-carbon')
    expect(cliModelFor('qwen', AGENTS.qwen.defaultModel)).toBe('qwen3.8-max')
  })

  it('旧会话保存的失效预置 ID 会归一到当前推荐模型，避免继续发送已下线的名称', () => {
    expect(canonicalPresetModel('qwen', 'qwen/qwen3-coder-plus')).toBe(AGENTS.qwen.defaultModel)
    expect(cliModelFor('qwen', 'qwen/qwen3-coder-plus')).toBe('qwen3.8-max')
    expect(canonicalPresetModel('codex', 'codex/gpt-5-codex')).toBe(AGENTS.codex.defaultModel)
    expect(canonicalPresetModel('kimi', 'kimi/k2-code')).toBe(AGENTS.kimi.defaultModel)
    expect(canonicalPresetModel('claude', 'claude/claude-opus-5-5')).toBe('claude/claude-opus-5-5')
  })
})

describe('各引擎非交互启动参数', () => {
  it('Claude 使用 -p/--print 与纯文本输出，不再因交互模式报 stdin is not a terminal', () => {
    const cmd = new ClaudeAdapter({ demoMode: false }).getCommand(req('claude/claude-opus-5-5'))
    expect(cmd.args).toEqual(['-p', '--output-format', 'text', '--model', 'opus'])
    expect(cmd.promptInArgs).toBeFalsy()
  })

  it('Codex 使用 exec 子命令与 stdin；官方账号传 GPT-6.3 Astra，第三方网关沿用其配置模型', () => {
    const home = tempDir('dawnstack-codex-')
    process.env.CODEX_HOME = home
    fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_provider = "openai"\n', 'utf8')
    const official = new CodexAdapter({ demoMode: false }).getCommand(req('codex/gpt-6.3-astra'))
    expect(official.args).toEqual(['exec', '--skip-git-repo-check', '--color', 'never', '--model', 'gpt-6.3-astra', '-'])
    expect(official.promptInArgs).toBeFalsy()

    fs.writeFileSync(
      path.join(home, 'config.toml'),
      'model = "ep-local-gateway"\nmodel_provider = "ark-codex"\n\n[model_providers.ark-codex]\nbase_url = "https://example.invalid/v1"\n',
      'utf8'
    )
    const custom = new CodexAdapter({ demoMode: false }).getCommand(req('codex/gpt-6.3-astra'))
    expect(custom.args).toEqual(['exec', '--skip-git-repo-check', '--color', 'never', '-'])
    expect(custom.args).not.toContain('gpt-6.3-astra')
  })

  it('Gemini 通过 --skip-trust -p - 从 stdin 非交互执行并传裸模型名', () => {
    const cmd = new GeminiAdapter({ demoMode: false }).getCommand(req('gemini/gemini-4-carbon'))
    expect(cmd.args).toEqual(['--skip-trust', '-p', '-', '--output-format', 'text', '--model', 'gemini-4-carbon'])
  })

  it('Kimi 使用 --prompt 与 text 输出（不再使用不存在的 --print/jsonl）', () => {
    const cmd = new KimiAdapter({ demoMode: false }).getCommand(req('kimi/kimi-for-coding'))
    expect(cmd.args).toEqual(['--prompt', expect.stringContaining('请只回复 OK'), '--output-format', 'text', '--model', 'kimi-for-coding'])
    expect(cmd.promptInArgs).toBe(true)
  })

  it('Qwen 把提示词作为位置参数并显式带 --auth-type，模型不带 qwen/ 前缀', () => {
    const home = tempDir('dawnstack-qwen-')
    process.env.QWEN_HOME = home
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'openai' } } }), 'utf8')
    const cmd = new QwenAdapter({ demoMode: false }).getCommand(req('qwen/qwen3-coder-plus'))
    expect(cmd.args[0]).toContain('请只回复 OK')
    expect(cmd.args).toEqual(expect.arrayContaining(['--model', 'qwen3.8-max', '--output-format', 'text', '--auth-type', 'openai']))
    expect(cmd.promptInArgs).toBe(true)
  })

  it('Qwen 认证方式：优先沿用 CLI 设置，其次环境变量，未配置时回退 qwen-oauth 以给出登录提示', () => {
    const home = tempDir('dawnstack-qwen-auth-')
    expect(resolveQwenAuthType({ OPENAI_API_KEY: 'sk-test' } as NodeJS.ProcessEnv, home)).toBe('openai')
    expect(resolveQwenAuthType({ ANTHROPIC_API_KEY: 'sk-test' } as NodeJS.ProcessEnv, home)).toBe('anthropic')
    expect(resolveQwenAuthType({} as NodeJS.ProcessEnv, home)).toBe('qwen-oauth')
    fs.mkdirSync(path.join(home, '.qwen'), { recursive: true })
    fs.writeFileSync(path.join(home, '.qwen', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'qwen-subscription' } } }), 'utf8')
    expect(resolveQwenAuthType({ OPENAI_API_KEY: 'sk-test' } as NodeJS.ProcessEnv, home)).toBe('qwen-subscription')
  })

  it('Qwen 配置第三方 OpenAI 兼容网关时使用网关的 model.name，而不是把 qwen3.8-max 发给网关', () => {
    const home = tempDir('dawnstack-qwen-gateway-')
    process.env.QWEN_HOME = home
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai', apiKey: 'local-test' } },
        env: { OPENAI_BASE_URL: 'http://127.0.0.1:15722/v1' },
        model: { name: 'gateway-model' }
      }),
      'utf8'
    )
    expect(resolveQwenModel('qwen/qwen3-coder-plus', 'openai', { QWEN_HOME: home } as NodeJS.ProcessEnv, home)).toBe('gateway-model')
    const cmd = new QwenAdapter({ demoMode: false }).getCommand(req('qwen/qwen3-coder-plus'))
    expect(cmd.args).toEqual(expect.arrayContaining(['--model', 'gateway-model', '--auth-type', 'openai']))
  })

  it('Grok / MiniMax / Aider / 豆包 / 文心快码使用各自文档中的单次执行参数并传裸模型名', () => {
    // 隔离本机可能存在的第三方网关用户配置，测试默认预置模型路径。
    const isolated = tempDir('dawnstack-no-gateway-')
    process.env.DAWNSTACK_GROK_USER_SETTINGS = path.join(isolated, 'grok-missing.json')
    process.env.DAWNSTACK_MINIMAX_USER_SETTINGS = path.join(isolated, 'minimax-missing.json')
    process.env.DAWNSTACK_AIDER_CONFIG = path.join(isolated, 'aider-missing.yml')
    process.env.DAWNSTACK_COMATE_PLATFORM = 'saas'
    const grok = new GrokAdapter({ demoMode: false }).getCommand(req('grok/grok-4-latest'))
    expect(grok.args).toEqual(['-p', expect.stringContaining('请只回复 OK'), '--model', 'grok-4-latest'])
    expect(grok.promptInArgs).toBe(true)

    const minimax = new MiniMaxAdapter({ demoMode: false }).getCommand(req('minimax/MiniMax-M4'))
    expect(minimax.args).toEqual(['-p', expect.stringContaining('请只回复 OK'), '--model', 'MiniMax-M4'])
    expect(minimax.promptInArgs).toBe(true)

    const aider = new AiderAdapter({ demoMode: false }).getCommand(req('aider/claude-sonnet-5-5'))
    expect(aider.args).toEqual(expect.arrayContaining(['--message', expect.stringContaining('请只回复 OK'), '--model', 'sonnet', '--yes-always', '--no-stream', '--no-pretty']))
    expect(aider.promptInArgs).toBe(true)

    const doubao = new DoubaoAdapter({ demoMode: false }).getCommand(req('doubao/doubao-seed-code'))
    expect(doubao.args).toEqual(expect.arrayContaining(['-p', expect.stringContaining('请只回复 OK'), '--model', 'seed-2-2-preview', '--output-format', 'text']))
    expect(doubao.promptInArgs).toBe(true)

    const comate = new ComateAdapter({ demoMode: false }).getCommand(req('comate/ernie-5.0'))
    expect(comate.args).toEqual(
      expect.arrayContaining(['run', '--query', expect.stringContaining('请只回复 OK'), '--model', 'ERNIE 5.5 Flash Preview', '--display', 'delta-stream'])
    )
    expect(comate.promptInArgs).toBe(true)
    expect(comate.env.PLATFORM).toBe('saas')
  })

  it('Grok / MiniMax 用户设置配置第三方 baseURL 时，沿用该网关的 defaultModel，避免把官方模型名发给网关', () => {
    const dir = tempDir('dawnstack-cli-gateway-')
    for (const key of ['grok', 'minimax'] as const) {
      const file = path.join(dir, `${key}.json`)
      fs.writeFileSync(
        file,
        JSON.stringify({ baseURL: 'http://127.0.0.1:15722/v1', apiKey: 'local-test', defaultModel: 'gateway-model' }),
        'utf8'
      )
      process.env[key === 'grok' ? 'DAWNSTACK_GROK_USER_SETTINGS' : 'DAWNSTACK_MINIMAX_USER_SETTINGS'] = file
      const Adapter = key === 'grok' ? GrokAdapter : MiniMaxAdapter
      const cmd = new Adapter({ demoMode: false }).getCommand(req(AGENTS[key].defaultModel))
      expect(cmd.args).toEqual(['-p', expect.stringContaining('请只回复 OK'), '--model', 'gateway-model'])
    }
  })

  it('Aider 配置了第三方 openai-api-base 时使用其网关模型，并强制 UTF-8、隔离历史文件', () => {
    const dir = tempDir('dawnstack-aider-gateway-')
    const file = path.join(dir, 'aider.conf.yml')
    fs.writeFileSync(file, 'model: openai/gateway-model\nopenai-api-base: http://127.0.0.1:15722/v1\n', 'utf8')
    process.env.DAWNSTACK_AIDER_CONFIG = file
    const adapter = new AiderAdapter({ demoMode: false })
    const cmd = adapter.getCommand(req('aider/claude-sonnet-5-5'))
    expect(cmd.args).toEqual(expect.arrayContaining(['--model', 'openai/gateway-model', '--no-fancy-input', '--no-multiline']))
    expect(cmd.env.PYTHONUTF8).toBe('1')
    expect(cmd.env.PYTHONIOENCODING).toBe('utf-8')
    expect(cmd.args.join(' ')).toContain('.dawnstack')
  })

  it('文心快码 delta-stream 只提取最终正文，并忽略中间事件', () => {
    class TestComate extends ComateAdapter {
      feed(line: string) {
        return this.parseLine(line, req('comate/ERNIE 5.5 Flash Preview'), { n: 0, started: new Map() })
      }
    }
    const adapter = new TestComate({ demoMode: false })
    expect(adapter.feed('{"kind":"status","status":"Running"}')).toEqual([])
    expect(adapter.feed('{"kind":"element-add","element":{"type":"TEXT","content":"OK"}}')).toEqual([])
    expect(adapter.feed('{"kind":"completed","status":"ok","content":"OK"}')).toMatchObject([{ type: 'text_delta', delta: 'OK' }])
    expect(adapter.feed('{"kind":"failed","code":"X","content":"失败原因"}')).toMatchObject([{ type: 'failed', code: 'X', message: '失败原因' }])
  })

  it('Aider 输出过滤横幅与思考段，只把 ANSWER 正文交给界面', () => {
    class TestAider extends AiderAdapter {
      feed(line: string) {
        return this.parseLine(line, req('aider/claude-sonnet-5-5'), { n: 0, started: new Map() })
      }
    }
    const adapter = new TestAider({ demoMode: false })
    expect(adapter.feed('Aider v0.86.2')).toEqual([])
    expect(adapter.feed('Model: openai/gateway-model with whole edit format')).toEqual([])
    expect(adapter.feed('Analytics have been permanently disabled.')).toEqual([])
    expect(adapter.feed('► **THINKING**')).toEqual([])
    expect(adapter.feed('reasoning text')).toEqual([])
    expect(adapter.feed('► **ANSWER**')).toEqual([])
    expect(adapter.feed('OK')).toMatchObject([{ type: 'text_delta', delta: 'OK\n' }])
    expect(adapter.feed('Tokens: 620 sent, 2 received.')).toEqual([])
  })
})
