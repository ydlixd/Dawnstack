import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AttachmentRef,
  CloudAuditLog,
  CloudKbDoc,
  CloudKbSearchResult,
  CloudKbVersion,
  CloudKbVersionDetail,
  CloudComment,
  CloudMember,
  CloudShareLink,
  CloudSharedSession,
  CloudStatus,
  CloudSyncResult,
  CloudSyncState,
  CloudTeam,
  KbDocument,
  Session,
  Settings,
  WechatShareResult
} from '@shared/types'
import { IPC } from '@shared/ipc'
import { call, on } from '../api'
import { diffLines, diffStats, type DiffLine } from '@shared/diff'
import { useSessionStore } from '../stores/session.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { Icon } from './icons'
import { Highlight } from './Highlight'

/** 知识库导航节点已屏蔽：团队知识库区块（本地知识库共享 / 检索 / 引用到对话）暂不展示，底层服务与 IPC 保留。 */
const SHOW_TEAM_KB = false

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function splitTagInput(s: string): string[] {
  return s
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
}

export function TeamPage({ onNavigate }: { onNavigate?: (nav: 'chat') => void }): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const setComposerInsert = useUiStore((s) => s.setComposerInsert)
  const localSessions = useSessionStore((s) => s.sessions)
  const settings = useSettingsStore((s) => s.settings)
  const setSettings = useSettingsStore((s) => s.setSettings)
  const setSessions = useSessionStore((s) => s.setSessions)

  const [status, setStatus] = useState<CloudStatus | null>(null)
  const [baseUrl, setBaseUrl] = useState(settings?.cloud.baseUrl || 'http://localhost:8080')
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)

  const [teams, setTeams] = useState<CloudTeam[]>([])
  const [teamId, setTeamId] = useState<number | null>(null)
  const [newTeamName, setNewTeamName] = useState('')
  const [inviteCodeInput, setInviteCodeInput] = useState('')
  const [members, setMembers] = useState<CloudMember[]>([])
  const [addUsername, setAddUsername] = useState('')
  const [invite, setInvite] = useState('')

  const [sharedList, setSharedList] = useState<CloudSharedSession[]>([])
  const [shareSessionId, setShareSessionId] = useState('')
  const [detail, setDetail] = useState<CloudSharedSession | null>(null)
  const [comments, setComments] = useState<CloudComment[]>([])
  const [commentText, setCommentText] = useState('')
  const [linkPassword, setLinkPassword] = useState('')
  const [linkExpire, setLinkExpire] = useState(0)
  const [shareLink, setShareLink] = useState<CloudShareLink | null>(null)

  const [teamKbDocs, setTeamKbDocs] = useState<CloudKbDoc[]>([])
  const [localKbDocs, setLocalKbDocs] = useState<KbDocument[]>([])
  const [shareKbId, setShareKbId] = useState('')
  const [teamKbSelected, setTeamKbSelected] = useState<CloudKbDoc | null>(null)
  const [teamKbQuery, setTeamKbQuery] = useState('')
  const [teamKbResults, setTeamKbResults] = useState<CloudKbSearchResult[] | null>(null)
  const [teamKbVersions, setTeamKbVersions] = useState<CloudKbVersion[] | null>(null)
  const [teamKbVersionDetail, setTeamKbVersionDetail] = useState<CloudKbVersionDetail | null>(null)
  const [teamKbDiff, setTeamKbDiff] = useState<{ versionId: number; lines: DiffLine[] } | null>(null)
  const [teamKbEditing, setTeamKbEditing] = useState(false)
  const [kbEditTitle, setKbEditTitle] = useState('')
  const [kbEditContent, setKbEditContent] = useState('')
  const [kbEditTags, setKbEditTags] = useState('')
  const [kbEditNote, setKbEditNote] = useState('')
  const [kbSaving, setKbSaving] = useState(false)
  const [diffOnly, setDiffOnly] = useState(false)
  const [diffNav, setDiffNav] = useState(0)
  const [auditLogs, setAuditLogs] = useState<CloudAuditLog[]>([])
  const [auditFilter, setAuditFilter] = useState('')
  const [auditLoading, setAuditLoading] = useState(false)
  const [syncResult, setSyncResult] = useState<CloudSyncResult | null>(null)
  const [syncState, setSyncState] = useState<CloudSyncState | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [pendingFile, setPendingFile] = useState<{ fileId: string; filename: string; size: number; downloadUrl: string } | null>(null)
  const [uploading, setUploading] = useState(false)
  const detailIdRef = useRef<number | null>(null)

  useEffect(() => {
    const offState = on<CloudSyncState>(IPC.evtCloudSyncState, (st) => setSyncState(st))
    void call<CloudSyncState>(IPC.cloudSyncState)
      .then(setSyncState)
      .catch(() => undefined)
    const off = on<CloudComment>(IPC.evtCloudComment, (c) => {
      if (c.sharedSessionId !== detailIdRef.current) return
      setComments((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, c]))
    })
    return () => {
      offState()
      off()
      const cur = detailIdRef.current
      detailIdRef.current = null
      if (cur != null) void call(IPC.cloudUnsubscribeComments, { sharedId: cur }).catch(() => undefined)
    }
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const st = await call<CloudStatus>(IPC.cloudStatus)
      setStatus(st)
      setBaseUrl(st.baseUrl)
      return st
    } catch (e) {
      toast(errText(e))
      return null
    }
  }, [toast])

  const loadTeam = useCallback(
    async (id: number) => {
      setTeamId(id)
      setAuditFilter('')
      setAuditLogs([])
      setTeamKbDocs([])
      setTeamKbSelected(null)
      setTeamKbResults(null)
      setTeamKbVersions(null)
      setTeamKbVersionDetail(null)
      setTeamKbDiff(null)
      setTeamKbEditing(false)
      setTeamKbQuery('')
      const prevDetail = detailIdRef.current
      if (prevDetail != null) {
        detailIdRef.current = null
        void call(IPC.cloudUnsubscribeComments, { sharedId: prevDetail }).catch(() => undefined)
      }
      setDetail(null)
      setComments([])
      setPendingFile(null)
      setShareLink(null)
      setInvite('')
      try {
        const [ms, ss] = await Promise.all([
          call<CloudMember[]>(IPC.cloudMembers, { teamId: id }),
          call<CloudSharedSession[]>(IPC.cloudTeamSessions, { teamId: id })
        ])
        setMembers(ms)
        setSharedList(ss)
        // 非管理员查询审计会返回 403：静默忽略并清空列表
        void call<CloudAuditLog[]>(IPC.cloudAudit, { teamId: id, limit: 80 })
          .then((rows) => setAuditLogs(rows))
          .catch(() => setAuditLogs([]))
        void call<CloudKbDoc[]>(IPC.cloudKbList, { teamId: id })
          .then((rows) => setTeamKbDocs(rows))
          .catch(() => setTeamKbDocs([]))
        void call<KbDocument[]>(IPC.kbList)
          .then((rows) => setLocalKbDocs(rows))
          .catch(() => setLocalKbDocs([]))
      } catch (e) {
        toast(errText(e))
      }
    },
    [toast]
  )

  const loadAudit = async (id: number, action: string): Promise<void> => {
    setAuditLoading(true)
    try {
      const rows = await call<CloudAuditLog[]>(IPC.cloudAudit, { teamId: id, limit: 80, action: action || undefined })
      setAuditLogs(rows)
    } catch (e) {
      setAuditLogs([])
      toast(errText(e))
    } finally {
      setAuditLoading(false)
    }
  }

  const loadTeams = useCallback(
    async (preferId?: number) => {
      try {
        const list = await call<CloudTeam[]>(IPC.cloudTeams)
        setTeams(list)
        const next = preferId && list.some((t) => t.id === preferId) ? preferId : (list[0]?.id ?? null)
        if (next) await loadTeam(next)
        else {
          setTeamId(null)
          setMembers([])
          setSharedList([])
          setDetail(null)
        }
      } catch (e) {
        toast(errText(e))
      }
    },
    [loadTeam, toast]
  )

  useEffect(() => {
    void (async () => {
      const st = await refreshStatus()
      if (st && st.enabled && st.loggedIn) await loadTeams()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const enableCloud = async (): Promise<void> => {
    try {
      const next = await call<Settings>(IPC.settingsSet, { cloud: { enabled: true, baseUrl } })
      setSettings(next)
      setBaseUrl(next.cloud.baseUrl)
      await refreshStatus()
      toast('已开启云端服务')
    } catch (e) {
      toast(errText(e))
    }
  }

  const setAutoSync = async (enabled: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const cloud = settings?.cloud || { enabled: true, baseUrl, autoSync: false }
      const next = await call<Settings>(IPC.settingsSet, {
        cloud: { enabled: true, baseUrl: cloud.baseUrl || baseUrl, autoSync: enabled }
      })
      setSettings(next)
      setBaseUrl(next.cloud.baseUrl)
      setSyncState(await call<CloudSyncState>(IPC.cloudSyncState))
      toast(enabled ? '已开启自动同步（每 30 秒检查，失败自动重试）' : '已关闭自动同步')
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const submitAuth = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const st =
        authMode === 'login'
          ? await call<CloudStatus>(IPC.cloudLogin, { baseUrl, username, password })
          : await call<CloudStatus>(IPC.cloudRegister, { baseUrl, username, password, displayName: displayName || username })
      setStatus(st)
      setPassword('')
      const fresh = await call<Settings>(IPC.settingsGet)
      setSettings(fresh)
      toast(authMode === 'login' ? `已登录：${st.user?.displayName || st.user?.username}` : '注册成功并已登录')
      await loadTeams()
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const logout = async (): Promise<void> => {
    try {
      const st = await call<CloudStatus>(IPC.cloudLogout)
      setStatus(st)
      setTeams([])
      setTeamId(null)
      setMembers([])
      setSharedList([])
      setDetail(null)
      setSyncResult(null)
      toast('已退出云端登录')
    } catch (e) {
      toast(errText(e))
    }
  }

  const createTeam = async (): Promise<void> => {
    const name = newTeamName.trim()
    if (!name) return
    try {
      const t = await call<CloudTeam>(IPC.cloudCreateTeam, { name })
      setNewTeamName('')
      toast(`已创建团队：${t.name}`)
      await loadTeams(t.id)
    } catch (e) {
      toast(errText(e))
    }
  }

  const acceptInvite = async (): Promise<void> => {
    const code = inviteCodeInput.trim()
    if (!code) return
    try {
      const t = await call<CloudTeam>(IPC.cloudAcceptInvite, { code })
      setInviteCodeInput('')
      toast(`已加入团队：${t.name}`)
      await loadTeams(t.id)
    } catch (e) {
      toast(errText(e))
    }
  }

  const addMember = async (): Promise<void> => {
    if (!teamId || !addUsername.trim()) return
    try {
      await call<CloudMember>(IPC.cloudAddMember, { teamId, username: addUsername.trim(), role: 'MEMBER' })
      setAddUsername('')
      toast('已添加成员')
      await loadTeam(teamId)
    } catch (e) {
      toast(errText(e))
    }
  }

  const makeInvite = async (): Promise<void> => {
    if (!teamId) return
    try {
      const inv = await call<{ code: string; expiresAt: string }>(IPC.cloudCreateInvite, { teamId, role: 'MEMBER' })
      setInvite(inv.code)
      toast('邀请码已生成（24 小时内有效）')
    } catch (e) {
      toast(errText(e))
    }
  }

  const shareLocal = async (): Promise<void> => {
    if (!teamId || !shareSessionId) {
      toast('请选择要共享的本地会话')
      return
    }
    try {
      const s = await call<CloudSharedSession>(IPC.cloudShareSession, { teamId, sessionId: shareSessionId })
      toast(`已共享到团队：${s.title}`)
      await loadTeam(teamId)
      await openDetail(s)
    } catch (e) {
      toast(errText(e))
    }
  }

  const openDetail = async (s: CloudSharedSession): Promise<void> => {
    const prevDetail = detailIdRef.current
    if (prevDetail != null && prevDetail !== s.id) {
      void call(IPC.cloudUnsubscribeComments, { sharedId: prevDetail }).catch(() => undefined)
    }
    detailIdRef.current = s.id
    setDetail(s)
    setShareLink(null)
    setCommentText('')
    setPendingFile(null)
    void call(IPC.cloudSubscribeComments, { sharedId: s.id }).catch(() => undefined)
    if (!teamId) return
    try {
      const [d, cs] = await Promise.all([
        call<CloudSharedSession>(IPC.cloudTeamSession, { teamId, sharedId: s.id }),
        call<CloudComment[]>(IPC.cloudComments, { sharedId: s.id })
      ])
      setDetail(d)
      setComments(cs)
    } catch (e) {
      toast(errText(e))
    }
  }

  const refreshComments = async (): Promise<void> => {
    if (!detail) return
    try {
      setComments(await call<CloudComment[]>(IPC.cloudComments, { sharedId: detail.id }))
    } catch (e) {
      toast(errText(e))
    }
  }

  const sendComment = async (): Promise<void> => {
    if (!detail) return
    const text = commentText.trim()
    if (!text && !pendingFile) return
    const content = text + (pendingFile ? `${text ? '\n' : ''}📎 ${pendingFile.filename}：${pendingFile.downloadUrl}` : '')
    try {
      const c = await call<CloudComment>(IPC.cloudAddComment, { sharedId: detail.id, content })
      setComments((prev) => (prev.some((x) => x.id === c.id) ? prev : [...prev, c]))
      setCommentText('')
      setPendingFile(null)
    } catch (e) {
      toast(errText(e))
    }
  }

  const uploadAttachment = async (): Promise<void> => {
    if (uploading) return
    try {
      const files = await call<AttachmentRef[]>(IPC.dialogPickFiles)
      const first = files.find((f) => f.path)
      if (!first?.path) return
      setUploading(true)
      const res = await call<{ fileId: string; filename: string; size: number; downloadUrl: string }>(IPC.cloudUploadFile, {
        path: first.path
      })
      setPendingFile(res)
      toast(`附件已上传：${res.filename}`)
    } catch (e) {
      toast(errText(e))
    } finally {
      setUploading(false)
    }
  }

  const createLink = async (): Promise<void> => {
    if (!detail) return
    try {
      const link = await call<CloudShareLink>(IPC.cloudCreateShare, {
        sharedSessionId: detail.id,
        password: linkPassword || undefined,
        expiresInHours: linkExpire || undefined
      })
      setShareLink(link)
      toast('只读分享链接已创建')
    } catch (e) {
      toast(errText(e))
    }
  }

  const revokeLink = async (): Promise<void> => {
    if (!shareLink) return
    try {
      await call(IPC.cloudRevokeShare, { id: shareLink.id })
      setShareLink(null)
      toast('分享链接已撤销')
    } catch (e) {
      toast(errText(e))
    }
  }

  const copyLink = async (): Promise<void> => {
    if (!shareLink || !status) return
    const url = `${status.baseUrl}/api/v1/shares/${shareLink.token}`
    try {
      await navigator.clipboard.writeText(url)
      toast('已复制分享链接')
    } catch {
      toast(url)
    }
  }

  const shareLinkToWechat = async (): Promise<void> => {
    if (!shareLink || !status) return
    const url = `${status.baseUrl}/api/v1/shares/${shareLink.token}`
    try {
        const res = await call<WechatShareResult>(IPC.appShareWechat, { title: 'Dawnstack 会话分享链接', text: url })
      if (res.status === 'ready') toast('已调出微信转发界面，请选择分享对象后点击“粘贴到微信并发送”')
      else if (res.status === 'need_login') toast('微信未登录，请先在微信窗口登录后重新点击“分享到微信”')
      else if (res.status === 'not_installed') toast('未检测到本机微信，已复制分享链接，请手动粘贴发送')
      else toast(res.message || '分享到微信失败')
    } catch (e) {
      toast(errText(e))
    }
  }

  const refreshTeamKb = async (): Promise<void> => {
    if (!teamId) return
    try {
      setTeamKbDocs(await call<CloudKbDoc[]>(IPC.cloudKbList, { teamId }))
    } catch (e) {
      toast(errText(e))
    }
  }

  const shareLocalKb = async (): Promise<void> => {
    if (!teamId || !shareKbId) {
      toast('请选择要共享到团队的本地知识库文档')
      return
    }
    const doc = localKbDocs.find((d) => d.id === shareKbId)
    if (!doc) return
    try {
      const full = await call<KbDocument>(IPC.kbGet, { id: doc.id })
      const saved = await call<CloudKbDoc>(IPC.cloudKbSave, {
        teamId,
        title: full.title,
        content: full.content || '',
        tags: full.tags || []
      })
      toast(`已共享到团队知识库：${saved.title}`)
      await refreshTeamKb()
    } catch (e) {
      toast(errText(e))
    }
  }

  const deleteTeamKb = async (doc: CloudKbDoc): Promise<void> => {
    if (!teamId) return
    try {
      await call(IPC.cloudKbDelete, { teamId, docId: doc.id })
      if (teamKbSelected?.id === doc.id) setTeamKbSelected(null)
      setTeamKbResults((r) => (r ? r.filter((x) => x.id !== doc.id) : r))
      toast(`已删除团队文档：${doc.title}`)
      await refreshTeamKb()
    } catch (e) {
      toast(errText(e))
    }
  }

  const searchTeamKb = async (): Promise<void> => {
    if (!teamId) return
    const q = teamKbQuery.trim()
    if (!q) {
      setTeamKbResults(null)
      return
    }
    try {
      setTeamKbResults(await call<CloudKbSearchResult[]>(IPC.cloudKbSearch, { teamId, query: q, limit: 20 }))
    } catch (e) {
      toast(errText(e))
    }
  }

  const selectTeamKb = (doc: CloudKbDoc): void => {
    setTeamKbSelected(doc)
    setTeamKbVersions(null)
    setTeamKbVersionDetail(null)
    setTeamKbDiff(null)
    setTeamKbEditing(false)
    setDiffOnly(false)
  }

  const loadTeamKbVersions = async (doc: CloudKbDoc): Promise<void> => {
    if (!teamId) return
    try {
      const rows = await call<CloudKbVersion[]>(IPC.cloudKbVersions, { teamId, docId: doc.id })
      setTeamKbVersions(rows)
      setTeamKbVersionDetail(null)
      setTeamKbDiff(null)
    } catch (e) {
      toast(errText(e))
    }
  }

  const viewTeamKbVersion = async (v: CloudKbVersion): Promise<void> => {
    if (!teamId || !teamKbSelected) return
    try {
      setTeamKbVersionDetail(await call<CloudKbVersionDetail>(IPC.cloudKbVersion, { teamId, docId: teamKbSelected.id, versionId: v.id }))
    } catch (e) {
      toast(errText(e))
    }
  }

  const restoreTeamKbVersion = async (v: CloudKbVersion): Promise<void> => {
    if (!teamId || !teamKbSelected) return
    try {
      const updated = await call<CloudKbDoc>(IPC.cloudKbRestore, { teamId, docId: teamKbSelected.id, versionId: v.id })
      setTeamKbSelected(updated)
      toast(`已恢复到版本 #${v.id}：${v.title}`)
      await refreshTeamKb()
      await loadTeamKbVersions(updated)
    } catch (e) {
      toast(errText(e))
    }
  }

  const diffTeamKbVersion = async (v: CloudKbVersion): Promise<void> => {
    if (!teamId || !teamKbSelected) return
    try {
      const detail = await call<CloudKbVersionDetail>(IPC.cloudKbVersion, { teamId, docId: teamKbSelected.id, versionId: v.id })
      setTeamKbVersionDetail(null)
      setDiffOnly(false)
      setDiffNav(0)
      setTeamKbDiff({ versionId: v.id, lines: diffLines(detail.content, teamKbSelected.content) })
    } catch (e) {
      toast(errText(e))
    }
  }

  const updateKbPolicy = async (policy: 'ALL' | 'ADMIN_CREATOR'): Promise<void> => {
    if (!teamId) return
    try {
      const res = await call<{ kbEditPolicy: string }>(IPC.cloudKbPolicy, { teamId, policy })
      setTeams((prev) => prev.map((t) => (t.id === teamId ? { ...t, kbEditPolicy: res.kbEditPolicy } : t)))
      auditToastReset()
      toast(policy === 'ADMIN_CREATOR' ? '知识库权限已设为：仅管理员创建、创建者与管理员可编辑' : '知识库权限已设为：所有成员可编辑')
    } catch (e) {
      toast(errText(e))
    }
  }

  const auditToastReset = (): void => {
    // 权限变更后刷新审计列表（管理员可见）
    if (teamId) void loadAudit(teamId, auditFilter)
  }

  const startEditTeamKb = (): void => {
    if (!teamKbSelected) return
    setKbEditTitle(teamKbSelected.title)
    setKbEditContent(teamKbSelected.content)
    setKbEditTags((teamKbSelected.tags || []).join(', '))
    setKbEditNote('')
    setTeamKbEditing(true)
  }

  const saveEditTeamKb = async (): Promise<void> => {
    if (!teamId || !teamKbSelected || kbSaving) return
    if (!kbEditTitle.trim() || !kbEditContent.trim()) {
      toast('标题与正文不能为空')
      return
    }
    setKbSaving(true)
    try {
      const updated = await call<CloudKbDoc>(IPC.cloudKbSave, {
        teamId,
        id: teamKbSelected.id,
        title: kbEditTitle.trim(),
        content: kbEditContent,
        tags: splitTagInput(kbEditTags),
        note: kbEditNote.trim() || undefined
      })
      setTeamKbSelected(updated)
      setTeamKbEditing(false)
      toast(`已保存修改并生成新版本：${updated.title}`)
      await refreshTeamKb()
      if (teamKbVersions) await loadTeamKbVersions(updated)
    } catch (e) {
      toast(errText(e))
    } finally {
      setKbSaving(false)
    }
  }

  const saveTeamKbToLocal = async (doc: CloudKbDoc): Promise<void> => {
    try {
      await call<KbDocument>(IPC.kbAdd, {
        title: doc.title,
        content: doc.content,
        filename: `${doc.title}.md`,
        tags: doc.tags || []
      })
      toast(`已保存到本地知识库：${doc.title}`)
    } catch (e) {
      toast(errText(e))
    }
  }

  const referenceTeamKb = (title: string, content: string): void => {
    const text = `请参考以下团队知识库内容：\n\n【${title}】\n${content}\n\n`
    setComposerInsert({ text, ts: Date.now() })
    toast('已引用到对话输入框')
    onNavigate?.('chat')
  }

  const syncNow = async (): Promise<void> => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await call<CloudSyncResult>(IPC.cloudSyncNow)
      setSyncResult(res)
      const list = await call<Session[]>(IPC.sessionList, {})
      setSessions(list)
      toast('同步完成')
    } catch (e) {
      toast(errText(e))
    } finally {
      setSyncing(false)
    }
  }

  // ---------------- 渲染 ----------------

  if (!status) {
    return <div className="card">正在读取云端配置…</div>
  }

  if (!status.enabled) {
    return (
      <div className="card" style={{ maxWidth: 640 }}>
        <h3>开启云端协作（V1.2）</h3>
        <p style={{ fontSize: 12.5, color: '#5b6472', lineHeight: 1.8, marginBottom: 10 }}>
          云端服务由 Java 21 + Spring Boot 后端提供（默认地址 http://localhost:8080）。开启后可使用团队、共享会话、只读分享链接与多端同步；不开启时客户端全部核心功能不受影响。
        </p>
        <div className="form-row">
          <label>云端服务地址</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="text" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://localhost:8080" />
            <button className="btn primary" onClick={() => void enableCloud()}>
              开启云端
            </button>
          </div>
        </div>
        <div className="placeholder-note" style={{ textAlign: 'left', padding: 0 }}>
          云端账号由所连接服务的部署者初始化或提供；本客户端不内置默认云端账号。也可在下一步注册新账号（取决于服务端配置）。
        </div>
      </div>
    )
  }

  if (!status.loggedIn) {
    return (
      <div className="card" style={{ maxWidth: 520 }}>
        <h3>{authMode === 'login' ? '登录云端服务' : '注册云端账号'}</h3>
        <div className="form-row">
          <label>服务端地址</label>
          <input type="text" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </div>
        <div className="form-row">
          <label>用户名</label>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="请输入用户名" autoComplete="off" />
        </div>
        {authMode === 'register' && (
          <div className="form-row">
            <label>显示名称</label>
            <input type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如：张三" />
          </div>
        )}
        <div className="form-row">
          <label>密码</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={authMode === 'login' ? '请输入密码' : '至少 6 位'} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button className="btn primary" disabled={busy || !username || !password} onClick={() => void submitAuth()}>
            {busy ? '请稍候…' : authMode === 'login' ? '登录' : '注册并登录'}
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              setAuthMode(authMode === 'login' ? 'register' : 'login')
              setPassword('')
            }}
          >
            {authMode === 'login' ? '没有账号？注册' : '已有账号？登录'}
          </button>
        </div>
        <div className="placeholder-note" style={{ textAlign: 'left', padding: '10px 0 0' }}>
          账号由云端服务部署者提供，本客户端不内置默认账号或口令。请确认后端服务已启动并填写正确的服务端地址。
        </div>
      </div>
    )
  }

  const snapshotMessages = (detail?.snapshot as { messages?: unknown[] } | undefined)?.messages || []
  const currentTeam = teams.find((t) => t.id === teamId)
  const isTeamAdmin = currentTeam?.role === 'OWNER' || currentTeam?.role === 'ADMIN'
  const kbPolicy = currentTeam?.kbEditPolicy || 'ALL'

  return (
    <div className="cloud-grid">
      <div className="cloud-col">
        <div className="card">
          <h3>
            当前账号 <span className="more">{status.baseUrl}</span>
          </h3>
          <div className="kv">
            <span>用户</span>
            <span>
              {status.user?.displayName}（{status.user?.username}）
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button className="btn ghost" onClick={() => void logout()}>
              退出登录
            </button>
            <button className="btn ghost" onClick={() => void loadTeams(teamId ?? undefined)}>
              刷新
            </button>
          </div>
        </div>

        <div className="card" style={{ marginTop: 14 }}>
          <h3>
            我的团队 <span className="more">{teams.length} 个</span>
          </h3>
          {teams.length === 0 && <div className="placeholder-note" style={{ padding: '0 0 8px' }}>还没有加入任何团队</div>}
          {teams.map((t) => (
            <div
              key={t.id}
              className={`team-row clickable ${t.id === teamId ? 'sel' : ''}`}
              onClick={() => void loadTeam(t.id)}
            >
              <div className="team-av">{t.name.slice(0, 1)}</div>
              <div style={{ flex: 1 }}>
                <div className="team-name">{t.name}</div>
                <div className="team-role">
                  {t.role} · {t.memberCount} 人
                </div>
              </div>
              {t.id === teamId && <span className="tag">当前</span>}
            </div>
          ))}
          <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
            <input
              className="mini-input"
              type="text"
              placeholder="新团队名称"
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
            />
            <button className="btn primary" style={{ height: 30, fontSize: 12.5 }} onClick={() => void createTeam()}>
              创建
            </button>
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            <input
              className="mini-input"
              type="text"
              placeholder="输入邀请码加入团队"
              value={inviteCodeInput}
              onChange={(e) => setInviteCodeInput(e.target.value)}
            />
            <button className="btn ghost" style={{ height: 30, fontSize: 12.5 }} onClick={() => void acceptInvite()}>
              加入
            </button>
          </div>
        </div>

        {teamId && (
          <div className="card" style={{ marginTop: 14 }}>
            <h3>
              团队成员 <span className="more">{members.length} 人</span>
            </h3>
            {members.map((m) => (
              <div className="team-row" key={m.userId}>
                <div className="team-av">{m.displayName.slice(0, 1)}</div>
                <div style={{ flex: 1 }}>
                  <div className="team-name">{m.displayName}</div>
                  <div className="team-role">
                    {m.username} · {m.role}
                  </div>
                </div>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
              <input
                className="mini-input"
                type="text"
                placeholder="按用户名添加成员"
                value={addUsername}
                onChange={(e) => setAddUsername(e.target.value)}
              />
              <button className="btn primary" style={{ height: 30, fontSize: 12.5 }} onClick={() => void addMember()}>
                添加
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
              <button className="btn ghost" style={{ height: 30, fontSize: 12.5 }} onClick={() => void makeInvite()}>
                生成邀请码
              </button>
              {invite && (
                <span className="code-chip" onClick={() => void navigator.clipboard?.writeText(invite).then(() => toast('已复制邀请码'))}>
                  {invite}（点击复制）
                </span>
              )}
            </div>
          </div>
        )}
        {teamId && (teams.find((t) => t.id === teamId)?.role === 'OWNER' || teams.find((t) => t.id === teamId)?.role === 'ADMIN') && (
          <div className="card" style={{ marginTop: 14 }}>
            <h3>
              审计日志 <span className="more">{auditLogs.length} 条</span>
            </h3>
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              <select
                className="mini-input"
                value={auditFilter}
                onChange={(e) => {
                  setAuditFilter(e.target.value)
                  if (teamId) void loadAudit(teamId, e.target.value)
                }}
              >
                <option value="">全部操作</option>
                <option value="SHARE_ACCESS">分享访问</option>
                <option value="SHARE_CREATE">创建分享</option>
                <option value="SHARE_REVOKE">撤销分享</option>
                <option value="SESSION_SHARE">共享会话</option>
                <option value="COMMENT_ADD">发表评论</option>
                <option value="MEMBER_ADD">添加成员</option>
                <option value="MEMBER_REMOVE">移除成员</option>
                <option value="INVITE_CREATE">创建邀请码</option>
                <option value="INVITE_ACCEPT">接受邀请</option>
              </select>
              <button
                className="btn ghost"
                style={{ height: 30, fontSize: 12.5, flex: 'none' }}
                disabled={auditLoading}
                onClick={() => teamId && void loadAudit(teamId, auditFilter)}
              >
                {auditLoading ? '加载中…' : '刷新审计'}
              </button>
            </div>
            <div className="audit-list">
              {auditLogs.length === 0 && <div className="placeholder-note" style={{ padding: '6px 0' }}>暂无审计记录</div>}
              {auditLogs.map((log) => (
                <div key={log.id} className="audit-item">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={`audit-action ${log.action === 'SHARE_ACCESS' && (log.detail || '').includes('失败') ? 'bad' : ''}`}>
                      {log.action}
                    </span>
                    <span style={{ fontSize: 12.5, color: '#98a1b0', marginLeft: 'auto' }}>
                      {new Date(log.createdAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                  <div className="audit-detail">
                    {log.actorName ? `${log.actorName}：` : '访客：'}
                    {log.detail || '—'}
                    {log.ip ? `（${log.ip}）` : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="cloud-col cloud-col-main">
        <div className="card">
          <h3>
            多端同步 <span className="more">本地为主副本 · push → pull</span>
          </h3>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className="btn primary" disabled={syncing || !!syncState?.syncing} onClick={() => void syncNow()}>
              {syncing || syncState?.syncing ? '同步中…' : '立即同步'}
            </button>
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, marginLeft: 'auto', fontSize: 12.5, color: 'var(--muted)' }}>
              <span>自动同步</span>
              <span className="switch">
                <input type="checkbox" checked={settings?.cloud.autoSync === true} disabled={busy} onChange={(e) => void setAutoSync(e.target.checked)} />
                <span />
              </span>
            </label>
            {syncResult && (
              <span style={{ fontSize: 12.5, color: '#5b6472' }}>
                已推送 {syncResult.pushed} 项（冲突 {syncResult.conflicts}）· 拉取 {syncResult.pulled} 项 · 应用 {syncResult.applied} 项 · 跳过 {syncResult.skipped} 项 · 游标 {syncResult.cursor}
              </span>
            )}
          </div>
          <div style={{ fontSize: 12.5, color: '#6b7485', marginTop: 8, lineHeight: 1.7 }}>
            自动同步：{(syncState?.autoSync ?? settings?.cloud.autoSync) ? '已开启（每 30 秒检查，失败自动重试）' : '未开启'}
            {syncState?.lastSyncAt ? ` · 上次成功：${new Date(syncState.lastSyncAt).toLocaleString('zh-CN')}` : ''}
            {syncState?.pending ? ' · 存在待重试变更' : ''}
            {syncState?.lastError ? (
              <span style={{ color: '#e5484d' }}> · 最近错误：{syncState.lastError}</span>
            ) : null}
          </div>
        </div>

        <div className="card" style={{ marginTop: 14 }}>
          <h3>
            团队共享会话 <span className="more">{teamId ? `${sharedList.length} 个` : '请先选择团队'}</span>
          </h3>
          {teamId && (
            <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
              <select id="share-session-select" className="mini-input" value={shareSessionId} onChange={(e) => setShareSessionId(e.target.value)}>
                <option value="">选择本地会话共享到团队…</option>
                {localSessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}（{s.lastPreview.slice(0, 12)}）
                  </option>
                ))}
              </select>
              <button className="btn primary" style={{ height: 30, fontSize: 12.5, flex: 'none' }} onClick={() => void shareLocal()}>
                共享
              </button>
            </div>
          )}
          {sharedList.length === 0 && <div className="placeholder-note" style={{ padding: '0 0 6px' }}>暂无共享会话，选择本地会话共享给团队吧</div>}
          {sharedList.map((s) => (
            <div key={s.id} className={`team-row clickable ${detail?.id === s.id ? 'sel' : ''}`} onClick={() => void openDetail(s)}>
              <div className="kb-ico">
                <Icon name="chat" size={15} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="team-name">{s.title}</div>
                <div className="team-role">
                  {s.agentKey} · {s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-CN') : ''}
                </div>
              </div>
              <span className="tag">查看</span>
            </div>
          ))}
        </div>

        {/* 知识库节点已屏蔽：团队知识库区块（含本地知识库共享、引用到对话等入口）不再渲染。 */}
        {SHOW_TEAM_KB && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>
            团队知识库 <span className="more">{teamId ? `${teamKbDocs.length} 个文档 · 成员共享` : '请先选择团队'}</span>
          </h3>
          {teamId && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              {isTeamAdmin ? (
                <>
                  <span style={{ fontSize: 12.5, color: '#6b7485', flex: 'none' }}>编辑权限</span>
                  <select
                    className="mini-input"
                    style={{ maxWidth: 320 }}
                    value={kbPolicy}
                    onChange={(e) => void updateKbPolicy(e.target.value as 'ALL' | 'ADMIN_CREATOR')}
                  >
                    <option value="ALL">所有成员可新建与编辑</option>
                    <option value="ADMIN_CREATOR">仅管理员新建；创建者与管理员可编辑</option>
                  </select>
                </>
              ) : (
                <span style={{ fontSize: 12.5, color: '#8a93a3' }}>
                  编辑权限：{kbPolicy === 'ADMIN_CREATOR' ? '仅管理员新建；创建者与管理员可编辑' : '所有成员可新建与编辑'}
                </span>
              )}
            </div>
          )}
          {teamId && (
            <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
              <select className="mini-input" value={shareKbId} onChange={(e) => setShareKbId(e.target.value)}>
                <option value="">选择本地知识库文档共享到团队…</option>
                {localKbDocs.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
              <button className="btn primary" style={{ height: 30, fontSize: 12.5, flex: 'none' }} onClick={() => void shareLocalKb()}>
                共享到团队
              </button>
            </div>
          )}
          {teamKbDocs.length === 0 && <div className="placeholder-note" style={{ padding: '0 0 6px' }}>团队暂无知识库文档，可从本地知识库共享或由成员在团队中创建</div>}
          {teamKbDocs.map((d) => (
            <div key={d.id} className={`team-row clickable ${teamKbSelected?.id === d.id ? 'sel' : ''}`} onClick={() => selectTeamKb(d)}>
              <div className="kb-ico">
                <Icon name="kb" size={15} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="team-name">
                  {d.title}
                  {(d.tags || []).map((t) => (
                    <span key={t} className="tag-chip" style={{ marginLeft: 4 }}>
                      #{t}
                    </span>
                  ))}
                </div>
                <div className="team-role">
                  {d.createdByName} · {new Date(d.updatedAt).toLocaleString('zh-CN')}
                </div>
              </div>
              <button
                className="btn ghost"
                style={{ height: 24, fontSize: 12.5, flex: 'none' }}
                title="将该团队文档保存一份到本地知识库"
                onClick={(e) => {
                  e.stopPropagation()
                  void saveTeamKbToLocal(d)
                }}
              >
                存本地
              </button>
              <button
                className="btn ghost"
                style={{ height: 24, fontSize: 12.5, flex: 'none' }}
                onClick={(e) => {
                  e.stopPropagation()
                  referenceTeamKb(d.title, d.content)
                }}
              >
                引用
              </button>
              <button
                className="icon-btn"
                style={{ width: 24, height: 24 }}
                title="删除团队文档"
                onClick={(e) => {
                  e.stopPropagation()
                  void deleteTeamKb(d)
                }}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          ))}
          {teamKbSelected && (
            <div style={{ marginTop: 10, borderTop: '1px dashed var(--line)', paddingTop: 10 }}>
              {teamKbEditing ? (
                <div>
                  <div className="sub-title" style={{ marginBottom: 4 }}>编辑团队文档（保存后自动生成新版本）</div>
                  <input className="mini-input" style={{ width: '100%' }} type="text" placeholder="标题" value={kbEditTitle} onChange={(e) => setKbEditTitle(e.target.value)} />
                  <input
                    className="mini-input"
                    style={{ width: '100%', marginTop: 6 }}
                    type="text"
                    placeholder="标签（逗号或空格分隔）"
                    value={kbEditTags}
                    onChange={(e) => setKbEditTags(e.target.value)}
                  />
                  <textarea className="wf-prompt" style={{ marginTop: 6 }} rows={8} value={kbEditContent} onChange={(e) => setKbEditContent(e.target.value)} />
                  <input
                    className="mini-input"
                    style={{ width: '100%', marginTop: 6 }}
                    type="text"
                    placeholder="版本备注（可选，如：补充 TTL 说明）"
                    value={kbEditNote}
                    onChange={(e) => setKbEditNote(e.target.value)}
                  />
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button className="btn primary" disabled={kbSaving} onClick={() => void saveEditTeamKb()}>
                      {kbSaving ? '保存中…' : '保存修改'}
                    </button>
                    <button className="btn ghost" onClick={() => setTeamKbEditing(false)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                    <span style={{ fontWeight: 700 }}>{teamKbSelected.title}</span>
                    {(teamKbSelected.tags || []).map((t) => (
                      <span key={t} className="tag-chip">
                        #{t}
                      </span>
                    ))}
                    <button className="btn ghost" style={{ height: 26, fontSize: 12.5, marginLeft: 'auto' }} onClick={startEditTeamKb}>
                      编辑
                    </button>
                    <button className="btn ghost" style={{ height: 26, fontSize: 12.5 }} onClick={() => void loadTeamKbVersions(teamKbSelected)}>
                      历史版本
                    </button>
                    <button className="btn primary" style={{ height: 26, fontSize: 12.5 }} onClick={() => referenceTeamKb(teamKbSelected.title, teamKbSelected.content)}>
                      引用到对话
                    </button>
                  </div>
                  <div className="kb-content" style={{ maxHeight: 200 }}>{teamKbSelected.content}</div>
                </>
              )}
              {!teamKbEditing && teamKbVersions && (
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontSize: 12.5, color: '#6b7485', marginBottom: 4 }}>版本历史（最近 {teamKbVersions.length} 条，最多显示 20 条）</div>
                  {teamKbVersions.length === 0 && <div className="placeholder-note" style={{ padding: '4px 0' }}>暂无历史版本</div>}
                  {teamKbVersions.map((v) => (
                    <div key={v.id} className="kb-result" style={{ padding: '8px 10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="badge-soft">#{v.id}</span>
                        <span style={{ fontWeight: 600 }}>{v.title}</span>
                        {v.note && <span style={{ fontSize: 12.5, color: '#8a93a3' }}>{v.note}</span>}
                        <span style={{ fontSize: 12.5, color: '#98a1b0' }}>{v.savedByName} · {new Date(v.savedAt).toLocaleString('zh-CN')}</span>
                        <button className="btn ghost" style={{ height: 24, fontSize: 12.5, marginLeft: 'auto' }} onClick={() => void viewTeamKbVersion(v)}>
                          查看
                        </button>
                        <button className="btn ghost" style={{ height: 24, fontSize: 12.5 }} onClick={() => void diffTeamKbVersion(v)}>
                          对比当前
                        </button>
                        <button className="btn primary" style={{ height: 24, fontSize: 12.5 }} onClick={() => void restoreTeamKbVersion(v)}>
                          恢复
                        </button>
                      </div>
                      <div className="kb-snippet">{v.contentPreview}</div>
                    </div>
                  ))}
                  {teamKbVersionDetail && (
                    <div style={{ marginTop: 6 }}>
                      <div style={{ fontSize: 12.5, color: '#6b7485', marginBottom: 4 }}>版本 #{teamKbVersionDetail.id} 内容（{teamKbVersionDetail.title}）</div>
                      <div className="kb-content" style={{ maxHeight: 180 }}>{teamKbVersionDetail.content}</div>
                    </div>
                  )}
                  {teamKbDiff && (() => {
                    const st = diffStats(teamKbDiff.lines)
                    const changeIdx = teamKbDiff.lines.map((l, i) => (l.type === 'same' ? -1 : i)).filter((i) => i >= 0)
                    const nav = (delta: number): void => {
                      if (changeIdx.length === 0) return
                      const next = (diffNav + delta + changeIdx.length) % changeIdx.length
                      setDiffNav(next)
                      if (diffOnly) setDiffOnly(false)
                      setTimeout(() => {
                        document.getElementById(`diff-line-${changeIdx[next]}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
                      }, 0)
                    }
                    const focusIdx = changeIdx.length > 0 ? changeIdx[Math.min(diffNav, changeIdx.length - 1)] : -1
                    return (
                      <div style={{ marginTop: 6 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, color: '#6b7485', marginBottom: 4, flexWrap: 'wrap' }}>
                          <span>
                            版本 #{teamKbDiff.versionId} → 当前文档 差异：新增 {st.added} 行，删除 {st.removed} 行，未变 {st.same} 行
                          </span>
                          <button className="btn ghost" style={{ height: 22, fontSize: 12.5, marginLeft: 'auto' }} disabled={changeIdx.length === 0} onClick={() => nav(-1)}>
                            上一处
                          </button>
                          <button className="btn ghost" style={{ height: 22, fontSize: 12.5 }} disabled={changeIdx.length === 0} onClick={() => nav(1)}>
                            下一处
                          </button>
                          <span style={{ fontSize: 12.5, color: '#98a1b0' }}>
                            {changeIdx.length === 0 ? '0 / 0' : `${Math.min(diffNav, changeIdx.length - 1) + 1} / ${changeIdx.length}`}
                          </span>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', fontWeight: 400 }}>
                            <input type="checkbox" checked={diffOnly} onChange={(e) => setDiffOnly(e.target.checked)} />
                            <span>仅看差异</span>
                          </label>
                        </div>
                        <div className="diff-box">
                          {teamKbDiff.lines.map((l, idx) => {
                            if (diffOnly && l.type === 'same') return null
                            return (
                              <div key={idx} id={`diff-line-${idx}`} className={`diff-line ${l.type} ${idx === focusIdx && l.type !== 'same' ? 'focus' : ''}`}>
                                <span className="diff-no">{l.oldLine ?? ''}</span>
                                <span className="diff-no">{l.newLine ?? ''}</span>
                                <span className="diff-sign">{l.type === 'added' ? '+' : l.type === 'removed' ? '-' : ' '}</span>
                                <span className="diff-text">{l.text}</span>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              )}
            </div>
          )}
          {teamId && (
            <div style={{ marginTop: 12, borderTop: '1px dashed var(--line)', paddingTop: 10 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="mini-input"
                  type="text"
                  placeholder="检索团队知识（标题 ×5 / 标签 ×3 / 正文 ×1）"
                  value={teamKbQuery}
                  onChange={(e) => setTeamKbQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void searchTeamKb()
                  }}
                />
                <button className="btn primary" style={{ height: 30, fontSize: 12.5, flex: 'none' }} onClick={() => void searchTeamKb()}>
                  检索
                </button>
                {teamKbResults && (
                  <button
                    className="btn ghost"
                    style={{ height: 30, fontSize: 12.5, flex: 'none' }}
                    onClick={() => {
                      setTeamKbQuery('')
                      setTeamKbResults(null)
                    }}
                  >
                    清空
                  </button>
                )}
              </div>
              {teamKbResults && (
                <div style={{ marginTop: 8 }}>
                  <div style={{ fontSize: 12.5, color: '#6b7485', marginBottom: 4 }}>命中 {teamKbResults.length} 条</div>
                  {teamKbResults.map((r) => (
                    <div key={r.id} className="kb-result">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontWeight: 700 }}>
                          <Highlight text={r.title} query={teamKbQuery} />
                        </span>
                        <span className="badge-soft">相关度 {r.score}</span>
                        {(r.tags || []).map((t) => (
                          <span key={t} className="tag-chip">
                            #{t}
                          </span>
                        ))}
                        <button
                          className="btn ghost"
                          style={{ height: 24, fontSize: 12.5, marginLeft: 'auto' }}
                          onClick={() => {
                            const full = teamKbDocs.find((d) => d.id === r.id)
                            if (full) selectTeamKb(full)
                          }}
                        >
                          查看
                        </button>
                      </div>
                      <div className="kb-snippet">
                        <Highlight text={r.snippet} query={teamKbQuery} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        )}

        {detail && (
          <div className="card" style={{ marginTop: 14 }}>
            <h3>
              {detail.title} <span className="more">只读快照 · {snapshotMessages.length} 条消息</span>
            </h3>
            <div className="cloud-snapshot">
              {snapshotMessages.length === 0 && <div className="placeholder-note">该共享会话暂无消息</div>}
              {snapshotMessages.map((raw, i) => {
                const m = raw as Record<string, unknown>
                const isUser = m.role === 'user'
                return (
                  <div key={String(m.id || i)} className={`snap-item ${isUser ? 'user' : 'bot'}`}>
                    <div className="snap-role">{isUser ? '用户' : `Agent${m.model ? ' · ' + String(m.model) : ''}`}</div>
                    <div className="snap-content">{String(m.content || '')}</div>
                  </div>
                )
              })}
            </div>

            <div style={{ marginTop: 14, borderTop: '1px dashed var(--line)', paddingTop: 12 }}>
              <div className="sub-title">只读分享链接</div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
                <input
                  className="mini-input"
                  type="text"
                  placeholder="访问密码（可选）"
                  value={linkPassword}
                  onChange={(e) => setLinkPassword(e.target.value)}
                />
                <select className="mini-input" value={linkExpire} onChange={(e) => setLinkExpire(Number(e.target.value))}>
                  <option value={0}>永不过期</option>
                  <option value={1}>1 小时后过期</option>
                  <option value={24}>24 小时后过期</option>
                </select>
                <button className="btn primary" style={{ height: 30, fontSize: 12.5 }} onClick={() => void createLink()}>
                  生成分享链接
                </button>
              </div>
              {shareLink && (
                <div className="share-link-box">
                  <span>
                    {status.baseUrl}/api/v1/shares/{shareLink.token}
                    {shareLink.expiresAt ? `（${new Date(shareLink.expiresAt).toLocaleString('zh-CN')} 过期）` : ''}
                  </span>
                  <button className="btn wechat" style={{ height: 26, fontSize: 12.5 }} onClick={() => void shareLinkToWechat()}>
                    分享到微信
                  </button>
                  <button className="btn ghost" style={{ height: 26, fontSize: 12.5 }} onClick={() => void copyLink()}>
                    复制
                  </button>
                  <button className="btn ghost" style={{ height: 26, fontSize: 12.5, color: '#e5484d' }} onClick={() => void revokeLink()}>
                    撤销
                  </button>
                </div>
              )}
            </div>

            <div style={{ marginTop: 14, borderTop: '1px dashed var(--line)', paddingTop: 12 }}>
              <div className="sub-title">
                评论（{comments.length}）
                <button className="btn ghost" style={{ height: 24, fontSize: 12.5, marginLeft: 8 }} onClick={() => void refreshComments()}>
                  刷新
                </button>
              </div>
              <div className="comment-list">
                {comments.length === 0 && <div className="placeholder-note" style={{ padding: '6px 0' }}>还没有评论</div>}
                {comments.map((c) => (
                  <div key={c.id} className="comment-item">
                    <div className="comment-head">
                      <span className="team-av" style={{ width: 22, height: 22, fontSize: 10.5 }}>
                        {c.authorName.slice(0, 1)}
                      </span>
                      <span style={{ fontWeight: 600 }}>{c.authorName}</span>
                      <span style={{ color: '#98a1b0', fontSize: 12.5 }}>{new Date(c.createdAt).toLocaleString('zh-CN')}</span>
                    </div>
                    <div className="comment-body">{c.content}</div>
                  </div>
                ))}
              </div>
              {pendingFile && (
                <div className="attach-chips" style={{ marginTop: 8 }}>
                  <span className="attach-chip">
                    📎 {pendingFile.filename}（{(pendingFile.size / 1024).toFixed(1)} KB）
                    <button onClick={() => setPendingFile(null)}>×</button>
                  </span>
                </div>
              )}
              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                <button
                  className="btn ghost"
                  style={{ height: 30, fontSize: 12.5, flex: 'none' }}
                  disabled={uploading}
                  title="选择文件并上传到云端，随评论一起发送"
                  onClick={() => void uploadAttachment()}
                >
                  {uploading ? '上传中…' : '上传附件'}
                </button>
                <input
                  className="mini-input"
                  type="text"
                  placeholder="写下评论…"
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void sendComment()
                  }}
                />
                <button className="btn primary" style={{ height: 30, fontSize: 12.5 }} onClick={() => void sendComment()}>
                  发送
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
