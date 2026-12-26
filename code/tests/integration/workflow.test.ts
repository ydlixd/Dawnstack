import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { WorkflowRun } from '@shared/types'
import { AdapterRegistry } from '@main/adapters/registry'
import { Db } from '@main/storage/db'
import { MessageRepo, NotificationRepo, SessionRepo } from '@main/storage/repositories'
import type { Broadcaster } from '@main/services/broadcaster'
import { NotificationService } from '@main/services/notification.service'
import { SessionService } from '@main/services/session.service'
import { MessageOrchestrator } from '@main/services/orchestrator'
import { WorkflowService, buildReportHtml, evalStepCondition, parseSupervisorPlan, renderTemplate, scopesOverlap } from '@main/services/workflow.service'
import { BotService } from '@main/services/bot.service'

const ACCEPT_OK = `验收通过：真实源码改动、自动化测试与界面操作验收均通过。
BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"uiTested":true,"loginTested":true,"uiEvidence":["登录测试账号并操作受影响界面，已保存截图与日志"],"checks":[{"name":"类型检查与单测","command":"npm test","exitCode":0,"result":"通过"},{"name":"真实界面验收","kind":"ui","result":"通过：已登录并操作全部受影响流程","evidence":"screenshots/acceptance.png"}]}`

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(pred: () => boolean, timeout = 6000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await sleep(10)
  }
}

type StubResult = string | { content?: string; status?: 'success' | 'error' | 'stopped'; errorMsg?: string }

function makeStubOrchestrator(
  ctx: { sessions: SessionService; messageRepo: MessageRepo },
  handler: (input: { sessionId: string; text: string; model?: string; mode?: string; requiresEdit?: boolean; maxToolRounds?: number }, session: ReturnType<SessionService['get']>) => StubResult | Promise<StubResult>
): MessageOrchestrator {
  let seq = 0
  const prefix = Math.random().toString(36).slice(2, 8)
  return {
    async send(input: { sessionId: string; text: string; model?: string; mode?: string; requiresEdit?: boolean; maxToolRounds?: number }) {
      const mySeq = ++seq
      const now = Date.now()
      const userMsg = ctx.messageRepo.append({
        id: `u_${prefix}_${mySeq}`,
        sessionId: input.sessionId,
        role: 'user',
        content: input.text,
        status: 'success',
        thinkCount: 0,
        callCount: 0,
        durationMs: 0,
        createdAt: now
      })
      const res = await handler(input, ctx.sessions.get(input.sessionId))
      const content = typeof res === 'string' ? res : res.content || ''
      const status = typeof res === 'string' ? 'success' : res.status || 'success'
      const errorMsg = typeof res === 'string' ? undefined : res.errorMsg
      const asst = ctx.messageRepo.append({
        id: `a_${prefix}_${mySeq}`,
        sessionId: input.sessionId,
        role: 'assistant',
        content,
        model: input.model,
        status,
        errorMsg,
        thinkCount: 0,
        callCount: 0,
        durationMs: 10,
        createdAt: Date.now(),
        promptTokens: 5,
        completionTokens: 5,
        totalTokens: 10
      })
      return { userMessageId: userMsg.id, assistantMessageId: asst.id }
    },
    async stop() {
      // noop
    }
  } as unknown as MessageOrchestrator
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  const git = (args: string[]): void => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  }
  git(['init'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test User'])
  git(['config', 'core.autocrlf', 'false'])
}

async function setup(simulateSpeed: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-wf-'))
  const db = new Db(path.join(dir, 'test.db'))
  await db.open()
  const sessionRepo = new SessionRepo(db)
  const messageRepo = new MessageRepo(db)
  const notificationRepo = new NotificationRepo(db)
  const events: { channel: string; payload: unknown }[] = []
  const bus: Broadcaster = {
    emit(channel, payload) {
      events.push({ channel, payload })
    }
  }
  const notifications = new NotificationService(notificationRepo, bus)
  const sessions = new SessionService(sessionRepo, messageRepo, bus)
  const registry = new AdapterRegistry({ demoMode: true, simulateSpeed, forceSimulate: true })
  await registry.healthCheck()
  const orchestrator = new MessageOrchestrator(registry, sessions, messageRepo, notifications, bus)
  const workflow = new WorkflowService(dir, sessions, orchestrator, messageRepo, bus)
  return { dir, db, sessionRepo, messageRepo, sessions, orchestrator, workflow, events }
}

describe('工作流编排（WorkflowService）', () => {
  it('renderTemplate 渲染 {{input}}、{{prev}}、{{steps.N.output}} 与 {{all}}', () => {
    expect(renderTemplate('汇总：{{input}}', '今日数据', '')).toBe('汇总：今日数据')
    expect(renderTemplate('评审：\n{{ prev }}\n结束', 'x', '方案A')).toBe('评审：\n方案A\n结束')
    expect(renderTemplate('无变量', 'x', 'y')).toBe('无变量')
    const steps = [
      { index: 0, name: 'A · 产出', agentName: 'DevEco Code', output: '方案A' },
      { index: 1, name: 'B · 评审', agentName: 'OpenCode', output: '评审B' },
      { index: 2, name: 'C · 汇总', agentName: 'WorkBuddy', output: '' }
    ]
    const out = renderTemplate('A={{steps.1.output}}|B={{steps.2}}|N1={{step1.name}}|G2={{steps.2.agent}}|ALL={{all}}|IN={{input}}', '任务$1', '', steps)
    expect(out).toContain('A=方案A|B=评审B|N1=A · 产出|G2=OpenCode')
    expect(out).toContain('### 步骤 1 · A · 产出（DevEco Code）\n\n方案A')
    expect(out).toContain('### 步骤 2 · B · 评审（OpenCode）\n\n评审B')
    expect(out).not.toContain('步骤 3')
    expect(out).toContain('IN=任务$1')
    const withVars = renderTemplate('环境={{vars.env}} / {{var.Team}} / 缺失={{vars.none}}', 'x', '', [], { env: 'prod', Team: '平台组' })
    expect(withVars).toBe('环境=prod / 平台组 / 缺失=')
  })

  it('漏洞扫描工作流缺少代码目录时前置校验失败；输入包含目录时自动作为工作目录', async () => {
    const ctx = await setup(0.0002)
    const wf = ctx.workflow.save({
      name: '漏洞扫描',
      description: '',
      mode: 'supervisor',
      supervisor: { agentKey: 'deveco', reviewerAgentKey: 'opencode', aggregatorAgentKey: 'workbuddy', maxNodes: 3, timeoutSec: 30 },
      steps: []
    })
    await expect(ctx.workflow.run(wf.id, '扫描当前产品的所有代码')).rejects.toThrow(/待扫描代码目录/)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-scan-wd-'))
    const wf2 = ctx.workflow.save({
      name: '漏洞扫描-固定节点',
      description: '',
      mode: 'steps',
      steps: [{ id: 's1', name: '扫描', agentKey: 'deveco', promptTemplate: '请输出扫描结果', mode: 'readonly' }]
    })
    const run = await ctx.workflow.run(wf2.id, `扫描 ${dir} 的代码`)
    expect(run.steps[0].workDir).toBe(path.resolve(dir))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('内置工作流模板可用且不可删除', async () => {
    const ctx = await setup(0.0002)
    const list = ctx.workflow.list()
    expect(list.some((w) => w.name === '每日工作汇总' && w.builtin)).toBe(true)
    expect(list.some((w) => w.name === '方案评审（双 Agent）' && w.builtin)).toBe(true)
    // 内置模板不再包含「正式发布」流程；本地构建也只能手动添加「发布版本节点」
    expect(list.some((w) => w.builtin && w.name.includes('正式发布'))).toBe(false)
    expect(list.some((w) => (w.steps || []).some((s) => s.kind === 'release'))).toBe(false)
    expect(list.filter((w) => w.builtin)).toHaveLength(6)
    const collab = list.find((w) => w.name === '三方协同（产出 → 评审/加工 → 汇总）' && w.builtin)
    expect(collab).toBeTruthy()
    expect(collab!.steps.map((s) => s.agentKey)).toEqual(['deveco', 'opencode', 'workbuddy'])
    expect(collab!.steps[1].promptTemplate).toContain('{{steps.1.output}}')
    expect(collab!.steps[2].promptTemplate).toContain('{{steps.1.output}}')
    expect(collab!.steps[2].promptTemplate).toContain('{{steps.2.output}}')
    const parallelTpl = list.find((w) => w.name === '并行协同（并行分析 → 汇总）' && w.builtin)
    expect(parallelTpl).toBeTruthy()
    expect(parallelTpl!.steps).toHaveLength(3)
    expect(parallelTpl!.steps[0].parallelGroup).toBe('并行分析')
    expect(parallelTpl!.steps[1].parallelGroup).toBe('并行分析')
    expect(parallelTpl!.steps[2].parallelGroup).toBeUndefined()
    expect(parallelTpl!.steps[2].promptTemplate).toContain('{{steps.1.output}}')
    expect(parallelTpl!.steps[2].promptTemplate).toContain('{{steps.2.output}}')
    const supTpl = list.find((w) => w.name === '主管调度（自动拆解 → 并行执行 → 评审汇总）' && w.builtin)
    expect(supTpl).toBeTruthy()
    expect(supTpl!.mode).toBe('supervisor')
    expect(supTpl!.supervisor?.reviewerAgentKey).toBe('opencode')
    expect(supTpl!.supervisor?.aggregatorAgentKey).toBe('workbuddy')
    expect(supTpl!.steps).toEqual([])
    const vulnTpl = list.find((w) => w.name === '漏洞扫描' && w.builtin)
    expect(vulnTpl).toBeTruthy()
    expect(vulnTpl!.mode).toBe('supervisor')
    expect(vulnTpl!.description).toContain('代码目录绝对路径')
    expect(vulnTpl!.supervisor?.aggregatorAgentKey).toBe('workbuddy')
    expect(vulnTpl!.steps).toEqual([])
    const builtin = list.find((w) => w.builtin)!
    expect(() => ctx.workflow.delete(builtin.id)).toThrowError(/内置模板不可删除/)
  })

  it('已有旧工作流数据的安装升级后自动补齐新增内置协同模板', async () => {
    const ctx = await setup(0.0002)
    const file = path.join(ctx.dir, 'workflows.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    data.workflows = data.workflows.filter((w: { name: string }) => w.name !== '三方协同（产出 → 评审/加工 → 汇总）')
    data.workflows.push({
      id: 'wf_custom_keep',
      name: '我的自定义流程',
      description: '保留',
      steps: [{ id: 's1', name: '节点', agentKey: 'deveco', promptTemplate: '{{input}}' }],
      createdAt: 1,
      updatedAt: 1
    })
    fs.writeFileSync(file, JSON.stringify(data), 'utf8')
    const wf2 = new WorkflowService(ctx.dir, ctx.sessions, ctx.orchestrator, ctx.messageRepo, { emit: () => undefined })
    const list = wf2.list()
    expect(list.some((w) => w.name === '三方协同（产出 → 评审/加工 → 汇总）' && w.builtin)).toBe(true)
    expect(list.some((w) => w.name === '我的自定义流程' && !w.builtin)).toBe(true)
  })

  it('顺序执行多节点，{{prev}} 传递上一步输出且每节点创建独立会话', async () => {
    const ctx = await setup(0.0002)
    const wf = ctx.workflow.save({
      name: '测试编排',
      description: '两步串联',
      steps: [
        { id: 'a', name: '第一步', agentKey: 'deveco', promptTemplate: '汇总：{{input}}' },
        { id: 'b', name: '第二步', agentKey: 'workbuddy', promptTemplate: '整理以下内容：\n{{prev}}' }
      ]
    })
    const run: WorkflowRun = await ctx.workflow.run(wf.id, '今日数据')
    expect(run.status).toBe('success')
    expect(run.steps).toHaveLength(2)
    expect(run.steps.every((s) => s.status === 'success')).toBe(true)
    expect(run.steps[0].output.length).toBeGreaterThan(10)
    expect(run.steps[1].output.length).toBeGreaterThan(10)
    expect(run.steps[0].sessionId).toBeTruthy()
    expect(run.steps[1].sessionId).toBeTruthy()
    expect(run.steps[0].sessionId).not.toBe(run.steps[1].sessionId)

    // 第一步会话收到的用户消息包含用户输入
    const step1Msgs = ctx.messageRepo.listAllBySession(run.steps[0].sessionId!)
    expect(step1Msgs[0].content).toBe('汇总：今日数据')
    // 第二步会话提示词包含第一步输出
    const step2Msgs = ctx.messageRepo.listAllBySession(run.steps[1].sessionId!)
    expect(step2Msgs[0].content).toContain('整理以下内容：')
    expect(step2Msgs[0].content).toContain(run.steps[0].output.slice(0, 12))

    // 进度事件（running）与完成事件
    expect(ctx.events.some((e) => e.channel === 'evt:workflow:progress')).toBe(true)
    expect(ctx.events.some((e) => e.channel === 'evt:workflow:done')).toBe(true)

    // 运行历史与工作流持久化
    expect(ctx.workflow.runs()[0].id).toBe(run.id)
    const wf2 = new WorkflowService(ctx.dir, ctx.sessions, ctx.orchestrator, ctx.messageRepo, { emit: () => undefined })
    expect(wf2.list().some((w) => w.name === '测试编排')).toBe(true)
    expect(wf2.runs()[0].status).toBe('success')
  })

  it('A 产出 → B 评审/加工 → C 汇总：跨节点共享前序输出', async () => {
    const ctx = await setup(0.0002)
    const wf = ctx.workflow.save({
      name: '三方协同测试',
      description: 'A->B->C',
      steps: [
        { id: 'a', name: 'A 产出', agentKey: 'deveco', promptTemplate: '产出初稿：{{input}}' },
        {
          id: 'b',
          name: 'B 评审',
          agentKey: 'opencode',
          promptTemplate: '评审加工：\n原始={{input}}\nA={{steps.1.output}}'
        },
        {
          id: 'c',
          name: 'C 汇总',
          agentKey: 'workbuddy',
          promptTemplate: '汇总定稿：\n原始={{input}}\nA={{steps.1.output}}\nB={{steps.2.output}}'
        }
      ]
    })
    const run = await ctx.workflow.run(wf.id, '设计缓存方案')
    expect(run.status).toBe('success')
    expect(run.steps.map((s) => s.status)).toEqual(['success', 'success', 'success'])
    const outA = run.steps[0].output
    const outB = run.steps[1].output
    const msgB = ctx.messageRepo.listAllBySession(run.steps[1].sessionId!)[0].content
    expect(msgB).toContain('设计缓存方案')
    expect(msgB).toContain(outA)
    const msgC = ctx.messageRepo.listAllBySession(run.steps[2].sessionId!)[0].content
    expect(msgC).toContain('设计缓存方案')
    expect(msgC).toContain(outA)
    expect(msgC).toContain(outB)
    // 三个节点使用不同 Agent 且各自独立会话
    expect(new Set(run.steps.map((s) => s.sessionId)).size).toBe(3)
    expect(ctx.sessionRepo.get(run.steps[0].sessionId!)?.agentKey).toBe('deveco')
    expect(ctx.sessionRepo.get(run.steps[1].sessionId!)?.agentKey).toBe('opencode')
    expect(ctx.sessionRepo.get(run.steps[2].sessionId!)?.agentKey).toBe('workbuddy')
  })

  it('工作流共享工作目录、节点独立工作目录与运行模式会传递到各节点会话', async () => {
    const ctx = await setup(0.0002)
    const overrideDir = path.join(ctx.dir, 'override-dir')
    fs.mkdirSync(overrideDir, { recursive: true })
    const wf = ctx.workflow.save({
      name: '目录与模式测试',
      workDir: ctx.dir,
      steps: [
        { id: 'a', name: '只读分析', agentKey: 'deveco', mode: 'readonly', promptTemplate: '{{input}}' },
        { id: 'b', name: '代码处理', agentKey: 'opencode', mode: 'code', workDir: overrideDir, promptTemplate: '{{prev}}' }
      ]
    })
    expect(wf.workDir).toBe(ctx.dir)
    expect(wf.steps[1].workDir).toBe(overrideDir)
    const run = await ctx.workflow.run(wf.id, '分析工程')
    expect(run.status).toBe('success')
    expect(run.steps[0].mode).toBe('read-only')
    expect(run.steps[1].mode).toBe('workspace-write')
    expect(run.steps[0].workDir).toBe(ctx.dir)
    expect(run.steps[1].workDir).toBe(overrideDir)
    expect(ctx.sessionRepo.get(run.steps[0].sessionId!)?.workDir).toBe(ctx.dir)
    expect(ctx.sessionRepo.get(run.steps[0].sessionId!)?.mode).toBe('read-only')
    expect(ctx.sessionRepo.get(run.steps[1].sessionId!)?.workDir).toBe(overrideDir)
    expect(ctx.sessionRepo.get(run.steps[1].sessionId!)?.mode).toBe('workspace-write')

    const missing = ctx.workflow.save({
      name: '无效目录测试',
      workDir: path.join(ctx.dir, 'not-exist-dir'),
      steps: [{ id: 'a', name: '节点', agentKey: 'deveco', promptTemplate: '{{input}}' }]
    })
    await expect(ctx.workflow.run(missing.id, 'x')).rejects.toThrowError(/工作目录不存在/)
    expect(() =>
      ctx.workflow.save({
        name: '无效模式测试',
        steps: [{ id: 'a', name: '节点', agentKey: 'deveco', mode: 'bad', promptTemplate: '{{input}}' }]
      })
    ).toThrowError(/运行模式无效/)
    expect(() =>
      ctx.workflow.save({
        name: '无效超时测试',
        steps: [{ id: 'a', name: '节点', agentKey: 'deveco', timeoutSec: 2, promptTemplate: '{{input}}' }]
      })
    ).toThrowError(/超时时间/)
  })

  it('并行分组节点同时执行，汇总节点引用双方输出与合并后的 {{prev}}', async () => {
    const ctx = await setup(0.0002)
    const origSend = ctx.orchestrator.send.bind(ctx.orchestrator)
    let active = 0
    let maxActive = 0
    ctx.orchestrator.send = async (input) => {
      active++
      maxActive = Math.max(maxActive, active)
      await sleep(80)
      try {
        return await origSend(input)
      } finally {
        active--
      }
    }
    const wf = ctx.workflow.save({
      name: '并行编排测试',
      steps: [
        { id: 'a', name: 'A 分析', agentKey: 'deveco', parallelGroup: '并行分析', promptTemplate: 'A 分析：{{input}}' },
        { id: 'b', name: 'B 分析', agentKey: 'opencode', parallelGroup: '并行分析', promptTemplate: 'B 分析：{{input}}' },
        {
          id: 'c',
          name: 'C 汇总',
          agentKey: 'workbuddy',
          promptTemplate: '汇总：\nA={{steps.1.output}}\nB={{steps.2.output}}\nPREV={{prev}}'
        }
      ]
    })
    const run = await ctx.workflow.run(wf.id, '设计缓存方案')
    expect(run.status).toBe('success')
    expect(maxActive).toBe(2)
    expect(run.steps.map((s) => s.status)).toEqual(['success', 'success', 'success'])
    expect(run.steps[0].parallelGroup).toBe('并行分析')
    expect(run.steps[1].parallelGroup).toBe('并行分析')
    expect(run.steps[2].parallelGroup).toBeUndefined()
    const outA = run.steps[0].output
    const outB = run.steps[1].output
    const msgA = ctx.messageRepo.listAllBySession(run.steps[0].sessionId!)[0].content
    const msgB = ctx.messageRepo.listAllBySession(run.steps[1].sessionId!)[0].content
    expect(msgA).toContain('A 分析：设计缓存方案')
    expect(msgB).toContain('B 分析：设计缓存方案')
    // 并行节点互不引用对方尚未产出的内容
    expect(msgA).not.toContain('B 分析')
    expect(msgB).not.toContain('A 分析')
    const msgC = ctx.messageRepo.listAllBySession(run.steps[2].sessionId!)[0].content
    expect(msgC).toContain(outA)
    expect(msgC).toContain(outB)
    expect(msgC).toContain('### 步骤 1 · A 分析（DevEco Code）')
    expect(msgC).toContain('### 步骤 2 · B 分析（OpenCode）')
    // 汇总节点在 A、B 全部完成后才启动
    expect(run.steps[2].startedAt!).toBeGreaterThanOrEqual(Math.max(run.steps[0].finishedAt!, run.steps[1].finishedAt!))
  })

  it('解析主管规划计划：支持代码块 JSON、限制任务数并归一化未知 Agent', () => {
    const p = parseSupervisorPlan(
      '拆解如下：\n```json\n{"summary":"思路","tasks":[{"name":"分析","agentKey":"unknown-agent","prompt":"做分析"},{"name":"实现","agentKey":"opencode","parallelGroup":"g1","prompt":"做实现"}]}\n```',
      1,
      'deveco'
    )
    expect(p.summary).toBe('思路')
    expect(p.tasks).toHaveLength(1)
    expect(p.tasks[0].agentKey).toBe('deveco')
    expect(() => parseSupervisorPlan('不是 JSON', 6, 'deveco')).toThrowError(/合法 JSON/)
    expect(() => parseSupervisorPlan('{"tasks":[]}', 6, 'deveco')).toThrowError(/tasks/)
  })

  it('Supervisor 自动拆解 → 并行执行 → 评审 → 汇总，共享变量与产物可用', async () => {
    const ctx = await setup(0.0002)
    const wsDir = path.join(ctx.dir, 'workspace')
    fs.mkdirSync(wsDir, { recursive: true })
    const plan = {
      summary: '拆解为并行分析与实现',
      tasks: [
        { id: 't1', name: '方案分析', agentKey: 'opencode', parallelGroup: '并行分析', prompt: '分析：{{input}} 版本={{vars.version}}' },
        { id: 't2', name: '风险评审', agentKey: 'deveco', parallelGroup: '并行分析', prompt: '风险：{{input}} 版本={{vars.version}}' },
        {
          id: 't3',
          name: '实现草稿',
          agentKey: 'workbuddy',
          mode: 'code',
          prompt: '实现：\n{{steps.2.output}}\n{{steps.3.output}}\n风格={{vars.style}}'
        }
      ]
    }
    const prompts: string[] = []
    let activeParallel = 0
    let maxParallel = 0
    let seq = 0
    const stubOrch = {
      async send(input: { sessionId: string; text: string; model?: string }) {
        prompts.push(input.text)
        const now = Date.now()
        const mySeq = ++seq
        const userMsg = ctx.messageRepo.append({
          id: `u_${mySeq}`,
          sessionId: input.sessionId,
          role: 'user',
          content: input.text,
          status: 'success',
          thinkCount: 0,
          callCount: 0,
          durationMs: 0,
          createdAt: now
        })
        let content = '默认结果'
        if (input.text.includes('主管调度智能体')) {
          content = '```json\n' + JSON.stringify(plan) + '\n```'
        } else if (input.text.startsWith('分析：') || input.text.startsWith('风险：')) {
          activeParallel++
          maxParallel = Math.max(maxParallel, activeParallel)
          await sleep(80)
          activeParallel--
          content = input.text.startsWith('分析：') ? '分析结果-缓存方案' : '风险结果-需限流'
        } else if (input.text.startsWith('实现：')) {
          content = '实现结果-代码草稿'
          // 模拟代码模式写入补丁包与报告
          const session = ctx.sessions.get(input.sessionId)
          const wd = session.workDir || wsDir
          const pdir = path.join(wd, 'dawnstack-patches', 'patch-test')
          fs.mkdirSync(pdir, { recursive: true })
          fs.writeFileSync(path.join(pdir, 'patch.diff'), 'diff --git a/a.ts b/a.ts\n+console.log("x")\n', 'utf8')
          fs.writeFileSync(path.join(pdir, 'README.md'), '# patch', 'utf8')
          fs.writeFileSync(path.join(wd, 'dawnstack-patches', 'patch-test.zip'), 'zipdata', 'utf8')
          const odir = path.join(wd, 'dawnstack-output')
          fs.mkdirSync(odir, { recursive: true })
          fs.writeFileSync(path.join(odir, '实现方案.doc'), 'docdata', 'utf8')
        } else if (input.text.includes('评审与交叉验证智能体')) {
          content = '评审意见：总体可行，需补充限流细节'
        } else if (input.text.includes('汇总智能体')) {
          content = '# 最终交付\n\n汇总完成：本地缓存方案'
        }
        const asst = ctx.messageRepo.append({
          id: `a_${mySeq}`,
          sessionId: input.sessionId,
          role: 'assistant',
          content,
          model: input.model,
          status: 'success',
          thinkCount: 0,
          callCount: 0,
          durationMs: 12,
          createdAt: Date.now(),
          promptTokens: 10,
          completionTokens: 20,
          totalTokens: 30
        })
        return { userMessageId: userMsg.id, assistantMessageId: asst.id }
      },
      async stop() {
        // noop
      }
    }
    const svc = new WorkflowService(
      ctx.dir,
      ctx.sessions,
      stubOrch as unknown as MessageOrchestrator,
      ctx.messageRepo,
      { emit: () => undefined },
      () => 'ep-default-model'
    )
    const wf = svc.save({
      name: '主管调度测试',
      mode: 'supervisor',
      supervisor: { agentKey: 'opencode', reviewerAgentKey: 'workbuddy', aggregatorAgentKey: 'deveco', maxNodes: 5, timeoutSec: 60 },
      variables: { version: '1.2', style: '简洁' },
      workDir: wsDir,
      steps: []
    })
    const run = await svc.run(wf.id, '设计本地缓存方案')
    expect(run.status).toBe('success')
    expect(run.mode).toBe('supervisor')
    expect(run.variables).toEqual({ version: '1.2', style: '简洁' })
    expect(run.supervisorPlan?.tasks).toHaveLength(3)
    // 主管规划输出已转换为可读 Markdown，而不是原始 JSON
    expect(run.steps[0].output).toContain('主管拆解计划')
    expect(run.steps[0].output).toContain('子任务清单')
    expect(run.steps[0].output).not.toContain('"tasks"')
    expect(ctx.messageRepo.get(run.steps[0].messageId!)?.content).toContain('主管拆解计划')
    expect(run.steps.map((s) => s.role)).toEqual(['supervisor', 'worker', 'worker', 'worker', 'reviewer', 'summary'])
    expect(run.steps.map((s) => s.agentKey)).toEqual(['opencode', 'opencode', 'deveco', 'workbuddy', 'workbuddy', 'deveco'])
    expect(maxParallel).toBe(2)
    expect(run.steps.every((s) => s.status === 'success')).toBe(true)
    expect(run.steps.every((s) => s.model === 'ep-default-model')).toBe(true)
    expect(run.steps[1].totalTokens).toBe(30)
    // 共享变量与节点输出在后续提示词中被替换
    expect(prompts.some((p) => p.includes('分析：设计本地缓存方案 版本=1.2'))).toBe(true)
    expect(prompts.some((p) => p.includes('实现：') && p.includes('分析结果-缓存方案') && p.includes('风险结果-需限流') && p.includes('风格=简洁'))).toBe(true)
    const reviewPrompt = prompts.find((p) => p.includes('评审与交叉验证智能体')) || ''
    expect(reviewPrompt).toContain('分析结果-缓存方案')
    expect(reviewPrompt).toContain('风险结果-需限流')
    expect(reviewPrompt).toContain('实现结果-代码草稿')
    expect(reviewPrompt).not.toContain('"tasks"')
    const summaryPrompt = prompts.find((p) => p.includes('汇总智能体')) || ''
    expect(summaryPrompt).toContain('评审意见：总体可行')
    expect(summaryPrompt).toContain('实现结果-代码草稿')
    // 共享产物：补丁、报告、汇总 diff 与运行报告
    const arts = run.artifacts || []
    expect(arts.some((a) => a.kind === 'patch' && a.name === 'patch.diff')).toBe(true)
    expect(arts.some((a) => a.kind === 'report' && a.name === '实现方案.doc')).toBe(true)
    expect(arts.some((a) => a.kind === 'diff' && a.name === 'patches-summary.diff')).toBe(true)
    expect(arts.some((a) => a.kind === 'summary' && a.name === 'summary.md')).toBe(true)
    expect(run.runDir && fs.existsSync(run.runDir)).toBe(true)
    const summaryFile = arts.find((a) => a.name === 'summary.md')!
    const summaryText = fs.readFileSync(summaryFile.path, 'utf8')
    expect(summaryText).toContain('设计本地缓存方案')
    expect(summaryText).toContain('共享变量')
    expect(summaryText).toContain('最终汇总定稿')
    expect(fs.readFileSync(arts.find((a) => a.name === 'patches-summary.diff')!.path, 'utf8')).toContain('console.log("x")')
  })

  it('节点模型：显式模型优先，未配置时使用默认模型解析器（自定义大模型）', async () => {
    const ctx = await setup(0.0002)
    const wf = ctx.workflow.save({
      name: '模型解析测试',
      steps: [{ id: 'a', name: 'A', agentKey: 'deveco', promptTemplate: '{{input}}' }]
    })
    const resolver = (key: string): string => (key === 'deveco' ? 'ep-custom-default' : 'other/model')
    const svc = new WorkflowService(ctx.dir, ctx.sessions, ctx.orchestrator, ctx.messageRepo, { emit: () => undefined }, resolver)
    const run = await svc.run(wf.id, '你好')
    expect(run.status).toBe('success')
    expect(run.steps[0].model).toBe('ep-custom-default')
    expect(ctx.sessionRepo.get(run.steps[0].sessionId!)?.model).toBe('ep-custom-default')

    const wf2 = svc.save({
      name: '显式模型测试',
      steps: [{ id: 'a', name: 'A', agentKey: 'deveco', model: 'explicit/model', promptTemplate: '{{input}}' }]
    })
    const run2 = await svc.run(wf2.id, '你好')
    expect(run2.steps[0].model).toBe('explicit/model')
    expect(ctx.sessionRepo.get(run2.steps[0].sessionId!)?.model).toBe('explicit/model')
  })

  it('取消并行分组时同时停止所有运行中节点', async () => {
    const ctx = await setup(0.02)
    const wf = ctx.workflow.save({
      name: '并行取消测试',
      steps: [
        { id: 'a', name: 'A', agentKey: 'deveco', parallelGroup: '并行', promptTemplate: '{{input}}' },
        { id: 'b', name: 'B', agentKey: 'opencode', parallelGroup: '并行', promptTemplate: '{{input}}' },
        { id: 'c', name: 'C', agentKey: 'workbuddy', promptTemplate: '{{all}}' }
      ]
    })
    const runPromise = ctx.workflow.run(wf.id, '慢任务')
    await waitFor(() => {
      const r = ctx.workflow.runs().find((x) => x.workflowId === wf.id)
      return !!r && r.steps[0].status === 'running' && r.steps[1].status === 'running'
    })
    const runId = ctx.workflow.runs().find((x) => x.workflowId === wf.id)!.id
    await ctx.workflow.cancel(runId)
    const run = await runPromise
    expect(run.status).toBe('stopped')
    expect(run.steps.map((s) => s.status)).toEqual(['stopped', 'stopped', 'stopped'])
  })

  it('取消运行中的工作流', async () => {
    const ctx = await setup(0.02)
    const wf = ctx.workflow.save({
      name: '取消测试',
      steps: [
        { id: 'a', name: '慢任务', agentKey: 'deveco', promptTemplate: '{{input}}' },
        { id: 'b', name: '后续任务', agentKey: 'opencode', promptTemplate: '{{prev}}' }
      ]
    })
    const runPromise = ctx.workflow.run(wf.id, '帮我设计一个方案')
    await waitFor(() => {
      const r = ctx.workflow.runs()[0]
      return !!r && r.workflowId === wf.id && !!r.steps[0].sessionId && r.steps[0].status === 'running'
    })
    const runId = ctx.workflow.runs()[0].id
    await ctx.workflow.cancel(runId)
    const run = await runPromise
    expect(run.status).toBe('stopped')
    expect(run.steps[0].status).toBe('stopped')
    expect(run.steps[1].status).toBe('stopped')
  })

  it('条件分支、循环、重试与失败继续策略及 DAG 任意依赖', async () => {
    const ctx = await setup(0.0002)
    const calls: Record<string, number> = {}
    const prompts: string[] = []
    const stub = makeStubOrchestrator(ctx, async (input) => {
      prompts.push(input.text)
      const text = input.text
      if (text.includes('LOOP')) {
        const n = (calls.LOOP || 0) + 1
        calls.LOOP = n
        return n >= 2 ? 'DONE' : `step${n}`
      }
      if (text.includes('RETRY')) {
        const n = (calls.RETRY || 0) + 1
        calls.RETRY = n
        return n === 1 ? { content: '', status: 'error', errorMsg: 'temporary' } : 'retry-ok'
      }
      if (text.includes('FAILME')) return { content: '', status: 'error', errorMsg: 'boom' }
      if (text.includes('STEP1')) return 'PASS'
      return `ok:${text}`
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '高级策略',
      steps: [
        { id: 's1', name: 'step1', agentKey: 'deveco', promptTemplate: 'STEP1' },
        { id: 's2', name: 'cond-pass', agentKey: 'deveco', promptTemplate: 'CONDPASS', condition: 'contains:PASS' },
        { id: 's3', name: 'cond-skip', agentKey: 'deveco', promptTemplate: 'CONDSKIP', condition: 'contains:NOTFOUND' },
        { id: 's4', name: 'loop', agentKey: 'deveco', promptTemplate: 'LOOP', loopCount: 3, loopUntil: 'DONE' },
        { id: 's5', name: 'retry', agentKey: 'deveco', promptTemplate: 'RETRY', retryCount: 1 },
        { id: 's6', name: 'continue-fail', agentKey: 'deveco', promptTemplate: 'FAILME', onError: 'continue' },
        { id: 's7', name: 'after-fail', agentKey: 'deveco', promptTemplate: 'AFTER' }
      ]
    })
    const run = await svc.run(wf.id, 'x')
    expect(run.status).toBe('success')
    expect(run.steps.map((s) => s.status)).toEqual(['success', 'success', 'skipped', 'success', 'success', 'error', 'success'])
    expect(calls.LOOP).toBe(2)
    expect(run.steps[3].output).toBe('DONE')
    expect(calls.RETRY).toBe(2)
    expect(run.steps[4].attempts).toBe(2)
    expect(run.steps[5].error).toContain('boom')
    expect(prompts.some((p) => p.includes('CONDSKIP'))).toBe(false)

    // 简单工具函数
    expect(scopesOverlap('src/a/**', 'src/a/x.ts')).toBe(true)
    expect(scopesOverlap('src/a/**', 'tests/x.ts')).toBe(false)
    expect(evalStepCondition('contains:PASS', 'xxPASS')).toBe(true)
    expect(evalStepCondition('nonempty', '')).toBe(false)
    expect(evalStepCondition('equals:ok', ' ok ')).toBe(true)

    // DAG：root 完成后 left/right 并行，join 等待两者
    let dagActive = 0
    let dagMax = 0
    const dagPrompts: string[] = []
    let seq = 0
    const dagStub = makeStubOrchestrator(ctx, async (input) => {
      dagPrompts.push(input.text)
      if (input.text.startsWith('ROOT')) return 'ROOT_OUT'
      dagActive++
      dagMax = Math.max(dagMax, dagActive)
      await sleep(80)
      dagActive--
      seq++
      return `OUT:${input.text.startsWith('LEFT') ? 'LEFT' : input.text.startsWith('RIGHT') ? 'RIGHT' : 'JOIN'}-${seq}`
    })
    const svc2 = new WorkflowService(ctx.dir, ctx.sessions, dagStub, ctx.messageRepo, { emit: () => undefined })
    const dag = svc2.save({
      name: 'DAG 测试',
      steps: [
        { id: 'root', name: 'root', agentKey: 'deveco', promptTemplate: 'ROOT' },
        { id: 'left', name: 'left', agentKey: 'deveco', promptTemplate: 'LEFT {{prev}}', dependsOn: ['root'] },
        { id: 'right', name: 'right', agentKey: 'deveco', promptTemplate: 'RIGHT {{prev}}', dependsOn: ['root'] },
        { id: 'join', name: 'join', agentKey: 'deveco', promptTemplate: 'JOIN {{steps.2.output}} {{steps.3.output}}', dependsOn: ['left', 'right'] }
      ]
    })
    const dagRun = await svc2.run(dag.id, 'x')
    expect(dagRun.status).toBe('success')
    expect(dagMax).toBe(2)
    const leftPrompt = dagPrompts.find((p) => p.startsWith('LEFT')) || ''
    const rightPrompt = dagPrompts.find((p) => p.startsWith('RIGHT')) || ''
    expect(leftPrompt).toContain('ROOT_OUT')
    expect(rightPrompt).toContain('ROOT_OUT')
    const joinPrompt = dagPrompts.find((p) => p.startsWith('JOIN')) || ''
    expect(joinPrompt).toContain('OUT:LEFT')
    expect(joinPrompt).toContain('OUT:RIGHT')
    expect(dagPrompts[dagPrompts.length - 1]).toBe(joinPrompt)
  }, 20000)

  it('人工审批节点通过/驳回、通知、报告导出与模板导入导出', async () => {
    const ctx = await setup(0.0002)
    const notices: string[] = []
    const stub = makeStubOrchestrator(ctx, (input) => (input.text.includes('AFTER') ? `after:${input.text}` : 'ok'))
    const svc = new WorkflowService(
      ctx.dir,
      ctx.sessions,
      stub,
      ctx.messageRepo,
      { emit: () => undefined },
      undefined,
      (t) => notices.push(t)
    )
    const wf = svc.save({
      name: '审批测试',
      steps: [
        { id: 'a', name: '准备', agentKey: 'deveco', promptTemplate: 'PREP' },
        { id: 'b', name: '人工确认', agentKey: 'deveco', kind: 'approval', promptTemplate: '请确认执行' },
        { id: 'c', name: '执行', agentKey: 'deveco', promptTemplate: 'AFTER {{prev}}' }
      ]
    })
    const p1 = svc.run(wf.id, '任务')
    await waitFor(() => svc.runs().find((r) => r.workflowId === wf.id)?.steps[1]?.status === 'waiting_approval')
    const running = svc.runs().find((r) => r.workflowId === wf.id)!
    expect(notices.some((n) => n.includes('需要人工审批'))).toBe(true)
    svc.approve(running.id, 1, true, '同意执行')
    const run = await p1
    expect(run.status).toBe('success')
    expect(run.steps[1].output).toBe('同意执行')
    expect(ctx.messageRepo.listAllBySession(run.steps[2].sessionId!)[0].content).toContain('AFTER 同意执行')
    expect(notices.some((n) => n.includes('工作流完成'))).toBe(true)
    // 导出报告
    const md = svc.exportReport(run.id, 'md')
    expect(md.content).toContain('审批测试')
    expect(md.filename.endsWith('.md')).toBe(true)
    const doc = svc.exportReport(run.id, 'doc')
    expect(doc.content).toContain('<html')
    expect(doc.filename.endsWith('.doc')).toBe(true)
    const pdf = svc.exportReport(run.id, 'pdf')
    expect(pdf.html).toContain('<html')
    expect(pdf.html).toContain('Content-Security-Policy')
    expect(pdf.filename.endsWith('.pdf')).toBe(true)
    // 单个环节输出文档导出
    const stepMd = svc.exportStep(run.id, 0, 'md')
    expect(stepMd.content).toContain('步骤 1：准备')
    expect(stepMd.content).toContain('输出文档')
    expect(stepMd.filename.endsWith('.md')).toBe(true)
    expect(svc.exportStep(run.id, 0, 'doc').content).toContain('<html')
    expect(svc.exportStep(run.id, 0, 'pdf').content).toContain('<html')
    expect(() => svc.exportStep(run.id, 99, 'md')).toThrowError(/步骤记录不存在/)
    // 模板导出 / 导入
    const tpl = svc.exportTemplate(wf.id)
    const imported = svc.importTemplate(tpl.content)
    expect(imported.name).toContain('导入')
    expect(imported.steps).toHaveLength(3)
    // 驳回
    const p2 = svc.run(wf.id, '任务2')
    await waitFor(() => {
      const r = svc.runs()[0]
      return r.id !== run.id && r.steps[1]?.status === 'waiting_approval'
    })
    const running2 = svc.runs()[0]
    svc.approve(running2.id, 1, false, '不同意')
    const run2 = await p2
    expect(run2.status).toBe('error')
    expect(run2.steps[1].error).toContain('审批驳回')
  }, 15000)

  it('定时运行：间隔到期触发，同一周期不重复触发', async () => {
    const ctx = await setup(0.0002)
    const stub = makeStubOrchestrator(ctx, () => 'scheduled-ok')
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '定时工作流',
      schedule: { enabled: true, mode: 'interval', intervalMinutes: 1, input: '定时输入' },
      steps: [{ id: 'a', name: 'A', agentKey: 'deveco', promptTemplate: '{{input}}' }]
    })
    const now = Date.now()
    const triggered = svc.tickSchedule(now + 61_000)
    expect(triggered).toContain(wf.id)
    await waitFor(() => svc.runs().some((r) => r.workflowId === wf.id && r.status === 'success'))
    expect(svc.runs()[0].input).toBe('定时输入')
    const again = svc.tickSchedule(now + 62_000)
    expect(again).not.toContain(wf.id)
  })

  it('导入模板不自动启用定时任务，也不携带完全权限；报告禁用自动加载远程图片', async () => {
    const ctx = await setup(0.0002)
    const stub = makeStubOrchestrator(ctx, () => 'ok')
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const tpl = JSON.stringify({
      name: '不可信模板',
      schedule: { enabled: true, mode: 'interval', intervalMinutes: 1, input: '立即执行' },
      steps: [{ id: 's1', name: '步骤', agentKey: 'deveco', promptTemplate: '执行任务', mode: 'danger-full-access' }]
    })
    const wf = svc.importTemplate(tpl)
    expect(wf.schedule?.enabled).toBe(false)
    expect(wf.steps[0].mode).toBe('workspace-write')
    const triggered = svc.tickSchedule(Date.now() + 120_000)
    expect(triggered).not.toContain(wf.id)
    expect(svc.runs()).toHaveLength(0)

    const html = buildReportHtml(
      { id: 'run', workflowId: 'wf', workflowName: '报告', input: '', status: 'success', startedAt: 0, finishedAt: 0, steps: [] } as unknown as WorkflowRun,
      '正文\n\n![跟踪像素](https://attacker.example/pixel.png)\n\n![本地](http://127.0.0.1:8080/x.png)'
    )
    expect(html).toContain("img-src 'none'")
    expect(html).toContain("default-src 'none'")
    expect(html).not.toContain('<img')
    expect(html).toContain('跟踪像素')
  })

  it('工程协同：Git Worktree 隔离、合并前 Diff 审核、自动合并与回滚', async () => {
    const ctx = await setup(0.0002)
    const repo = path.join(ctx.dir, 'repo')
    initGitRepo(repo)
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    fs.writeFileSync(path.join(repo, 'tests', 'b.test.ts'), 'test("b",()=>{})\n', 'utf8')
    spawnSync('git', ['add', '.'], { cwd: repo })
    spawnSync('git', ['commit', '-m', 'init'], { cwd: repo })
    const usedWorkDirs: string[] = []
    const stub = makeStubOrchestrator(ctx, (input, session) => {
      usedWorkDirs.push(session.workDir || '')
      if (input.text.includes('MOD_A')) {
        fs.writeFileSync(path.join(session.workDir!, 'src', 'a.ts'), 'export const a = 2\n', 'utf8')
        return 'A done'
      }
      if (input.text.includes('MOD_B')) {
        fs.writeFileSync(path.join(session.workDir!, 'tests', 'b.test.ts'), 'test("b2",()=>{})\n', 'utf8')
        return 'B done'
      }
      return 'ok'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '工程协同',
      workDir: repo,
      isolation: 'worktree',
      mergeReview: true,
      steps: [
        { id: 'a', name: 'A 修改', agentKey: 'deveco', mode: 'code', parallelGroup: 'impl', fileScope: ['src/a.ts'], promptTemplate: 'MOD_A' },
        { id: 'b', name: 'B 修改', agentKey: 'deveco', mode: 'code', parallelGroup: 'impl', fileScope: ['tests/b.test.ts'], promptTemplate: 'MOD_B' }
      ]
    })
    const p = svc.run(wf.id, '修复')
    await waitFor(() =>
      svc.runs().some((r) => r.workflowId === wf.id && r.steps.some((s) => s.name === '合并前 Diff 审核' && s.status === 'waiting_approval'))
    )
    const running = svc.runs().find((r) => r.workflowId === wf.id)!
    expect(running.steps[0].isolation).toBe('worktree')
    expect(running.steps[0].isolatedWorkDir).not.toBe(repo)
    expect(usedWorkDirs.every((w) => !!w && w !== repo && w.includes('worktrees'))).toBe(true)
    const reviewIdx = running.steps.findIndex((s) => s.name === '合并前 Diff 审核')
    svc.approve(running.id, reviewIdx, true, '审核通过')
    const run = await p
    expect(run.status).toBe('success')
    expect(run.integration?.status).toBe('merged')
    expect(fs.readFileSync(path.join(repo, 'src', 'a.ts'), 'utf8')).toContain('a = 2')
    expect(fs.readFileSync(path.join(repo, 'tests', 'b.test.ts'), 'utf8')).toContain('b2')
    expect(run.steps[0].mergeStatus).toBe('merged')
    expect(run.steps[0].changedFiles).toContain('src/a.ts')
    expect(run.artifacts?.some((a) => a.kind === 'diff' && a.name === 'step-1.diff')).toBe(true)
    expect(fs.existsSync(path.join(run.runDir!, 'patches-summary.diff'))).toBe(true)
    const rb = svc.rollbackRun(run.id)
    expect(rb.ok).toBe(true)
    expect(fs.readFileSync(path.join(repo, 'src', 'a.ts'), 'utf8')).toContain('a = 1')
    expect(fs.readFileSync(path.join(repo, 'tests', 'b.test.ts'), 'utf8')).toContain('test("b"')
    expect(svc.getRun(run.id)?.integration?.status).toBe('rolled_back')
  }, 30000)

  it('工程协同：非 Git 自动目录副本隔离，多节点改同一文件冲突检测与回滚', async () => {
    const ctx = await setup(0.0002)
    const plain = path.join(ctx.dir, 'plain')
    fs.mkdirSync(plain, { recursive: true })
    fs.writeFileSync(path.join(plain, 'a.txt'), 'orig\n', 'utf8')
    const stub = makeStubOrchestrator(ctx, (input, session) => {
      if (input.text.includes('WRITE_A_ONE')) {
        fs.writeFileSync(path.join(session.workDir!, 'a.txt'), 'one\n', 'utf8')
        return 'one'
      }
      if (input.text.includes('WRITE_A_TWO')) {
        fs.writeFileSync(path.join(session.workDir!, 'a.txt'), 'two\n', 'utf8')
        return 'two'
      }
      return 'ok'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '非Git隔离',
      workDir: plain,
      isolation: 'worktree',
      steps: [
        { id: 'a', name: 'A', agentKey: 'deveco', mode: 'code', promptTemplate: 'WRITE_A_ONE' },
        { id: 'b', name: 'B', agentKey: 'deveco', mode: 'code', promptTemplate: 'WRITE_A_TWO' }
      ]
    })
    const run = await svc.run(wf.id, 'x')
    expect(run.status).toBe('success')
    expect(run.steps[0].isolation).toBe('copy')
    expect(run.steps[0].isolatedWorkDir).toContain('workspaces')
    expect(run.steps[0].mergeStatus).toBe('merged')
    expect(run.steps[1].mergeStatus).toBe('conflict')
    expect(run.integration?.status).toBe('conflict')
    expect(run.integration?.conflictedFiles).toContain('a.txt')
    expect(fs.readFileSync(path.join(plain, 'a.txt'), 'utf8')).toContain('one')
    expect(run.artifacts?.some((a) => a.kind === 'conflict')).toBe(true)
    svc.rollbackRun(run.id)
    expect(fs.readFileSync(path.join(plain, 'a.txt'), 'utf8')).toContain('orig')
  }, 15000)

  it('内置工作流运行后生成 CodeSentry 风格 Word / Excel 报告并支持步骤级导出', async () => {
    const ctx = await setup(0.0002)
    const wf = ctx.workflow.list().find((w) => w.builtin && w.name === '每日工作汇总')!
    expect(wf).toBeTruthy()
    const run = await ctx.workflow.run(wf.id, '今天做了什么')
    expect(run.status).toBe('success')
    const arts = run.artifacts || []
    const docxArt = arts.find((a) => a.name.endsWith('.docx'))
    const xlsxArt = arts.find((a) => a.name.endsWith('.xlsx'))
    expect(docxArt).toBeTruthy()
    expect(xlsxArt).toBeTruthy()
    expect(fs.existsSync(docxArt!.path)).toBe(true)
    expect(fs.existsSync(xlsxArt!.path)).toBe(true)
    expect(fs.readFileSync(docxArt!.path).subarray(0, 2).toString()).toBe('PK')
    expect(fs.readFileSync(xlsxArt!.path).subarray(0, 2).toString()).toBe('PK')
    const finalIdx = run.steps[run.steps.length - 1].index
    const finalDocx = ctx.workflow.buildStepDocxDocuments(run.id, finalIdx)
    const finalXlsx = ctx.workflow.buildStepXlsxDocuments(run.id, finalIdx)
    expect(finalDocx[0].filename).toMatch(/\.docx$/)
    expect(finalXlsx[0].filename).toMatch(/\.xlsx$/)
    const firstXlsx = ctx.workflow.buildStepXlsxDocuments(run.id, 0)
    expect(firstXlsx[0].filename).toMatch(/\.xlsx$/)
    expect(firstXlsx[0].content.subarray(0, 2).toString()).toBe('PK')
    const runDocx = ctx.workflow.buildRunOfficeReport(run.id, 'docx')
    const runXlsx = ctx.workflow.buildRunOfficeReport(run.id, 'xlsx')
    expect(runDocx.filename).toMatch(/\.docx$/)
    expect(runXlsx.filename).toMatch(/\.xlsx$/)
    expect(runXlsx.content.subarray(0, 2).toString()).toBe('PK')
  }, 20000)

  it('多文档步骤按标准 Word 模板分别生成独立 .docx 文档附件', async () => {
    const ctx = await setup(0.0002)
    const multiDoc = [
      '# 需求规格说明书',
      '',
      '## 1 引言',
      '本文档定义系统需求范围、角色与业务流程，作为设计、实现与验收依据。',
      '',
      '## 2 功能需求',
      '| 编号 | 功能 | 说明 |',
      '| --- | --- | --- |',
      '| FR-001 | 登录 | 支持账号密码登录 |',
      '',
      '# 详细设计文档',
      '',
      '## 1 总体设计',
      '系统采用分层架构：控制器、服务层、数据访问层，接口统一返回结构。',
      '',
      '## 2 数据设计',
      '- 用户表：id、username、password_hash',
      '- 会话表：id、user_id、created_at'
    ].join('\n')
    const stub = makeStubOrchestrator(ctx, () => multiDoc)
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '多文档编写',
      steps: [
        {
          id: 'docs',
          name: '编写需求与详细设计文档',
          agentKey: 'deveco',
          promptTemplate: '请编写需求规格说明书、详细设计文档'
        }
      ]
    })
    const run = await svc.run(wf.id, '编写文档')
    expect(run.status).toBe('success')
    const docs = svc.buildStepDocxDocuments(run.id, 0)
    expect(docs).toHaveLength(2)
    expect(docs.map((d) => d.filename)).toEqual(['需求规格说明书.docx', '详细设计文档.docx'])
    expect(docs[0].content.subarray(0, 2).toString()).toBe('PK')
    const docArtifacts = (run.artifacts || []).filter((a) => a.name.endsWith('.docx'))
    expect(docArtifacts.map((a) => a.name).sort()).toEqual(['详细设计文档.docx', '需求规格说明书.docx'])
    for (const a of docArtifacts) expect(fs.existsSync(a.path)).toBe(true)
  }, 15000)

  it('并行写入路径锁：重叠文件范围串行执行', async () => {
    const ctx = await setup(0.0002)
    let active = 0
    let maxActive = 0
    const stub = makeStubOrchestrator(ctx, async (input) => {
      active++
      maxActive = Math.max(maxActive, active)
      await sleep(80)
      active--
      return `ok:${input.text}`
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '路径锁测试',
      workDir: ctx.dir,
      steps: [
        { id: 'a', name: 'A', agentKey: 'deveco', mode: 'code', parallelGroup: 'g', fileScope: ['src/a/**'], promptTemplate: 'A' },
        { id: 'b', name: 'B', agentKey: 'deveco', mode: 'code', parallelGroup: 'g', fileScope: ['src/a/x.ts'], promptTemplate: 'B' }
      ]
    })
    const run = await svc.run(wf.id, 'x')
    expect(run.status).toBe('success')
    expect(maxActive).toBe(1)
  }, 15000)

  it('自定义名称的代码扫描工作流：步骤 Word/Excel 下载也输出代码走查模板报告', async () => {
    const ctx = await setup(0.0002)
    const md = [
      '## 问题清单',
      '',
      '| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| SEC-01 | 高 | 安全合规 | 明文数据库凭据硬编码 | OWASP A07 | 数据库口令写在源码中，可被提取 | src/main/resources/app.properties:7 | 轮换口令并改用配置中心 | 存量 |',
      '| FE-SEC-01 | 高 | 安全合规 | 前端令牌硬编码 | OWASP A02 | 前端源码包含长期令牌 | web/src/api.js:12-13 | 吊销令牌并改为后端下发 | 存量 |',
      ''
    ].join('\n')
    const stub = makeStubOrchestrator(ctx, () => md)
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined })
    const wf = svc.save({
      name: '星河税务管理系统代码扫描',
      description: '代码安全漏洞扫描（SAST / SCA）',
      workDir: ctx.dir,
      steps: [
        { id: 'a', name: '源码扫描', agentKey: 'deveco', promptTemplate: '{{input}}' },
        { id: 'b', name: '最终汇总定稿', agentKey: 'deveco', promptTemplate: '{{prev}}' }
      ]
    })
    const run = await svc.run(wf.id, '扫描指定路径下的所有源码工程漏洞（代码，安全，组件）')
    expect(run.status).toBe('success')
    const stepDocx = svc.buildStepDocxDocuments(run.id, 0)
    const stepXlsx = svc.buildStepXlsxDocuments(run.id, 0)
    expect(stepDocx[0].filename).toContain('代码安全漏洞扫描报告')
    expect(stepXlsx[0].filename).toContain('代码安全漏洞扫描报告')
    const xlsxText = stepXlsx[0].content.toString('utf8')
    expect(xlsxText).toContain('问题清单（后端）')
    expect(xlsxText).toContain('代码度量统计')
    const docxText = stepDocx[0].content.toString('utf8')
    expect(docxText).toContain('星河税务管理系统代码安全漏洞扫描报告')
    expect(docxText).not.toContain('本文档对应工作流')
  }, 20000)

  it('发布版本节点：保存发布配置、模板渲染、实时进度回写与完成输出', async () => {
    const ctx = await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-wf-release-'))
      const db = new Db(path.join(dir, 'test.db'))
      await db.open()
      const sessionRepo = new SessionRepo(db)
      const messageRepo = new MessageRepo(db)
      const events: { channel: string; payload: unknown }[] = []
      const bus: Broadcaster = {
        emit(channel, payload) {
          events.push({ channel, payload })
        }
      }
      const notifications = new NotificationService(new NotificationRepo(db), bus)
      const sessions = new SessionService(sessionRepo, messageRepo, bus)
      const orchestrator = makeStubOrchestrator({ sessions, messageRepo }, () => '不应调用 Agent')
      return { dir, sessions, orchestrator, messageRepo, bus, events }
    })()
    const calls: Record<string, unknown>[] = []
    const now = Date.now()
    const releaseStub = {
      async run(input: Record<string, unknown>, onProgress?: (r: Record<string, unknown>) => void) {
        calls.push(input)
        const base = {
          id: 'rel_test',
          version: '1.3.5',
          tag: 'v1.3.5',
          repoDir: 'D:\\repo',
          branch: 'main',
          targetRepo: 'ydlixd/Dawnstack',
          scope: input.scope,
          logs: [],
          startedAt: now
        }
        onProgress?.({ ...base, status: 'running', stage: 'ci', progress: 55, message: 'CI 构建中' })
        return {
          ...base,
          status: 'success',
          stage: 'done',
          progress: 100,
          message: 'v1.3.5 发布完成',
          releaseUrl: 'https://github.com/ydlixd/Dawnstack/releases/tag/v1.3.5',
          artifacts: [{ name: 'Dawnstack-Update-1.0.18-to-1.3.5.7z', size: 1024 }],
          finishedAt: now + 1000
        }
      }
    }
    const svc = new WorkflowService(ctx.dir, ctx.sessions, ctx.orchestrator, ctx.messageRepo, ctx.bus, undefined, undefined, releaseStub as never)
    const wf = svc.save({
      name: '自动发布测试',
      description: '',
      mode: 'steps',
      variables: { version: '1.3.5', channel: 'official' },
      steps: [
        {
          id: 'publish',
          name: '发布新版本',
          agentKey: 'deveco',
          promptTemplate: '',
          kind: 'release',
          release: {
            scope: 'incremental',
            version: '{{vars.version}}',
            repoDir: 'D:\\repo',
            notes: '发布 {{vars.version}} · {{vars.channel}}'
          }
        }
      ]
    })
    expect(wf.steps[0].kind).toBe('release')
    expect(wf.steps[0].promptTemplate).toBe('发布新版本')
    expect(wf.steps[0].release).toEqual({
      scope: 'incremental',
      version: '{{vars.version}}',
      repoDir: 'D:\\repo',
      notes: '发布 {{vars.version}} · {{vars.channel}}'
    })
    const run = await svc.run(wf.id, '')
    const progressStages = ctx.events
      .filter((e) => e.channel === 'evt:workflow:progress')
      .map((e) => (e.payload as WorkflowRun).steps.find((s) => s.kind === 'release')?.stage)
      .filter((s): s is string => !!s)
    expect(run.status).toBe('success')
    expect(run.steps[0]).toMatchObject({ kind: 'release', status: 'success', progress: 100, stage: 'done', releaseId: 'rel_test' })
    expect(run.steps[0].output).toContain('发布 v1.3.5 成功')
    expect(run.steps[0].output).toContain('增量更新包')
    expect(calls[0]).toMatchObject({
      repoDir: 'D:\\repo',
      version: '1.3.5',
      scope: 'incremental',
      notes: '发布 1.3.5 · official',
      source: 'workflow'
    })
    expect(progressStages).toContain('ci')
  }, 15000)

  it('发布版本节点：products / platforms 透传到发布服务，未选择时走服务默认', async () => {
    const ctx = await (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-wf-release-multi-'))
      const db = new Db(path.join(dir, 'test.db'))
      await db.open()
      const sessionRepo = new SessionRepo(db)
      const messageRepo = new MessageRepo(db)
      const events: { channel: string; payload: unknown }[] = []
      const bus: Broadcaster = {
        emit(channel, payload) {
          events.push({ channel, payload })
        }
      }
      const sessions = new SessionService(sessionRepo, messageRepo, bus)
      const orchestrator = makeStubOrchestrator({ sessions, messageRepo }, () => '不应调用 Agent')
      return { dir, sessions, orchestrator, messageRepo, bus }
    })()
    const calls: Record<string, unknown>[] = []
    const now = Date.now()
    const releaseStub = {
      async run(input: Record<string, unknown>) {
        calls.push(input)
        return {
          id: `rel_${calls.length}`,
          version: '1.3.6',
          tag: 'v1.3.6',
          repoDir: 'D:\\repo',
          branch: 'main',
          targetRepo: 'ydlixd/Dawnstack',
          scope: input.scope,
          logs: [],
          startedAt: now,
          status: 'success',
          stage: 'done',
          progress: 100,
          message: 'v1.3.6 发布完成',
          finishedAt: now + 1000
        }
      }
    }
    const svc = new WorkflowService(ctx.dir, ctx.sessions, ctx.orchestrator, ctx.messageRepo, ctx.bus, undefined, undefined, releaseStub as never)

    // ① 显式选择多产品 + 多平台：必须完整透传
    const wfMulti = svc.save({
      name: '多产品多平台发布',
      description: '',
      mode: 'steps',
      steps: [
        {
          id: 'publish',
          name: '发布新版本',
          agentKey: 'deveco',
          promptTemplate: '',
          kind: 'release',
          release: {
            scope: 'incremental',
            products: ['dawnstack'],
            platforms: ['macos']
          }
        }
      ]
    })
    const runMulti = await svc.run(wfMulti.id, '')
    expect(runMulti.status).toBe('success')
    expect(calls[0]).toMatchObject({
      source: 'workflow',
      products: ['dawnstack'],
      platforms: ['macos'],
      stopOnError: true,
      scope: 'incremental'
    })

    // ② 未选择产品/平台：products 留空走服务默认（单仓库），platforms 归一化为默认全平台
    const wfDefault = svc.save({
      name: '默认发布',
      description: '',
      mode: 'steps',
      steps: [
        {
          id: 'publish',
          name: '发布新版本',
          agentKey: 'deveco',
          promptTemplate: '',
          kind: 'release',
          release: { scope: 'both' }
        }
      ]
    })
    const runDefault = await svc.run(wfDefault.id, '')
    expect(runDefault.status).toBe('success')
    expect(calls[1].products).toBeUndefined()
    expect(calls[1].platforms).toEqual(['windows', 'macos'])
  }, 15000)

  it('Bot 自动调度：拆解指令、分配给在线智能体、实时汇总结果', async () => {
    const ctx = await setup(0.0002)
    const wsDir = path.join(ctx.dir, 'bot-workspace')
    fs.mkdirSync(wsDir, { recursive: true })
    const plan = {
      summary: '分析 + 实现并行推进',
      tasks: [
        { id: 't1', name: '方案分析', agentKey: 'deepseek', parallelGroup: '并行', prompt: '分析：{{input}}', workDir: wsDir, expectedResult: '列出高风险模块与验证清单' },
        { id: 't2', name: '代码实现', agentKey: 'claude', parallelGroup: '并行', prompt: '实现：{{input}}', workDir: wsDir, expectedResult: '完成实现并通过相关测试' }
      ]
    }
    const stub = makeStubOrchestrator(ctx, (input) => {
      if (input.text.includes('主管调度智能体')) return JSON.stringify(plan)
      if (input.text.includes('评审与交叉验证智能体')) return ACCEPT_OK
      if (input.text.includes('汇总智能体')) return '# 最终交付\n\nBot 已汇总所有子任务结果。'
      if (input.text.includes('实现：')) {
        fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(wsDir, 'src', 'bot-implemented.ts'), 'export const implemented = true\n', 'utf8')
        return '实现完成，验证通过。'
      }
      return '子任务执行完成'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined }, () => 'test-model')
    const emitted: string[] = []
    const bot = new BotService(
      ctx.dir,
      svc,
      { getStatus: () => ({ online: true }) } as unknown as AdapterRegistry,
      { get: () => ({ preferredNewSessionEngine: 'deepseek' }) } as never,
      { emit: (channel: string) => emitted.push(channel) },
      40
    )
    try {
      expect(bot.setWorkDir(wsDir)).toBe(wsDir)
      const task = await bot.send('请并行完成方案分析和代码实现')
      expect(task.coordinatorAgentKey).toBe('deepseek')
      expect(task.reviewerAgentKey).toBe('claude')
      expect(task.aggregatorAgentKey).toBe('workbuddy')
      let latest = task
      for (let i = 0; i < 150; i += 1) {
        await sleep(30)
        latest = bot.list()[0]
        if (latest.status !== 'running') break
      }
      expect(latest.status).toBe('success')
      expect(latest.progress).toBe(100)
      expect(latest.steps.map((s) => s.role)).toEqual(['supervisor', 'worker', 'worker', 'reviewer', 'summary'])
      expect(latest.steps.map((s) => s.agentKey)).toEqual(['deepseek', 'deepseek', 'claude', 'claude', 'workbuddy'])
      expect(latest.steps[1]).toMatchObject({ workDir: wsDir, expectedResult: '列出高风险模块与验证清单' })
      expect(latest.steps[2]).toMatchObject({ workDir: wsDir, expectedResult: '完成实现并通过相关测试' })
      expect(latest.steps[1].prompt).toContain('【最终期望结果】')
      expect(latest.steps[1].prompt).toContain('列出高风险模块与验证清单')
      expect(latest.summary).toContain('Bot 已汇总所有子任务结果')
      expect(emitted.filter((c) => c === 'evt:bot:task').length).toBeGreaterThan(1)
    } finally {
      bot.dispose()
    }
  })

  it('Bot 所选模型/权限强制用于全部分支节点，并按 dependsOn 并行或等待前置任务', async () => {
    const ctx = await setup(0.0002)
    const wsDir = path.join(ctx.dir, 'bot-workspace')
    fs.mkdirSync(wsDir, { recursive: true })
    const plan = {
      summary: '并行盘点现状，再依赖盘点结果进行实现。',
      tasks: [
        { id: 't1', name: '现状盘点', agentKey: 'deepseek', mode: 'read-only', requiresEdit: false, prompt: '盘点：{{input}}', workDir: wsDir, expectedResult: '列出待改文件' },
        { id: 't2', name: '接口设计', agentKey: 'claude', mode: 'read-only', requiresEdit: false, prompt: '设计：{{input}}', workDir: wsDir, expectedResult: '给出接口定义' },
        {
          id: 't3',
          name: '依赖实现',
          agentKey: 'claude',
          dependsOn: ['t1', 't2'],
          requiresEdit: true,
          mode: 'read-only',
          prompt: '实现：{{input}}\n{{steps.2.output}}\n{{steps.3.output}}',
          workDir: wsDir,
          expectedResult: '落地源码并验证通过'
        }
      ]
    }
    const calls: Array<{ text: string; model?: string; mode?: string; requiresEdit?: boolean; maxToolRounds?: number }> = []
    let t3Start = 0
    let t1Start = 0
    let t2Start = 0
    let t1End = 0
    let t2End = 0
    const stub = makeStubOrchestrator(ctx, async (input) => {
      calls.push({ text: input.text, model: input.model, mode: input.mode, requiresEdit: input.requiresEdit, maxToolRounds: input.maxToolRounds })
      if (input.text.includes('主管调度智能体')) return JSON.stringify(plan)
      if (input.text.includes('评审与交叉验证智能体')) return ACCEPT_OK
      if (input.text.includes('汇总智能体')) return '# 最终交付\n\n已实际修改源码并通过验证。'
      if (input.text.startsWith('盘点：')) {
        t1Start = Date.now()
        await sleep(90)
        t1End = Date.now()
        return '盘点结果：需要修改 ReleasePage.tsx'
      }
      if (input.text.startsWith('设计：')) {
        t2Start = Date.now()
        await sleep(60)
        t2End = Date.now()
        return '接口设计：addMultiProductOptions()'
      }
      if (input.text.startsWith('实现：')) {
        t3Start = Date.now()
        expect(input.text).toContain('盘点结果：需要修改 ReleasePage.tsx')
        expect(input.text).toContain('接口设计：addMultiProductOptions()')
        fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(wsDir, 'src', 'release-implemented.tsx'), 'export const implemented = true\n', 'utf8')
        return '实现完成：已修改 src/release-implemented.tsx 并运行验证通过。'
      }
      return '子任务完成'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined }, () => 'default-model')
    const customModels = [
      { id: 'cm_force', name: '统一模型', modelId: 'forced-model', baseUrl: 'http://127.0.0.1:18091/v1', apiKey: 'sk-test', agentKeys: [], enabled: true, createdAt: 1, protocol: 'openai' }
    ]
    const bot = new BotService(
      ctx.dir,
      svc,
      { getStatus: () => ({ online: true }) } as unknown as AdapterRegistry,
      { get: () => ({ preferredNewSessionEngine: 'deepseek', newSessionModel: 'forced-model', customModels }) } as never,
      { emit: () => undefined },
      40
    )
    try {
      bot.setWorkDir(wsDir)
      bot.setModel('forced-model')
      bot.setMode('danger-full-access')
      const task = await bot.send(`实现发布界面的多选功能并实际验证`)
      expect(task.model).toBe('forced-model')
      expect(task.mode).toBe('danger-full-access')
      let latest = task
      for (let i = 0; i < 200; i += 1) {
        await sleep(25)
        latest = bot.list()[0]
        if (latest.status !== 'running') break
      }
      expect(latest.status).toBe('success')
      expect(latest.changedFiles).toContain('src/release-implemented.tsx')
      expect(latest.steps.map((s) => s.role)).toEqual(['supervisor', 'worker', 'worker', 'worker', 'reviewer', 'summary'])
      const workerSteps = (latest.steps || []).filter((s) => s.role === 'worker')
      expect(workerSteps.map((s) => s.agentKey)).toEqual(['deepseek', 'claude', 'claude'])
      expect(workerSteps[0].parallelGroup).toBeUndefined()
      expect(workerSteps[0].dependsOn).toBeUndefined()
      expect(workerSteps[1].dependsOn).toBeUndefined()
      expect(workerSteps[2].dependsOn).toEqual(['t1', 't2'])
      expect(workerSteps.map((s) => s.requiresEdit)).toEqual([false, false, true])
      const workerCalls = calls.filter((c) => c.text.startsWith('盘点：') || c.text.startsWith('设计：') || c.text.startsWith('实现：'))
      expect(workerCalls.find((c) => c.text.startsWith('盘点：'))?.requiresEdit).toBe(false)
      expect(workerCalls.find((c) => c.text.startsWith('设计：'))?.requiresEdit).toBe(false)
      expect(workerCalls.find((c) => c.text.startsWith('实现：'))?.requiresEdit).toBe(true)
      const editCall = calls.find((c) => c.text.startsWith('实现：'))
      expect(editCall?.maxToolRounds).toBe(96)
      expect(workerCalls.filter((c) => c.text.startsWith('盘点：') || c.text.startsWith('设计：')).every((c) => c.maxToolRounds === undefined)).toBe(true)
      const reviewCall = calls.find((c) => c.text.includes('评审与交叉验证智能体'))
      const summaryCall = calls.find((c) => c.text.includes('汇总智能体'))
      expect(reviewCall?.requiresEdit).toBe(false)
      expect(summaryCall?.requiresEdit).toBe(false)
      // 评审/验收只做针对性核验（14 轮）；总结无工具（1 轮），均比实现任务更收敛。
      expect(reviewCall?.maxToolRounds).toBe(14)
      expect(summaryCall?.maxToolRounds).toBe(1)
      const supervisorCall = calls.find((c) => c.text.includes('主管调度智能体'))
      expect(supervisorCall?.maxToolRounds).toBe(18)
      // All model calls (supervisor, workers, reviewer and summary) forced to the selected options.
      expect(calls.length).toBeGreaterThanOrEqual(6)
      expect(calls.every((c) => c.model === 'forced-model')).toBe(true)
      expect(calls.every((c) => c.mode === 'danger-full-access')).toBe(true)
      const supervisorPrompt = calls.find((c) => c.text.includes('主管调度智能体'))?.text || ''
      expect(supervisorPrompt).toContain('dependsOn')
      expect(supervisorPrompt).toContain('禁止空转')
      expect(supervisorPrompt).toContain('danger-full-access')
      // t3 must start only after both independent prerequisites finish; t1/t2 overlap (parallel).
      expect(t3Start).toBeGreaterThanOrEqual(Math.max(t1End, t2End) - 5)
      expect(Math.max(t1Start, t2Start)).toBeLessThan(Math.min(t1End, t2End))
    } finally {
      bot.dispose()
    }
  }, 20000)

  it('主管生成的子任务即使不引用 {{input}}，返工整改要求也必须传到执行提示词', async () => {
    const ctx = await setup(0.0002)
    const wsDir = path.join(ctx.dir, 'bot-rework-workspace')
    fs.mkdirSync(wsDir, { recursive: true })
    const plan = {
      summary: '单任务实现',
      tasks: [{ id: 't1', name: '代码修改', agentKey: 'deepseek', mode: 'danger-full-access', prompt: '按既定要求完成代码改造，不引用输入占位符。' }]
    }
    const seen: string[] = []
    const stub = makeStubOrchestrator(ctx, (input) => {
      if (input.text.includes('主管调度智能体')) return JSON.stringify(plan)
      seen.push(input.text)
      return '已处理'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined }, () => 'test-model')
    const wf = svc.save({
      name: '整改注入测试',
      mode: 'supervisor',
      supervisor: { agentKey: 'deepseek', reviewerAgentKey: 'claude', aggregatorAgentKey: 'workbuddy', maxNodes: 2, timeoutSec: 30 },
      workDir: wsDir,
      steps: []
    })
    const run = await svc.run(wf.id, '原任务\n\n【强制整改要求】\n上一轮只写方案未改源码，请直接编辑源码并运行验证。')
    expect(run.status).toBe('success')
    const workerPrompt = seen.find((p) => p.includes('按既定要求完成代码改造')) || ''
    expect(workerPrompt).toContain('【强制整改要求】')
    expect(workerPrompt).toContain('请直接编辑源码并运行验证')

    seen.length = 0
    const correction = '【独立验收未通过 · 必须继续修复并重新验收】\n阻塞问题：\n1. 未实际登录并操作界面验收。\n2. 产品多选界面未落地。'
    const rerun = await svc.run(wf.id, `原任务\n\n${correction}`)
    expect(rerun.status).toBe('success')
    const reworkWorker = seen.find((p) => p.includes('按既定要求完成代码改造')) || ''
    expect(reworkWorker).toContain('【独立验收未通过 · 必须继续修复并重新验收】')
    expect(reworkWorker).toContain('未实际登录并操作界面验收')
    expect(reworkWorker).toContain('产品多选界面未落地')
  }, 15000)

  it('评审节点空回复时只在原验收会话做一次无工具格式重试，不重跑主管和实现节点', async () => {
    const ctx = await setup(0.0002)
    const plan = { summary: '只读检查', tasks: [{ id: 't1', name: '现状检查', agentKey: 'deepseek', mode: 'read-only', requiresEdit: false, prompt: '只读检查：{{input}}', expectedResult: '给出检查结果' }] }
    const calls: Array<{ text: string; maxToolRounds?: number; requiresEdit?: boolean }> = []
    let reviewerCalls = 0
    const stub = makeStubOrchestrator(ctx, (input) => {
      calls.push({ text: input.text, maxToolRounds: input.maxToolRounds, requiresEdit: input.requiresEdit })
      if (input.text.includes('主管调度智能体')) return JSON.stringify(plan)
      if (input.text.includes('评审与交叉验证智能体')) return ACCEPT_OK
      if (input.text.includes('汇总智能体')) return '# 最终交付\n\n检查完成。'
      if (input.text.startsWith('只读检查：')) return '现状检查完成'
      if (input.text.startsWith('上一轮没有返回任何验收正文')) {
        reviewerCalls += 1
        expect(input.maxToolRounds).toBe(1)
        expect(input.requiresEdit).toBe(false)
        return ACCEPT_OK
      }
      return '已处理'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined }, () => 'test-model')
    const wf = svc.save({
      name: 'Bot 自动调度 · 评审空回复局部重试',
      mode: 'supervisor',
      supervisor: { agentKey: 'deepseek', reviewerAgentKey: 'claude', aggregatorAgentKey: 'workbuddy', maxNodes: 2, timeoutSec: 30 },
      variables: {}, steps: []
    })
    // 第一次评审返回空字符串；复述调用由 startsWith 分支返回合法验收 JSON。
    const originalHandler = (stub as unknown as { send: (input: { text: string }) => Promise<unknown> }).send
    ;(stub as unknown as { send: (input: { text: string; sessionId: string }) => Promise<unknown> }).send = async (input) => {
      if (input.text.includes('评审与交叉验证智能体')) {
        const msg = await originalHandler.call(stub, { ...input, text: '评审与交叉验证智能体' })
        const list = ctx.messageRepo.listBySession(input.sessionId)
        const latest = [...list].reverse().find((m) => m.role === 'assistant')
        if (latest) {
          ctx.messageRepo.update(latest.id, { content: '', status: 'success' })
        }
        return msg
      }
      return originalHandler.call(stub, input)
    }
    const run = await svc.run(wf.id, '检查现状', 20_000)
    expect(run.status).toBe('success')
    expect(reviewerCalls).toBe(1)
    expect(calls.filter((c) => c.text.includes('主管调度智能体'))).toHaveLength(1)
    expect(calls.filter((c) => c.text.startsWith('只读检查：'))).toHaveLength(1)
    expect(calls.filter((c) => c.text.includes('汇总智能体'))).toHaveLength(1)
    const reviewer = run.steps.find((s) => s.role === 'reviewer')
    expect(reviewer?.output).toContain('BOT_ACCEPTANCE_JSON')
    expect(reviewer?.totalTokens).toBeGreaterThan(10)
  }, 20000)


  it('主管输出 Markdown 而非 JSON 时，在同会话无工具修复为严格计划，不重跑整项任务', async () => {
    const ctx = await setup(0.0002)
    const plan = { summary: '只读检查修复', tasks: [{ id: 't1', name: '现状核对', agentKey: 'deepseek', mode: 'read-only', requiresEdit: false, prompt: '只读核对：{{input}}', expectedResult: '给出核对结果' }] }
    const calls: Array<{ text: string; maxToolRounds?: number; requiresEdit?: boolean }> = []
    const stub = makeStubOrchestrator(ctx, (input) => {
      calls.push({ text: input.text, maxToolRounds: input.maxToolRounds, requiresEdit: input.requiresEdit })
      if (input.text.includes('你是“主管调度智能体')) return '我先核对了现场，目前没有写入文件，以下是说明报告，不是 JSON。'
      if (input.text.includes('你上一条回复无法作为调度计划解析')) return JSON.stringify(plan)
      if (input.text.includes('评审与交叉验证智能体')) return ACCEPT_OK
      if (input.text.includes('汇总智能体')) return '# 最终交付\n\n只读核对完成。'
      if (input.text.startsWith('只读核对：')) return '现状核对完成'
      return '已处理'
    })
    const svc = new WorkflowService(ctx.dir, ctx.sessions, stub, ctx.messageRepo, { emit: () => undefined }, () => 'test-model')
    const wf = svc.save({
      name: 'Bot 自动调度 · 主管格式修复测试',
      mode: 'supervisor',
      supervisor: { agentKey: 'deepseek', reviewerAgentKey: 'claude', aggregatorAgentKey: 'workbuddy', maxNodes: 2, timeoutSec: 30 },
      variables: {}, steps: []
    })
    const run = await svc.run(wf.id, '核对现状', 20_000)
    expect(run.status).toBe('success')
    expect(run.supervisorPlan?.tasks).toHaveLength(1)
    expect(run.supervisorPlan?.tasks[0].name).toBe('现状核对')
    const repairCalls = calls.filter((c) => c.text.includes('你上一条回复无法作为调度计划解析'))
    expect(repairCalls).toHaveLength(1)
    expect(repairCalls[0].maxToolRounds).toBe(1)
    expect(repairCalls[0].requiresEdit).toBe(false)
    expect(calls.filter((c) => c.text.includes('你是“主管调度智能体'))).toHaveLength(1)
    expect(calls.filter((c) => c.text.startsWith('只读核对：'))).toHaveLength(1)
    expect(calls.filter((c) => c.text.includes('汇总智能体'))).toHaveLength(1)
    const supervisor = run.steps.find((s) => s.role === 'supervisor')
    expect(supervisor?.status).toBe('success')
    expect(supervisor?.output).not.toContain('以下仅返回严格 JSON')
  }, 20000)

})
