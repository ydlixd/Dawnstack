import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { IPC } from '@shared/ipc'
import type { ProvenanceInfo } from '@shared/provenance'
import { PROJECT_RELEASES_URL } from '@shared/project'
import { call } from '../api'
import { useUiStore } from '../stores/ui.store'
import { Icon } from './icons'

/** 可选的验证服务地址按钮默认隐藏；配置了验证服务后可按需开启。 */
const SHOW_VERIFY_LINK = false

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

function statusLabel(info: ProvenanceInfo): string {
  if (info.status === 'valid') return '签名校验通过'
  if (info.status === 'invalid') return '校验失败'
  return '未启用校验'
}

export function ProvenancePanel({ variant = 'modal' }: { variant?: 'modal' | 'card' }): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const [info, setInfo] = useState<ProvenanceInfo | null>(null)
  const [failed, setFailed] = useState(false)
  const [qr, setQr] = useState('')

  useEffect(() => {
    let cancelled = false
    call<ProvenanceInfo>(IPC.appProvenance)
      .then((res) => {
        if (!cancelled) setInfo(res)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!info?.verifyUrl || info.status !== 'valid') {
      setQr('')
      return
    }
    let cancelled = false
    QRCode.toDataURL(info.verifyUrl, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: { dark: '#0B1026', light: '#FFFFFF' }
    })
      .then((url) => {
        if (!cancelled) setQr(url)
      })
      .catch(() => {
        if (!cancelled) setQr('')
      })
    return () => {
      cancelled = true
    }
  }, [info?.verifyUrl, info?.status])

  const copyCode = async (): Promise<void> => {
    if (!info?.code) return
    const ok = await copyText(info.code)
    toast(ok ? '构建标识已复制' : '复制失败，请手动选择文本')
  }

  const openUrl = async (url: string): Promise<void> => {
    if (!url) return
    try {
      await call(IPC.appOpenExternal, { url })
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法打开链接')
    }
  }

  if (failed) {
    return (
      <div className="prov-panel invalid">
        <div className="prov-alert">
          <Icon name="info" size={14} />
          <span>无法读取安装包校验信息，请从项目发布页重新下载。</span>
        </div>
      </div>
    )
  }
  if (!info) {
    return <div className="prov-panel loading">正在读取安装包校验信息…</div>
  }

  const valid = info.status === 'valid'
  return (
    <div className={`prov-panel ${info.status} ${variant === 'card' ? 'is-card' : ''}`}>
      <div className="prov-main">
        <div className="prov-head">
          <span className={`prov-status ${info.status}`}>
            <i />
            {statusLabel(info)}
          </span>
          <span className="prov-version">v{info.installedVersion}</span>
        </div>
        <div className="prov-message">{info.message}</div>
        {info.status === 'invalid' && (
          <div className="prov-alert">
            <Icon name="info" size={14} />
            <span>{info.message}</span>
            <button
              className="btn small"
              onClick={() => void openUrl(PROJECT_RELEASES_URL)}
            >
              <Icon name="download" size={12} />
              前往发布页
            </button>
          </div>
        )}
        {info.status === 'valid' && (
          <>
            <div className="prov-grid">
              <div className="prov-item span-2">
                <span>构建标识</span>
                <div className="prov-code-row">
                  <b className="prov-code" id="provCode">
                    {info.code}
                  </b>
                  <button className="btn small" data-copy-code onClick={() => void copyCode()}>
                    <Icon name="copy" size={12} />
                    复制构建标识
                  </button>
                </div>
              </div>
              <div className="prov-item">
                <span>构建号</span>
                <b>{info.buildId || '—'}</b>
              </div>
              <div className="prov-item">
                <span>构建渠道</span>
                <b>{info.channelLabel || '—'}</b>
              </div>
              <div className="prov-item">
                <span>构建日期</span>
                <b>{info.buildDate || '—'}</b>
              </div>
              <div className={`prov-item ${info.expired ? 'is-expired' : ''}`}>
                <span>清单有效期</span>
                <b data-auth-expires>{info.authExpires || '—'}</b>
              </div>
              <div className="prov-item span-2">
                <span>清单签发方</span>
                <div className="prov-issuer-row">
                  <b>{info.issuer || '—'}</b>
                </div>
              </div>
            </div>
            {SHOW_VERIFY_LINK && (
              <div className="prov-actions">
                <button
                  className="btn primary"
                  data-open-verify
                  disabled={!info.verifyUrl}
                   title={info.verifyUrl || '验证页地址未配置'}
                  onClick={() => void openUrl(info.verifyUrl)}
                >
                  <Icon name="shield" size={12} />
                  打开验证页
                </button>
                <span className="prov-url" title={info.verifyUrl}>
                  {info.verifyUrl}
                </span>
              </div>
            )}
          </>
        )}
        {info.status === 'dev' && (
          <div className="prov-note">公开源码构建未启用安装包来源校验；仅在部署者显式启用并配置验证服务时显示校验结果。</div>
        )}
      </div>
      <div className="prov-qr">
        {qr ? (
          <>
            <img id="provQr" src={qr} alt="验证页二维码" />
            <span>扫码查看</span>
          </>
        ) : (
          <div className="prov-qr-empty">{valid ? '正在生成二维码…' : '未验证'}</div>
        )}
      </div>
    </div>
  )
}
