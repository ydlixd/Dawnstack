import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentKey, BotTask, SupervisorConfig, WorkflowRun } from '@shared/types'
import { BotService } from '@main/services/bot.service'

const ACCEPT_OK = `验收结论：全部需求已落地，真实改动与测试通过，界面验收通过。
BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"uiTested":true,"loginTested":true,"uiEvidence":["登录测试账号并操作受影响界面，截图已保存"],"checks":[{"name":"类型检查与测试","command":"npm test","exitCode":0,"result":"通过"},{"name":"真实界面验收","kind":"ui","result":"通过：已登录并操作界面","evidence":"screenshots/acceptance.png"}]}`
const ACCEPT_FAIL = `独立验收未通过：真实界面尚未实现多选，且未实际登录验收。
BOT_ACCEPTANCE_JSON: {"passed":false,"blockingIssues":["产品与平台多选界面未实现","未实际登录并操作界面验收"],"uiTested":false,"loginTested":false,"checks":[{"name":"类型检查","command":"npm run typecheck","exitCode":0,"result":"通过"},{"name":"真实界面验收","kind":"ui","passed":false,"result":"未实现"}]}`

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

function makeHarness(
  online: AgentKey[] = ['claude', 'deepseek', 'workbuddy'],
  preferred: AgentKey = 'deepseek',
  extraSettings: Record<string, unknown> = {},
  setDefaultWorkdir = true
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-bot-'))
  const workspace = path.join(dir, 'workspace')
  fs.mkdirSync(workspace, { recursive: true })
  const runs: WorkflowRun[] = []
  const workflows: Array<Record<string, unknown>> = []
  const emitted: Array<{ channel: string; payload: BotTask }> = []
  const runCalls: Array<{ workflowId: string; input: string; attachments?: unknown[] }> = []
  let resolver: ((run: WorkflowRun) => void) | null = null
  let runSeq = 0
  let cancelledRun = ''
  const workflow = {
    list: () => workflows,
    save: (input: { id?: string; name: string; supervisor?: SupervisorConfig }) => {
      const saved = { id: input.id || `wf_bot_${workflows.length + 1}`, ...input }
      const idx = workflows.findIndex((w) => w.id === saved.id)
      if (idx >= 0) workflows[idx] = saved
      else workflows.push(saved)
      return saved
    },
    runs: () => runs,
    run: (workflowId: string, input: string, _timeoutMs?: number, attachments?: Array<Record<string, unknown>>) => {
      runCalls.push({ workflowId, input, attachments })
      const run: WorkflowRun = {
        id: `run_${++runSeq}`,
        workflowId,
        workflowName: 'Bot 自动调度',
        input,
        status: 'running',
        steps: [],
        startedAt: Date.now()
      }
      runs.unshift(run)
      return new Promise<WorkflowRun>((resolve) => {
        resolver = resolve
      })
    },
    cancel: async (runId: string) => {
      cancelledRun = runId
      return { ok: true }
    }
  }
  const registry = {
    getStatus: (key: AgentKey) => ({ key, online: online.includes(key), checkedAt: Date.now() })
  }
  const settings = { get: () => ({ preferredNewSessionEngine: preferred, ...extraSettings }) }
  const bus = {
    emit: (channel: string, payload: BotTask) => {
      if (channel === 'evt:bot:task') emitted.push({ channel, payload })
    }
  }
  const bot = new BotService(dir, workflow as never, registry as never, settings as never, bus, 60_000)
  if (setDefaultWorkdir) bot.setWorkDir(workspace)
  cleanup.push(() => {
    bot.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    bot,
    dir,
    workspace,
    runs,
    workflows,
    emitted,
    runCalls,
    active: () => runs[0],
    resolveRun: (run: WorkflowRun) => resolver?.(run),
    lastCancelled: () => cancelledRun
  }
}

describe('Bot 自动调度服务', () => {
  it('把指令交给 supervisor 工作流，仅允许分派给在线智能体', async () => {
    const h = makeHarness(['claude', 'deepseek', 'workbuddy'])
    const task = await h.bot.send('分析项目并安排修复')
    expect(task.status).toBe('running')
    expect(task.runId).toBe(h.runs[0].id)
    expect(task.coordinatorAgentKey).toBe('deepseek')
    expect(task.reviewerAgentKey).toBe('claude')
    expect(task.aggregatorAgentKey).toBe('workbuddy')
    expect(task.workDir).toBe(h.workspace)
    expect(h.workflows[0]).toMatchObject({ name: 'Bot 自动调度', mode: 'supervisor', workDir: h.workspace })
    const cfg = (h.workflows[0] as { supervisor: SupervisorConfig }).supervisor
    expect(cfg.allowedAgents).toHaveLength(3)
    expect(cfg.allowedAgents).toEqual(expect.arrayContaining(['claude', 'deepseek', 'workbuddy']))
    expect(h.runs[0].input).toBe('分析项目并安排修复')
    expect(h.emitted.at(-1)?.payload.steps).toEqual([])

    h.active().steps = [
      { index: 0, stepId: 'plan', name: '主管规划 · 任务拆解', agentKey: 'deepseek', role: 'supervisor', status: 'success', output: '## 拆解计划\n- 审查\n- 修复' },
      { index: 1, stepId: 'task', name: '代码审查', agentKey: 'claude', role: 'worker', status: 'running', startedAt: Date.now(), output: '正在读取关键文件…' }
    ]
    const live = h.bot.list()[0]
    expect(live.currentStep).toBe('代码审查')
    expect(live.steps[1].outputPreview).toContain('正在读取关键文件')
    expect(live.planSummary).toContain('拆解计划')
    expect(h.emitted.at(-1)?.payload.currentStep).toBe('代码审查')

    await expect(h.bot.send('同时再做一个任务')).rejects.toMatchObject({ code: 'BOT_BUSY' })

    const run = h.active()
    run.status = 'success'
    run.finishedAt = Date.now()
    fs.writeFileSync(path.join(h.workspace, 'fixed-code.ts'), 'export const fixed = true\n')
    run.steps[1].status = 'success'
    run.steps[1].finishedAt = Date.now()
    run.steps[1].output = '审查完成：已修复缓存与限流问题。'
    run.steps.push(
      { index: 2, stepId: 'review', name: '交叉验证', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_OK },
      { index: 3, stepId: 'summary', name: '最终汇总定稿', agentKey: 'workbuddy', role: 'summary', status: 'success', output: '# 最终结果\n\n已完成审查与修复。' }
    )
    h.resolveRun(run)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const done = h.bot.list()[0]
    expect(done.status).toBe('success')
    expect(done.progress).toBe(100)
    expect(done.summary).toContain('已完成审查与修复')
    expect(done.steps).toHaveLength(4)
    expect(done.steps[1]).toMatchObject({ agentKey: 'claude', role: 'worker', status: 'success' })
    expect(done.changedFiles).toContain('fixed-code.ts')
    expect(h.emitted.at(-1)?.payload.status).toBe('success')
  })

  it('停止当前任务会取消对应的工作流运行', async () => {
    const h = makeHarness()
    const task = await h.bot.send('执行一个耗时的多智能体任务')
    const stopped = await h.bot.stop()
    expect(stopped?.status).toBe('stopped')
    expect(stopped?.error).toContain('已手动停止')
    expect(h.lastCancelled()).toBe(task.runId)
    expect(h.bot.list()[0].status).toBe('stopped')
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
  })

  it('任务记录支持分组、折叠展开、移动分组与删除', async () => {
    const h = makeHarness()
    let groups = h.bot.createGroup('  安全审计  ')
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ name: '安全审计', collapsed: false })
    expect(() => h.bot.createGroup('安全审计')).toThrow(/同名分组/)
    groups = h.bot.renameGroup(groups[0].id, '代码审计')
    expect(groups[0].name).toBe('代码审计')
    groups = h.bot.renameGroup(groups[0].id, '安全审计')
    const task = await h.bot.send('分析项目安全问题')
    expect(() => h.bot.deleteTask(task.id)).toThrow(/先停止后再删除/)
    const moved = h.bot.moveTaskToGroup(task.id, groups[0].id)
    expect(moved.groupId).toBe(groups[0].id)
    expect(() => h.bot.moveTaskToGroup(task.id, 'not-exist')).toThrow(/目标分组不存在/)
    groups = h.bot.setGroupCollapsed(groups[0].id, true)
    expect(groups[0].collapsed).toBe(true)
    groups = h.bot.setGroupCollapsed(groups[0].id, false)
    expect(groups[0].collapsed).toBe(false)

    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    // Deleting the group keeps the task but returns it to "未分组".
    groups = h.bot.deleteGroup(groups[0].id)
    expect(groups).toHaveLength(0)
    expect(h.bot.list()[0].groupId).toBeUndefined()
    const remaining = h.bot.deleteTask(task.id)
    expect(remaining).toHaveLength(0)
    expect(h.bot.list()).toHaveLength(0)
  })

  it('有可用自定义模型时只让这类智能体参与 Bot 调度，避免选中未授权的本机 CLI', async () => {
    const customModels = [
      { id: 'cm_local', name: '本地网关', modelId: 'custom-model', baseUrl: 'http://127.0.0.1:18091/v1', apiKey: 'sk-test', agentKeys: ['deepseek', 'claude', 'workbuddy'], enabled: true, createdAt: 1, protocol: 'openai' }
    ]
    const h = makeHarness(['gemini', 'claude', 'deepseek', 'workbuddy'], 'deepseek', {
      customModels,
      engineDefaultModels: { deepseek: 'custom-model', claude: 'custom-model', workbuddy: 'custom-model' }
    })
    const task = await h.bot.send('修复当前项目的问题')
    const cfg = (h.workflows[0] as { supervisor: SupervisorConfig }).supervisor
    expect(cfg.allowedAgents).not.toContain('gemini')
    expect(cfg.allowedAgents).toEqual(expect.arrayContaining(['deepseek', 'claude', 'workbuddy']))
    expect(task.coordinatorAgentKey).toBe('deepseek')
    expect(task.reviewerAgentKey).toBe('claude')
    expect(task.aggregatorAgentKey).toBe('workbuddy')
    expect(task.model).toBe('custom-model')
    expect(task.mode).toBe('workspace-write')
    expect(cfg.forcedModel).toBe('custom-model')
    expect(cfg.forcedMode).toBe('workspace-write')
    expect(cfg).toMatchObject({ model: 'custom-model', reviewerModel: 'custom-model', aggregatorModel: 'custom-model' })
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
  })

  it('智能体 401/鉴权失败时隔离该智能体并自动换人重试，最终正常汇总', async () => {
    const h = makeHarness(['gemini', 'claude', 'deepseek', 'workbuddy'])
    const first = await h.bot.send('分析项目并修复问题')
    const firstRun = h.active()
    firstRun.status = 'error'
    firstRun.finishedAt = Date.now()
    firstRun.steps = [
      { index: 0, stepId: 'plan', name: '主管规划', agentKey: 'deepseek', role: 'supervisor', status: 'success', output: '执行计划' },
      {
        index: 1,
        stepId: 't1',
        name: '项目体检',
        agentKey: 'gemini',
        role: 'worker',
        status: 'error',
        error: '进程退出（code=1, signal=null）：status: 401 | An unexpected critical error occurred',
        output: 'at async GeminiChat.makeApiCall (chunk-F3VE7C53.js:401:28)'
      }
    ]
    h.resolveRun(firstRun)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    let current = h.bot.list()[0]
    expect(h.runs).toHaveLength(2)
    expect(current.status).toBe('running')
    expect(current.attempts).toBe(2)
    expect(current.recoveredIssues?.join(' ')).toContain('Gemini CLI')
    expect(current.recoveredIssues?.join(' ')).toContain('鉴权失败')
    const retryCfg = (h.workflows[0] as { supervisor: SupervisorConfig }).supervisor
    expect(retryCfg.allowedAgents).not.toContain('gemini')
    expect(current.steps).toEqual([])
    expect(current.error).toBeUndefined()

    const retryRun = h.active()
    expect(retryRun.id).not.toBe(firstRun.id)
    retryRun.status = 'success'
    retryRun.finishedAt = Date.now()
    fs.writeFileSync(path.join(h.workspace, 'fixed-code.ts'), 'export const fixed = true\n')
    retryRun.steps = [
      { index: 0, stepId: 'plan', name: '主管规划', agentKey: 'deepseek', role: 'supervisor', status: 'success', output: '执行计划' },
      { index: 1, stepId: 't1', name: '项目体检', agentKey: 'claude', role: 'worker', status: 'success', output: '检查结果' },
      { index: 2, stepId: 'review', name: '跨智能体评审', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_OK },
      { index: 3, stepId: 'summary', name: '最终汇总定稿', agentKey: 'workbuddy', role: 'summary', status: 'success', output: '# 汇总\n\n已完成。' }
    ]
    h.resolveRun(retryRun)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    current = h.bot.list()[0]
    expect(current.status).toBe('success')
    expect(current.summary).toContain('已完成')
    expect(current.recoveredIssues?.join(' ')).toContain('Gemini CLI')
    expect(current.error).toBeUndefined()
  })

  it('Bot 选定的模型与权限持久化，并强制应用到所有子智能体', async () => {
    const customModels = [
      {
        id: 'cm_global',
        name: '全局统一模型',
        modelId: 'global-model',
        baseUrl: 'http://127.0.0.1:18091/v1',
        apiKey: 'sk-test',
        agentKeys: [],
        enabled: true,
        createdAt: 1,
        protocol: 'openai'
      }
    ]
    const h = makeHarness(['gemini', 'claude', 'deepseek', 'workbuddy'], 'deepseek', { customModels, newSessionModel: 'global-model' })
    expect(h.bot.getConfig()).toMatchObject({ workDir: h.workspace, model: 'global-model', mode: 'workspace-write' })
    expect(h.bot.setMode('danger-full-access')).toBe('danger-full-access')
    expect(h.bot.setModel('global-model')).toBe('global-model')
    expect(h.bot.getConfig().mode).toBe('danger-full-access')
    const task = await h.bot.send('改造发布界面，增加多选并验证')
    const cfg = (h.workflows[0] as { supervisor: SupervisorConfig }).supervisor
    expect(cfg).toMatchObject({
      forcedModel: 'global-model',
      forcedMode: 'danger-full-access',
      model: 'global-model',
      reviewerModel: 'global-model',
      aggregatorModel: 'global-model'
    })
    expect(task.model).toBe('global-model')
    expect(task.mode).toBe('danger-full-access')
    // 统一的全局模型适用于所有在线智能体，包括先前未配置模型的本机 CLI 引擎。
    expect(cfg.allowedAgents).toEqual(expect.arrayContaining(['gemini', 'claude', 'deepseek', 'workbuddy']))
    expect(() => h.bot.setModel('no-such-model')).toThrow(/所选模型不可用/)
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
  })

  it('任务描述中的具体目录优先于上次保存的工作目录，支持工程名和绝对路径', async () => {
    const h = makeHarness(['deepseek'])
    const project = path.join(h.dir, 'code-review-java')
    const other = path.join(h.dir, 'other-project')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(other, { recursive: true })
    // 默认保存的是 h.workspace，但描述里点名了 code-review-java（当前工作目录的同级工程）
    const first = await h.bot.send('code-review-java 将此工程的发布也纳入运营管理系统，并增加自动刷新')
    expect(first.workDir).toBe(project)
    expect(h.bot.getWorkDir()).toBe(project)
    expect(h.workflows[h.workflows.length - 1].workDir).toBe(project)
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    const second = await h.bot.send(`请修改 ${other} 中的配置并验证`)
    expect(second.workDir).toBe(other)
    expect(h.bot.getWorkDir()).toBe(other)
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
  })

  it('实现类任务只输出方案文档没有源码改动时自动返工；返工仍无改动则标记失败', async () => {
    const h = makeHarness(['deepseek'])
    await h.bot.send('修复项目里的关键问题')
    const firstRun = h.active()
    // 真实故障复盘：节点只生成了临时探针脚本和 tsc 增量缓存，没有改动任何产品源码。
    // 这些噪声绝不能算作“真实源码改动”从而绕过质量门禁。
    fs.mkdirSync(path.join(h.workspace, '.dsh', 'tmp-verify'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, '.dsh', 'tmp-verify', 'probe.cjs'), 'console.log("probe")\n')
    fs.mkdirSync(path.join(h.workspace, 'code'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, 'code', '.tmp-node.tsbuildinfo'), '{"noise":true}')
    firstRun.status = 'success'
    firstRun.finishedAt = Date.now()
    firstRun.steps = [
      { index: 0, stepId: 'plan', name: '主管规划', agentKey: 'deepseek', role: 'supervisor', status: 'success', output: '计划' },
      { index: 1, stepId: 'summary', name: '最终汇总定稿', agentKey: 'deepseek', role: 'summary', status: 'success', output: '# 汇报\n\n只写了改进方案，没有改代码。' }
    ]
    h.resolveRun(firstRun)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    let task = h.bot.list()[0]
    expect(h.runs).toHaveLength(2)
    expect(task.qualityRetries).toBe(1)
    expect(task.changedFiles || []).toEqual([])
    expect(task.status).toBe('running')
    const retry = h.active()
    expect(retry.input).toContain('没有检测到任何实际源码文件变更')
    expect(retry.input).toContain('强制整改要求')
    retry.status = 'success'
    retry.finishedAt = Date.now()
    retry.steps = [
      { index: 0, stepId: 'plan', name: '主管规划', agentKey: 'deepseek', role: 'supervisor', status: 'success', output: '计划' },
      { index: 1, stepId: 'summary', name: '最终汇总定稿', agentKey: 'deepseek', role: 'summary', status: 'success', output: '# 汇总\n\n方案文档' }
    ]
    h.resolveRun(retry)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    task = h.bot.list()[0]
    expect(task.status).toBe('error')
    expect(task.error).toContain('没有在工程中检测到任何实际的源码修改')
    expect(task.changedFiles || []).toEqual([])
  })

  it('实现类任务返工后实际修改源码并通过时验收成功，并记录实际改动文件', async () => {
    const h = makeHarness(['deepseek'])
    await h.bot.send('实现新的多选发布功能')
    const first = h.active()
    first.status = 'success'
    first.finishedAt = Date.now()
    first.steps = [{ index: 0, stepId: 'summary', name: '最终汇总定稿', agentKey: 'deepseek', role: 'summary', status: 'success', output: '只写了方案' }]
    h.resolveRun(first)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    expect(h.runs).toHaveLength(2)
    fs.mkdirSync(path.join(h.workspace, 'src'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, 'src', 'release.ts'), 'export const multiSelect = true\n')
    fs.writeFileSync(path.join(h.workspace, 'implementation-notes.md'), '# 说明文档\n')
    const retry = h.active()
    retry.status = 'success'
    retry.finishedAt = Date.now()
    retry.steps = [
      { index: 0, stepId: 'review', name: '独立验收', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_OK },
      { index: 1, stepId: 'summary', name: '最终汇总定稿', agentKey: 'deepseek', role: 'summary', status: 'success', output: '# 已完成\n\n已修改源码并验证通过。' }
    ]
    h.resolveRun(retry)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const task = h.bot.list()[0]
    expect(task.status).toBe('success')
    expect(task.changedFiles).toContain('src/release.ts')
    expect(task.changedFiles).not.toContain('implementation-notes.md')
    expect(task.summary).toContain('已修改源码并验证通过')
  })

  it('独立验收不通过时自动退回实现并重新验收，修复后全部通过才标记完成', async () => {
    const h = makeHarness(['deepseek'])
    const instruction = '改造发布界面：管理员可多选产品和平台并实际验证。'
    await h.bot.send(instruction)
    const first = h.active()
    first.status = 'success'
    first.finishedAt = Date.now()
    fs.mkdirSync(path.join(h.workspace, 'src'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, 'src', 'release-ui.tsx'), 'export const multi = false\n')
    first.steps = [
      { index: 0, stepId: 'worker', name: '实现界面', agentKey: 'claude', role: 'worker', status: 'success', output: '已修改 release-ui.tsx。' },
      { index: 1, stepId: 'review', name: '独立验收', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_FAIL },
      { index: 2, stepId: 'summary', name: '最终汇总', agentKey: 'workbuddy', role: 'summary', status: 'success', output: '# 验收未通过' }
    ]
    h.resolveRun(first)
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve))
    let task = h.bot.list()[0]
    expect(h.runs).toHaveLength(2)
    expect(task.status).toBe('running')
    expect(task.acceptancePassed).toBe(false)
    expect(task.acceptanceRetries).toBe(1)
    expect(task.acceptanceIssues?.join(' ')).toContain('平台多选界面未实现')
    expect(task.attemptHistory).toHaveLength(1)
    expect(task.attemptHistory?.[0]).toMatchObject({ runId: first.id, sequence: 1, kind: 'initial', status: 'success', acceptancePassed: false })
    expect(task.attemptHistory?.[0].steps.map((s) => s.name)).toEqual(['实现界面', '独立验收', '最终汇总'])
    expect(task.attemptHistory?.[0].acceptanceIssues?.join(' ')).toContain('平台多选界面未实现')
    const retry = h.active()
    expect(retry.input).toContain('【独立验收未通过 · 必须继续修复并重新验收】')
    expect(retry.input).toContain('未实际登录并操作界面验收')
    expect(retry.input).toContain('真实界面上操作')
    expect(retry.input).toContain('【Bot 此前执行记录')
    expect(retry.input).toContain('第 1 次 · 首次执行')
    expect(retry.input).toContain('已修改 release-ui.tsx')

    // 第二轮：实现修复并通过完整测试、真实登录和界面操作验收。
    fs.writeFileSync(path.join(h.workspace, 'src', 'release-ui.tsx'), 'export const multi = true\n')
    retry.status = 'success'
    retry.finishedAt = Date.now()
    retry.steps = [
      { index: 0, stepId: 'worker', name: '继续修复界面', agentKey: 'claude', role: 'worker', status: 'success', output: '已修复并运行验证。' },
      { index: 1, stepId: 'review', name: '独立复验', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_OK },
      { index: 2, stepId: 'summary', name: '最终汇总', agentKey: 'workbuddy', role: 'summary', status: 'success', output: '# 修复完成，验收通过' }
    ]
    h.resolveRun(retry)
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve))
    task = h.bot.list()[0]
    expect(task.status).toBe('success')
    expect(task.acceptancePassed).toBe(true)
    expect(task.acceptanceRetries).toBe(1)
    expect(task.acceptanceIssues).toEqual([])
    expect(task.summary).toContain('验收通过')
    expect(task.changedFiles).toContain('src/release-ui.tsx')
    expect(task.attemptHistory).toHaveLength(2)
    expect(task.attemptHistory?.map((a) => a.kind)).toEqual(['initial', 'acceptance-rework'])
    expect(task.attemptHistory?.[1]).toMatchObject({ runId: retry.id, sequence: 2, status: 'success', acceptancePassed: true })
    expect(task.attemptHistory?.[1].steps.map((s) => s.name)).toEqual(['继续修复界面', '独立复验', '最终汇总'])
    const persisted = JSON.parse(fs.readFileSync(path.join(h.dir, 'bot-tasks.json'), 'utf8'))
    expect(persisted.tasks[0].attemptHistory).toHaveLength(2)
    expect(persisted.tasks[0].attemptHistory[0].steps[0].output).toContain('已修改 release-ui.tsx')
  })

  it('独立验收反复不通过时持续自动返工，到上限后标记失败而不是把未验收报告当成功', async () => {
    const h = makeHarness(['deepseek'])
    await h.bot.send('改造发布界面：管理员可多选产品并实际验证。')
    const first = h.active()
    first.status = 'success'
    first.finishedAt = Date.now()
    fs.mkdirSync(path.join(h.workspace, 'src'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, 'src', 'release-ui.tsx'), 'export const multi = false\n')
    for (let round = 0; round < 5; round += 1) {
      const run = h.active()
      run.status = 'success'
      run.finishedAt = Date.now()
      run.steps = [
        { index: 0, stepId: 'review', name: '独立验收', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_FAIL },
        { index: 1, stepId: 'summary', name: '最终汇总', agentKey: 'workbuddy', role: 'summary', status: 'success', output: '# 未完成报告' }
      ]
      h.resolveRun(run)
      for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve))
    }
    const task = h.bot.list()[0]
    expect(h.runs).toHaveLength(5)
    expect(task.status).toBe('error')
    expect(task.acceptancePassed).toBe(false)
    expect(task.acceptanceRetries).toBe(4)
    expect(task.error).toContain('独立验收已自动返工 4 轮后仍未通过')
    expect(task.error).toContain('平台多选界面未实现')
  })

  it('普通业务错误不自动重试，并展示简洁错误而不是完整 CLI 堆栈', async () => {
    const h = makeHarness()
    await h.bot.send('分析问题')
    const run = h.active()
    run.status = 'error'
    run.finishedAt = Date.now()
    run.steps = [
      {
        index: 0,
        stepId: 'plan',
        name: '主管规划',
        agentKey: 'deepseek',
        role: 'supervisor',
        status: 'error',
        error: '进程退出（code=1, signal=null）：主管规划结果不是合法 JSON，请检查模型输出',
        output: ''
      }
    ]
    h.resolveRun(run)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const task = h.bot.list()[0]
    expect(h.runs).toHaveLength(1)
    expect(task.status).toBe('error')
    expect(task.error).toContain('主管规划结果不是合法 JSON')
    expect(task.error).not.toContain('chunk-')
    expect(task.steps[0].error).not.toContain('进程退出（code=1')
  })

  it('没有在线智能体时拒绝启动并给出明确提示', async () => {
    const h = makeHarness([])
    await expect(h.bot.send('帮我完成工作')).rejects.toMatchObject({ code: 'BOT_NO_AGENT' })
    expect(h.workflows).toHaveLength(0)
    expect(h.runs).toHaveLength(0)
  })

  it('下发任务必须先有工作目录：可由设置持久化，也可从指令中的有效目录识别', async () => {
    const missing = makeHarness(['deepseek'], 'deepseek', {}, false)
    await expect(missing.bot.send('分析并修复项目')).rejects.toMatchObject({ code: 'BOT_NO_WORKDIR' })
    expect(missing.runs).toHaveLength(0)
    expect(missing.bot.getWorkDir()).toBe('')

    const task = await missing.bot.send(`请分析项目 ${missing.workspace} 并修复问题`)
    expect(task.workDir).toBe(missing.workspace)
    expect(missing.bot.getWorkDir()).toBe(missing.workspace)
    expect(missing.workflows[0].workDir).toBe(missing.workspace)
    missing.active().status = 'stopped'
    missing.resolveRun(missing.active())
  })

  it('应用上次退出时未完成的任务会恢复为失败状态', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-bot-interrupted-'))
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const task: BotTask = {
      id: 'bot_old',
      instruction: '未完成任务',
      status: 'running',
      createdAt: 1,
      updatedAt: 1,
      workflowId: 'wf',
      progress: 10,
      steps: [],
      summary: ''
    }
    fs.writeFileSync(path.join(dir, 'bot-tasks.json'), JSON.stringify({ tasks: [task] }))
    const bot = new BotService(
      dir,
      { list: () => [], runs: () => [] } as never,
      { getStatus: () => ({ online: false }) } as never,
      { get: () => ({}) } as never,
      { emit: () => undefined },
      60_000
    )
    cleanup.push(() => bot.dispose())
    expect(bot.list()[0].status).toBe('error')
    expect(bot.list()[0].error).toContain('应用退出导致任务中断')
  })

  it('Bot 任务可携带用户图片：保存到任务并传给工作流执行', async () => {
    const h = makeHarness(['deepseek', 'claude'])
    const image = { name: 'release-ui.png', size: 68, kind: 'image' as const, mime: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
    const task = await h.bot.send('请参考我发的界面截图，修复多选控件', undefined, [image])
    expect(task.attachments).toHaveLength(1)
    expect(task.attachments?.[0]).toMatchObject({ name: 'release-ui.png', kind: 'image', dataUrl: image.dataUrl })
    expect(h.runCalls[0].attachments).toHaveLength(1)
    expect(h.runCalls[0].attachments?.[0]).toMatchObject({ name: 'release-ui.png', kind: 'image', dataUrl: image.dataUrl })
    expect(JSON.parse(fs.readFileSync(path.join(h.dir, 'bot-tasks.json'), 'utf8')).tasks[0].attachments[0].name).toBe('release-ui.png')
    h.active().status = 'stopped'
    h.active().finishedAt = Date.now()
    h.resolveRun(h.active())
  })


  it('达到总墙钟预算时只报告实际返工轮数，不误称已返工 4 轮', async () => {
    const h = makeHarness(['deepseek'])
    await h.bot.send('改造发布界面并验证实际效果。')
    const mutable = h.bot as unknown as { state: { tasks: BotTask[] } }
    mutable.state.tasks[0].createdAt = Date.now() - 26 * 60_000
    const run = h.active()
    run.status = 'success'
    run.finishedAt = Date.now()
    fs.mkdirSync(path.join(h.workspace, 'src'), { recursive: true })
    fs.writeFileSync(path.join(h.workspace, 'src', 'ui.tsx'), 'export const done = true\n')
    run.steps = [
      { index: 0, stepId: 'worker', name: '实现界面', agentKey: 'claude', role: 'worker', status: 'success', output: '已修改 ui.tsx。' },
      { index: 1, stepId: 'review', name: '独立验收', agentKey: 'claude', role: 'reviewer', status: 'success', output: ACCEPT_FAIL }
    ]
    h.resolveRun(run)
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
    const task = h.bot.list()[0]
    expect(task.status).toBe('error')
    expect(task.acceptanceRetries || 0).toBe(0)
    expect(task.error).toContain('已自动返工 0 轮')
    expect(task.error).toContain('达到自动返工总时长上限 25 分钟')
    expect(task.error).not.toContain('返工 4 轮后仍未通过')
    expect(task.error).toContain('产品与平台多选界面未实现')
  })

})
