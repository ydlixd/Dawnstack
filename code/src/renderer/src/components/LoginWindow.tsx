import { useEffect, useRef, useState } from 'react'
import { IPC } from '@shared/ipc'
import type { UpdateProgressPayload } from '@shared/types'
import { provenanceLoginBlock, type ProvenanceInfo } from '@shared/provenance'
import { PROJECT_RELEASES_URL } from '@shared/project'
import { call, on, rawInvoke } from '../api'
import { BrandLogo } from './icons'

const PHASE_TITLE: Record<string, string> = {
  checking: '检查更新',
  available: '发现新版本',
  downloading: '正在下载更新',
  verifying: '校验更新包',
  preparing: '准备更新文件',
  applying: '应用更新',
  restarting: '更新完成',
  latest: '已是最新版本',
  error: '更新失败'
}

const PHASE_LABEL: Record<string, string> = {
  checking: '检查服务端版本',
  available: '准备更新',
  downloading: '下载中',
  verifying: '校验中',
  preparing: '解压校验中',
  applying: '应用中',
  restarting: '即将重启',
  latest: '已完成',
  error: '更新失败'
}

function clampPercent(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return Math.max(0, Math.min(100, Math.round(n)))
}

export function LoginWindow(): React.JSX.Element {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [nickname, setNickname] = useState('')
  const [email, setEmail] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [showPass, setShowPass] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [updateState, setUpdateState] = useState<UpdateProgressPayload | null>(null)
  const [provenance, setProvenance] = useState<ProvenanceInfo | null>(null)
  const [provenanceChecked, setProvenanceChecked] = useState(false)
  const [provenanceBlockedMessage, setProvenanceBlockedMessage] = useState<string | null>(null)
  const userRef = useRef<HTMLInputElement>(null)
  const passRef = useRef<HTMLInputElement>(null)
  const nicknameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    userRef.current?.focus()
  }, [])

  useEffect(() => {
    let cancelled = false
    call<{ username: string; password: string } | null>(IPC.authGetRemembered)
      .then((saved) => {
        if (cancelled || !saved) return
        setUsername(saved.username)
        setPassword(saved.password)
        setRemember(true)
      })
      .catch(() => {
        // 读取失败时正常手动输入即可
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    call<ProvenanceInfo>(IPC.appProvenance)
      .then((info) => {
        if (!cancelled) {
          setProvenance(info)
          setProvenanceChecked(true)
        }
      })
      .catch(() => {
        // 读取失败不放开登录：提交时主进程仍会重新校验并拒绝来源异常的安装包。
        if (!cancelled) setProvenanceChecked(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    return on<UpdateProgressPayload>(IPC.evtUpdateProgress, (payload) => {
      if (!payload || typeof payload.phase !== 'string') return
      if (payload.phase === 'latest') {
        // 无需更新或检查失败时恢复登录表单，主进程随后打开主窗口
        setUpdateState(null)
        setError(null)
        return
      }
      setUpdateState(payload)
      if (payload.phase !== 'error') setError(null)
    })
  }, [])

  const doLogin = async (skipUpdate: boolean): Promise<void> => {
    if (busy) return
    const u = username.trim()
    if (!u || !password) {
      setError('请输入账号和密码')
      return
    }
    setBusy(true)
    setError(null)
    if (skipUpdate) {
      setUpdateState(null)
    } else {
      setUpdateState((prev) => (prev?.phase === 'error' ? { phase: 'checking', message: '正在检查服务端版本…', percent: 5 } : prev))
    }
    try {
      await call<{ username: string; displayName: string }>(IPC.authLogin, {
        username: u,
        password,
        remember,
        ...(skipUpdate ? { skipUpdate: true } : {})
      })
      // 登录成功（或更新完成后）主进程会创建/重启主窗口并关闭登录窗口
    } catch (err) {
      const code = (err as { code?: string })?.code
      const msg = err instanceof Error ? err.message : '登录失败，请重试'
      if (code === 'UPDATE_FAILED') {
        setUpdateState((prev) => ({
          ...(prev || {}),
          phase: 'error',
          message: msg.startsWith('自动更新失败') ? msg : `自动更新失败：${msg}`,
          percent: 100
        }))
      } else if (code === 'PROVENANCE_INVALID') {
        setUpdateState(null)
        setProvenanceBlockedMessage(msg)
      } else {
        setUpdateState(null)
        setError(msg)
        passRef.current?.focus()
      }
      setBusy(false)
    }
  }

  const doRegister = async (skipUpdate: boolean): Promise<void> => {
    if (busy) return
    const nn = nickname.trim()
    const em = email.trim()
    if (!nn) {
      setError('请填写用户名。')
      nicknameRef.current?.focus()
      return
    }
    if (nn.length > 32) {
      setError('用户名长度需为 1–32 个字符。')
      nicknameRef.current?.focus()
      return
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
      setError('请输入有效的邮箱地址。')
      return
    }
    if (password.length < 8 || password.length > 128) {
      setError('密码长度需为 8–128 个字符。')
      return
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致。')
      return
    }
    setBusy(true)
    setError(null)
    if (!skipUpdate) {
      setUpdateState((prev) => (prev?.phase === 'error' ? { phase: 'checking', message: '正在检查服务端版本…', percent: 5 } : prev))
    }
    try {
      await call<{ username: string; displayName: string }>(IPC.authRegister, {
        nickname: nn,
        email: em,
        password,
        remember,
        ...(skipUpdate ? { skipUpdate: true } : {})
      })
      // 注册成功即登录，主进程会缓存本机账号并打开主窗口
    } catch (err) {
      const code = (err as { code?: string })?.code
      const msg = err instanceof Error ? err.message : '注册失败，请重试'
      if (code === 'UPDATE_FAILED') {
        setUpdateState((prev) => ({
          ...(prev || {}),
          phase: 'error',
          message: msg.startsWith('自动更新失败') ? msg : `自动更新失败：${msg}`,
          percent: 100
        }))
      } else if (code === 'PROVENANCE_INVALID') {
        setUpdateState(null)
        setProvenanceBlockedMessage(msg)
      } else {
        setUpdateState(null)
        setError(msg)
      }
      setBusy(false)
    }
  }

  const switchMode = (next: 'login' | 'register'): void => {
    if (busy || next === mode) return
    setMode(next)
    setError(null)
    setShowPass(false)
    setTimeout(() => {
      if (next === 'register') nicknameRef.current?.focus()
      else userRef.current?.focus()
    }, 0)
  }

  const toggleRemember = (checked: boolean): void => {
    setRemember(checked)
    if (!checked) {
      // 取消勾选后立即清除本机加密保存的密码，不再自动填充。
      void call(IPC.authClearRemembered).catch(() => undefined)
    }
  }

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (mode === 'register') await doRegister(false)
    else await doLogin(false)
  }

  // 登录 / 注册 / 更新 / 错误提示的窗口高度随内容自适应。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const body = document.querySelector('.login-body') as HTMLElement | null
      const topbar = document.querySelector('.login-topbar') as HTMLElement | null
      if (!body) return
      const content = Array.from(body.children).reduce((sum, child) => {
        const el = child as HTMLElement
        const childStyle = window.getComputedStyle(el)
        // offsetHeight 不含外边距（表单与页脚都有 margin），需要一并计入。
        return sum + el.offsetHeight + (parseFloat(childStyle.marginTop) || 0) + (parseFloat(childStyle.marginBottom) || 0)
      }, 0)
      const style = window.getComputedStyle(body)
      const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      const gaps = parseFloat(style.rowGap) || 0
      const height = Math.ceil((topbar?.offsetHeight || 38) + content + verticalPadding + gaps * Math.max(0, body.children.length - 1) + 4)
      void rawInvoke(IPC.windowSetLoginHeight, { height })
    }, 40)
    return () => window.clearTimeout(timer)
  }, [mode, error, updateState, provenanceChecked, provenanceBlockedMessage, busy, remember])

  const openFullInstaller = async (): Promise<void> => {
    const url = updateState?.fullDownloadUrl
    if (!url) return
    setError(null)
    try {
      await call(IPC.appOpenExternal, { url })
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法打开完整安装包下载地址')
    }
  }

  const openOfficialDownload = async (): Promise<void> => {
    setError(null)
    try {
      await call(IPC.appOpenExternal, { url: PROJECT_RELEASES_URL })
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法打开发布页')
    }
  }

  const percent = updateState ? clampPercent(updateState.percent) : 0
  const phase = updateState?.phase || 'checking'
  const title = PHASE_TITLE[phase] || '更新'
  const phaseLabel = PHASE_LABEL[phase] || '处理中'
  const provenanceBlock = provenance ? provenanceLoginBlock(provenance) : null
  const invalidMessage =
    provenanceBlockedMessage || (provenanceBlock?.code === 'PROVENANCE_INVALID' ? provenanceBlock.message : null)

  return (
    <div className="login-window">
      <div className="login-topbar">
        <button title="最小化" onClick={() => void rawInvoke(IPC.windowMinimize)}>
          <svg viewBox="0 0 12 12" width="11" height="11">
            <path d="M1 6h10" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button className="login-close" title="关闭" onClick={() => void rawInvoke(IPC.windowClose)}>
          <svg viewBox="0 0 12 12" width="11" height="11">
            <path d="M1.5 1.5l9 9M10.5 1.5l-9 9" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      </div>
      <div className="login-body">
        <div className="login-brand">
          <div className="login-logo">
            <BrandLogo size={64} />
          </div>
          <div className="login-brand-copy">
            <div className="login-title">Dawnstack</div>
            <div className="login-sub">把多个 Agent，织进一个工作栈。</div>
          </div>
        </div>

        {!provenanceChecked ? (
          <div className="login-form login-provenance-checking" aria-live="polite">
            <span className="login-update-spinner" aria-hidden="true" />
            正在校验安装包来源…
          </div>
        ) : invalidMessage ? (
          <div className="login-form login-provenance-card" id="loginProvenanceBlocked" role="alert">
            <div className="login-provenance-head">
              <span className="login-provenance-icon" aria-hidden="true">!</span>
              <div>
                <div className="login-provenance-title">安装包校验异常</div>
                <div className="login-provenance-version">当前版本 v{provenance?.installedVersion || '未知'}</div>
              </div>
            </div>
            <div className="login-provenance-msg">{invalidMessage}</div>
            <div className="login-provenance-hint">
              当前安装包未通过来源校验，登录入口已禁用。请从项目发布页重新下载安装包。
            </div>
            <button type="button" className="login-submit login-provenance-download" onClick={() => void openOfficialDownload()}>
              前往发布页
            </button>
            {error && <div className="login-error">{error}</div>}
          </div>
        ) : updateState ? (
          <div className={`login-form login-update-card${phase === 'error' ? ' is-error' : ''}`} id="loginUpdatePanel">
            <div className="login-update-head">
              {phase === 'error' ? (
                <span className="login-update-error-icon">!</span>
              ) : (
                <span className="login-update-spinner" aria-hidden="true" />
              )}
              <span className="login-update-title">{title}</span>
              {updateState.version && <span className="login-update-ver">v{updateState.version}</span>}
            </div>
            <div className="login-update-msg">{updateState.message || `${title}…`}</div>
            {phase !== 'error' ? (
              <>
                <div className="login-update-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                  <span style={{ width: `${percent}%` }} />
                </div>
                <div className="login-update-meta">
                  <span>{phaseLabel}</span>
                  <span>{percent}%</span>
                </div>
                <div className="login-update-note">更新完成后将自动重启并进入系统，请稍候…</div>
              </>
            ) : (
              <>
                {error && <div className="login-error">{error}</div>}
                <div className="login-update-actions">
                  {updateState.fullDownloadUrl && (
                    <button type="button" className="login-update-btn primary" disabled={busy} onClick={() => void openFullInstaller()}>
                      下载完整安装包
                    </button>
                  )}
                  <button
                    type="button"
                    className={`login-update-btn${updateState.fullDownloadUrl ? '' : ' primary'}`}
                    disabled={busy}
                    onClick={() => void doLogin(false)}
                  >
                    {busy ? '正在重试…' : '重试更新'}
                  </button>
                  <button type="button" className="login-update-btn" disabled={busy} onClick={() => void doLogin(true)}>
                    {updateState.fullDownloadUrl ? '跳过进入系统' : '跳过更新并进入系统'}
                  </button>
                </div>
                <button
                  type="button"
                  className="login-update-back"
                  disabled={busy}
                  onClick={() => {
                    setUpdateState(null)
                    setError(null)
                    setBusy(false)
                    setTimeout(() => userRef.current?.focus(), 0)
                  }}
                >
                  返回重新登录
                </button>
              </>
            )}
          </div>
        ) : (
          <form className="login-form" onSubmit={(e) => void submit(e)}>
            <div className="login-tabs" role="tablist" aria-label="登录或注册">
              <button
                type="button"
                id="loginTab"
                role="tab"
                aria-selected={mode === 'login'}
                className={`login-tab${mode === 'login' ? ' on' : ''}`}
                onClick={() => switchMode('login')}
              >
                登录
              </button>
              <button
                type="button"
                id="registerTab"
                role="tab"
                aria-selected={mode === 'register'}
                className={`login-tab${mode === 'register' ? ' on' : ''}`}
                onClick={() => switchMode('register')}
              >
                注册账号
              </button>
            </div>
            {mode === 'login' ? (
              <>
                <div className="login-field">
                  <label htmlFor="loginUser">邮箱 / 用户名</label>
                  <input
                    id="loginUser"
                    ref={userRef}
                    type="text"
                    autoComplete="username"
                    placeholder="请输入用户名或邮箱"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </div>
                <div className="login-field">
                  <label htmlFor="loginPass">密码</label>
                  <div className="login-pass-wrap">
                    <input
                      id="loginPass"
                      ref={passRef}
                      type={showPass ? 'text' : 'password'}
                      autoComplete="current-password"
                      placeholder="请输入密码"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button type="button" className="login-eye" tabIndex={-1} onClick={() => setShowPass((v) => !v)}>
                      {showPass ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="login-field">
                  <label htmlFor="regNickname">用户名</label>
                  <input
                    id="regNickname"
                    ref={nicknameRef}
                    type="text"
                    autoComplete="username"
                    maxLength={32}
                    placeholder="1–32 个字符，可用于登录"
                    value={nickname}
                    onChange={(e) => setNickname(e.target.value)}
                  />
                </div>
                <div className="login-field">
                  <label htmlFor="regEmail">邮箱</label>
                  <input
                    id="regEmail"
                    type="email"
                    autoComplete="email"
                    placeholder="name@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="login-field">
                  <label htmlFor="regPassword">密码</label>
                  <div className="login-pass-wrap">
                    <input
                      id="regPassword"
                      type={showPass ? 'text' : 'password'}
                      autoComplete="new-password"
                      placeholder="至少 8 位"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <button type="button" className="login-eye" tabIndex={-1} onClick={() => setShowPass((v) => !v)}>
                      {showPass ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>
                <div className="login-field">
                  <label htmlFor="regConfirm">确认密码</label>
                  <input
                    id="regConfirm"
                    type="password"
                    autoComplete="new-password"
                    placeholder="请再次输入密码"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                </div>
              </>
            )}
            <div className="login-options">
              <label className="login-check" htmlFor="rememberPass">
                <input
                  id="rememberPass"
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => toggleRemember(e.target.checked)}
                />
                <span>记住密码</span>
              </label>
              <span className="login-options-note">仅加密保存在本机，不会上传</span>
            </div>
            {error && <div className="login-error" id="loginError">{error}</div>}
            <button className="login-submit" id="loginSubmit" type="submit" disabled={busy}>
              {busy ? (mode === 'register' ? '正在注册…' : '正在登录…') : mode === 'register' ? '注册并登录' : '登录系统'}
            </button>
            <div style={{ marginTop: 10, fontSize: 11, color: 'var(--muted)', lineHeight: 1.6, textAlign: 'center' }}>
              {mode === 'register'
                ? '在线账号注册需由部署者配置账号服务（DAWNSTACK_DOWNLOAD_REGISTER_URL）；未配置时请使用首次启动生成的本机账号。'
                : '首次启动会生成本机管理员 admin 与随机初始口令，口令保存在用户数据目录的 first-login.txt（启动日志会打印路径），成功登录后自动删除。'}
            </div>
          </form>
        )}

        <div className="login-footer">© {new Date().getFullYear()} Dawnstack 贡献者 · Apache-2.0</div>
      </div>
    </div>
  )
}
