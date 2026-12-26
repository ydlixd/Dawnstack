import fs from 'node:fs'
import path from 'node:path'
import { app, shell } from 'electron'

export interface ShortcutMigrationReport {
  created: number
  updated: number
  removed: number
  skipped: number
}

// 旧版快捷方式名称，保留用于升级迁移；当前品牌为 Dawnstack。
const OLD_NAMES = ['千手 QianShou']
const NEW_NAME = 'Dawnstack'
const OLD_EXES = ['千手 QianShou.exe']
const NEW_EXE = 'Dawnstack.exe'
const BRAND_DESCRIPTION = 'Dawnstack — 多 Agent 协作桌面客户端'

function normalizePath(value: string): string {
  return path.win32.resolve(value).toLowerCase()
}

function readShortcut(file: string): Electron.ShortcutDetails | null {
  try {
    if (!fs.existsSync(file)) return null
    return shell.readShortcutLink(file)
  } catch {
    return null
  }
}

function isOurTarget(target: unknown): boolean {
  if (typeof target !== 'string' || !target) return false
  const base = path.win32.basename(target).toLowerCase()
  return base === NEW_EXE.toLowerCase() || OLD_EXES.some((name) => base === name.toLowerCase())
}

function hasNewExeBeside(target: string): string | null {
  if (typeof target !== 'string' || !target) return null
  const candidate = path.win32.join(path.win32.dirname(target), NEW_EXE)
  return fs.existsSync(candidate) ? candidate : null
}

function makeOptions(
  source: Electron.ShortcutDetails,
  target: string,
  icon: string,
  description: string
): Electron.ShortcutDetails {
  return {
    target,
    args: source.args || '',
    cwd: source.cwd || path.dirname(target),
    description: description || source.description || '',
    icon: icon || target,
    iconIndex: 0,
    ...(source.appUserModelId ? { appUserModelId: source.appUserModelId } : {}),
    ...(source.toastActivatorClsid ? { toastActivatorClsid: source.toastActivatorClsid } : {})
  }
}

function writeShortcut(file: string, options: Electron.ShortcutDetails, operation: 'create' | 'update'): boolean {
  try {
    return shell.writeShortcutLink(file, operation, options)
  } catch {
    return false
  }
}

function candidateDirs(): string[] {
  const override = String(process.env.DAWNSTACK_SHORTCUT_DIRS || '').trim()
  if (override) {
    return override
      .split(path.delimiter)
      .map((x) => x.trim())
      .filter(Boolean)
  }
  const dirs = new Set<string>()
  const add = (dir: string | undefined): void => {
    if (!dir) return
    try {
      if (fs.existsSync(dir)) dirs.add(dir)
    } catch {
      // ignore
    }
  }
  try {
    add(app.getPath('desktop'))
  } catch {
    // ignore
  }
  add(process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : '')
  try {
    const appData = app.getPath('appData')
    add(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
    add(path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'))
  } catch {
    // ignore
  }
  if (process.env.ProgramData) {
    add(path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  }
  return [...dirs]
}

function resolveBrandIcon(): string {
  const packaged = path.join(process.resourcesPath || '', 'icon.ico')
  if (packaged && fs.existsSync(packaged)) return packaged
  const dev = path.resolve(__dirname, '../../resources/icon.ico')
  return fs.existsSync(dev) ? dev : ''
}

function shortcutCategory(dir: string): string {
  const lower = dir.toLowerCase()
  if (lower.includes('taskbar')) return 'taskbar'
  if (lower.includes('start menu')) return 'startmenu'
  if (lower.includes('desktop')) return 'desktop'
  return 'other'
}

export interface ShortcutChoice {
  dir: string
  target: string
}

/**
 * 同一类入口（桌面或开始菜单）在「按用户」和「所有用户」目录各有一份同名快捷方式时，
 * Windows 会把两份都显示出来。按以下优先级选出唯一保留的一份：
 * 1. 指向当前正在运行的可执行文件；2. 位于当前安装目录；3. 与安装范围一致（全机安装优先公共目录）。
 */
export function pickShortcutToKeep(
  candidates: ShortcutChoice[],
  options: { currentExe: string; machineWide: boolean; publicRoot: string }
): number {
  if (candidates.length === 0) return -1
  const exe = normalizePath(options.currentExe)
  const currentDir = normalizePath(path.win32.dirname(options.currentExe))
  const publicRoot = normalizePath(options.publicRoot)
  const score = (candidate: ShortcutChoice): number => {
    let value = 0
    const target = normalizePath(candidate.target)
    if (target === exe) value += 4
    if (normalizePath(path.win32.dirname(candidate.target)) === currentDir) value += 2
    const isPublic = !!options.publicRoot && normalizePath(candidate.dir).startsWith(publicRoot)
    if (isPublic === options.machineWide) value += 1
    return value
  }
  let best = 0
  let bestScore = score(candidates[0])
  for (let i = 1; i < candidates.length; i += 1) {
    const value = score(candidates[i])
    if (value > bestScore) {
      best = i
      bestScore = value
    }
  }
  return best
}

/**
 * Windows 旧版通过增量更新升级后，可执行文件仍是更早的「千手 QianShou.exe」，
 * 桌面/开始菜单快捷方式的图标因此不会自动变化。这里在应用启动时：
 * - 更新已有新快捷方式的图标；
 * - 将旧快捷方式替换为新的「Dawnstack」快捷方式（钉在任务栏的入口只更新图标，避免破坏固定关系）；
 * - 不重新创建用户已删除的快捷方式。
 */
export function migrateBrandShortcuts(logger: (msg: string) => void = () => undefined): ShortcutMigrationReport {
  const report: ShortcutMigrationReport = { created: 0, updated: 0, removed: 0, skipped: 0 }
  if (process.platform !== 'win32' || !app.isPackaged) return report
  const icon = resolveBrandIcon()
  const currentDir = normalizePath(path.dirname(process.execPath))
  const dirs = candidateDirs()
  for (const dir of dirs) {
    const newFile = path.join(dir, `${NEW_NAME}.lnk`)
    const newDetails = readShortcut(newFile)
    const isPinned = normalizePath(dir).includes(path.join('user pinned', 'taskbar').toLowerCase())
    const oldEntries = OLD_NAMES.map((name) => {
      const file = path.join(dir, `${name}.lnk`)
      return { file, details: readShortcut(file) }
    }).filter((entry): entry is { file: string; details: Electron.ShortcutDetails } => !!entry.details)

    if (newDetails) {
      const target = hasNewExeBeside(newDetails.target) || newDetails.target
      const options = makeOptions(newDetails, target, icon, BRAND_DESCRIPTION)
      if (target !== newDetails.target || icon !== newDetails.icon) {
        if (writeShortcut(newFile, options, 'update')) report.updated++
        else report.skipped++
      }
      for (const old of oldEntries) {
        if (!isOurTarget(old.details.target)) continue
        try {
          fs.unlinkSync(old.file)
          report.removed++
        } catch {
          report.skipped++
        }
      }
      continue
    }

    const primaryOld = oldEntries.find((entry) => isOurTarget(entry.details.target))
    if (primaryOld) {
      const oldDetails = primaryOld.details
      const target = hasNewExeBeside(oldDetails.target) || oldDetails.target
      const options = makeOptions(oldDetails, target, icon, BRAND_DESCRIPTION)
      if (isPinned) {
        if (icon && icon !== oldDetails.icon && writeShortcut(primaryOld.file, options, 'update')) report.updated++
        else report.skipped++
        continue
      }
      if (writeShortcut(newFile, options, 'create')) {
        report.created++
        for (const old of oldEntries) {
          if (!isOurTarget(old.details.target)) continue
          try {
            fs.unlinkSync(old.file)
            report.removed++
          } catch {
            report.skipped++
          }
        }
      } else if (icon && icon !== oldDetails.icon && writeShortcut(primaryOld.file, options, 'update')) {
        // 无法在公共桌面等目录创建新快捷方式时，至少把旧快捷方式的图标刷新为新品牌
        report.updated++
      } else {
        report.skipped++
      }
      continue
    }

    for (const old of oldEntries) {
      if (!isOurTarget(old.details.target)) report.skipped++
    }
  }

  // 旧版可能同时存在「按用户」和「所有用户」两套快捷方式（桌面/开始菜单各一份）。
  // 迁移后名称相同但路径不同，Windows 会显示两个「Dawnstack」图标；这里按安装范围去重。
  const machineWide = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]
    .filter((p): p is string => !!p)
    .some((p) => currentDir.startsWith(normalizePath(p)))
  const publicRoot = process.env.PUBLIC ? normalizePath(process.env.PUBLIC) : ''
  const byCategory = new Map<string, ShortcutChoice[]>()
  for (const dir of dirs) {
    const file = path.join(dir, `${NEW_NAME}.lnk`)
    const details = readShortcut(file)
    if (!details || !isOurTarget(details.target)) continue
    const category = shortcutCategory(dir)
    if (category === 'taskbar' || category === 'other') continue
    const list = byCategory.get(category) || []
    list.push({ dir, target: details.target })
    byCategory.set(category, list)
  }
  for (const list of byCategory.values()) {
    if (list.length <= 1) continue
    const keep = pickShortcutToKeep(list, {
      currentExe: process.execPath,
      machineWide,
      publicRoot
    })
    for (let i = 0; i < list.length; i += 1) {
      if (i === keep) continue
      try {
        fs.unlinkSync(path.join(list[i].dir, `${NEW_NAME}.lnk`))
        report.removed++
      } catch {
        report.skipped++
      }
    }
  }
  logger(
    `brand shortcuts: created=${report.created} updated=${report.updated} removed=${report.removed} skipped=${report.skipped} exe=${currentDir}`
  )
  return report
}
