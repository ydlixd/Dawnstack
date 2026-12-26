import { useState } from 'react'
import type { AttachmentRef } from '@shared/types'
import { formatAttachmentSize } from '@shared/group-attachments'
import { Icon } from './icons'

/** User-message images/files: thumbnails inline, click an image to preview full size. */
export function MessageAttachments({ attachments }: { attachments?: AttachmentRef[] }): React.JSX.Element | null {
  const [preview, setPreview] = useState<AttachmentRef | null>(null)
  const items = (attachments || []).filter((a) => a && a.name)
  if (items.length === 0) return null
  const images = items.filter((a) => a.kind === 'image' && a.dataUrl)
  const files = items.filter((a) => !images.includes(a))
  return (
    <div className="msg-attachments" aria-label="消息附件">
      {images.length > 0 ? (
        <div className={`msg-images count-${images.length}`}>
          {images.map((a, i) => (
            <button
              key={`${a.name}-${i}`}
              type="button"
              className="msg-image-thumb"
              title={`${a.name}${a.size ? ` · ${formatAttachmentSize(a.size)}` : ''}（点击查看大图）`}
              aria-label={`查看图片 ${a.name}`}
              onClick={() => setPreview(a)}
            >
              <img src={a.dataUrl} alt={a.name} loading="lazy" draggable={false} />
            </button>
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="msg-file-list">
          {files.map((a, i) => (
            <span className="attach-chip msg-file-chip" key={`${a.name}-${i}`} title={a.path || a.name}>
              <Icon name="file" size={10} />
              {a.name}
              {a.size ? <small>{formatAttachmentSize(a.size)}</small> : null}
            </span>
          ))}
        </div>
      ) : null}
      {preview ? (
        <div className="msg-image-lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => setPreview(null)}>
          <div className="msg-image-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <header>
              <span>{preview.name}</span>
              <small>{formatAttachmentSize(preview.size)}</small>
              <button type="button" aria-label="关闭图片预览" title="关闭" onClick={() => setPreview(null)}>
                <Icon name="x" size={14} />
              </button>
            </header>
            <img src={preview.dataUrl} alt={preview.name} />
          </div>
        </div>
      ) : null}
    </div>
  )
}
