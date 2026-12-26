import { describe, expect, it } from 'vitest'
import { describeCliFailure, describeModelLimitFailure, describeModelLimitFailureFromCli } from '@shared/model-errors'

describe('模型额度与限流错误识别', () => {
  it('识别 OpenAI 风格额度耗尽并转换为明确提示', () => {
    const r = describeModelLimitFailure({
      status: 429,
      detail: '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota"}}',
      modelLabel: 'DeepSeek V4.1 Flash'
    })
    expect(r?.kind).toBe('quota_exhausted')
    expect(r?.code).toBe('MODEL_QUOTA_EXHAUSTED')
    expect(r?.message).toContain('免费额度已用尽或账户余额不足')
    expect(r?.message).toContain('DeepSeek V4.1 Flash')
    expect(r?.message).toContain('insufficient_quota')
  })

  it('识别中文余额不足 / 免费额度用尽与 402 状态', () => {
    expect(describeModelLimitFailure({ status: 400, detail: '余额不足，请充值', modelLabel: 'Qwen' })?.kind).toBe('quota_exhausted')
    expect(describeModelLimitFailure({ status: 403, detail: '免费额度已用尽', modelLabel: 'GLM' })?.kind).toBe('quota_exhausted')
    expect(describeModelLimitFailure({ status: 402, detail: 'payment required', modelLabel: 'Claude' })?.kind).toBe('quota_exhausted')
  })

  it('普通 429 限流不误报为额度耗尽，并保留建议重试时间', () => {
    const r = describeModelLimitFailure({ status: 429, detail: 'rate limit exceeded', modelLabel: 'Kimi', retryAfter: '20' })
    expect(r?.kind).toBe('rate_limited')
    expect(r?.code).toBe('MODEL_RATE_LIMITED')
    expect(r?.message).toContain('请求过于频繁')
    expect(r?.message).toContain('20 秒')
  })

  it('鉴权、服务器错误等其它错误返回 null，不覆盖原始错误', () => {
    expect(describeModelLimitFailure({ status: 401, detail: 'invalid api key', modelLabel: 'x' })).toBeNull()
    expect(describeModelLimitFailure({ status: 500, detail: 'internal error', modelLabel: 'x' })).toBeNull()
    expect(describeModelLimitFailure({ status: 404, detail: 'model not found', modelLabel: 'x' })).toBeNull()
  })

  it('CLI 子进程 stderr 中的额度耗尽也能识别', () => {
    const r = describeModelLimitFailureFromCli('Error: You have reached your free usage limit. Upgrade to continue.', 'Gemini CLI')
    expect(r?.code).toBe('MODEL_QUOTA_EXHAUSTED')
    expect(describeModelLimitFailureFromCli('fatal: unknown option', 'CLI')).toBeNull()
  })
})

describe('CLI 登录、模型不可用等错误的中文提示', () => {
  it('Qwen 免费 OAuth 停用时给出登录/切换服务商指引，而不是把警告当回答', () => {
    const r = describeCliFailure(
      'Warning: Node.js 24.15.0 can cause high temporary memory usage\nQwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch.',
      '通义千问 Qwen',
      'qwen'
    )
    expect(r?.code).toBe('CLI_AUTH_REQUIRED')
    expect(r?.message).toContain('Qwen OAuth')
    expect(r?.message).toContain('/auth')
    expect(r?.message).toContain('Coding Plan')
  })

  it('Kimi 未登录 / 未配置模型提示先完成登录', () => {
    const r = describeCliFailure('error: failed to run prompt: No model configured. Run `kimi` and use /login to sign in', 'Kimi Code CLI', 'kimi')
    expect(r?.code).toBe('CLI_AUTH_REQUIRED')
    expect(r?.message).toContain('kimi')
    expect(r?.message).toContain('登录')
  })

  it('Claude 自定义网关不识别模型 / Codex 网关 404 时给出模型不可用提示', () => {
    const claude = describeCliFailure(
      "There's an issue with the selected model (claude/claude-opus-5-5). It may not exist or you may not have access to it.",
      'Claude Code',
      'claude'
    )
    expect(claude?.code).toBe('MODEL_NOT_AVAILABLE')
    expect(claude?.message).toContain('Claude Code')
    const codex = describeCliFailure(
      'ERROR: unexpected status 404 Not Found: The model or endpoint gpt-6.3-astra does not exist or you do not have access to it.',
      'Codex (OpenAI)',
      'codex'
    )
    expect(codex?.code).toBe('MODEL_NOT_AVAILABLE')
  })

  it('交互式终端才可运行的 CLI 与缺失的 Copilot CLI 有明确提示；未知错误保持 null', () => {
    expect(describeCliFailure('Error: stdin is not a terminal', 'Codex (OpenAI)', 'codex')?.code).toBe('CLI_INTERACTIVE_ONLY')
    expect(describeCliFailure('GitHub Copilot CLI was not found. Run copilot in a terminal to install it.', 'GitHub Copilot', 'copilot')?.code).toBe(
      'CLI_NOT_INSTALLED'
    )
    expect(describeCliFailure('fatal: unknown option --foo', 'Demo', 'demo')).toBeNull()
  })
})
