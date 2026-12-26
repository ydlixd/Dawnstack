/** 群聊附件限制与图片类型判断（主进程选择文件、校验消息与渲染层提示共用）。 */
export const MAX_GROUP_ATTACHMENTS = 6
export const MAX_GROUP_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_GROUP_FILE_BYTES = 200 * 1024 * 1024
export const MAX_GROUP_IMAGE_DATA_URL_CHARS = Math.ceil((MAX_GROUP_IMAGE_BYTES * 4) / 3) + 128

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp'
}

export const GROUP_IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_BY_EXT)

export function groupImageMime(fileName: string): string | undefined {
  const ext = String(fileName || '').toLowerCase().split('.').pop() || ''
  return IMAGE_MIME_BY_EXT[ext]
}

export function isAllowedGroupImageDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length > MAX_GROUP_IMAGE_DATA_URL_CHARS) return false
  return /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,[A-Za-z0-9+/=]+$/.test(value)
}

export function formatAttachmentSize(value?: number): string {
  const n = Number(value) || 0
  if (n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}
