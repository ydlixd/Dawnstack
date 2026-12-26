import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { SettingsService } from '@main/services/settings.service'

describe('设置服务：默认模型与通知框大小', () => {
  it('已有自定义模型时自动将其设为新建会话默认模型', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-'))
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ customModels: [{ id: 'cm1', name: '示例模型', modelId: 'ep-ark', baseUrl: 'https://example.com/v1', apiKey: '', agentKeys: [], createdAt: 1 }] }),
      'utf8'
    )
    const svc = new SettingsService(dir)
    expect(svc.get().newSessionModel).toBe('ep-ark')
    expect(svc.get().notifyPanelWidth).toBe(252)
    expect(svc.get().notifyPanelHeight).toBe(190)
  })

  it('通知框宽高越界时自动收敛到合法范围', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-'))
    const svc = new SettingsService(dir)
    expect(svc.update({ notifyPanelWidth: 100, notifyPanelHeight: 999 }).notifyPanelWidth).toBe(200)
    expect(svc.get().notifyPanelHeight).toBe(420)
    expect(svc.update({ notifyPanelWidth: 300, notifyPanelHeight: 240 }).notifyPanelWidth).toBe(300)
    expect(svc.get().notifyPanelHeight).toBe(240)
  })

  it('界面缩放默认 100% 并收敛到 80%–130%', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-'))
    const svc = new SettingsService(dir)
    expect(svc.get().uiScale).toBe(1)
    expect(svc.update({ uiScale: 5 }).uiScale).toBe(1.3)
    expect(svc.update({ uiScale: 0.1 }).uiScale).toBe(0.8)
    expect(svc.update({ uiScale: 1.15 }).uiScale).toBe(1.15)
  })

  it('加载与保存设置时过滤已移除引擎的路径与模型配置，避免保存校验失败', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-legacy-'))
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        customAgentPaths: {
          deveco: 'C:/dev/deveco.exe',
          idp: 'D:/idp/app.exe',
          zhinengjiaofu: 'C:/vendor/bridge.exe',
          yonwork: 'C:/yonwork/app.exe'
        },
        customModels: [
          {
            id: 'cm1',
            name: 'Ark',
            modelId: 'ep-ark',
            baseUrl: 'https://example.com/v1',
            apiKey: '',
            agentKeys: ['deveco', 'idp', 'yonwork'],
            createdAt: 1
          }
        ]
      }),
      'utf8'
    )
    const svc = new SettingsService(dir)
    expect(svc.get().customAgentPaths).toEqual({ deveco: 'C:/dev/deveco.exe' })
    expect(svc.get().customModels[0].agentKeys).toEqual(['deveco'])
    const legacyPaths = { deveco: 'C:/dev/deveco.exe', yonwork: 'C:/old/app.exe' } as Partial<Record<string, string>>
    const saved = svc.update({ customAgentPaths: legacyPaths as never })
    expect(saved.customAgentPaths).toEqual({ deveco: 'C:/dev/deveco.exe' })
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as { customAgentPaths: Record<string, string> }
    expect(Object.keys(onDisk.customAgentPaths)).toEqual(['deveco'])
  })

  it('来自其他电脑的 API Key 密文本机无法解密：标记为需重新输入，保存设置不会清空原密文', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-undecryptable-'))
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        customModels: [
          {
            id: 'cm1',
            name: '示例模型',
            modelId: 'ep-ark',
            baseUrl: 'https://ark.example.com/api/v3',
            apiKey: 'enc:OTHER-MACHINE-CIPHERTEXT',
            agentKeys: [],
            createdAt: 1
          }
        ]
      }),
      'utf8'
    )
    const codec = {
      encrypt: (text: string) => `enc:${Buffer.from(text, 'utf8').toString('base64')}`,
      decrypt: (text: string) => {
        if (text === 'enc:OTHER-MACHINE-CIPHERTEXT') throw new Error('decrypt failed on this device')
        return Buffer.from(text.slice(4), 'base64').toString('utf8')
      }
    }
    const svc = new SettingsService(dir, true, codec)
    const loaded = svc.get().customModels[0]
    expect(loaded.apiKey).toBe('')
    expect(loaded.apiKeyState).toBe('undecryptable')

    // 模拟用户在设置弹窗里保存了其他改动（表单带回的 apiKey 为空）：原密文不能被清空。
    svc.update({ notifyPanelWidth: 300, customModels: svc.get().customModels })
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
      customModels: { apiKey: string; apiKeyState?: string }[]
    }
    expect(onDisk.customModels[0].apiKey).toBe('enc:OTHER-MACHINE-CIPHERTEXT')
    expect(onDisk.customModels[0].apiKeyState).toBeUndefined()
    expect(svc.get().customModels[0].apiKeyState).toBe('undecryptable')

    // 用户在本机重新输入原始 API Key 后，用本机安全存储重新加密，状态恢复可用。
    svc.update({ customModels: [{ ...svc.get().customModels[0], apiKey: 'ark-new-key' }] })
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
      customModels: { apiKey: string }[]
    }
    expect(after.customModels[0].apiKey).toBe(`enc:${Buffer.from('ark-new-key', 'utf8').toString('base64')}`)
    expect(svc.get().customModels[0].apiKeyState).toBe('ok')
    // 重新加载（模拟重启）可正常解密
    const reloaded = new SettingsService(dir, true, codec)
    expect(reloaded.get().customModels[0].apiKey).toBe('ark-new-key')
    expect(reloaded.get().customModels[0].apiKeyState).toBe('ok')
  })
})

describe('设置服务：自定义大模型启用状态', () => {
  it('旧配置缺少 enabled 时默认启用；停用状态会持久化并在重启后保留', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-settings-enabled-'))
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        customModels: [
          { id: 'cm1', name: '旧模型', modelId: 'old-model', baseUrl: 'https://example.com/v1', apiKey: '', agentKeys: [], createdAt: 1 }
        ]
      }),
      'utf8'
    )
    const svc = new SettingsService(dir)
    expect(svc.get().customModels[0].enabled).toBe(true)

    const updated = svc.update({
      customModels: [{ ...svc.get().customModels[0], enabled: false, agentKeys: ['codex', 'claude'] }]
    })
    expect(updated.customModels[0].enabled).toBe(false)
    expect(updated.customModels[0].agentKeys).toEqual(['codex', 'claude'])

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as {
      customModels: { enabled?: boolean; agentKeys: string[] }[]
    }
    expect(onDisk.customModels[0].enabled).toBe(false)
    expect(onDisk.customModels[0].agentKeys).toEqual(['codex', 'claude'])
    expect(new SettingsService(dir).get().customModels[0].enabled).toBe(false)
  })
})
