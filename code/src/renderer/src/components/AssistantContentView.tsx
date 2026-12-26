import { useMemo, useState } from 'react'
import { buildAssistantDigest } from '@shared/message-digest'
import { Markdown } from './Markdown'
import { Icon } from './icons'

/**
 * 助手消息正文：
 * - 短消息保持原样；
 * - 运行中的长消息只展示最新一条进展，过程全文按需展开；
 * - 完成后的长消息默认展示“结论 + 要点 + 目录”的速览，完整内容按需展开。
 * 展示层只读取消息文本，不修改落库内容，复制 / 分享 / 导出仍使用完整原文。
 */
export function AssistantContentView({
  content,
  running
}: {
  content: string
  running: boolean
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false)
  const digest = useMemo(() => buildAssistantDigest(content, { running }), [content, running])

  if (!content) return null
  if (digest.mode === 'full') {
    return (
      <div className="msg-body">
        <Markdown content={content} />
        {running ? <span className="typing-cursor" /> : null}
      </div>
    )
  }

  const live = digest.mode === 'running'
  const toggleLabel = expanded ? '收起全文' : live ? '查看过程全文' : '展开完整内容'
  const meta = live
    ? `已记录 ${digest.meta.blocks} 条进展`
    : [
        `${digest.meta.chars.toLocaleString('zh-CN')} 字`,
        digest.meta.sections ? `${digest.meta.sections} 个章节` : '',
        digest.meta.hiddenProgress ? `已折叠 ${digest.meta.hiddenProgress} 条过程记录` : ''
      ]
        .filter(Boolean)
        .join(' · ')

  return (
    <>
      <section
        className={`msg-digest ${live ? 'is-running' : ''}`}
        aria-label={live ? '执行进展速览' : '消息速览'}
      >
        <header className="msg-digest-head">
          <span className="msg-digest-label">
            {live ? (
              <>
                <span className="msg-digest-pulse" aria-hidden="true" />
                最新进展
              </>
            ) : (
              <>
                <span className="msg-digest-mark" aria-hidden="true"><Icon name="list" size={12} /></span>
                速览
              </>
            )}
          </span>
          <span className="msg-digest-meta">{meta}</span>
          <button
            type="button"
            className="msg-digest-toggle"
            aria-expanded={expanded}
            title={expanded ? '收起完整内容' : live ? '查看完整过程文字' : '查看完整原文'}
            onClick={() => setExpanded((value) => !value)}
          >
            {toggleLabel}
            <Icon name="chevronDown" size={12} />
          </button>
        </header>
        {digest.brief ? <p className="msg-digest-brief">{digest.brief}</p> : null}
        {digest.bullets.length > 0 ? (
          <ul className="msg-digest-points">
            {digest.bullets.map((item, index) => (
              <li key={`${index}-${item.slice(0, 24)}`}>
                <span className="msg-digest-dot" aria-hidden="true" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {digest.outline.length > 0 ? (
          <div className="msg-digest-outline" title={digest.outline.join(' · ')}>
            <span>内容目录</span>
            <p>{digest.outline.join(' · ')}</p>
          </div>
        ) : null}
      </section>
      {expanded ? (
        <div className="msg-body msg-body-full">
          <Markdown content={content} />
          {live ? <span className="typing-cursor" /> : null}
        </div>
      ) : null}
    </>
  )
}
