import fs from 'node:fs'
import path from 'node:path'

/**
 * 记录用户在系统文件/目录选择器中实际选中的路径（规范化真实路径），
 * 只允许后续的导入/上传/附件/引擎路径设置继续读取这些已授权目标。
 * 这样即使渲染层被注入脚本，也不能把任意本地文件路径直接交给主进程读取或外传。
 */
export class PickGrantRegistry {
  private readonly files = new Set<string>()
  private readonly dirs = new Set<string>()

  private canonical(target: string): string {
    try {
      return fs.realpathSync.native(path.resolve(target))
    } catch {
      return path.resolve(target)
    }
  }

  grantFiles(targets: readonly string[]): void {
    for (const target of targets) {
      if (typeof target === 'string' && target.trim()) this.files.add(this.canonical(target))
    }
  }

  grantDirectory(dir: string): void {
    if (typeof dir === 'string' && dir.trim()) this.dirs.add(this.canonical(dir))
  }

  canRead(target: string): boolean {
    if (typeof target !== 'string' || !target.trim()) return false
    const real = this.canonical(target)
    if (this.files.has(real)) return true
    for (const dir of this.dirs) {
      const rel = path.relative(dir, real)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true
    }
    return false
  }
}
