import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { GroupChatService } from '@main/services/group-chat.service'
import type { AdapterRegistry } from '@main/adapters/registry'
import type { Broadcaster } from '@main/services/broadcaster'
import type { SettingsService } from '@main/services/settings.service'
import { Db } from '@main/storage/db'
import { IPC } from '@shared/ipc'

async function setup(file?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-group-mgmt-'))
  const dbFile = file || path.join(dir, 'groups.db')
  const db = new Db(dbFile)
  await db.open()
  const events: { channel: string; payload: unknown }[] = []
  const bus: Broadcaster = {
    emit(channel, payload) {
      events.push({ channel, payload })
    }
  }
  // 收藏与删除不依赖引擎与真实模型；发送/停止路径使用演示模式的短延迟。
  const settings = { get: () => ({ demoMode: true }) } as unknown as SettingsService
  const registry = {} as AdapterRegistry
  const service = new GroupChatService(db, registry, settings, bus)
  return { dir, file: dbFile, db, service, settings, registry, bus, events }
}

describe('汇智厅 · 讨论群管理', () => {
  it('收藏的讨论群置顶且持久化，取消收藏后恢复原排序', async () => {
    const ctx = await setup()
    try {
      const before = ctx.service.list()
      expect(before.length).toBeGreaterThanOrEqual(3)
      expect(before.every((g) => g.favorite === false)).toBe(true)
      const target = before[before.length - 1]
      const updatedAt = target.updatedAt

      const saved = ctx.service.setFavorite(target.id, true)
      expect(saved.favorite).toBe(true)
      expect(saved.updatedAt).toBe(updatedAt)
      expect(ctx.service.list()[0].id).toBe(target.id)

      ctx.db.close()
      const reopened = await setup(ctx.file)
      try {
        expect(reopened.service.list()).toHaveLength(before.length)
        expect(reopened.service.list()[0]).toMatchObject({ id: target.id, favorite: true })
        expect(reopened.service.get(target.id).updatedAt).toBe(updatedAt)

        const unfav = reopened.service.setFavorite(target.id, false)
        expect(unfav.favorite).toBe(false)
        expect(reopened.service.list()[0].id).not.toBe(target.id)
      } finally {
        reopened.db.close()
      }
    } finally {
      try {
        ctx.db.close()
      } catch {
        // 已在上面的持久化测试中关闭
      }
    }
  })

  it('删除讨论群会一并清理成员、消息与共识，不影响其他讨论群', async () => {
    const ctx = await setup()
    try {
      const all = ctx.service.list()
      const target = all.find((g) => g.messages.length > 1) || all[0]
      const other = all.find((g) => g.id !== target.id)
      expect(target.messages.length).toBeGreaterThan(0)
      expect(other).toBeTruthy()

      ctx.service.delete(target.id)

      expect(() => ctx.service.get(target.id)).toThrow('群聊不存在或已被删除')
      expect(ctx.service.list().some((g) => g.id === target.id)).toBe(false)
      expect(ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM group_chats WHERE id = ?', [target.id])?.c).toBe(0)
      expect(
        ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM group_chat_members WHERE group_id = ?', [target.id])?.c
      ).toBe(0)
      expect(
        ctx.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM group_chat_messages WHERE group_id = ?', [target.id])?.c
      ).toBe(0)
      expect(ctx.service.get(other!.id).messages).toHaveLength(other!.messages.length)
      expect(ctx.events.some((e) => e.channel === IPC.evtGroupTyping && (e.payload as { groupId: string }).groupId === target.id)).toBe(true)
    } finally {
      ctx.db.close()
    }
  })

  it('发言中的讨论群拒绝删除，停止并结束后可以删除', async () => {
    const ctx = await setup()
    try {
      const group = ctx.service.list().find((g) => !g.running)
      expect(group).toBeTruthy()
      await ctx.service.send(group!.id, '请讨论删除功能')
      expect(ctx.service.get(group!.id).running).toBe(true)
      expect(() => ctx.service.delete(group!.id)).toThrow('请先停止或等待完成后再删除')

      await ctx.service.stop(group!.id)
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(ctx.service.get(group!.id).running).toBe(false)
      expect(() => ctx.service.delete(group!.id)).not.toThrow()
      expect(() => ctx.service.get(group!.id)).toThrow('群聊不存在或已被删除')
    } finally {
      ctx.db.close()
    }
  })

  it('@ 指定岗位时下一轮仅由该成员回答，其余成员不发言', async () => {
    const ctx = await setup()
    try {
      const group = ctx.service.list().find((g) => g.name === '方案评审群')
      expect(group).toBeTruthy()
      const sent = await ctx.service.send(group!.id, '@产品设计 请只从登录页视觉与文案角度回答')
      expect(sent.running).toBe(true)
      const afterUser = sent.messages.length
      const deadline = Date.now() + 6000
      while (ctx.service.get(group!.id).running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 60))
      }
      const finished = ctx.service.get(group!.id)
      expect(finished.running).toBe(false)
      const replies = finished.messages.slice(afterUser)
      expect(replies).toHaveLength(1)
      expect(replies[0]).toMatchObject({ role: 'assistant', agentKey: 'glm', roleLabel: '产品设计' })
      const typingRoles = ctx.events
        .filter((e) => e.channel === IPC.evtGroupTyping)
        .map((e) => e.payload as { role?: string; agentKey?: string | null })
        .filter((p) => p.agentKey)
        .map((p) => p.role)
      expect(typingRoles).toEqual(['产品设计'])
    } finally {
      ctx.db.close()
    }
  })
})
