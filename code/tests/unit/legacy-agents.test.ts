import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENT_KEYS, resolveAgentManifest } from '@shared/agents'
import { buildSessionMarkdown } from '@main/services/export.service'
import { migrateLegacyAutoLogin } from '@main/utils/legacy-userdata'
import type { Session } from '@shared/types'

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('已移除预置引擎兼容', () => {
  it('移除后的引擎不在预置列表中，但可解析出历史展示信息', () => {
    expect(AGENT_KEYS).toHaveLength(20)
    expect(AGENT_KEYS).not.toContain('idp')
    expect(AGENT_KEYS).not.toContain('zhinengjiaofu')
    expect(AGENT_KEYS).not.toContain('yonwork')
    expect(resolveAgentManifest('idp')).toMatchObject({ name: '智能开发平台', legacy: true })
    expect(resolveAgentManifest('zhinengjiaofu')).toMatchObject({ name: '智能交付', legacy: true })
    expect(resolveAgentManifest('yonwork')).toMatchObject({ name: '历史工作台引擎', legacy: true })
    expect(resolveAgentManifest('unknown-engine')).toMatchObject({ name: 'unknown-engine', legacy: true })
    expect(resolveAgentManifest('deveco')).toMatchObject({ name: 'DevEco Code' })
    expect(resolveAgentManifest('deveco').legacy).toBeFalsy()
  })

  it('导出历史会话时不因引擎已移除而崩溃', () => {
    const session: Session = {
      id: 's-legacy',
      agentKey: 'idp' as Session['agentKey'],
      title: '历史会话',
      model: 'idp/default',
      mode: 'default',
      pinned: false,
      unread: 0,
      createdAt: 1,
      updatedAt: 1,
      lastMessageAt: 1,
      lastPreview: ''
    }
    const md = buildSessionMarkdown(session, [])
    expect(md).toContain('Agent：智能开发平台')
  })

  it('自动登录标记：旧目录有更新记录时迁移到新目录并清理旧文件', () => {
    const root = tmp('qs-legacy-auto-new-')
    const legacy = path.join(root, 'qianshou')
    const userData = path.join(root, 'dawnstack')
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(
      path.join(legacy, 'auto-login.json'),
      JSON.stringify({ username: 'admin', displayName: '系统管理员', createdAt: 200 }),
      'utf8'
    )
    try {
      migrateLegacyAutoLogin(legacy, userData)
      expect(JSON.parse(fs.readFileSync(path.join(userData, 'auto-login.json'), 'utf8'))).toMatchObject({ username: 'admin' })
      expect(fs.existsSync(path.join(legacy, 'auto-login.json'))).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('自动登录标记：新目录已有更新记录时不被旧文件覆盖', () => {
    const root = tmp('qs-legacy-auto-existing-')
    const legacy = path.join(root, 'qianshou')
    const userData = path.join(root, 'dawnstack')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(userData, { recursive: true })
    fs.writeFileSync(
      path.join(legacy, 'auto-login.json'),
      JSON.stringify({ username: 'legacy', createdAt: 100 }),
      'utf8'
    )
    fs.writeFileSync(
      path.join(userData, 'auto-login.json'),
      JSON.stringify({ username: 'current', createdAt: 200 }),
      'utf8'
    )
    try {
      migrateLegacyAutoLogin(legacy, userData)
      expect(JSON.parse(fs.readFileSync(path.join(userData, 'auto-login.json'), 'utf8'))).toMatchObject({ username: 'current' })
      expect(fs.existsSync(path.join(legacy, 'auto-login.json'))).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
