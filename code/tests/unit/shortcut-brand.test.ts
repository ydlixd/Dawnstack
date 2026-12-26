import { describe, expect, it, vi } from 'vitest'

// 发布 CI 的 npm ci 使用 --ignore-scripts（不下载 Electron 二进制）；本用例只测试纯函数，
// 用轻量替身隔离 electron 运行时导入，避免依赖本机 Electron 安装。
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '' },
  shell: { readShortcutLink: () => null, writeShortcutLink: () => false }
}))
import { pickShortcutToKeep } from '@main/services/shortcut-brand.service'

describe('快捷方式品牌迁移：桌面/开始菜单去重', () => {
  const publicRoot = 'c:\\users\\public'
  const currentExe = 'C:\\Program Files\\dawnstack\\Dawnstack.exe'

  it('全机安装优先保留公共桌面中指向当前程序的快捷方式，删除用户桌面残留', () => {
    const keep = pickShortcutToKeep(
      [
        { dir: 'C:\\Users\\Administrator\\Desktop', target: 'C:\\Program Files\\qianshou\\千手 QianShou.exe' },
        { dir: 'C:\\Users\\Public\\Desktop', target: currentExe }
      ],
      { currentExe, machineWide: true, publicRoot }
    )
    expect(keep).toBe(1)
  })

  it('按用户安装优先保留指向当前程序的用户桌面快捷方式', () => {
    const localExe = 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\dawnstack\\Dawnstack.exe'
    const keep = pickShortcutToKeep(
      [
        { dir: 'C:\\Users\\Public\\Desktop', target: 'C:\\Program Files\\qianshou\\千手 QianShou.exe' },
        { dir: 'C:\\Users\\Administrator\\Desktop', target: localExe }
      ],
      { currentExe: localExe, machineWide: false, publicRoot }
    )
    expect(keep).toBe(1)
  })

  it('旧目录中运行的程序（千手 exe）也能识别当前快捷方式', () => {
    const legacyExe = 'C:\\Program Files\\qianshou\\千手 QianShou.exe'
    const keep = pickShortcutToKeep(
      [
        { dir: 'C:\\Users\\Administrator\\Desktop', target: 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\dawnstack\\Dawnstack.exe' },
        { dir: 'C:\\Users\\Public\\Desktop', target: legacyExe }
      ],
      { currentExe: legacyExe, machineWide: true, publicRoot }
    )
    expect(keep).toBe(1)
  })

  it('没有候选时返回 -1，相同范围时优先与安装范围一致的目录', () => {
    expect(pickShortcutToKeep([], { currentExe, machineWide: true, publicRoot })).toBe(-1)
    const keep = pickShortcutToKeep(
      [
        { dir: 'C:\\Users\\Administrator\\Desktop', target: 'C:\\Somewhere\\Dawnstack.exe' },
        { dir: 'C:\\Users\\Public\\Desktop', target: 'C:\\Somewhere\\Dawnstack.exe' }
      ],
      { currentExe, machineWide: true, publicRoot }
    )
    expect(keep).toBe(1)
  })
})
