import { describe, expect, it } from 'vitest'
import { isBgColorCompatible, isLightHexColor } from '../../src/shared/color'

describe('color contrast helpers', () => {
  it('classifies light and dark colors', () => {
    expect(isLightHexColor('#f4f6fa')).toBe(true)
    expect(isLightHexColor('#e8f3f1')).toBe(true)
    expect(isLightHexColor('#1e293b')).toBe(false)
    expect(isLightHexColor('#0f172a')).toBe(false)
  })

  it('rejects mismatched theme and background colors', () => {
    expect(isBgColorCompatible('dark', '#f4f6fa')).toBe(false)
    expect(isBgColorCompatible('light', '#0f172a')).toBe(false)
    expect(isBgColorCompatible('dark', '#0f172a')).toBe(true)
    expect(isBgColorCompatible('light', '#f4f6fa')).toBe(true)
    expect(isBgColorCompatible('dark', 'invalid')).toBe(false)
  })
})
