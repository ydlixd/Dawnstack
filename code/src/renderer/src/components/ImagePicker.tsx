import { useRef } from 'react'
import type { AttachmentRef } from '@shared/types'
import { GROUP_IMAGE_EXTENSIONS, MAX_GROUP_ATTACHMENTS, MAX_GROUP_IMAGE_BYTES, groupImageMime } from '@shared/group-attachments'

/** Read user-selected bitmap files into safe data URLs (no filesystem path needed; works in Electron sandbox). */
export async function readImageFiles(files: FileList | File[] | null): Promise<AttachmentRef[]> {
  const list = Array.from(files || []).slice(0, MAX_GROUP_ATTACHMENTS)
  const out: AttachmentRef[] = []
  for (const file of list) {
    const mime = groupImageMime(file.name) || (/^image\/(?:png|jpeg|webp|gif|bmp)$/i.test(file.type) ? file.type.toLowerCase() : '')
    if (!mime) throw new Error(`不支持的图片格式：${file.name}（支持 png/jpg/jpeg/webp/gif/bmp）`)
    if (file.size > MAX_GROUP_IMAGE_BYTES) throw new Error(`图片「${file.name}」超过 ${MAX_GROUP_IMAGE_BYTES / 1024 / 1024}MB，请压缩后再发送`)
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result || ''))
      reader.onerror = () => reject(new Error(`读取图片失败：${file.name}`))
      reader.readAsDataURL(file)
    })
    out.push({ name: file.name, size: file.size, kind: 'image', mime, dataUrl })
  }
  return out
}

/** Hidden native file input + imperative trigger shared by ordinary sessions and Bot. */
export function useImagePicker(onPicked: (images: AttachmentRef[]) => void, onError: (message: string) => void): {
  inputRef: React.RefObject<HTMLInputElement | null>
  open: () => void
  input: React.JSX.Element
} {
  const inputRef = useRef<HTMLInputElement>(null)
  const open = (): void => inputRef.current?.click()
  const input = (
    <input
      ref={inputRef}
      className="chat-image-file-input"
      type="file"
      accept={GROUP_IMAGE_EXTENSIONS.map((e) => `.${e}`).join(',') + ',image/png,image/jpeg,image/webp,image/gif,image/bmp'}
      multiple
      tabIndex={-1}
      aria-hidden="true"
      style={{ display: 'none' }}
      onChange={(e) => {
        const files = e.currentTarget.files
        // Copy the File objects BEFORE resetting the input; resetting can invalidate the live FileList.
        const picked = files ? Array.from(files) : []
        e.currentTarget.value = ''
        if (picked.length === 0) return
        void readImageFiles(picked).then(onPicked).catch((err) => onError(err instanceof Error ? err.message : '选择图片失败'))
      }}
    />
  )
  return { inputRef, open, input }
}
