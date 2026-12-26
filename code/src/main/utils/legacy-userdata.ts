import fs from 'node:fs'
import path from 'node:path'

/**
 * 旧版更新流程会把一次性自动登录标记写到旧 qianshou 数据目录。
 * 新旧版本数据目录不同，启动时要把更新的那条标记迁移到新目录，保证更新重启后直接进入系统。
 */
export function migrateLegacyAutoLogin(legacyDir: string, userData: string): void {
  const legacyFile = path.join(legacyDir, 'auto-login.json')
  if (!fs.existsSync(legacyFile)) return
  const targetFile = path.join(userData, 'auto-login.json')
  try {
    const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as { createdAt?: unknown }
    const legacyAt = Number(legacy.createdAt) || 0
    let targetAt = 0
    if (fs.existsSync(targetFile)) {
      try {
        const target = JSON.parse(fs.readFileSync(targetFile, 'utf8')) as { createdAt?: unknown }
        targetAt = Number(target.createdAt) || 0
      } catch {
        targetAt = 0
      }
    }
    if (legacyAt > targetAt) {
      fs.mkdirSync(userData, { recursive: true })
      fs.copyFileSync(legacyFile, targetFile)
    }
    fs.unlinkSync(legacyFile)
  } catch (e) {
    console.error('[migrate] legacy auto-login migration failed', e)
  }
}
