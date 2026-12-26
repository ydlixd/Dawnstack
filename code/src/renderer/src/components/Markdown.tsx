import { useMemo } from 'react'
import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js'
import { tryFormatSupervisorJson } from '@shared/supervisor-format'

const md: MarkdownIt = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true
})

// 代码块：语言标签 + 一键复制按钮（复制逻辑在 Markdown 组件中通过事件委托处理）
md.renderer.rules.fence = function (tokens, idx) {
  const token = tokens[idx]
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : ''
  const lang = info.split(/\s+/g)[0] || ''
  const code = token.content
  let highlighted: string
  try {
    highlighted = lang && hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value : md.utils.escapeHtml(code)
  } catch {
    highlighted = md.utils.escapeHtml(code)
  }
  const label = md.utils.escapeHtml(lang || 'text')
  return `<div class="code-block"><div class="code-head"><span class="code-lang">${label}</span><button type="button" class="code-copy" data-copy="1">复制</button></div><pre class="hljs"><code>${highlighted}</code></pre></div>`
}

// 表格外层包滚动容器，避免宽表格挤压变形
md.renderer.rules.table_open = function () {
  return '<div class="md-table-wrap"><table>\n'
}
md.renderer.rules.table_close = function () {
  return '</table></div>\n'
}

// 所有链接强制新窗口 + noopener（主进程会拦截并交给系统浏览器）
const defaultLinkOpen =
  md.renderer.rules.link_open ||
  function (tokens, idx, options, _env, self) {
    return self.renderToken(tokens, idx, options)
  }
md.renderer.rules.link_open = function (tokens, idx, options, env, self) {
  tokens[idx].attrSet('target', '_blank')
  tokens[idx].attrSet('rel', 'noopener noreferrer')
  return defaultLinkOpen(tokens, idx, options, env, self)
}

async function copyCode(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    ta.remove()
    return false
  }
}

export function Markdown({ content }: { content: string }): React.JSX.Element {
  const html = useMemo(() => {
    const raw = content || ''
    return md.render(tryFormatSupervisorJson(raw) || raw)
  }, [content])
  const onClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement
    const btn = target.closest('[data-copy]') as HTMLButtonElement | null
    if (!btn) return
    const block = btn.closest('.code-block')
    const code = block?.querySelector('pre code')?.textContent || ''
    if (!code) return
    void copyCode(code).then((ok) => {
      if (!ok) return
      const original = btn.textContent
      btn.textContent = '已复制'
      btn.classList.add('done')
      setTimeout(() => {
        btn.textContent = original || '复制'
        btn.classList.remove('done')
      }, 1500)
    })
  }
  return <div className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
}
