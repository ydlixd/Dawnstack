import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RELEASE_PLATFORMS,
  RELEASE_PLATFORM_KEYS,
  RELEASE_PLATFORM_LABELS,
  RELEASE_PRODUCT_CATALOG,
  RELEASE_SCOPE_DESCRIPTIONS,
  normalizeReleasePlatforms,
  normalizeReleaseProducts,
  releasePlatformsText,
  releaseProductIdForRepo,
  releaseProductsText,
  releaseScopeDescription
} from '@shared/release-stages'

describe('发布版本：多产品 / 多平台选项与默认值', () => {
  const normalizeDir = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

  it('产品选项来自公开版内置登记表，只包含 Dawnstack，且都带展示名', () => {
    const ids = RELEASE_PRODUCT_CATALOG.map((item) => item.id)
    expect(ids).toEqual(['dawnstack'])
    expect(RELEASE_PRODUCT_CATALOG[0].repoDir).toBe('')
    // 每个选项都要有展示名
    for (const item of RELEASE_PRODUCT_CATALOG) expect(item.name.length).toBeGreaterThan(0)
  })

  it('产品默认不全选：未显式选择时归一化结果为空，公开版不按本机绝对路径自动推断', () => {
    expect(normalizeReleaseProducts(undefined)).toEqual([])
    expect(normalizeReleaseProducts([])).toEqual([])
    // 任何仓库都不得默认全选；公开版不内置本机仓库路径，因此由用户显式选择产品。
    expect(releaseProductIdForRepo('D:\\some\\unknown-repo')).toBeNull()
    expect(releaseProductIdForRepo('D:\\some\\local-repo')).toBeNull()
    expect(releaseProductIdForRepo('')).toBeNull()
  })

  it('产品选择去重并过滤未登记 id，展示名可读', () => {
    expect(normalizeReleaseProducts(['codeguard', 'dawnstack', 'dawnstack', 'not-exist'])).toEqual(['dawnstack'])
    expect(releaseProductsText(['dawnstack'])).toContain('Dawnstack')
    expect(releaseProductsText([])).toBe('')
  })

  it('内置产品选项 id 不重复，不含可泄露的本机路径', () => {
    const ids = RELEASE_PRODUCT_CATALOG.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of RELEASE_PRODUCT_CATALOG) {
      expect(normalizeDir(item.repoDir)).toBe('')
    }
  })

  it('平台选项与中文展示名保持稳定，默认全选', () => {
    expect(RELEASE_PLATFORM_KEYS).toEqual(['windows', 'macos'])
    expect(RELEASE_PLATFORM_LABELS.windows).toBe('Windows x64')
    expect(RELEASE_PLATFORM_LABELS.macos).toBe('macOS aarch64')
    expect(DEFAULT_RELEASE_PLATFORMS).toEqual(['windows', 'macos'])
    // 空选择回退到默认全选；非法值被过滤
    expect(normalizeReleasePlatforms(undefined)).toEqual(['windows', 'macos'])
    expect(normalizeReleasePlatforms([])).toEqual(['windows', 'macos'])
    expect(normalizeReleasePlatforms(['linux'])).toEqual(['windows', 'macos'])
    expect(normalizeReleasePlatforms(['macos', 'macos'])).toEqual(['macos'])
    expect(releasePlatformsText(['macos'])).toBe('macOS aarch64')
    expect(releasePlatformsText(['windows', 'macos'])).toBe('Windows x64 + macOS aarch64')
  })

  it('scope 描述按所选平台动态生成，且增量范围保留平台不丢弃', () => {
    expect(releaseScopeDescription('full', ['windows'])).toContain('Windows x64')
    expect(releaseScopeDescription('full', ['windows'])).not.toContain('macOS')
    expect(releaseScopeDescription('incremental', ['macos'])).toContain('macOS aarch64')
    expect(releaseScopeDescription('incremental', ['macos'])).toContain('增量')
    // incremental 时平台仍被保留，不会因为选择增量而丢弃平台
    expect(releaseScopeDescription('incremental', ['windows', 'macos'])).toContain('Windows x64 + macOS aarch64')
    expect(releaseScopeDescription('both', ['macos'])).toContain('macOS aarch64')
    // 兼容旧调用方的静态映射仍可编译，且与默认平台动态生成一致
    expect(RELEASE_SCOPE_DESCRIPTIONS.full).toBe(releaseScopeDescription('full', DEFAULT_RELEASE_PLATFORMS))
    expect(RELEASE_SCOPE_DESCRIPTIONS.incremental).toBe(releaseScopeDescription('incremental', DEFAULT_RELEASE_PLATFORMS))
    expect(RELEASE_SCOPE_DESCRIPTIONS.both).toBe(releaseScopeDescription('both', DEFAULT_RELEASE_PLATFORMS))
  })
})
