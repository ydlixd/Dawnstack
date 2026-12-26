import { describe, expect, it } from 'vitest'
import { validateApiKey } from '@shared/api-key'

describe('自定义模型 API Key 格式校验', () => {
  it('合法 Key 与空 Key（本地免鉴权）通过', () => {
    // add by ydlixd 2026-12-22: 安全修复 H-01，原用例此处写入了真实火山方舟 API Key 明文，
    // 既造成密钥入库，也会命中 scripts/check-secrets.cjs 的 ark- 规则导致凭据门禁 exit(1)。
    // 改为等长但非十六进制的虚构占位值：校验逻辑只关心字符集与结构，不关心是否真实存在。
    expect(validateApiKey('ark-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx-xxxxx')).toBeNull()
    expect(validateApiKey('sk-12345678')).toBeNull()
    expect(validateApiKey('')).toBeNull()
  })

  it('拒绝加密存储值、掩码、空白字符与非 ASCII 字符', () => {
    expect(validateApiKey('enc:djEwabc')).toContain('加密存储值')
    // add by ydlixd 2026-12-22: 安全修复 N-2 回归用例，loc:（本机密钥密文前缀）同样必须被拒绝，
    // 否则用户把 config.json 中的 loc: 密文粘贴进输入框会绕过校验并直接发往上游。
    expect(validateApiKey('loc:djEwabc')).toContain('加密存储值')
    expect(validateApiKey('b64:abc')).toContain('加密存储值')
    expect(validateApiKey('ark-1234***')).toContain('脱敏')
    expect(validateApiKey('ark-1234 5678')).toContain('空格')
    expect(validateApiKey('ark-1234\n5678')).toContain('空格')
    expect(validateApiKey('ark-１２３４５６７８')).toContain('非 ASCII')
    expect(validateApiKey('"ark-12345678"')).toContain('引号')
  })
})
