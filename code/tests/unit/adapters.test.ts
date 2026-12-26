import { describe, expect, it } from 'vitest'
import { AGENT_KEYS, AGENTS } from '@shared/agents'
import type { AgentEvent } from '@shared/events'
import { buildScript, estimateStats } from '@main/adapters/simulation'
import { AdapterRegistry } from '@main/adapters/registry'
import { BaseAdapter } from '@main/adapters/base-adapter'
import type { AgentManifest } from '@shared/types'

describe('模拟脚本与适配层', () => {
  it('默认权限（工作区内修改）的“今天做了什么”脚本允许工作区内写入', () => {
    const script = buildScript('deveco', '今天做了什么')
    expect(estimateStats(script).thinkCount).toBe(5)
    expect(script.steps.some((s) => s.type === 'tool' && /FileWrite/.test(s.title))).toBe(true)
    expect(script.reportedDurationMs).toBe(48000)
    expect(script.content).toContain('共 8 个提交')
    expect(script.content).toContain('工作区干净')
    expect(script.content).toContain('工作区内修改')
  })

  it('通用脚本按关键词生成不同回复', () => {
    expect(buildScript('deveco', '帮我设计一个缓存方案').content).toContain('分层设计')
    expect(buildScript('deveco', '检查一下测试').content).toContain('128 / 128')
    expect(buildScript('deveco', '修复登录报错').content).toContain('修复')
  })

  it('三档权限模式在脚本中体现不同工具策略，并兼容旧模式别名', () => {
    const workspace = buildScript('deveco', '重构登录模块', 'workspace-write')
    expect(workspace.content).toContain('工作区内修改')
    expect(workspace.steps.some((s) => s.type === 'tool' && /FileWrite/.test(s.title))).toBe(true)
    const full = buildScript('deveco', '排查构建失败', 'danger-full-access')
    expect(full.content).toContain('完全权限')
    expect(full.steps.some((s) => s.type === 'tool' && /AutoSelectTools/.test(s.title))).toBe(true)
    const ro = buildScript('deveco', '分析架构风险', 'read-only')
    expect(ro.content).toContain('仅可查看')
    expect(ro.steps.some((s) => s.type === 'tool' && /Write|Edit|Patch|Delete|Exec|Shell/i.test(s.title))).toBe(false)
    expect(ro.steps.some((s) => s.type === 'tool' && /WorkspaceRead/.test(s.title))).toBe(true)
    expect(buildScript('deveco', '重构登录模块', 'code').content).toContain('工作区内修改')
    expect(buildScript('deveco', '分析架构风险', 'readonly').content).toContain('仅可查看')
  })

  it('forceSimulate 测试模式下全部 Agent 以模拟引擎在线', async () => {
    const registry = new AdapterRegistry({ demoMode: true, simulateSpeed: 0.0005, forceSimulate: true })
    const statuses = await registry.healthCheck()
    expect(statuses).toHaveLength(AGENT_KEYS.length)
    for (const k of AGENT_KEYS) {
      const st = registry.getStatus(k)
      expect(st.online).toBe(true)
      expect(st.simulated).toBe(true)
      expect(st.reason).toBe('SIMULATED_FORCE')
    }
  })

  it('未检测到本机 CLI 时离线并给出安装提示', async () => {
    class MissingAdapter extends BaseAdapter {
      readonly manifest: AgentManifest = { ...AGENTS.deveco, command: 'definitely-not-installed-qs-cli', commonPaths: [], install: undefined }
    }
    const adapter = new MissingAdapter({ demoMode: true })
    const st = await adapter.detect()
    expect(st.online).toBe(false)
    expect(st.reason).toBe('NOT_INSTALLED')
    expect(st.hint).toContain('DevEco Code')
  })

  it('检测结果：已安装的在线并带路径，未安装的离线', async () => {
    const registry = new AdapterRegistry({ demoMode: false, simulateSpeed: 0.0005 })
    const statuses = await registry.healthCheck()
    expect(statuses).toHaveLength(AGENT_KEYS.length)
    for (const st of statuses) {
      if (st.online) {
        expect(st.path).toBeTruthy()
      } else {
        expect(st.reason).toBe('NOT_INSTALLED')
      }
    }
  })

  it('模拟运行按顺序输出标准事件并汇总指标', async () => {
    const registry = new AdapterRegistry({ demoMode: true, simulateSpeed: 0.0001, forceSimulate: true })
    await registry.healthCheck(['deveco'])
    const adapter = registry.get('deveco')
    const run = await adapter.start({
      runId: 'r1',
      prompt: '今天做了什么',
      model: AGENTS.deveco.defaultModel,
      mode: 'read-only'
    })
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    expect(events[0].type).toBe('session_started')
    expect(events[events.length - 1].type).toBe('completed')
    expect(events.filter((e) => e.type === 'thinking')).toHaveLength(5)
    expect(events.filter((e) => e.type === 'tool_started')).toHaveLength(2)
    expect(events.filter((e) => e.type === 'tool_finished')).toHaveLength(2)
    const deltaText = events.filter((e) => e.type === 'text_delta').map((e) => (e as { delta: string }).delta).join('')
    expect(deltaText).toContain('共 8 个提交')
    const completed = events[events.length - 1] as { durationMs?: number }
    expect(completed.durationMs).toBe(48000)
  })

  it('工作区内修改的模拟运行包含 FileWrite 工具事件', async () => {
    const registry = new AdapterRegistry({ demoMode: true, simulateSpeed: 0.0001, forceSimulate: true })
    await registry.healthCheck(['deveco'])
    const adapter = registry.get('deveco')
    const run = await adapter.start({ runId: 'r-code', prompt: '重构登录模块', model: AGENTS.deveco.defaultModel, mode: 'workspace-write' })
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    const tools = events.filter((e) => e.type === 'tool_started').map((e) => (e as { tool: string }).tool)
    expect(tools).toContain('FileWrite')
  })

  it('stop 可中止模拟任务（事件流提前结束）', async () => {
    const registry = new AdapterRegistry({ demoMode: true, simulateSpeed: 0.02, forceSimulate: true })
    await registry.healthCheck(['kimi'])
    const adapter = registry.get('kimi')
    const run = await adapter.start({ runId: 'r2', prompt: '帮我设计一个方案', model: AGENTS.kimi.defaultModel, mode: 'default' })
    setTimeout(() => void run.stop(), 80)
    const events: AgentEvent[] = []
    for await (const ev of run.events) events.push(ev)
    expect(events.some((e) => e.type === 'completed')).toBe(false)
  })

})
