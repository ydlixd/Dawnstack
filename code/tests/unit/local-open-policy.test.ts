import { describe, expect, it } from 'vitest'
import { isDeniedOpenExt, isUnsafeOpenPath, normalizeOpenTarget, openTargetExt } from '@shared/local-open-policy'

describe('app:openPath 的路径策略', () => {
  it('在访问文件系统前拒绝反斜杠与正斜杠形式的 UNC、设备路径', () => {
    for (const p of ['\\\\\\\\attacker\\share\\x.txt', '//attacker/share/x.txt', '//./pipe/x', '\\\\?\\C:\\x\\a.txt', '/\\server/share']) {
      expect(isUnsafeOpenPath(p, 'win32')).toBe(true)
    }
    expect(isUnsafeOpenPath('C:\\work\\report.pdf', 'win32')).toBe(false)
    expect(isUnsafeOpenPath('docs/report.pdf', 'win32')).toBe(false)
  })

  it('拒绝 Windows 备用数据流与交替尾随字符，防止绕过扩展名黑名单', () => {
    for (const p of ['C:\\x\\evil.exe::$DATA', 'C:\\x\\evil.exe::$DATA ', 'C:\\x\\evil.exe::$DATA.', 'C:\\x\\evil.exe::$DATA::$DATA .']) {
      expect(isUnsafeOpenPath(p, 'win32')).toBe(true)
    }
    for (const p of ['C:\\x\\evil.exe::$DATA', 'C:\\x\\evil.exe::$DATA ', 'C:\\x\\evil.exe::$DATA.', 'C:\\x\\evil.exe.', 'C:\\x\\evil.exe   ', 'C:\\x\\evil.exe::$DATA::$DATA .']) {
      expect(openTargetExt(p)).toBe('.exe')
      expect(isDeniedOpenExt(openTargetExt(p))).toBe(true)
    }
    expect(normalizeOpenTarget('evil.exe::$DATA .')).toBe('evil.exe')
    expect(isDeniedOpenExt('.exe')).toBe(true)
    expect(isDeniedOpenExt('.application')).toBe(true)
    expect(isDeniedOpenExt('.msix')).toBe(true)
    expect(isDeniedOpenExt('.pdf')).toBe(false)
    expect(isDeniedOpenExt('')).toBe(true)
  })

  it('拒绝 NUL 与控制字符，并拒绝非字符串输入', () => {
    expect(isUnsafeOpenPath('C:\\x\\a.txt\0.png', 'win32')).toBe(true)
    expect(isUnsafeOpenPath('C:\\x\\a\n.txt', 'win32')).toBe(true)
    expect(isUnsafeOpenPath(null, 'win32')).toBe(true)
    expect(isUnsafeOpenPath('', 'win32')).toBe(true)
  })
})
