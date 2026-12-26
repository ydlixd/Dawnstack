import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AttachmentRef, KbDocument, KbImportPreview } from '@shared/types'
import { IPC } from '@shared/ipc'
import { call } from '../api'
import { useUiStore, type NavKey } from '../stores/ui.store'
import { Markdown } from './Markdown'
import { Icon } from './icons'
import { ModuleHead } from './ModuleHead'

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function splitTags(s: string): string[] {
  return s
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
}

function fmtShortDate(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

interface Draft {
  id: string
  title: string
  tags: string
  content: string
  filename: string
}

const EMPTY: Draft = { id: '', title: '', tags: '', content: '', filename: '' }

export function KbPage({ onNavigate }: { onNavigate: (nav: NavKey) => void }): React.JSX.Element {
  const toast = useUiStore((s) => s.toast)
  const openModal = useUiStore((s) => s.openModal)
  const setComposerInsert = useUiStore((s) => s.setComposerInsert)

  const [docs, setDocs] = useState<KbDocument[]>([])
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [base, setBase] = useState<Draft>(EMPTY)
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState('全部')
  const [saving, setSaving] = useState(false)
  const [loadingDoc, setLoadingDoc] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importingDir, setImportingDir] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [folderPreview, setFolderPreview] = useState<{ dir: string; data: KbImportPreview } | null>(null)

  const refresh = useCallback(async (): Promise<KbDocument[]> => {
    try {
      const list = await call<KbDocument[]>(IPC.kbList)
      setDocs(list)
      return list
    } catch (e) {
      toast(errText(e))
      return []
    }
  }, [toast])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const dirty =
    draft.title !== base.title || draft.tags !== base.tags || draft.content !== base.content || draft.id !== base.id
  const tags = useMemo(() => {
    const set = new Set<string>(['全部'])
    docs.forEach((d) => (d.tags || []).forEach((t) => set.add(t)))
    return [...set]
  }, [docs])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return docs.filter((d) => {
      if (tag !== '全部' && !(d.tags || []).includes(tag)) return false
      if (!q) return true
      return [d.title, d.filename, d.preview || '', ...(d.tags || [])].some((v) => String(v).toLowerCase().includes(q))
    })
  }, [docs, query, tag])

  const loadDoc = async (id: string): Promise<void> => {
    if (loadingDoc) return
    setLoadingDoc(true)
    try {
      const doc = await call<KbDocument>(IPC.kbGet, { id })
      const next: Draft = {
        id: doc.id,
        title: doc.title || '',
        tags: (doc.tags || []).join(' '),
        content: doc.content || '',
        filename: doc.filename || ''
      }
      setDraft(next)
      setBase(next)
    } catch (e) {
      toast(errText(e))
    } finally {
      setLoadingDoc(false)
    }
  }

  const newNote = (): void => {
    setDraft({ ...EMPTY, filename: '' })
    setBase(EMPTY)
  }

  const save = async (): Promise<void> => {
    if (saving) return
    if (!draft.content.trim()) {
      toast('文档内容不能为空')
      return
    }
    setSaving(true)
    try {
      const payload = {
        title: draft.title.trim() || undefined,
        content: draft.content,
        tags: splitTags(draft.tags)
      }
      const saved = draft.id
        ? await call<KbDocument>(IPC.kbUpdate, { id: draft.id, ...payload })
        : await call<KbDocument>(IPC.kbAdd, payload)
      const next: Draft = {
        id: saved.id,
        title: saved.title || '',
        tags: (saved.tags || []).join(' '),
        content: saved.content || draft.content,
        filename: saved.filename || draft.filename
      }
      setDraft(next)
      setBase(next)
      toast(draft.id ? '文档已更新' : '已保存到知识库')
      await refresh()
    } catch (e) {
      toast(errText(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!draft.id) return
    openModal({
      kind: 'confirm',
      title: '删除文档',
      text: `确定删除「${draft.title || draft.filename}」吗？删除后不可恢复。`,
      confirmText: '删除',
      danger: true,
      onConfirm: async () => {
        try {
          await call(IPC.kbDelete, { id: draft.id })
          toast('文档已删除')
          setDraft({ ...EMPTY })
          setBase({ ...EMPTY })
          await refresh()
        } catch (e) {
          toast(errText(e))
        }
      }
    })
  }

  const quoteToChat = async (): Promise<void> => {
    if (!draft.content.trim()) {
      toast('当前没有可引用的内容')
      return
    }
    const text = `请参考以下知识库内容：\n\n【${draft.title || '未命名文档'}】\n${draft.content}\n\n`
    setComposerInsert({ text, ts: Date.now() })
    toast('已引用到对话输入框')
    onNavigate('chat')
  }

  const importFiles = async (): Promise<void> => {
    if (importing) return
    setImporting(true)
    try {
      const files = await call<AttachmentRef[]>(IPC.dialogPickFiles)
      const withPath = files.filter((f) => f.path)
      if (withPath.length === 0) return
      let ok = 0
      for (const f of withPath) {
        try {
          const doc = await call<KbDocument>(IPC.kbImport, { path: f.path })
          ok += 1
          toast(`已导入：${doc.title}`)
        } catch (e) {
          toast(`${f.name} 导入失败：${errText(e)}`)
        }
      }
      if (ok > 0) {
        const list = await refresh()
        const first = list.find((d) => d.title)
        if (first && !draft.id) void loadDoc(first.id)
      }
    } catch (e) {
      toast(errText(e))
    } finally {
      setImporting(false)
    }
  }

  const pickFolder = async (): Promise<void> => {
    if (importingDir) return
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, { title: '选择要导入的知识库文件夹' })
      if (!dir) return
      const data = await call<KbImportPreview>(IPC.kbPreviewDir, { path: dir })
      if (data.total === 0) {
        toast('所选目录为空（最多扫描 2 层目录）')
        return
      }
      setFolderPreview({ dir, data })
    } catch (e) {
      toast(errText(e))
    }
  }

  const confirmFolder = async (): Promise<void> => {
    if (!folderPreview || importingDir) return
    setImportingDir(true)
    try {
      const res = await call<{ imported: number; skipped: { name: string; reason: string }[] }>(IPC.kbImportDir, {
        path: folderPreview.dir
      })
      if (res.imported > 0) await refresh()
      toast(`已从文件夹导入 ${res.imported} 个文档${res.skipped.length ? `，跳过 ${res.skipped.length} 个` : ''}`)
      setFolderPreview(null)
    } catch (e) {
      toast(errText(e))
    } finally {
      setImportingDir(false)
    }
  }

  const exportAll = async (): Promise<void> => {
    if (exporting) return
    if (docs.length === 0) {
      toast('知识库为空，暂无可导出文档')
      return
    }
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, { title: '选择知识库导出目录' })
      if (!dir) return
      setExporting(true)
      const res = await call<{ dir: string; count: number }>(IPC.kbExportAll, { path: dir })
      toast(`已导出 ${res.count} 个文档到：${res.dir}`)
    } catch (e) {
      toast(errText(e))
    } finally {
      setExporting(false)
    }
  }

  const exportMerged = async (): Promise<void> => {
    if (exporting) return
    if (docs.length === 0) {
      toast('知识库为空，暂无可导出文档')
      return
    }
    try {
      const dir = await call<string | null>(IPC.dialogPickDirectory, { title: '选择合集导出目录' })
      if (!dir) return
      setExporting(true)
      const res = await call<{ file: string; count: number }>(IPC.kbExportMerged, { path: dir })
      toast(`已导出合集（${res.count} 篇）：${res.file}`)
    } catch (e) {
      toast(errText(e))
    } finally {
      setExporting(false)
    }
  }

  return (
    <main className="module kb-module">
      <ModuleHead
        kicker="工作台 / 知识库"
        title="知识库"
        sub="把项目规范、接口说明、常见问题与方案沉淀下来。检索、编辑，并一键引用到当前会话。"
        actions={
          <>
            <span className="count-badge">
              <i />
              {docs.length} 篇文档
            </span>
            <button className="btn" disabled={importing} onClick={() => void importFiles()}>
              <Icon name="file" size={12} />
              {importing ? '导入中…' : '导入文本文件'}
            </button>
            <button className="btn" disabled={importingDir} onClick={() => void pickFolder()}>
              <Icon name="folder" size={12} />
              导入文件夹
            </button>
            <button className="btn primary" onClick={newNote}>
              <Icon name="plus" size={12} />
              新建笔记
            </button>
          </>
        }
      />
      <div className="module-body kb-body">
        <div className="kb-layout">
          <aside className="kb-docs">
            <div className="kb-docs-head">
              <div className="kb-docs-title">
                知识库文档 <span>{docs.length}</span>
              </div>
              <div style={{ display: 'flex', gap: 2 }}>
                <button className="icon-btn" title="导出全部文档" disabled={exporting} onClick={() => void exportAll()}>
                  <Icon name="download" size={15} />
                </button>
                <button className="icon-btn" title="导出合集 Markdown" disabled={exporting} onClick={() => void exportMerged()}>
                  <Icon name="file" size={15} />
                </button>
              </div>
            </div>
            <div className="kb-search">
              <Icon name="search" size={14} />
              <input
                placeholder="搜索标题、标签或正文"
                autoComplete="off"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="kb-tags">
              {tags.map((t) => (
                <button key={t} className={`kb-tag-chip ${tag === t ? 'on' : ''}`} onClick={() => setTag(t)}>
                  {t}
                </button>
              ))}
            </div>
            <div className="kb-docs-list">
              {filtered.length === 0 && (
                <div className="sess-empty">
                  没有匹配的文档
                  <br />
                  试试其他关键词或新建一篇笔记
                </div>
              )}
              {filtered.map((doc) => (
                <button
                  key={doc.id}
                  className={`kb-doc-card ${doc.id === draft.id ? 'on' : ''}`}
                  onClick={() => void loadDoc(doc.id)}
                >
                  <span className="kb-doc-card-head">
                    <span className="kb-doc-name">{doc.title}</span>
                    <span className="kb-doc-more">•••</span>
                  </span>
                  <span className="kb-doc-tags">
                    {(doc.tags || []).slice(0, 3).map((t) => (
                      <span className="kb-tag" key={t}>
                        {t}
                      </span>
                    ))}
                  </span>
                  <span className="kb-doc-preview">{doc.preview || '（空文档）'}</span>
                  <span className="kb-doc-meta">
                    {fmtShortDate(doc.updatedAt)}
                    {doc.filename ? ` · ${doc.filename}` : ''}
                  </span>
                </button>
              ))}
            </div>
            <div className="kb-docs-foot">
              <Icon name="key" size={11} />
              关键词匹配：标题 ×5 · 标签 ×3 · 正文 ×1
            </div>
          </aside>
          <section className="kb-editor card">
            <div className="kb-editor-head">
              <div className="kb-editor-title">
                {draft.id ? '编辑文档' : '新建知识笔记'} <span>{dirty ? '未保存' : '已保存'}</span>
              </div>
              <span className="kb-editor-hint">
                <Icon name="eye" size={11} />
                右侧实时预览
              </span>
            </div>
            <div className="kb-editor-body">
              <div className="field">
                <div className="field-label">
                  标题
                  <small>{draft.title.length}/80</small>
                </div>
                <input
                  className="input"
                  maxLength={80}
                  placeholder="标题（可选，默认取正文首行）"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
              </div>
              <div className="field">
                <div className="field-label">
                  标签
                  <small>逗号或空格分隔</small>
                </div>
                <input
                  className="input"
                  placeholder="例如：规范 接口 缓存"
                  value={draft.tags}
                  onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                />
              </div>
              <div className="field">
                <div className="field-label">
                  正文
                  <small>支持 Markdown</small>
                </div>
                <textarea
                  className="input kb-content-input"
                  rows={18}
                  placeholder="粘贴或输入知识内容，例如项目规范、FAQ、接口说明…"
                  value={draft.content}
                  onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                />
              </div>
            </div>
            <div className="kb-editor-foot">
              <span className="kb-char-count">{draft.content.length} 字</span>
              {draft.id ? (
                <button className="btn small" onClick={() => void remove()}>
                  <Icon name="trash" size={12} />
                  删除
                </button>
              ) : null}
              <button className="btn small primary" disabled={saving} onClick={() => void save()}>
                <Icon name="check" size={12} />
                {saving ? '保存中…' : '保存到知识库'}
              </button>
            </div>
          </section>
          <aside className="kb-preview">
            <div className="kb-preview-head">
              <div>
                <div className="kb-preview-title">文档预览</div>
                <div className="kb-preview-sub">
                  {draft.filename || (draft.id ? '文档' : '新笔记')} · {draft.content.length} 字
                </div>
              </div>
              <button className="btn small coral" onClick={() => void quoteToChat()}>
                <Icon name="chat" size={12} />
                引用到对话
              </button>
            </div>
            <div className="kb-preview-meta">
              <span>{draft.title || '未命名文档'}</span>
              <span className="kb-preview-tags">
                {splitTags(draft.tags)
                  .slice(0, 4)
                  .map((t) => (
                    <span className="kb-tag" key={t}>
                      {t}
                    </span>
                  ))}
              </span>
            </div>
            <div className="kb-preview-content">
              {draft.content.trim() ? <Markdown content={draft.content} /> : <div className="insp-empty-note">暂无内容</div>}
            </div>
            <div className="kb-preview-foot">
              <Icon name="shield" size={11} />
              引用后会填入当前会话的输入框，由你确认后再发送。
            </div>
          </aside>
        </div>
      </div>

      {folderPreview ? (
        <div className="modal-layer" onMouseDown={(e) => e.target === e.currentTarget && setFolderPreview(null)}>
          <div className="modal-card narrow" role="dialog" aria-modal="true">
            <div className="modal-head">
              <span className="modal-kicker">
                <Icon name="folder" size={16} />
              </span>
              <div>
                <div className="modal-title">导入文件夹</div>
                <div className="modal-sub">{folderPreview.dir}</div>
              </div>
              <button className="icon-btn" onClick={() => setFolderPreview(null)}>
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="modal-body" style={{ padding: '18px 22px' }}>
              <div className="engine-modal-stats">
                <div>
                  <b>{folderPreview.data.total}</b>
                  <span>可读取文件</span>
                </div>
                <div>
                  <b>{folderPreview.data.newCount}</b>
                  <span>新增</span>
                </div>
                <div>
                  <b>{folderPreview.data.duplicateCount}</b>
                  <span>重复</span>
                </div>
                <div>
                  <b>{folderPreview.data.skipCount}</b>
                  <span>跳过</span>
                </div>
              </div>
              <div className="engine-model-list" style={{ marginTop: 12 }}>
                {folderPreview.data.items.slice(0, 12).map((it) => (
                  <div className="engine-model-row" key={it.name}>
                    <span className="engine-model-name">{it.title || it.name}</span>
                    <span className="model-badge">{it.status === 'new' ? '新增' : it.reason || it.status}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn ghost" onClick={() => setFolderPreview(null)}>
                取消
              </button>
              <button className="btn primary" disabled={importingDir} onClick={() => void confirmFolder()}>
                {importingDir ? '导入中…' : `导入 ${folderPreview.data.newCount} 个新文档`}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  )
}
