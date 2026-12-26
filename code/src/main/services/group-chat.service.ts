import type {
  AgentKey,
  GroupChat,
  GroupChatAttachment,
  GroupChatAttachmentInput,
  GroupChatConsensus,
  GroupChatCreateInput,
  GroupChatMember,
  GroupChatMode
} from '@shared/types'
import type { AgentRun } from '../adapters/types'
import type { AdapterRegistry } from '../adapters/registry'
import type { Broadcaster } from './broadcaster'
import type { SettingsService } from './settings.service'
import { AppError } from '@shared/errors'
import { IPC } from '@shared/ipc'
import { AGENTS } from '@shared/agents'
import { DEFAULT_RUN_MODE } from '@shared/modes'
import { resolveNewSessionModel } from '@shared/models'
import { DEFAULT_GROUP_NAME, GROUP_ROLE_PRESETS, MAX_GROUP_MEMBERS, defaultGroupMembers } from '@shared/group-roles'
import { selectGroupResponders } from '@shared/group-mentions'
import {
  MAX_GROUP_ATTACHMENTS,
  MAX_GROUP_FILE_BYTES,
  MAX_GROUP_IMAGE_BYTES,
  groupImageMime,
  isAllowedGroupImageDataUrl
} from '@shared/group-attachments'
import { GroupChatRepo } from '../storage/group-chat.repo'
import type { Db } from '../storage/db'
import { newId } from './notification.service'
import { logger } from '../utils/logger'

interface ActiveGroupRun {
  aborted: boolean
  run?: AgentRun
}

const MAX_MEMBERS = MAX_GROUP_MEMBERS

export class GroupChatService {
  private readonly repo: GroupChatRepo
  private readonly active = new Map<string, ActiveGroupRun>()

  constructor(
    db: Db,
    private readonly registry: AdapterRegistry,
    private readonly settings: SettingsService,
    private readonly bus: Broadcaster
  ) {
    this.repo = new GroupChatRepo(db)
    this.repo.resetRunning()
    this.seedDefaults()
  }

  private emit(groupId: string): void {
    const group = this.repo.getGroup(groupId)
    if (group) this.bus.emit(IPC.evtGroupChat, group)
  }

  private seedDefaults(): void {
    if (this.repo.listGroups().length > 0) return
    // 列表按 updated_at 倒序；最后创建的「方案评审群」会成为默认选中项。
    const seeds: { name: string; topic: string; mode: GroupChatMode; members: GroupChatMember[] }[] = [
      {
        name: '周报共创群',
        topic: '本周工作总结与下周计划',
        mode: 'roundtable',
        members: [
          { agentKey: 'workbuddy', role: '项目经理' },
          { agentKey: 'glm', role: '技术文档' },
          { agentKey: 'deepseek', role: '数据分析' }
        ]
      },
      {
        name: '发布前检查群',
        topic: '安装包发布前检查',
        mode: 'sequential',
        members: [
          { agentKey: 'claude', role: '产品经理' },
          { agentKey: 'codex', role: '架构师' },
          { agentKey: 'opencode', role: '测试工程师' }
        ]
      },
      {
        name: '方案评审群',
        topic: '新版本登录页与引擎群聊方案评审',
        mode: 'roundtable',
        members: [
          { agentKey: 'claude', role: '产品经理' },
          { agentKey: 'codex', role: '架构师' },
          { agentKey: 'deepseek', role: '需求分析' },
          { agentKey: 'glm', role: '产品设计' }
        ]
      }
    ]
    for (const seed of seeds) {
      try {
        const members = seed.members.filter((m) => AGENTS[m.agentKey])
        if (members.length < 2) continue
        this.repo.createGroup({
          id: newId('g'),
          name: seed.name,
          topic: seed.topic,
          mode: seed.mode,
          members,
          now: Date.now()
        })
        if (seed.name === '方案评审群') {
          const created = this.repo.listGroups().find((g) => g.name === seed.name)
          if (created) this.seedSampleConversation(created.id)
        }
      } catch (e) {
        logger.warn('[group-chat] seed failed', e)
      }
    }
  }

  private seedSampleConversation(groupId: string): void {
    const now = Date.now()
    const add = (agentKey: AgentKey, roleLabel: string, content: string, offset: number): void => {
      this.repo.appendMessage({
        id: newId('gm'),
        groupId,
        role: 'assistant',
        agentKey,
        roleLabel,
        content,
        status: 'success',
        createdAt: now + offset
      })
    }
    this.repo.appendMessage({
      id: newId('gm'),
      groupId,
      role: 'user',
      content: '请评审新版登录页：去掉二维码，放大品牌图标，左侧显示产品名；同时增加引擎群聊。',
      status: 'success',
      createdAt: now + 1
    })
    add(
      'claude',
      '产品经理',
      '**评审结论先行：** 方向正确，建议把“轻”和“可参与”作为两个关键词。\n\n1. **登录页**：去掉二维码后，视觉焦点回到品牌与登录表单；图标放大、产品名左对齐，第一眼就能识别 Dawnstack。\n2. **群聊**：不要做成第二个聊天窗口，而是让用户一眼看到“谁在群里、各自负责什么、这一轮达成了什么”。\n3. **下一步**：先做 2–3 个可交互界面验证方向，再决定是否扩展为完整工作台。',
      2
    )
    add(
      'codex',
      '架构师',
      '**工程实现：** 可以复用现有引擎适配器，把群聊作为一层独立会话编排。\n\n- 每条引擎回复保留 `agentKey`、`roleLabel` 与时间，方便回溯；\n- 群聊上下文与单会话隔离，避免互相污染；\n- 发言顺序先按成员顺序执行，后续可接并行调度。',
      3
    )
    add(
      'glm',
      '产品设计',
      '**体验建议：** 群成员不要只显示头像，至少显示名称与职责；右侧持续展示“共识 / 待确认”，用户不用翻完整段对话。\n\n另外，输入框可以提示“@ 某位引擎”来指定下一轮回答者。',
      4
    )
    this.repo.setConsensus(groupId, {
      agreed: ['登录页去掉二维码，减少视觉干扰', '图标放大到 64px，产品名左对齐', '登录表单保持轻量，不做整屏海报'],
      open: ['群聊默认发言顺序需要再确认', '群聊是否允许引用其他会话的上下文']
    })
  }

  list(): GroupChat[] {
    return this.repo.listGroups()
  }

  get(id: string): GroupChat {
    const group = this.repo.getGroup(id)
    if (!group) throw new AppError('SESSION_NOT_FOUND', '群聊不存在或已被删除')
    return group
  }

  create(input: GroupChatCreateInput): GroupChat {
    const name = String(input.name || '').trim() || DEFAULT_GROUP_NAME
    const rawMembers = input.members?.length ? input.members : defaultGroupMembers()
    const seen = new Set<string>()
    const seenRoles = new Set<string>()
    const members: GroupChatMember[] = []
    for (const m of rawMembers) {
      const role = String(m.role || GROUP_ROLE_PRESETS.find((p) => p.agentKey === m.agentKey)?.role || '成员').trim()
      if (!AGENTS[m.agentKey] || seen.has(m.agentKey) || seenRoles.has(role)) continue
      seen.add(m.agentKey)
      seenRoles.add(role)
      members.push({ agentKey: m.agentKey, role })
      if (members.length >= MAX_MEMBERS) break
    }
    if (members.length < 2) throw new AppError('INVALID_INPUT', '至少选择 2 个引擎')
    return this.repo.createGroup({
      id: newId('g'),
      name: name.slice(0, 60),
      topic: String(input.topic || '').trim().slice(0, 200),
      mode: 'roundtable',
      members,
      now: Date.now()
    })
  }

  delete(id: string): void {
    const group = this.get(id)
    if (this.active.has(id) || group.running) throw new AppError('SESSION_BUSY', '群聊正在发言，请先停止或等待完成后再删除')
    this.repo.deleteGroup(id)
    this.bus.emit(IPC.evtGroupTyping, { groupId: id, agentKey: null })
  }

  setFavorite(id: string, favorite: boolean): GroupChat {
    this.get(id)
    this.repo.setFavorite(id, favorite === true)
    return this.get(id)
  }

  /** 校验并规范化渲染层传入的附件；图片预览数据仅允许受支持的位图 data URL。 */
  private normalizeAttachments(raw: GroupChatAttachmentInput[] | undefined): GroupChatAttachment[] {
    if (!Array.isArray(raw) || raw.length === 0) return []
    if (raw.length > MAX_GROUP_ATTACHMENTS) {
      throw new AppError('INVALID_INPUT', `每条消息最多发送 ${MAX_GROUP_ATTACHMENTS} 个附件`)
    }
    const out: GroupChatAttachment[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') throw new AppError('INVALID_INPUT', '附件信息格式不正确')
      const name = String(item.name || '').trim().slice(0, 255)
      if (!name) throw new AppError('INVALID_INPUT', '附件名称不能为空')
      const type = String(item.mime || '').trim().toLowerCase().slice(0, 120)
      const image = item.kind === 'image' || type.startsWith('image/') || Boolean(groupImageMime(name))
      const size = Math.max(0, Number(item.size) || 0)
      if (image && size > MAX_GROUP_IMAGE_BYTES) {
        throw new AppError('INVALID_INPUT', `图片「${name}」超过 ${MAX_GROUP_IMAGE_BYTES / 1024 / 1024}MB，请压缩后再发送`)
      }
      if (!image && size > MAX_GROUP_FILE_BYTES) {
        throw new AppError('INVALID_INPUT', `附件「${name}」超过 ${MAX_GROUP_FILE_BYTES / 1024 / 1024}MB，请改用网盘链接`)
      }
      const filePath = typeof item.path === 'string' && item.path.trim() ? item.path.trim().slice(0, 4096) : ''
      const dataUrl = image && isAllowedGroupImageDataUrl(item.dataUrl) ? item.dataUrl : ''
      if (!filePath && !dataUrl) throw new AppError('INVALID_INPUT', `附件「${name}」缺少可用的文件路径`)
      const attachment: GroupChatAttachment = {
        id: newId('ga'),
        name,
        size,
        mime: image ? groupImageMime(name) || type || 'image/png' : type || 'application/octet-stream',
        kind: image ? 'image' : 'file'
      }
      if (filePath) attachment.path = filePath
      if (dataUrl) attachment.dataUrl = dataUrl
      out.push(attachment)
    }
    return out
  }

  setMode(id: string, mode: GroupChatMode): GroupChat {
    this.get(id)
    if (this.active.has(id)) throw new AppError('SESSION_BUSY', '群成员正在发言，请稍候再切换')
    this.repo.setMode(id, mode === 'sequential' ? 'sequential' : 'roundtable')
    return this.get(id)
  }

  addMember(id: string, agentKey: AgentKey, role = ''): GroupChat {
    const group = this.get(id)
    if (!AGENTS[agentKey]) throw new AppError('INVALID_INPUT', '未知引擎')
    if (group.members.some((m) => m.agentKey === agentKey)) throw new AppError('INVALID_INPUT', '该引擎已经在群里')
    const finalRole = (role || GROUP_ROLE_PRESETS.find((p) => p.agentKey === agentKey)?.role || '协作成员').trim()
    if (group.members.some((m) => m.role === finalRole)) throw new AppError('INVALID_INPUT', `岗位「${finalRole}」已经在群里`)
    if (group.members.length >= MAX_MEMBERS) throw new AppError('INVALID_INPUT', `群成员已达上限（${MAX_MEMBERS} 个岗位）`)
    this.repo.addMember(id, { agentKey, role: finalRole })
    return this.get(id)
  }

  removeMember(id: string, agentKey: AgentKey): GroupChat {
    const group = this.get(id)
    if (group.members.length <= 2) throw new AppError('INVALID_INPUT', '至少保留 2 个岗位，群聊才能继续讨论')
    if (!group.members.some((m) => m.agentKey === agentKey)) throw new AppError('INVALID_INPUT', '该引擎不在群里')
    this.repo.removeMember(id, agentKey)
    return this.get(id)
  }

  async send(id: string, textRaw: string, attachmentsRaw: GroupChatAttachmentInput[] = []): Promise<GroupChat> {
    const text = String(textRaw || '').trim()
    const attachments = this.normalizeAttachments(attachmentsRaw)
    if (!text && attachments.length === 0) throw new AppError('INVALID_INPUT', '消息内容与附件不能同时为空')
    const group = this.get(id)
    if (this.active.has(id) || group.running) throw new AppError('SESSION_BUSY', '群聊正在发言，请稍候')
    const userId = newId('gm')
    this.repo.appendMessage({
      id: userId,
      groupId: id,
      role: 'user',
      content: text,
      status: 'success',
      attachments,
      createdAt: Date.now()
    })
    this.repo.setRunning(id, true)
    this.emit(id)
    void this.runConversation(id, text || '请查看我发送的附件。', userId, attachments)
    return this.get(id)
  }

  private async runConversation(
    groupId: string,
    prompt: string,
    userId: string,
    attachments: GroupChatAttachment[] = []
  ): Promise<void> {
    const state: ActiveGroupRun = { aborted: false }
    this.active.set(groupId, state)
    try {
      const group = this.repo.getGroup(groupId)
      if (!group) return
      // 用户以 @岗位 / @引擎 指定了回答者时，仅这些成员发言；未指定则保持全员轮流回答。
      const members = selectGroupResponders(group.members, prompt)
      for (const member of members) {
        if (state.aborted) break
        const current = this.repo.getGroup(groupId)
        if (!current) break
        this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: member.agentKey, role: member.role })
        if (this.settings.get().demoMode) {
          await this.delay(520)
          if (state.aborted) break
          this.repo.appendMessage({
            id: newId('gm'),
            groupId,
            role: 'assistant',
            agentKey: member.agentKey,
            roleLabel: member.role,
            content: this.demoReply(member, prompt, attachments),
            status: 'success',
            createdAt: Date.now()
          })
          this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: null })
          this.emit(groupId)
          continue
        }
        const history = this.buildHistory(current, userId)
        const fullPrompt = this.buildPrompt(current, member, prompt, attachments)
        const model = resolveNewSessionModel(this.settings.get(), member.agentKey)
        const agent = AGENTS[member.agentKey]
        if (!agent) continue
        const status = this.registry.getStatus(member.agentKey)
        if (!status.online) {
          this.repo.appendMessage({
            id: newId('gm'),
            groupId,
            role: 'assistant',
            agentKey: member.agentKey,
            roleLabel: member.role,
            content: `${agent.name} 当前不可用：${status.hint || '引擎未就绪'}。请先在「引擎」页检测或登录后再试。`,
            status: 'error',
            createdAt: Date.now()
          })
          this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: null })
          this.emit(groupId)
          continue
        }
        const result = await this.invokeAgent(state, groupId, member.agentKey, model, fullPrompt, history, attachments)
        if (result.aborted) {
          this.repo.appendMessage({
            id: newId('gm'),
            groupId,
            role: 'assistant',
            agentKey: member.agentKey,
            roleLabel: member.role,
            content: result.content || '已停止本次发言。',
            status: 'stopped',
            createdAt: Date.now()
          })
          this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: null })
          this.emit(groupId)
          break
        }
        this.repo.appendMessage({
          id: newId('gm'),
          groupId,
          role: 'assistant',
          agentKey: member.agentKey,
          roleLabel: member.role,
          content: result.error ? `发言失败：${result.error}` : result.content || '（引擎未返回文本内容）',
          status: result.error ? 'error' : 'success',
          errorMsg: result.error,
          createdAt: Date.now()
        })
        this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: null })
        this.emit(groupId)
      }
    } catch (e) {
      logger.warn('[group-chat] run failed', e)
    } finally {
      this.active.delete(groupId)
      this.bus.emit(IPC.evtGroupTyping, { groupId, agentKey: null })
      try {
        this.repo.setRunning(groupId, false)
        this.emit(groupId)
      } catch {
        // 群聊可能已被删除
      }
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms)
    })
  }

  private demoReply(member: GroupChatMember, prompt: string, attachments: GroupChatAttachment[] = []): string {
    const shown = prompt.length > 42 ? `${prompt.slice(0, 42)}…` : prompt
    const received = attachments.length
      ? `已收到${attachments.map((a) => `${a.kind === 'image' ? '图片' : '附件'}「${a.name}」`).join('、')}。\n\n`
      : ''
    const byRole: Record<string, string> = {
      产品经理: `**产品经理视角：** 我先把「${shown}」收束成三个问题：\n\n1. 用户最想减少的干扰是什么；\n2. 哪些能力必须在第一版出现；\n3. 用什么结果判断这一轮讨论有效。\n\n建议先形成 2–3 个可落地动作，再进入设计与研发。`,
      产品设计: `**产品设计视角：** 建议把体验目标落在具体界面上：\n\n- 登录页去掉二维码，图标放大、产品名左对齐；\n- 群聊成员以岗位显示，用户一眼知道谁负责什么；\n- 右侧持续展示“共识 / 待确认”，减少翻找成本。`,
      需求分析: `**需求分析视角：** 建议把「${shown}」拆成可验收的需求项：\n\n- 明确每个岗位的输入、输出与边界；\n- 给群聊消息保留 Agent、岗位与时间；\n- 为成员增删、模式切换和停止发言补充验收用例。`,
      项目经理: `**项目经理视角：** 建议按「准备 → 执行 → 验收」推进：\n\n1. 明确负责人和截止时间；\n2. 将任务拆成可交付的小步；\n3. 每次群聊结束输出共识与待办，避免只停留在讨论。`,
      架构师: `**架构师视角：** 可以复用现有引擎适配器，把群聊作为独立会话编排：\n\n- 群聊上下文与单会话隔离；\n- 每条回复保留 \`agentKey\`、岗位与时间；\n- 发言顺序先按岗位顺序执行，后续可接并行调度。`,
      前端开发: `**前端开发视角：** 群聊界面应复用会话的字体与消息样式：\n\n- 消息正文使用与会话一致的 12.5px 字号与 1.78 行高；\n- 用户气泡、助手消息和输入区保持同一视觉语言；\n- 群成员列表和右侧信息面板保持紧凑、可滚动。`,
      后端开发: `**后端开发视角：** 群聊数据需要独立持久化：\n\n- 群、成员、消息与共识分表存储；\n- 成员以 Agent + 岗位关联，岗位可作为群内显示名称；\n- 发送与停止通过主进程服务控制，避免渲染层直接持有运行状态。`,
      测试工程师: `**测试工程师视角：** 建议补充以下群聊用例：\n\n- 默认岗位全部入群，可增删并调整引擎；\n- 同一岗位不重复、同一引擎不重复；\n- 发送、停止、主持人总结、成员上限与重置行为正常。`,
      数据分析: `**数据分析视角：** 建议把「${shown}」转成可观测指标：\n\n- 用户从登录到进入工作台的耗时；\n- 群聊中形成共识的轮次与待确认项数量；\n- 群聊结束后继续发起会话或编排的比例。`,
      技术文档: `**技术文档视角：** 建议把本轮结论沉淀为可检索的文档：\n\n- 先写结论与适用范围；\n- 再记录关键决策、配置和限制；\n- 最后附上待确认事项与后续动作。`,
      'UI/UX设计': `**UI/UX 设计视角：** 群聊不应该变成更长的聊天记录：\n\n- 岗位名称要成为成员的群内名称，引擎名作为辅助信息；\n- 右侧展示岗位职责、共识与待确认；\n- 输入框支持 @ 岗位，降低无效发言。`,
      运维发布: `**运维发布视角：** 发布前需要确认版本号、安装包、增量包与校验和一致；构建产物与更新清单通过签名校验后才能进入发布环节。`
    }
    return (
      received +
      (byRole[member.role] ||
        `**${AGENTS[member.agentKey]?.name || '引擎'}：** 已收到「${shown}」，我会从本群议题出发给出观点与可执行建议。`)
    )
  }

  private buildHistory(group: GroupChat, currentUserId: string): { role: 'user' | 'assistant'; content: string }[] {
    return group.messages
      .filter((m) => m.role !== 'system' && m.id !== currentUserId && m.content && m.status !== 'error')
      .slice(-24)
      .map((m) => {
        const attachmentNote = m.attachments?.length
          ? `\n[附件] ${m.attachments.map((a) => `${a.kind === 'image' ? '图片' : '文件'} ${a.name}${a.path ? ` (${a.path})` : ''}`).join('；')}`
          : ''
        return {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content:
            m.role === 'user'
              ? `${m.attachments?.length && !m.content ? '用户发送了以下附件。' : m.content}${attachmentNote}`
              : `${AGENTS[m.agentKey || 'opencode']?.name || '引擎'}（${m.roleLabel || '成员'}）：${m.content}`
        }
      })
  }

  private buildPrompt(
    group: GroupChat,
    member: GroupChatMember,
    prompt: string,
    attachments: GroupChatAttachment[] = []
  ): string {
    const agent = AGENTS[member.agentKey]
    return [
      `你正在 Dawnstack 引擎群聊「${group.name}」中担任「${member.role}」，你是 ${agent?.name || member.agentKey}。`,
      group.topic ? `群聊议题：${group.topic}` : '',
      '请从你的职责角度直接回应，给出观点、依据和可执行建议；不要复述其他成员已经说过的内容。',
      '',
      `用户消息：${prompt}`,
      ...(attachments.length
        ? [
            '',
            '用户本次发送了以下附件，请根据岗位职责查看或阅读后回答；无法访问时请如实说明，不要编造附件内容：',
            ...attachments.map(
              (a) => `- ${a.kind === 'image' ? '图片' : '附件'}：${a.name}${a.path ? `（本机路径：${a.path}）` : ''}`
            )
          ]
        : [])
    ]
      .filter(Boolean)
      .join('\n')
  }

  private async invokeAgent(
    state: ActiveGroupRun,
    groupId: string,
    agentKey: AgentKey,
    model: string,
    prompt: string,
    history: { role: 'user' | 'assistant'; content: string }[],
    attachments: GroupChatAttachment[] = []
  ): Promise<{ content: string; error?: string; aborted: boolean }> {
    const adapter = this.registry.get(agentKey)
    try {
      const run = await adapter.start({
        runId: newId('gr'),
        prompt,
        model,
        mode: DEFAULT_RUN_MODE,
        history,
        attachments: attachments.map((a) => ({ name: a.name, path: a.path, size: a.size })),
        engineSessionId: `group-${groupId}-${agentKey}`
      })
      state.run = run
      let content = ''
      let error: string | undefined
      for await (const ev of run.events) {
        if (state.aborted) break
        if (ev.type === 'text_delta') content += ev.delta
        else if (ev.type === 'failed') {
          error = ev.message
          break
        } else if (ev.type === 'completed') break
      }
      if (state.aborted) {
        try {
          await run.stop()
        } catch {
          // ignore
        }
      }
      return { content, error, aborted: state.aborted }
    } catch (e) {
      return { content: '', error: e instanceof Error ? e.message : String(e), aborted: state.aborted }
    }
  }

  async stop(id: string): Promise<GroupChat> {
    const state = this.active.get(id)
    if (state) {
      state.aborted = true
      try {
        await state.run?.stop()
      } catch {
        // ignore
      }
    }
    return this.get(id)
  }

  async summary(id: string): Promise<GroupChat> {
    const group = this.get(id)
    if (this.active.has(id) || group.running) throw new AppError('SESSION_BUSY', '群成员正在发言，请稍候再总结')
    const host = group.members.find((m) => m.role === '项目经理') || group.members.find((m) => m.role === '产品经理') || group.members[0]
    if (!host) throw new AppError('INVALID_INPUT', '群内没有可用的主持引擎')
    const agent = AGENTS[host.agentKey]
    const status = this.registry.getStatus(host.agentKey)
    if (!status.online) throw new AppError('AGENT_OFFLINE', `${agent?.name || host.agentKey} 当前不可用，无法生成主持人总结`)
    this.repo.setRunning(id, true)
    this.bus.emit(IPC.evtGroupTyping, { groupId: id, agentKey: host.agentKey, role: host.role })
    this.emit(id)
    const state: ActiveGroupRun = { aborted: false }
    this.active.set(id, state)
    try {
      const current = this.get(id)
      if (this.settings.get().demoMode) {
        await this.delay(650)
        if (state.aborted) return this.get(id)
        const agreed = current.consensus.agreed.length ? current.consensus.agreed : ['方向已确认，可以进入下一步验证']
        const open = current.consensus.open.length ? current.consensus.open : ['需要继续确认成员分工与优先级']
        this.repo.appendMessage({
          id: newId('gm'),
          groupId: id,
          role: 'assistant',
          agentKey: host.agentKey,
          roleLabel: `${host.role} · 总结`,
          content: `**本轮主持人总结**\n\n**已形成共识**\n${agreed.map((x) => `- ${x}`).join('\n')}\n\n**仍需确认**\n${open.map((x) => `- ${x}`).join('\n')}\n\n> 以上由群聊上下文整理，成员可以继续补充或修改。`,
          status: 'success',
          createdAt: Date.now()
        })
        return this.get(id)
      }
      const history = this.buildHistory(current, '')
      const prompt = [
        `你是群聊「${current.name}」的${host.role}，请以主持人身份总结本轮讨论。`,
        current.topic ? `议题：${current.topic}` : '',
        '请根据上面的群聊记录，用简洁的中文输出本轮总结：',
        '先写「已形成共识」，再写「仍需确认」。每部分使用以「- 」开头的列表，每条不超过 40 字，不要输出其他内容。'
      ]
        .filter(Boolean)
        .join('\n')
      const model = resolveNewSessionModel(this.settings.get(), host.agentKey)
      const result = await this.invokeAgent(state, id, host.agentKey, model, prompt, history)
      if (result.aborted) return this.get(id)
      if (!result.error && result.content.trim()) {
        this.repo.appendMessage({
          id: newId('gm'),
          groupId: id,
          role: 'assistant',
          agentKey: host.agentKey,
          roleLabel: `${host.role} · 总结`,
          content: result.content,
          status: 'success',
          createdAt: Date.now()
        })
        this.repo.setConsensus(id, this.parseConsensus(result.content))
      } else {
        this.repo.appendMessage({
          id: newId('gm'),
          groupId: id,
          role: 'assistant',
          agentKey: host.agentKey,
          roleLabel: `${host.role} · 总结`,
          content: `总结失败：${result.error || '引擎未返回内容'}`,
          status: 'error',
          errorMsg: result.error,
          createdAt: Date.now()
        })
      }
      return this.get(id)
    } finally {
      this.active.delete(id)
      this.repo.setRunning(id, false)
      this.bus.emit(IPC.evtGroupTyping, { groupId: id, agentKey: null })
      this.emit(id)
    }
  }

  private parseConsensus(text: string): GroupChatConsensus {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^[-*•]\s*/, ''))
      .filter((l) => l && !/^(已形成共识|仍需确认|本轮总结|共识|待确认)[：:]?$/.test(l))
    const openIdx = text.search(/仍需确认|待确认/)
    const before = openIdx >= 0 ? text.slice(0, openIdx) : text
    const after = openIdx >= 0 ? text.slice(openIdx) : ''
    const pick = (part: string): string[] =>
      part
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^[-*•]\s*/, ''))
        .filter((l) => l && !/^(已形成共识|仍需确认|本轮总结|共识|待确认)[：:]?$/.test(l))
        .slice(0, 6)
    const agreed = pick(before)
    const open = openIdx >= 0 ? pick(after.replace(/^.*?(仍需确认|待确认)[：:]?/, '')) : []
    return { agreed: agreed.length ? agreed : lines.slice(0, 3), open }
  }
}
