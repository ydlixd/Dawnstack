import { useEffect, useMemo, useRef, useState } from 'react'
import { AGENT_KEYS, AGENTS } from '@shared/agents'
import { IPC } from '@shared/ipc'
import type { AgentKey, GroupChat, GroupChatAttachment, GroupChatMessage, GroupChatTypingPayload } from '@shared/types'
import { DEFAULT_GROUP_NAME, GROUP_ROLE_PRESETS, MAX_GROUP_MEMBERS, defaultGroupMembers, groupRolePreset } from '@shared/group-roles'
import { selectGroupResponders } from '@shared/group-mentions'
import { MAX_GROUP_ATTACHMENTS, formatAttachmentSize } from '@shared/group-attachments'
import { call, on } from '../api'
import { useUiStore } from '../stores/ui.store'
import { ModuleHead } from '../components/ModuleHead'
import { AgentAvatar, Icon } from '../components/icons'
import { Markdown } from '../components/Markdown'

function preview(text: string, max = 42): string {
  const plain = String(text || '')
    .replace(/[#*`>\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

function lastPreview(group: GroupChat): string {
  const last = [...group.messages].reverse().find((m) => m.role !== 'system' && (m.content || m.attachments?.length))
  if (!last) return '还没有发言，邀请引擎开始讨论'
  if (last.content) return preview(last.content)
  const files = last.attachments || []
  const images = files.filter((a) => a.kind === 'image').length
  if (images === files.length) return `[${images > 1 ? `${images} 张图片` : '图片'}]`
  return files.length === 1 ? `[附件] ${files[0].name}` : `[${files.length} 个附件]`
}

function fmtTime(value?: number): string {
  if (!value) return ''
  const d = new Date(value)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 与主进程列表顺序一致：已收藏置顶，其余按最近讨论时间倒序。 */
function sortGroups(list: GroupChat[]): GroupChat[] {
  return [...list].sort(
    (a, b) =>
      Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt
  )
}

/** 岗位职责：优先使用岗位预设的职责说明，自定义岗位回退为引擎能力描述。 */
function memberDuty(role: string, agentKey: AgentKey): string {
  return groupRolePreset(role)?.capability || AGENTS[agentKey]?.description || '协作成员'
}

/** 群聊左右侧栏的展开状态按本机偏好保存，默认展开。 */
function readGroupSideOpen(side: 'left' | 'right'): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return true
  try {
    return window.localStorage.getItem(`dawnstack.groupChat.${side}Open`) !== '0'
  } catch {
    return true
  }
}

export function GroupChatPage(): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const openModal = useUiStore((s) => s.openModal)
  const [groups, setGroups] = useState<GroupChat[]>([])
  const [activeId, setActiveId] = useState('')
  const [leftOpen, setLeftOpen] = useState<boolean>(() => readGroupSideOpen('left'))
  const [rightOpen, setRightOpen] = useState<boolean>(() => readGroupSideOpen('right'))
  const [typing, setTyping] = useState<GroupChatTypingPayload | null>(null)
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState<GroupChatAttachment[]>([])
  const [previewAttachment, setPreviewAttachment] = useState<GroupChatAttachment | null>(null)
  const [busy, setBusy] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const [newName, setNewName] = useState(DEFAULT_GROUP_NAME)
  const [newTopic, setNewTopic] = useState('')
  const [newMembers, setNewMembers] = useState<{ role: string; agentKey: AgentKey }[]>(defaultGroupMembers())
  const [loading, setLoading] = useState(true)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const replaceGroup = (next: GroupChat): void => {
    setGroups((prev) => {
      const exists = prev.some((g) => g.id === next.id)
      return sortGroups(exists ? prev.map((g) => (g.id === next.id ? next : g)) : [next, ...prev])
    })
  }

  useEffect(() => {
    let cancelled = false
    call<GroupChat[]>(IPC.groupList)
      .then((list) => {
        if (cancelled) return
        const ordered = sortGroups(list)
        setGroups(ordered)
        setActiveId((cur) => (cur && ordered.some((g) => g.id === cur) ? cur : ordered[0]?.id || ''))
      })
      .catch((e) => toast(e instanceof Error ? e.message : '加载群聊失败'))
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    const offChat = on<GroupChat>(IPC.evtGroupChat, (g) => replaceGroup(g))
    const offTyping = on<GroupChatTypingPayload>(IPC.evtGroupTyping, (p) => {
      if (!p || !p.agentKey) setTyping(null)
      else setTyping(p)
    })
    return () => {
      cancelled = true
      offChat()
      offTyping()
    }
  }, [toast])

  const active = useMemo(() => groups.find((g) => g.id === activeId) || null, [groups, activeId])
  const mentionPreview = useMemo(() => {
    if (!active || !draft.trim() || !/[＠@]/.test(draft)) return null
    const responders = selectGroupResponders(active.members, draft)
    return responders.length < active.members.length ? responders.map((m) => m.role) : null
  }, [active, draft])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [active?.messages.length, typing?.agentKey, activeId])

  useEffect(() => {
    if (!previewAttachment) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPreviewAttachment(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewAttachment])

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast(e instanceof Error ? e.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  const send = (): void => {
    if (!active) return
    const text = draft.trim()
    if (!text && attachments.length === 0) return
    const pendingAttachments = attachments
    setDraft('')
    setAttachments([])
    void run(async () => {
      try {
        const g = await call<GroupChat>(IPC.groupSend, { id: active.id, text, attachments: pendingAttachments })
        replaceGroup(g)
      } catch (e) {
        // 发送失败时保留尚未发出的内容，避免用户重新选择图片和附件。
        setDraft((cur) => cur || text)
        setAttachments((cur) => (cur.length > 0 ? cur : pendingAttachments))
        throw e
      }
    })
  }

  const pickAttachments = async (kind: 'file' | 'image'): Promise<void> => {
    if (busy) return
    try {
      const files = await call<GroupChatAttachment[]>(IPC.groupPickAttachments, { kind })
      if (!files.length) return
      setAttachments((prev) => {
        const next = [...prev]
        let full = false
        for (const file of files) {
          if (next.some((a) => (a.path && file.path ? a.path === file.path : a.id === file.id))) continue
          if (next.length >= MAX_GROUP_ATTACHMENTS) {
            full = true
            break
          }
          next.push(file)
        }
        if (full) toast(`每条消息最多发送 ${MAX_GROUP_ATTACHMENTS} 个附件`)
        return next
      })
    } catch (e) {
      toast(e instanceof Error ? e.message : '选择附件失败')
    }
  }

  const removeAttachment = (id: string): void => {
    setAttachments((prev) => prev.filter((a) => a.id !== id))
  }

  const openAttachment = async (attachment: GroupChatAttachment): Promise<void> => {
    if (!attachment.path) {
      toast('该附件没有可打开的原文件路径')
      return
    }
    try {
      await call(IPC.appOpenPath, attachment.path)
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法打开附件')
    }
  }

  const mention = (role: string): void => {
    setDraft((cur) => `${cur.trim() ? cur.replace(/\s+$/, '') + ' ' : ''}@${role} `)
    inputRef.current?.focus()
  }

  const setGroupSideOpen = (side: 'left' | 'right', open: boolean): void => {
    if (side === 'left') setLeftOpen(open)
    else setRightOpen(open)
    try {
      window.localStorage.setItem(`dawnstack.groupChat.${side}Open`, open ? '1' : '0')
    } catch {
      // localStorage 不可用时仅本次会话生效
    }
  }

  const stop = (): void => {
    if (!active) return
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupStop, { id: active.id })
      replaceGroup(g)
    })
  }

  const summarize = (): void => {
    if (!active) return
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupSummary, { id: active.id })
      replaceGroup(g)
    })
  }

  const toggleMode = (): void => {
    if (!active) return
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupSetMode, {
        id: active.id,
        mode: active.mode === 'roundtable' ? 'sequential' : 'roundtable'
      })
      replaceGroup(g)
    })
  }

  const toggleFavorite = (group: GroupChat): void => {
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupSetFavorite, { id: group.id, favorite: !group.favorite })
      replaceGroup(g)
      toast(g.favorite ? `已收藏「${g.name}」，将在列表置顶显示` : `已取消收藏「${g.name}」`)
    })
  }

  const deleteGroup = (group: GroupChat): void => {
    if (busy) return
    if (group.running) {
      toast('群成员正在发言，请先停止或等待完成后再删除')
      return
    }
    openModal({
      kind: 'confirm',
      title: '删除讨论群',
      text: `确定删除「${group.name}」吗？该群的成员、聊天记录与共识将一并删除，且无法恢复。`,
      confirmText: '删除群聊',
      danger: true,
      onConfirm: async () => {
        try {
          await call(IPC.groupDelete, { id: group.id })
          const remaining = groups.filter((g) => g.id !== group.id)
          setGroups(remaining)
          if (activeId === group.id) {
            setActiveId(remaining[0]?.id || '')
            setDraft('')
            setAttachments([])
            setPreviewAttachment(null)
          }
          if (typing?.groupId === group.id) setTyping(null)
          toast(`讨论群「${group.name}」已删除`)
        } catch (e) {
          toast(e instanceof Error ? e.message : '删除失败')
        }
      }
    })
  }

  const addMember = (role: string, key: AgentKey): void => {
    if (!active) return
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupAddMember, { id: active.id, agentKey: key, role })
      replaceGroup(g)
      setInviteOpen(false)
    })
  }

  const removeMember = (key: AgentKey): void => {
    if (!active) return
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupRemoveMember, { id: active.id, agentKey: key })
      replaceGroup(g)
    })
  }

  const toggleRole = (role: string): void => {
    setNewMembers((cur) => {
      if (cur.some((m) => m.role === role)) return cur.filter((m) => m.role !== role)
      if (cur.length >= MAX_GROUP_MEMBERS) {
        toast(`群成员最多 ${MAX_GROUP_MEMBERS} 个岗位`)
        return cur
      }
      const preset = GROUP_ROLE_PRESETS.find((p) => p.role === role)
      if (!preset) return cur
      const used = new Set(cur.map((m) => m.agentKey))
      const fallback = AGENT_KEYS.find((k) => !used.has(k)) || preset.agentKey
      return [...cur, { role, agentKey: used.has(preset.agentKey) ? fallback : preset.agentKey }]
    })
  }

  const setRoleEngine = (role: string, agentKey: AgentKey): void => {
    setNewMembers((cur) => cur.map((m) => (m.role === role ? { ...m, agentKey } : m)))
  }

  const createGroup = (): void => {
    const name = newName.trim() || DEFAULT_GROUP_NAME
    if (newMembers.length < 2) {
      toast('至少选择 2 个岗位')
      return
    }
    void run(async () => {
      const g = await call<GroupChat>(IPC.groupCreate, {
        name,
        topic: newTopic.trim(),
        members: newMembers.map((m) => ({ agentKey: m.agentKey, role: m.role }))
      })
      replaceGroup(g)
      setActiveId(g.id)
      setAttachments([])
      setPreviewAttachment(null)
      setNewOpen(false)
      setNewName(DEFAULT_GROUP_NAME)
      setNewTopic('')
      setNewMembers(defaultGroupMembers())
    })
  }

  const openNewGroup = (): void => {
    setNewName(DEFAULT_GROUP_NAME)
    setNewTopic('')
    setNewMembers(defaultGroupMembers())
    setNewOpen(true)
  }

  const usedRoles = new Set(active?.members.map((m) => m.role) || [])
  const usedEngines = new Set(active?.members.map((m) => m.agentKey) || [])
  const candidates = active
    ? GROUP_ROLE_PRESETS.filter((p) => !usedRoles.has(p.role)).map((p) => {
        const fallback = AGENT_KEYS.find((k) => !usedEngines.has(k)) || p.agentKey
        return { ...p, agentKey: usedEngines.has(p.agentKey) ? fallback : p.agentKey }
      })
    : []
  const typingHere = typing && active && typing.groupId === active.id ? typing : null

  return (
    <main className="module">
      <ModuleHead
        kicker="工作台 / 汇智"
        title="汇智厅"
        sub="汇智厅：让多个引擎围绕同一议题讨论，保留每条发言的来源与职责。群聊上下文与单会话隔离。"
        actions={
          <button type="button" className="btn primary" onClick={openNewGroup}>
            <Icon name="plus" size={13} />
            新建群聊
          </button>
        }
      />
      <div className="module-body gchat-body">
        {loading ? (
          <div className="group-empty">正在加载群聊…</div>
        ) : !active ? (
          <div className="group-empty">
            <h3>还没有群聊</h3>
            <p>新建一个群聊，让多个引擎围绕同一议题协作。</p>
            <button type="button" className="btn primary" onClick={openNewGroup}>
              新建群聊
            </button>
          </div>
        ) : (
          <div
            className={`group-layout${leftOpen ? '' : ' is-left-collapsed'}${rightOpen ? '' : ' is-right-collapsed'}`}
            id="groupLayout"
          >
            {leftOpen ? (
            <aside className="group-list-panel" id="groupListPanel">
              <div className="group-list-head">
                <div>
                  <div className="group-list-title">汇智厅</div>
                  <div className="group-list-sub">
                    {groups.length} 个讨论群
                    {groups.some((g) => g.favorite) ? ` · ${groups.filter((g) => g.favorite).length} 个已收藏` : ''}
                  </div>
                </div>
                <div className="group-list-head-actions">
                  <button type="button" className="group-new-btn" onClick={openNewGroup}>
                    <Icon name="plus" size={12} />
                    新建
                  </button>
                  <button
                    type="button"
                    className="group-panel-toggle is-left"
                    id="groupListCollapse"
                    title="收起讨论群列表"
                    aria-label="收起讨论群列表"
                    aria-expanded="true"
                    aria-controls="groupListPanel"
                    onClick={() => setGroupSideOpen('left', false)}
                  >
                    <Icon name="chevron" size={13} />
                  </button>
                </div>
              </div>
              <div className="group-list-hint">
                <Icon name="team" size={12} />
                <span>让多个引擎围绕同一议题讨论；收藏的讨论群会置顶显示。</span>
              </div>
              <div className="group-list">
                {groups.map((g) => {
                  const favoriteTitle = g.favorite ? '取消收藏' : '收藏讨论群'
                  const deleteBlocked = busy || g.running
                  return (
                    <div
                      key={g.id}
                      className={`group-item ${g.id === activeId ? 'active' : ''} ${g.favorite ? 'favorited' : ''}`}
                    >
                      <button
                        type="button"
                        className="group-item-select"
                        aria-current={g.id === activeId ? 'true' : undefined}
                        onClick={() => {
                          if (g.id !== activeId) {
                            setAttachments([])
                            setPreviewAttachment(null)
                          }
                          setTyping(null)
                          setActiveId(g.id)
                        }}
                      >
                        <span className="group-item-icon">
                          <Icon name="team" size={16} />
                        </span>
                        <span className="group-item-main">
                          <span className="group-item-top">
                            <span className="group-item-name">{g.name}</span>
                            <span className="group-item-time">{fmtTime(g.updatedAt)}</span>
                          </span>
                          <span className="group-item-preview">{lastPreview(g)}</span>
                          <span className="group-item-meta">
                            <span>{g.members.length} 个岗位</span>
                            {g.favorite ? (
                              <span className="group-fav-tag">
                                <Icon name="starFill" size={9} />
                                已收藏
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                      <div className="group-item-actions">
                        <button
                          type="button"
                          className={`group-item-action favorite ${g.favorite ? 'on' : ''}`}
                          title={favoriteTitle}
                          aria-label={`${favoriteTitle}：${g.name}`}
                          aria-pressed={g.favorite}
                          disabled={busy}
                          onClick={() => toggleFavorite(g)}
                        >
                          <Icon name={g.favorite ? 'starFill' : 'star'} size={13} />
                        </button>
                        <button
                          type="button"
                          className="group-item-action delete"
                          title={deleteBlocked ? (g.running ? '发言中，暂不能删除' : '请稍候') : '删除讨论群'}
                          aria-label={`删除讨论群：${g.name}`}
                          disabled={deleteBlocked}
                          onClick={() => deleteGroup(g)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="group-list-foot">
                <Icon name="lock" size={11} />
                群聊上下文与单会话隔离
              </div>
            </aside>
            ) : (
              <aside className="group-rail group-rail-left" id="groupListRail" aria-label="讨论群列表已收起">
                <button
                  type="button"
                  className="group-rail-btn"
                  id="groupListExpand"
                  title="展开讨论群列表"
                  aria-label="展开讨论群列表"
                  aria-expanded="false"
                  aria-controls="groupListPanel"
                  onClick={() => setGroupSideOpen('left', true)}
                >
                  <Icon name="chevron" size={14} />
                </button>
                <span className="group-rail-label">讨论群</span>
                <span className="group-rail-count" title={`${groups.length} 个讨论群`}>
                  {groups.length}
                </span>
              </aside>
            )}

            <section className="group-main">
              <div className="group-head">
                <div className="group-head-main">
                  <div className="group-title-line">
                    <span className="group-title">{active.name}</span>
                    <span className={`group-mode-badge ${active.mode === 'sequential' ? 'seq' : ''}`}>
                      {active.mode === 'roundtable' ? '圆桌讨论' : '顺序发言'}
                    </span>
                  </div>
                  <div className="group-topic">{active.topic || '新的讨论'}</div>
                  <div className="group-head-members">
                    <span>{active.members.map((m) => m.role).join(' · ')}</span>
                  </div>
                </div>
                <div className="group-head-tools">
                  <button type="button" className="btn small" disabled={busy || active.running} onClick={toggleMode}>
                    <Icon name="flow" size={12} />
                    {active.mode === 'roundtable' ? '圆桌模式' : '顺序模式'}
                  </button>
                  <button type="button" className="btn small" disabled={busy || active.running} onClick={summarize}>
                    <Icon name="stats" size={12} />
                    总结本轮
                  </button>
                  <button
                    type="button"
                    className={`btn small group-favorite-btn ${active.favorite ? 'is-favorite' : ''}`}
                    disabled={busy}
                    title={active.favorite ? '取消收藏' : '收藏讨论群，置顶显示'}
                    aria-pressed={active.favorite}
                    onClick={() => toggleFavorite(active)}
                  >
                    <Icon name={active.favorite ? 'starFill' : 'star'} size={12} />
                    {active.favorite ? '已收藏' : '收藏'}
                  </button>
                  <button
                    type="button"
                    className="btn small group-delete-btn"
                    disabled={busy || active.running}
                    title={active.running ? '群成员正在发言，请先停止或等待完成后再删除' : '删除当前讨论群'}
                    onClick={() => deleteGroup(active)}
                  >
                    <Icon name="trash" size={12} />
                    删除群聊
                  </button>
                </div>
              </div>
              <div className="group-scroll" ref={scrollRef}>
                <div className="group-thread">
                  {active.messages.map((m) => (
                    <GroupMessage
                      key={m.id}
                      m={m}
                      onPreviewImage={setPreviewAttachment}
                      onOpenFile={(attachment) => void openAttachment(attachment)}
                    />
                  ))}
                  {typingHere?.agentKey ? (
                    <div className="thinking group-thinking">
                      <span className="dots">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span>
                        <b>{typingHere.role || '成员'}</b> · {AGENTS[typingHere.agentKey]?.name || typingHere.agentKey} 正在组织发言
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="group-composer-zone">
                <div className="group-mentions">
                  <span>点击 @ 岗位，指定下一轮回答者：</span>
                  {active.members.map((m) => (
                    <button type="button" key={m.agentKey} className="group-mention" onClick={() => mention(m.role)}>
                      @{m.role}
                    </button>
                  ))}
                </div>
                {mentionPreview ? (
                  <div className="group-target-note" id="groupTargetNote">
                    下一轮仅由 <b>@{mentionPreview.join('、@')}</b> 回答
                  </div>
                ) : null}
                {attachments.length > 0 ? (
                  <div className="group-draft-attachments" aria-label="待发送的图片与附件">
                    {attachments.map((a) =>
                      a.kind === 'image' && a.dataUrl ? (
                        <div className="group-draft-image" key={a.id} title={`${a.name}${a.size ? ` · ${formatAttachmentSize(a.size)}` : ''}`}>
                          <img src={a.dataUrl} alt={a.name} />
                          <button
                            type="button"
                            title="移除图片"
                            aria-label={`移除图片 ${a.name}`}
                            onClick={() => removeAttachment(a.id)}
                          >
                            <Icon name="close" size={9} />
                          </button>
                        </div>
                      ) : (
                        <div className="group-draft-file" key={a.id} title={a.name}>
                          <Icon name="file" size={14} />
                          <span className="group-draft-file-main">
                            <b>{a.name}</b>
                            <small>{formatAttachmentSize(a.size)}</small>
                          </span>
                          <button
                            type="button"
                            title="移除附件"
                            aria-label={`移除附件 ${a.name}`}
                            onClick={() => removeAttachment(a.id)}
                          >
                            <Icon name="close" size={9} />
                          </button>
                        </div>
                      )
                    )}
                  </div>
                ) : null}
                <div className="group-composer">
                  <div className="group-composer-tools">
                    <button
                      type="button"
                      className="group-attach-btn"
                      title="发送附件"
                      aria-label="发送附件"
                      disabled={busy}
                      onClick={() => void pickAttachments('file')}
                    >
                      <Icon name="paperclip" size={16} />
                    </button>
                    <button
                      type="button"
                      className="group-attach-btn"
                      title="发送图片"
                      aria-label="发送图片"
                      disabled={busy}
                      onClick={() => void pickAttachments('image')}
                    >
                      <Icon name="image" size={16} />
                    </button>
                  </div>
                  <textarea
                    ref={inputRef}
                    rows={1}
                    placeholder={active.running ? '群成员正在发言，请稍候…' : '输入消息，@ 某位引擎 指定下一轮回答者，如 @产品设计'}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        send()
                      }
                    }}
                  />
                  {active.running ? (
                    <button type="button" className="group-send" onClick={stop} disabled={busy}>
                      <Icon name="stop" size={13} />
                      <span>停止</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="group-send"
                      onClick={send}
                      disabled={busy || (!draft.trim() && attachments.length === 0)}
                    >
                      <span>发送</span>
                    </button>
                  )}
                </div>
                <div className="group-composer-hint">
                  Enter 发送 · Shift + Enter 换行 · 输入 @岗位 或 @引擎 指定下一轮回答者，未指定时由群内全部引擎回答 · 每条最多 {MAX_GROUP_ATTACHMENTS} 个附件
                </div>
              </div>
            </section>

            {rightOpen ? (
            <aside className="group-info" id="groupInfoPanel">
              <div className="group-info-head">
                <span>岗位成员</span>
                <div className="group-info-head-actions">
                  <span>{active.members.length} 个</span>
                  <button
                    type="button"
                    className="group-panel-toggle is-right"
                    id="groupInfoCollapse"
                    title="收起成员与摘要"
                    aria-label="收起成员与摘要"
                    aria-expanded="true"
                    aria-controls="groupInfoPanel"
                    onClick={() => setGroupSideOpen('right', false)}
                  >
                    <Icon name="chevron" size={13} />
                  </button>
                </div>
              </div>
              <div className="group-member-list">
                {active.members.map((m) => {
                  const a = AGENTS[m.agentKey]
                  const duty = memberDuty(m.role, m.agentKey)
                  return (
                    <div className="group-member-row" key={m.agentKey} title={`${m.role} · ${duty}`}>
                      <AgentAvatar short={a?.short || '?'} gradient={a?.gradient || '#5b67e8'} size={30} />
                      <div className="group-member-main">
                        <div className="group-member-name">
                          {m.role}
                          <span className="group-member-engine">{a?.name || m.agentKey}</span>
                        </div>
                        <div className="group-member-duty">{duty}</div>
                      </div>
                      <span className="group-online" />
                      {active.members.length > 2 ? (
                        <button
                          type="button"
                          className="group-member-remove"
                          title="移出群聊"
                          disabled={busy || active.running}
                          onClick={() => removeMember(m.agentKey)}
                        >
                          <Icon name="close" size={11} />
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
              <button
                type="button"
                className="btn small full group-add-btn"
                disabled={busy || active.running}
                onClick={() => setInviteOpen(true)}
              >
                <Icon name="plus" size={12} />
                添加岗位
              </button>
              <div className="group-info-card">
                <div className="group-info-title">
                  <span>共识</span>
                  <small>{active.consensus.agreed.length} 条</small>
                </div>
                <ul className="group-consensus">
                  {active.consensus.agreed.length ? (
                    active.consensus.agreed.map((x) => (
                      <li key={x}>
                        <Icon name="check" size={11} />
                        <span>{x}</span>
                      </li>
                    ))
                  ) : (
                    <li className="group-empty-li">暂无已确认共识，可点击「总结本轮」生成</li>
                  )}
                </ul>
              </div>
              <div className="group-info-card open">
                <div className="group-info-title">
                  <span>待确认</span>
                  <small>{active.consensus.open.length} 条</small>
                </div>
                <ul className="group-consensus">
                  {active.consensus.open.length ? (
                    active.consensus.open.map((x) => (
                      <li key={x}>
                        <Icon name="chevron" size={11} />
                        <span>{x}</span>
                      </li>
                    ))
                  ) : (
                    <li className="group-empty-li">暂无待确认事项</li>
                  )}
                </ul>
              </div>
              <div className="group-info-note">
                <Icon name="shield" size={13} />
                <span>
                  <b>只属于当前群聊</b>
                  成员共享本轮讨论；不会写入其他会话的上下文。
                </span>
              </div>
            </aside>
            ) : (
              <aside className="group-rail group-rail-right" id="groupInfoRail" aria-label="成员与摘要已收起">
                <button
                  type="button"
                  className="group-rail-btn is-right"
                  id="groupInfoExpand"
                  title="展开成员与摘要"
                  aria-label="展开成员与摘要"
                  aria-expanded="false"
                  aria-controls="groupInfoPanel"
                  onClick={() => setGroupSideOpen('right', true)}
                >
                  <Icon name="chevron" size={14} />
                </button>
                <span className="group-rail-label">成员与摘要</span>
                <span className="group-rail-count" title={`${active.members.length} 个岗位`}>
                  {active.members.length}
                </span>
              </aside>
            )}
          </div>
        )}
      </div>

      {inviteOpen && active ? (
        <div className="modal-layer" onClick={(e) => e.target === e.currentTarget && setInviteOpen(false)}>
          <div className="modal-card group-invite-modal">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="team" size={17} />
              </span>
              <div>
                <div className="modal-title">添加岗位到群聊</div>
                <div className="modal-sub">
                  {active.name} · 新成员会共享本群后续讨论
                </div>
              </div>
              <button type="button" className="icon-btn" onClick={() => setInviteOpen(false)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="group-invite-body">
              {candidates.length ? (
                candidates.map((candidate) => {
                  const a = AGENTS[candidate.agentKey]
                  return (
                    <button
                      type="button"
                      className="group-invite-row"
                      key={candidate.role}
                      disabled={busy}
                      onClick={() => addMember(candidate.role, candidate.agentKey)}
                    >
                      <AgentAvatar short={a.short} gradient={a.gradient} size={34} />
                      <span className="group-invite-main">
                        <b>{candidate.role}</b>
                        <small>{a.name} · {candidate.capability}</small>
                      </span>
                      <span className="group-invite-add">
                        <Icon name="plus" size={12} />
                        添加
                      </span>
                    </button>
                  )
                })
              ) : (
                <div className="group-empty-li">所有研发岗位都已在本群中。</div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {newOpen ? (
        <div className="modal-layer" onClick={(e) => e.target === e.currentTarget && setNewOpen(false)}>
          <div className="modal-card group-new-modal">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="plus" size={17} />
              </span>
              <div>
                <div className="modal-title">新建研发群聊</div>
                <div className="modal-sub">按引擎能力自动拉入产品研发岗位；可增删岗位或调整岗位对应的引擎。</div>
              </div>
              <button type="button" className="icon-btn" onClick={() => setNewOpen(false)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="group-new-body">
              <div className="field">
                <div className="field-label">
                  群聊名称 <small>{(newName || '').length}/30</small>
                </div>
                <input
                  className="input"
                  maxLength={30}
                  placeholder="例如：登录页评审群"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="field-label">讨论议题</div>
                <input
                  className="input"
                  maxLength={60}
                  placeholder="这轮想一起解决什么？"
                  value={newTopic}
                  onChange={(e) => setNewTopic(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="field-label">
                  研发岗位 <small>已选 {newMembers.length} 个岗位</small>
                </div>
                <div className="group-new-roles">
                  {GROUP_ROLE_PRESETS.map((preset) => {
                    const selected = newMembers.find((m) => m.role === preset.role)
                    const a = AGENTS[selected?.agentKey || preset.agentKey]
                    return (
                      <div className={`group-new-role ${selected ? 'on' : ''}`} key={preset.role}>
                        <button type="button" className="group-new-role-head" onClick={() => toggleRole(preset.role)}>
                          <AgentAvatar short={a.short} gradient={a.gradient} size={28} />
                          <span className="group-new-role-main">
                            <b>{preset.role}</b>
                            <small>{preset.capability}</small>
                          </span>
                          <Icon name={selected ? 'check' : 'plus'} size={11} />
                        </button>
                        {selected ? (
                          <select
                            className="group-role-engine"
                            value={selected.agentKey}
                            onChange={(e) => setRoleEngine(preset.role, e.target.value as AgentKey)}
                          >
                            {AGENT_KEYS.map((key) => (
                              <option
                                key={key}
                                value={key}
                                disabled={newMembers.some((m) => m.role !== preset.role && m.agentKey === key)}
                              >
                                {AGENTS[key].name}
                              </option>
                            ))}
                          </select>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setNewOpen(false)}>
                取消
              </button>
              <button type="button" className="btn primary" disabled={busy} onClick={createGroup}>
                <Icon name="team" size={13} />
                创建群聊
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {previewAttachment?.dataUrl ? (
        <div
          className="group-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setPreviewAttachment(null)}
        >
          <div className="group-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="group-lightbox-head">
              <div className="group-lightbox-title">
                <b>{previewAttachment.name}</b>
                <span>{formatAttachmentSize(previewAttachment.size)}</span>
              </div>
              <div className="group-lightbox-actions">
                {previewAttachment.path ? (
                  <button type="button" className="btn small" onClick={() => void openAttachment(previewAttachment)}>
                    <Icon name="file" size={12} />
                    打开原文件
                  </button>
                ) : null}
                <button
                  type="button"
                  className="icon-btn"
                  title="关闭预览 (Esc)"
                  aria-label="关闭图片预览"
                  onClick={() => setPreviewAttachment(null)}
                >
                  <Icon name="close" size={17} />
                </button>
              </div>
            </div>
            <div className="group-lightbox-img">
              <img src={previewAttachment.dataUrl} alt={previewAttachment.name} />
            </div>
          </div>
        </div>
      ) : null}
    </main>
  )
}

function GroupAttachments({
  attachments,
  onPreviewImage,
  onOpenFile
}: {
  attachments: GroupChatAttachment[]
  onPreviewImage: (attachment: GroupChatAttachment) => void
  onOpenFile: (attachment: GroupChatAttachment) => void
}): React.JSX.Element | null {
  const [broken, setBroken] = useState<Record<string, boolean>>({})
  const images = attachments.filter((a) => a.kind === 'image' && Boolean(a.dataUrl) && !broken[a.id])
  const files = attachments.filter((a) => !images.some((img) => img.id === a.id))
  if (images.length === 0 && files.length === 0) return null
  return (
    <div className="group-attachments">
      {images.length > 0 ? (
        <div className={`group-attach-images ${images.length > 1 ? 'multi' : 'single'}`}>
          {images.map((a) => (
            <button
              type="button"
              key={a.id}
              className="group-attach-image"
              title={`${a.name}${a.size ? ` · ${formatAttachmentSize(a.size)}` : ''} · 点击查看大图`}
              onClick={() => onPreviewImage(a)}
            >
              <img
                src={a.dataUrl}
                alt={a.name}
                onError={() => setBroken((prev) => ({ ...prev, [a.id]: true }))}
              />
              <span className="group-attach-image-name">{a.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="group-attach-files">
          {files.map((a) => (
            <button
              type="button"
              key={a.id}
              className="group-attach-file"
              title={`${a.name} · 点击打开原文件`}
              onClick={() => onOpenFile(a)}
            >
              <span className="group-attach-file-icon">
                <Icon name="file" size={16} />
              </span>
              <span className="group-attach-file-main">
                <b>{a.name}</b>
                <small>{formatAttachmentSize(a.size) || '附件'}</small>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function GroupMessage({
  m,
  onPreviewImage,
  onOpenFile
}: {
  m: GroupChatMessage
  onPreviewImage: (attachment: GroupChatAttachment) => void
  onOpenFile: (attachment: GroupChatAttachment) => void
}): React.JSX.Element {
  if (m.role === 'system') return <div className="group-system">{m.content}</div>
  if (m.role === 'user') {
    return (
      <div className="msg-user">
        <div className="group-msg-user-stack">
          {m.attachments?.length ? (
            <GroupAttachments attachments={m.attachments} onPreviewImage={onPreviewImage} onOpenFile={onOpenFile} />
          ) : null}
          {m.content ? <div className="bubble">{m.content}</div> : null}
        </div>
        <div className="user-avatar">林</div>
      </div>
    )
  }
  const a = m.agentKey ? AGENTS[m.agentKey] : null
  const duty = m.agentKey && m.roleLabel ? memberDuty(m.roleLabel, m.agentKey) : ''
  return (
    <div className="msg-assistant">
      <div className="msg-head group-msg-head">
        <AgentAvatar short={a?.short || '?'} gradient={a?.gradient || '#5b67e8'} size={27} radius={8} />
        <div className="group-msg-who">
          <div className="group-msg-title">
            <span className="msg-name">{m.roleLabel || '成员'}</span>
            {duty ? <span className="msg-duty" title={`岗位职责：${duty}`}>{duty}</span> : null}
          </div>
          <div className="group-msg-engine">{a?.name || m.agentKey || '引擎'}</div>
        </div>
        <span className="msg-time">{fmtTime(m.createdAt)}</span>
      </div>
      <div className="msg-body">
        <Markdown content={m.content} />
      </div>
    </div>
  )
}
