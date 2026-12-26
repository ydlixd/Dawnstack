import { useEffect, useLayoutEffect, useState } from 'react'
import MarkdownIt from 'markdown-it'
import { AGENTS, AGENT_KEYS, resolveAgentManifest } from '@shared/agents'
import { customModelsForAgent } from '@shared/models'
import type { AgentKey, AgentStatus, ProbeReport, Session, Settings, WechatShareResult } from '@shared/types'
import { IPC } from '@shared/ipc'
import { getRunMode, RUN_MODES, type RunModeDef } from '@shared/modes'
import { call } from '../api'
import { useAgentStore } from '../stores/agent.store'
import { useChatStore } from '../stores/chat.store'
import { useSessionStore } from '../stores/session.store'
import { useSettingsStore } from '../stores/settings.store'
import { useUiStore } from '../stores/ui.store'
import { AgentAvatar, BrandLogo, Icon } from './icons'
import { NewSessionModal } from './NewSessionModal'
import { ProvenancePanel } from './ProvenancePanel'
import { PermissionIcon } from './PermissionIcon'

function ModalShell({
  title,
  children,
  footer,
  width,
  maxHeight,
  hideHeader
}: {
  title?: string
  children: React.ReactNode
  footer?: React.ReactNode
  width?: number
  maxHeight?: number
  hideHeader?: boolean
}): React.JSX.Element {
  const closeModal = useUiStore((s) => s.closeModal)
  return (
    <div className="mask show" onMouseDown={(e) => e.target === e.currentTarget && closeModal()}>
      <div className="modal" style={width || maxHeight ? { ...(width ? { width } : {}), ...(maxHeight ? { maxHeight } : {}) } : undefined}>
        {!hideHeader && (
          <div className="modal-head">
            {title ? <h3>{title}</h3> : <span />}
            <button className="icon-btn" onClick={closeModal}>
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
        <div className={`modal-body${hideHeader ? ' no-head' : ''}`}>{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

function EnvModal(): React.JSX.Element {
  const statuses = useAgentStore((s) => s.statuses)
  const setStatus = useAgentStore((s) => s.setStatus)
  const closeModal = useUiStore((s) => s.closeModal)
  const toast = useUiStore((s) => s.toast)
  const [checking, setChecking] = useState(false)
  const [installingKey, setInstallingKey] = useState<string | null>(null)
  const [probeKey, setProbeKey] = useState<string | null>(null)
  const [probeReport, setProbeReport] = useState<ProbeReport | null>(null)
  const settings = useSettingsStore((st) => st.settings)
  const setSettings = useSettingsStore((st) => st.setSettings)

  const setCustomPath = async (key: AgentKey): Promise<void> => {
    try {
      const files = await call<{ name: string; path?: string }[]>(IPC.dialogPickFiles)
      const first = files.find((f) => f.path)
      if (!first?.path) return
      const prev = settings?.customAgentPaths || {}
      const next = await call<Settings>(IPC.settingsSet, { customAgentPaths: { ...prev, [key]: first.path } })
      setSettings(next)
      toast(`已设置 ${AGENTS[key].name} 可执行文件路径，正在重新检测…`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '设置路径失败')
    }
  }

  const clearCustomPath = async (key: AgentKey): Promise<void> => {
    try {
      const prev = { ...(settings?.customAgentPaths || {}) }
      delete prev[key]
      const next = await call<Settings>(IPC.settingsSet, { customAgentPaths: prev })
      setSettings(next)
      toast(`已清除 ${AGENTS[key].name} 自定义路径`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '清除失败')
    }
  }

  const runProbe = async (key: AgentKey): Promise<void> => {
    setProbeKey(key)
    try {
      const rep = await call<ProbeReport>(IPC.agentProbe, { agentKey: key })
      setProbeReport(rep)
    } catch (e) {
      toast(e instanceof Error ? e.message : '协议探测失败')
    } finally {
      setProbeKey(null)
    }
  }

  const installAgent = async (key: AgentKey): Promise<void> => {
    if (installingKey) return
    setInstallingKey(key)
    toast(`正在下载安装 ${AGENTS[key].name} 到 ${settings?.agentInstallDir || '用户目录下的 Dawnstack/agents'}…`)
    try {
      const res = await call<{ path: string; dir: string; settings: Settings }>(IPC.agentInstall, { agentKey: key })
      setSettings(res.settings)
      toast(`已安装 ${AGENTS[key].name}：${res.path}`)
    } catch (e) {
      toast(e instanceof Error ? e.message : '下载安装失败')
    } finally {
      setInstallingKey(null)
    }
  }

  const recheck = async (): Promise<void> => {
    setChecking(true)
    try {
      const list = await call<AgentStatus[]>(IPC.agentHealthCheck, {})
      list.forEach(setStatus)
      try {
        const next = await call<Settings>(IPC.settingsGet)
        setSettings(next)
      } catch {
        // ignore
      }
      toast('环境检测完成')
    } catch (e) {
      toast(e instanceof Error ? e.message : '检测失败')
    } finally {
      setChecking(false)
    }
  }

  return (
    <ModalShell
      title="环境检测"
      width={1080}
      footer={
        <>
          <button className="btn ghost" onClick={closeModal}>
            关闭
          </button>
          <button className="btn primary" disabled={checking} onClick={() => void recheck()}>
            {checking ? '检测中…' : '重新检测'}
          </button>
        </>
      }
    >
      <div style={{ fontSize: 12.5, color: '#6b7485', marginBottom: 6 }}>
        启动时自动检测本机已安装的引擎并自动设置路径；未安装的引擎可点击“下载”自动下载并安装到指定目录。
      </div>
      <div className="env-grid">
        {AGENT_KEYS.map((k) => {
          const a = AGENTS[k]
          const st = statuses[k]
          const installed = !!st && st.online && (!st.simulated || (st.reason === 'PRESET_APP' && !!st.path))
          const customPath = settings?.customAgentPaths?.[k]
          const desc = installed
            ? st?.reason === 'PRESET_APP'
              ? `预置应用：${st.path || a.command}（已就绪）`
              : `可执行文件：${st?.path || '-'}${st?.version ? ` · ${st.version}` : ''}${customPath ? '（已设置路径）' : ''}`
            : '未检测到本机 CLI，可点击“下载”自动安装'
          return (
            <div className="env-row" key={k} data-agent={k}>
              <AgentAvatar short={a.short} gradient={a.gradient} size={24} radius={7} status="none" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="env-name" style={{ fontWeight: 600, fontSize: 12.5 }}>{a.name}</div>
                <div className="env-desc" title={installed ? st?.path || desc : desc}>{desc}</div>
              </div>
              <span className={`tag ${installed ? '' : 'warn'}`}>{installed ? '可用' : '未安装'}</span>
              {!installed ? (
                <button
                  className="btn ghost"
                  id={`envDownload-${k}`}
                  style={{ height: 24, fontSize: 12.5, padding: '0 8px', flex: 'none' }}
                  disabled={installingKey !== null}
                  title={a.install ? '自动下载并安装到指定目录' : '该引擎暂无一键安装包，可手动设置路径'}
                  onClick={() => void installAgent(k)}
                >
                  {installingKey === k ? '下载中…' : '下载'}
                </button>
              ) : null}
              {installed && customPath ? (
                <button className="btn ghost" style={{ height: 24, fontSize: 12.5, padding: '0 7px', flex: 'none' }} title="清除自定义路径" onClick={() => void clearCustomPath(k)}>
                  清除
                </button>
              ) : null}
              <button className="btn ghost" style={{ height: 24, fontSize: 12.5, padding: '0 7px', flex: 'none' }} title="手动指定该 Agent 的可执行文件路径" onClick={() => void setCustomPath(k)}>
                设置路径
              </button>
              {installed ? (
                <button
                  className="btn ghost"
                  style={{ height: 24, fontSize: 12.5, padding: '0 7px', flex: 'none' }}
                  disabled={probeKey !== null}
                  title="以非交互方式调用该 CLI 并分析输出协议（NDJSON / 纯文本）"
                  onClick={() => void runProbe(k)}
                >
                  {probeKey === k ? '探测中…' : '探测'}
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
      {probeReport && (
        <div className="probe-box">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <span style={{ fontWeight: 700, color: '#1f2530' }}>
              协议探测结果 · {AGENTS[probeReport.agentKey]?.name || probeReport.agentKey}
            </span>
            <button className="icon-btn" style={{ width: 22, height: 22, marginLeft: 'auto' }} onClick={() => setProbeReport(null)}>
              <Icon name="close" size={12} />
            </button>
          </div>
          <div style={{ color: '#0b5e57', fontWeight: 600 }}>{probeReport.verdict}</div>
          {!probeReport.simulated && (
            <>
              <div style={{ marginTop: 4, wordBreak: 'break-all' }}>
                命令：{probeReport.cmd} {(probeReport.args || []).join(' ')}
              </div>
              <div>
                耗时 {probeReport.durationMs} ms · 退出码 {String(probeReport.exitCode)} · stdout {probeReport.stdoutLines} 行（JSON {probeReport.jsonLines} / 文本 {probeReport.textLines} / 未知 JSON {probeReport.unknownJson}）
              </div>
              <div>
                session {probeReport.counts.session} · thinking {probeReport.counts.thinking} · tool_started {probeReport.counts.tool_started} · tool_finished {probeReport.counts.tool_finished} · text {probeReport.counts.text} · completed {probeReport.counts.completed} · failed {probeReport.counts.failed}
              </div>
              {probeReport.sampleLines.length > 0 && (
                <pre className="probe-sample">{probeReport.sampleLines.join('\n')}</pre>
              )}
              {probeReport.stderrPreview.length > 0 && (
                <pre className="probe-sample" style={{ color: '#b45309' }}>stderr:{'\n'}{probeReport.stderrPreview.join('\n')}</pre>
              )}
            </>
          )}
        </div>
      )}
      <div style={{ marginTop: 10, fontSize: 12.5, color: '#5b6472', lineHeight: 1.6 }}>
         提示：下载安装位置为 {settings?.agentInstallDir || '用户目录下的 Dawnstack/agents'}（每个引擎独立子目录）；安装完成后会自动写入可执行文件路径并重新检测。点击“设置路径”可手动指定本机已安装的可执行文件。
      </div>
    </ModalShell>
  )
}

function UpdateModal(): React.JSX.Element {
  const closeModal = useUiStore((s) => s.closeModal)
  const toast = useUiStore((s) => s.toast)
  const appVersion = useAgentStore((s) => s.appVersion || '1.0.0')
  const [result, setResult] = useState<{ status: string; currentVersion: string; latestVersion?: string; notes?: string; url?: string; publishedAt?: string; message?: string; type?: string } | null>(null)
  const [checking, setChecking] = useState(true)
  const [downloading, setDownloading] = useState(false)
  const [downloaded, setDownloaded] = useState<{ ok: boolean; path?: string; size?: number; message?: string } | null>(null)

  const runCheck = async (): Promise<void> => {
    setChecking(true)
    setResult(null)
    setDownloaded(null)
    try {
      const res = await call<{ status: string; currentVersion: string; latestVersion?: string; notes?: string; url?: string; publishedAt?: string; message?: string; type?: string }>(IPC.appUpdateCheck, {})
      setResult(res)
    } catch (e) {
      setResult({ status: 'error', currentVersion: appVersion, message: e instanceof Error ? e.message : '检查更新失败' })
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    void runCheck()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const download = async (): Promise<void> => {
    if (downloading) return
    setDownloading(true)
    try {
      const res = await call<{ ok: boolean; path?: string; size?: number; message?: string }>(IPC.appUpdateDownload)
      setDownloaded(res)
      toast(res.ok ? '更新包下载完成' : res.message || '下载失败')
    } catch (e) {
      const message = e instanceof Error ? e.message : '下载失败'
      setDownloaded({ ok: false, message })
      toast(message)
    } finally {
      setDownloading(false)
    }
  }

  const openInstaller = async (): Promise<void> => {
    if (!downloaded?.path) return
    try {
      await call(IPC.appOpenPath, downloaded.path)
    } catch {
      toast(downloaded.path)
    }
  }

  return (
    <ModalShell
      title="检查更新"
      width={560}
      footer={
        <>
          <button className="btn ghost" onClick={() => void runCheck()} disabled={checking || downloading}>
            {checking ? '检测中…' : '重新检查'}
          </button>
          {result?.status === 'available' && !downloaded?.ok && (
            <button className="btn primary" id="btnDownloadUpdate" onClick={() => void download()} disabled={downloading}>
              {downloading ? '正在下载更新包…' : '下载更新包'}
            </button>
          )}
          {downloaded?.ok && (
            <button className="btn primary" id="btnOpenUpdate" onClick={() => void openInstaller()}>
              打开更新包
            </button>
          )}
          <button className="btn ghost" onClick={closeModal}>
            关闭
          </button>
        </>
      }
    >
      <div className="kv">
        <span>当前版本</span>
        <span>v{appVersion}</span>
      </div>
      {checking && <div className="update-status">正在检查更新…</div>}
      {!checking && result && (
        <>
          {result.status === 'available' && (
            <>
              <div className="update-banner ok">发现新版本 v{result.latestVersion}{result.type === 'incremental' ? '（增量更新包）' : ''}</div>
              {result.publishedAt && <div className="kv"><span>发布时间</span><span>{result.publishedAt}</span></div>}
              {result.notes && <div className="update-notes">{result.notes}</div>}
            </>
          )}
          {result.status === 'latest' && <div className="update-banner ok">{result.message || `当前已是最新版本 v${result.currentVersion}`}</div>}
          {result.status === 'not_configured' && (
            <div className="update-banner warn">尚未配置更新源地址。请检查更新服务配置，或设置受信任的默认更新清单后再试。</div>
          )}
          {result.status === 'error' && <div className="update-banner err">{result.message || '检查更新失败'}</div>}
        </>
      )}
      {downloaded && !downloaded.ok && <div className="update-banner err">{downloaded.message || '下载失败'}</div>}
      {downloaded?.ok && (
        <div className="update-banner ok">
          更新包已下载{downloaded.size ? `（${(downloaded.size / 1024 / 1024).toFixed(1)} MB）` : ''}：{downloaded.path}
        </div>
      )}
    </ModalShell>
  )
}

function AboutModal(): React.JSX.Element {
  const closeModal = useUiStore((s) => s.closeModal)
  const appVersion = useAgentStore((s) => s.appVersion || '1.0.0')
  const year = new Date().getFullYear()
  return (
    <ModalShell
      width={760}
      maxHeight={720}
      hideHeader
      footer={
        <button className="btn primary" onClick={closeModal}>
          知道了
        </button>
      }
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 12 }}>
        <div style={{ width: 48, height: 48, borderRadius: 14, overflow: 'hidden', flex: 'none' }}>
          <BrandLogo size={48} />
        </div>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Dawnstack</div>
          <div style={{ fontSize: 12.5, color: '#8a93a3' }}>把多个 Agent，织进一个工作栈。</div>
        </div>
      </div>
      <div className="kv">
        <span>客户端版本</span>
        <span>V{appVersion}</span>
      </div>
      <ProvenancePanel />
      <div className="kv">
        <span>版权信息</span>
            <span>© {year} Dawnstack 贡献者 · Apache License 2.0</span>
      </div>
    </ModalShell>
  )
}

function ShareModal({ content, title }: { content: string; title?: string }): React.JSX.Element {
  const closeModal = useUiStore((s) => s.closeModal)
  const toast = useUiStore((s) => s.toast)
  const [sharingWechat, setSharingWechat] = useState(false)
  const [wechatStep, setWechatStep] = useState<'idle' | 'checking' | 'need_login'>('idle')

  const shareWechat = async (): Promise<void> => {
    if (sharingWechat) return
    setSharingWechat(true)
    setWechatStep('checking')
    try {
      const res = await call<WechatShareResult>(IPC.appShareWechat, { title, text: content })
      if (res.status === 'ready') {
        closeModal()
        toast('已调出微信转发界面，请选择分享对象后点击“粘贴到微信并发送”')
      } else if (res.status === 'need_login') {
        setWechatStep('need_login')
        toast(res.message || '微信未登录，请先扫码登录微信')
      } else if (res.status === 'not_installed') {
        setWechatStep('idle')
        toast('未检测到本机微信，已复制分享内容，请手动粘贴发送')
      } else {
        setWechatStep('idle')
        toast(res.message || '分享到微信失败')
      }
    } catch (e) {
      setWechatStep('idle')
      toast(e instanceof Error ? e.message : '分享到微信失败')
    } finally {
      setSharingWechat(false)
    }
  }

  const reopenWechat = async (): Promise<void> => {
    try {
      const res = await call<WechatShareResult>(IPC.appWechatOpen, {})
      if (res.status === 'ready') {
        closeModal()
        toast('已调出微信转发界面，请选择分享对象后点击“粘贴到微信并发送”')
      } else if (res.status === 'not_installed') {
        toast('未检测到本机微信')
      } else {
        toast(res.message || '请在弹出的微信窗口扫码登录')
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : '打开微信失败')
    }
  }

  useEffect(() => {
    if (wechatStep !== 'need_login') return undefined
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      if (cancelled) return
      try {
        const res = await call<WechatShareResult>(IPC.appWechatPoll, {})
        if (cancelled) return
        if (res.status === 'ready') {
          setWechatStep('idle')
          closeModal()
          toast('微信已登录，已调出微信转发界面，请选择分享对象后点击“粘贴到微信并发送”')
          return
        }
        if (res.status === 'not_installed') {
          setWechatStep('idle')
          toast('未检测到本机微信')
          return
        }
      } catch {
        // 继续轮询
      }
      if (!cancelled) timer = setTimeout(() => void tick(), 1500)
    }
    timer = setTimeout(() => void tick(), 1200)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [wechatStep, closeModal, toast])

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content)
      toast('已复制到剪贴板')
    } catch {
      toast('复制失败，请手动选择文本')
    }
  }
  const exportMd = (): void => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(title || 'dawnstack').replace(/[\\/:*?"<>|\s]+/g, '_')}-message.md`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    toast('已导出 Markdown 文件')
  }
  const exportWord = (): void => {
    const md = new MarkdownIt({ html: false, linkify: true, breaks: true })
    const safeTitle = (title || 'Dawnstack 分析文档').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c] || c))
    const body = md.render(content)
    const html = `<!DOCTYPE html><html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>${safeTitle}</title><style>body{font-family:"Microsoft YaHei",SimSun,sans-serif;font-size:11pt;line-height:1.75;color:#1f2530}h1{font-size:20pt}h2{font-size:15pt}h3{font-size:13pt}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:5px 8px;text-align:left}pre{background:#f5f6f8;border:1px solid #ddd;padding:8px;white-space:pre-wrap}code{font-family:Consolas,monospace}blockquote{border-left:3px solid #0f766e;margin:8px 0;padding:4px 10px;color:#5b6472}</style></head><body>${body}</body></html>`
    const blob = new Blob(['\ufeff', html], { type: 'application/msword;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(title || 'dawnstack').replace(/[\\/:*?"<>|\s]+/g, '_')}-message.doc`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    toast('已导出 Word 文档（.doc）')
  }
  return (
    <ModalShell
      title="分享消息"
      footer={
        <>
          <button
            className="btn wechat"
            id="btnShareWechat"
            disabled={sharingWechat || wechatStep === 'need_login'}
            onClick={() => void shareWechat()}
          >
            {wechatStep === 'checking' ? '正在打开微信…' : wechatStep === 'need_login' ? '等待微信登录…' : '分享到微信'}
          </button>
          <button className="btn ghost" onClick={closeModal}>
            取消
          </button>
          <button className="btn ghost" onClick={() => void copy()}>
            复制内容
          </button>
          <button className="btn ghost" id="btnExportWord" onClick={exportWord}>
            导出 Word
          </button>
          <button className="btn primary" onClick={exportMd}>
            导出 Markdown
          </button>
        </>
      }
    >
      {wechatStep === 'need_login' ? (
        <div className="wx-login-tip">
          <div className="wx-login-head">
            <span className="wx-login-ico">微</span>
            <div>
              <div className="wx-login-title">微信未登录</div>
              <div className="wx-login-desc">请在弹出的微信登录窗口扫码登录。登录成功后会自动调出微信转发界面，继续选择分享对象。</div>
            </div>
          </div>
          <div className="wx-login-wait">
            <span className="wx-spinner" />
            正在等待微信登录…
          </div>
          <button className="btn ghost" style={{ height: 28, fontSize: 12.5 }} onClick={() => void reopenWechat()}>
            打开微信登录窗口
          </button>
        </div>
      ) : (
        <div className="share-box">{content}</div>
      )}
      <div style={{ fontSize: 12.5, color: '#8a93a3', marginTop: 8 }}>
        {wechatStep === 'need_login'
          ? '登录后将直接打开微信聊天窗口；选择分享对象后，在“微信转发”助手中点击“粘贴到微信并发送”。'
          : '只读分享内容（不含凭据与工具调用明细）。点击“分享到微信”会检测微信登录状态并调出微信转发界面，选择分享对象后自动粘贴到右侧输入框并发送。'}
      </div>
    </ModalShell>
  )
}

function SessionMoreModal({ sessionId }: { sessionId: string }): React.JSX.Element {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId))
  const applyChanged = useSessionStore((s) => s.applyChanged)
  const removeLocal = useSessionStore((s) => s.removeLocal)
  const dropSession = useChatStore((s) => s.dropSession)
  const closeModal = useUiStore((s) => s.closeModal)
  const openModal = useUiStore((s) => s.openModal)
  const toast = useUiStore((s) => s.toast)
  const [title, setTitle] = useState(session?.title || '')

  if (!session) return <></>

  const doRename = async (): Promise<void> => {
    try {
      const next = await call<typeof session>(IPC.sessionRename, { id: session.id, title })
      applyChanged(next)
      closeModal()
      toast('会话已重命名')
    } catch (e) {
      toast(e instanceof Error ? e.message : '重命名失败')
    }
  }
  const doExport = async (): Promise<void> => {
    try {
      const res = await call<{ path: string }>(IPC.exportMarkdown, { sessionId: session.id })
      toast(`已导出：${res.path}`)
      closeModal()
    } catch (e) {
      toast(e instanceof Error ? e.message : '导出失败')
    }
  }
  const doClear = (): void => {
    openModal({
      kind: 'confirm',
      title: '清空消息',
      text: `确定清空「${session.title}」的全部消息记录吗？会话本身将保留，思考与工具调用明细也会一并清除。`,
      confirmText: '清空',
      danger: true,
      onConfirm: async () => {
        try {
          const next = await call<Session>(IPC.chatClear, { sessionId: session.id })
          applyChanged(next)
          useChatStore.setState((st) => ({ messagesBySession: { ...st.messagesBySession, [session.id]: [] } }))
          useChatStore.getState().setRunningLocal(session.id, false)
          toast('会话消息已清空')
        } catch (e) {
          toast(e instanceof Error ? e.message : '清空失败')
        }
      }
    })
  }
  const doDelete = (): void => {
    openModal({
      kind: 'confirm',
      title: '删除会话',
      text: `确定删除「${session.title}」吗？删除后消息记录不可恢复。`,
      confirmText: '删除',
      danger: true,
      onConfirm: async () => {
        try {
          await call(IPC.sessionDelete, { id: session.id })
          removeLocal(session.id)
          dropSession(session.id)
          toast('会话已删除')
        } catch (e) {
          toast(e instanceof Error ? e.message : '删除失败')
        }
      }
    })
  }

  return (
    <ModalShell title="会话操作">
      <div className="form-row">
        <label>重命名会话</label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button className="btn primary" onClick={() => void doRename()}>
            保存
          </button>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
        <button className="btn ghost" style={{ justifyContent: 'flex-start' }} onClick={() => void doExport()}>
          导出会话为 Markdown
        </button>
        <button className="btn ghost" style={{ justifyContent: 'flex-start' }} onClick={doClear}>
          清空消息
        </button>
        <button className="btn ghost" style={{ justifyContent: 'flex-start', color: '#e5484d' }} onClick={doDelete}>
          删除会话
        </button>
      </div>
    </ModalShell>
  )
}

function ConfirmModal({
  title,
  text,
  confirmText,
  danger,
  onConfirm
}: {
  title: string
  text: string
  confirmText?: string
  danger?: boolean
  onConfirm: () => void
}): React.JSX.Element {
  const closeModal = useUiStore((s) => s.closeModal)
  return (
    <ModalShell
      title={title}
      footer={
        <>
          <button className="btn ghost" onClick={closeModal}>
            取消
          </button>
          <button
            className={`btn ${danger ? 'danger' : 'primary'}`}
            onClick={() => {
              closeModal()
              onConfirm()
            }}
          >
            {confirmText || '确定'}
          </button>
        </>
      }
    >
      <p style={{ fontSize: 12.5, lineHeight: 1.7, color: '#3a4560' }}>{text}</p>
    </ModalShell>
  )
}

function SplitPickerModal({ sessionId }: { sessionId: string }): React.JSX.Element {
  const sessions = useSessionStore((st) => st.sessions)
  const setSplit = useUiStore((st) => st.setSplitSession)
  const closeModal = useUiStore((st) => st.closeModal)
  const candidates = sessions.filter((x) => x.id !== sessionId)
  return (
    <ModalShell
      title="分栏视图 · 选择右侧会话"
      width={620}
      footer={
        <button className="btn ghost" onClick={closeModal}>
          取消
        </button>
      }
    >
      <div className="settings-tip" style={{ marginBottom: 8 }}>
        选择另一个会话后，主区域会并排显示两个会话，可同时查看或发送消息。
      </div>
      {candidates.length === 0 && <div className="placeholder-note">暂无可用于分栏的其他会话，请先新建会话。</div>}
      <div className="split-list">
        {candidates.map((s) => {
          const a = resolveAgentManifest(s.agentKey)
          return (
            <button
              key={s.id}
              className="split-item"
              data-split-session={s.id}
              onClick={() => {
                setSplit(s.id)
                closeModal()
              }}
            >
              <AgentAvatar short={a.short} gradient={a.gradient} size={28} radius={8} status="none" />
              <div style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                <div className="split-item-title">{s.title}</div>
                <div className="split-item-sub">
                  {a.name} · {s.lastPreview || '还没有消息'}
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </ModalShell>
  )
}

export function ModalHost(): React.JSX.Element | null {
  const modal = useUiStore((s) => s.modal)
  if (!modal) return null
  switch (modal.kind) {
    case 'newSession':
      return <NewSessionModal initialAgentKey={modal.agentKey} />
    case 'env':
      return <EnvModal />
    case 'about':
      return <AboutModal />
    case 'update':
      return <UpdateModal />
    case 'splitPicker':
      return <SplitPickerModal sessionId={modal.sessionId} />
    case 'share':
      return <ShareModal content={modal.content} title={modal.title} />
    case 'sessionMore':
      return <SessionMoreModal sessionId={modal.sessionId} />
    case 'confirm':
      return (
        <ConfirmModal
          title={modal.title}
          text={modal.text}
          confirmText={modal.confirmText}
          danger={modal.danger}
          onConfirm={modal.onConfirm}
        />
      )
  }
}

/** 模型、模式与主菜单浮层 */
export function PopoverHost(): React.JSX.Element | null {
  const popover = useUiStore((s) => s.popover)
  const setPopover = useUiStore((s) => s.setPopover)
  const openModal = useUiStore((s) => s.openModal)
  const toast = useUiStore((s) => s.toast)
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeId))
  const applyChanged = useSessionStore((s) => s.applyChanged)
  const settings = useSettingsStore((st) => st.settings)
  const [modeAnchor, setModeAnchor] = useState<{ left: number; bottom: number } | null>(null)

  useLayoutEffect(() => {
    if (popover !== 'mode') {
      setModeAnchor(null)
      return
    }
    const rect = document.getElementById('btnMode')?.getBoundingClientRect()
    if (!rect) {
      setModeAnchor(null)
      return
    }
    const menuWidth = 214
    setModeAnchor({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8)
    })
  }, [popover])

  if (!popover) return null

  if (popover === 'model') {
    if (!session) return null
    const a = resolveAgentManifest(session.agentKey)
    const customList = customModelsForAgent(settings?.customModels, session.agentKey)
    const pick = async (m: string, label?: string): Promise<void> => {
      try {
        const next = await call<typeof session>(IPC.sessionSetModel, { id: session.id, model: m })
        applyChanged(next)
        setPopover(null)
        toast('已切换模型：' + (label || m))
      } catch (e) {
        toast(e instanceof Error ? e.message : '切换失败')
      }
    }
    return (
      <div className="popover show model-pop" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
        {customList.length > 0 && (
          <>
            <div className="pop-title">自定义大模型</div>
            {customList.map((c) => (
              <button key={c.id} className={`pop-item ${c.modelId === session.model ? 'active' : ''}`} onClick={() => void pick(c.modelId, c.name)}>
                <span>
                  {c.name}
                  <span className="sub">{c.modelId}</span>
                </span>
                {c.modelId === session.model && <span className="tick">✓</span>}
              </button>
            ))}
          </>
        )}
        <div className="pop-title">{customList.length > 0 ? 'Agent 预置模型' : '选择模型'} · {a.name}</div>
        {a.models.map((m) => (
          <button key={m} className={`pop-item ${m === session.model ? 'active' : ''}`} onClick={() => void pick(m)}>
            {m}
            {m === session.model && <span className="tick">✓</span>}
          </button>
        ))}
      </div>
    )
  }
  if (popover === 'mode') {
    const currentKey = getRunMode(session?.mode).key
    const switchMode = async (m: RunModeDef): Promise<void> => {
      if (!session) return
      if (currentKey === m.key) {
        setPopover(null)
        return
      }
      try {
        const next = await call<typeof session>(IPC.sessionSetMode, { id: session.id, mode: m.key })
        applyChanged(next)
        setPopover(null)
        toast('已切换为' + m.name)
      } catch (e) {
        toast(e instanceof Error ? e.message : '切换失败')
      }
    }
    const chooseMode = (m: RunModeDef): void => {
      if (!session) return
      if (currentKey === m.key) {
        setPopover(null)
        return
      }
      if (m.key === 'danger-full-access') {
        openModal({
          kind: 'confirm',
          title: '启用完全权限？',
          text: '完全权限将允许模型读取和修改任意位置的文件，并执行命令，操作前不再逐次询问。仅在信任当前任务时启用；你也可以随时切回仅可查看或工作区内修改。',
          confirmText: '启用完全权限',
          danger: true,
          onConfirm: () => {
            void switchMode(m)
          }
        })
        return
      }
      void switchMode(m)
    }
    return (
      <div
        className="popover show mode-pop"
        role="menu"
        aria-label="权限模式"
        style={modeAnchor ? { left: modeAnchor.left, bottom: modeAnchor.bottom, transform: 'none' } : undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {RUN_MODES.map((m) => (
          <button
            key={m.key}
            type="button"
            role="menuitemradio"
            aria-checked={currentKey === m.key}
            title={m.desc}
            className={`pop-item mode-option ${currentKey === m.key ? 'active' : ''}`}
            onClick={() => chooseMode(m)}
          >
            <span className="mode-option-icon"><PermissionIcon mode={m.key} size={16} strokeWidth={1} /></span>
            <span className="mode-option-label">{m.name}</span>
            {currentKey === m.key && <span className="tick" aria-hidden>✓</span>}
          </button>
        ))}
      </div>
    )
  }
  // menu
  const items: { key: string; label: string }[] = [
    { key: 'settings', label: '⚙️ 设置' },
    { key: 'team', label: '☁️ 协作空间' },
    { key: 'env', label: '🧪 环境检测' },
    { key: 'update', label: '🔄 检查更新' },
              { key: 'about', label: 'ℹ️ 关于 Dawnstack' }
  ]
  return (
    <div className="popover show menu-pop" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      {items.map((it) => (
        <button
          key={it.key}
          className="pop-item"
          data-menu={it.key}
          onClick={() => {
            setPopover(null)
            if (it.key === 'settings') useUiStore.getState().setNav('settings')
            else if (it.key === 'env') openModal({ kind: 'env' })
            else if (it.key === 'about') openModal({ kind: 'about' })
            else if (it.key === 'team') {
              useUiStore.getState().setNav('team')
              useUiStore.getState().setInspectorOpen(false)
            }
            else openModal({ kind: 'update' })
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  )
}
