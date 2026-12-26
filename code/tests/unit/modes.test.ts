import { describe, expect, it } from 'vitest'
import { DEFAULT_RUN_MODE, getRunMode, modePromptPrefix, modeSystemPrompt, parseRunModeKey, RUN_MODES } from '@shared/modes'
import { estimateCost, formatCost } from '@shared/tokens'

describe('会话权限模式与成本估算', () => {
  it('三档权限模式与 DeepSeek Harness 的预设一致（沙箱 + 审批策略）', () => {
    expect(RUN_MODES.map((m) => m.key)).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(RUN_MODES.map((m) => m.name)).toEqual(['仅可查看', '工作区内修改', '完全权限'])
    expect(RUN_MODES.map((m) => m.sandbox)).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(RUN_MODES.map((m) => m.approval)).toEqual(['ask', 'ask', 'never'])
    expect(RUN_MODES.map((m) => m.canWrite)).toEqual([false, true, true])
    expect(DEFAULT_RUN_MODE).toBe('workspace-write')
    expect(modePromptPrefix('read-only')).toContain('仅可查看')
    expect(modeSystemPrompt('read-only')).toContain('禁止')
    expect(modePromptPrefix('workspace-write')).toContain('工作区内修改')
    expect(modeSystemPrompt('workspace-write')).toContain('工作区外')
    expect(modeSystemPrompt('danger-full-access')).toContain('完全权限')
  })

  it('旧版会话模式按最小权限迁移，未知值 fail-closed 为仅可查看', () => {
    expect(getRunMode('plan').key).toBe('read-only')
    expect(getRunMode('default').key).toBe('read-only')
    expect(getRunMode('readonly').key).toBe('read-only')
    expect(getRunMode('code').key).toBe('workspace-write')
    expect(getRunMode('auto').key).toBe('workspace-write')
    expect(getRunMode('unknown').key).toBe('read-only')
    expect(getRunMode(undefined).key).toBe('read-only')
    expect(parseRunModeKey('danger-full-access')).toBe('danger-full-access')
    expect(parseRunModeKey('unknown')).toBeNull()
  })

  it('按每百万 token 单价估算成本并格式化', () => {
    const cost = estimateCost(1_000_000, 500_000, 2, 8)
    expect(cost).toBe(6)
    expect(formatCost(0)).toBe('¥0.00')
    expect(formatCost(6)).toBe('¥6.00')
    expect(formatCost(0.0004)).toBe('¥0.0004')
  })
})
