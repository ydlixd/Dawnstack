import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AdapterRegistry } from '@main/adapters/registry'
import type { AgentAdapter, AgentRun, StartRequest } from '@main/adapters/types'
import type { Broadcaster } from '@main/services/broadcaster'
import { GroupChatService } from '@main/services/group-chat.service'
import { SettingsService } from '@main/services/settings.service'
import { Db } from '@main/storage/db'
import { MAX_GROUP_ATTACHMENTS } from '@shared/group-attachments'
import type { GroupChatAttachmentInput } from '@shared/types'

async function waitFor(pred: () => boolean, timeout = 4000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-group-attachments-'))
  const file = path.join(dir, 'groups.db')
  const db = new Db(file)
  await db.open()
  const requests: StartRequest[] = []
  const adapter = {
    start: async (req: StartRequest): Promise<AgentRun> => {
      requests.push(req)
      return {
        runId: req.runId,
        events: (async function* () {
          yield { type: 'text_delta', delta: '已查看附件并给出建议。' }
          yield { type: 'completed' }
        })() as AgentRun['events'],
        stop: async () => undefined
      }
    }
  } as unknown as AgentAdapter
  const registry = {
    get: () => adapter,
    getStatus: () => ({ online: true, checkedAt: Date.now() })
  } as unknown as AdapterRegistry
  const events: { channel: string; payload: unknown }[] = []
  const bus: Broadcaster = { emit: (channel, payload) => events.push({ channel, payload }) }
  const settings = new SettingsService(dir, false)
  const service = new GroupChatService(db, registry, settings, bus)
  return { dir, file, db, service, requests, events }
}

describe('汇智厅 · 图片与附件', () => {
  it('发送图片和附件：保存消息、展示数据，并把文件引用传给引擎', async () => {
    const ctx = await setup()
    const imageDataUrl = `data:image/png;base64,${Buffer.from('fake-png-content').toString('base64')}`
    const input: GroupChatAttachmentInput[] = [
      {
        name: '设计稿.png',
        path: '/tmp/design/设计稿.png',
        size: 2048,
        mime: 'image/png',
        kind: 'image',
        dataUrl: imageDataUrl
      },
      {
        name: '需求说明.pdf',
        path: '/tmp/design/需求说明.pdf',
        size: 4096,
        mime: 'application/pdf',
        kind: 'file'
      }
    ]
    try {
      const group = ctx.service.list().find((g) => !g.running)!
      const sent = await ctx.service.send(group.id, '请查看图片和附件', input)
      const userMessage = sent.messages[sent.messages.length - 1]
      expect(userMessage.role).toBe('user')
      expect(userMessage.content).toBe('请查看图片和附件')
      expect(userMessage.attachments).toHaveLength(2)
      expect(userMessage.attachments![0]).toMatchObject({
        name: '设计稿.png',
        kind: 'image',
        mime: 'image/png',
        size: 2048,
        path: '/tmp/design/设计稿.png',
        dataUrl: imageDataUrl
      })
      expect(userMessage.attachments![0].id).toBeTruthy()
      expect(userMessage.attachments![1]).toMatchObject({
        name: '需求说明.pdf',
        kind: 'file',
        mime: 'application/pdf',
        size: 4096,
        path: '/tmp/design/需求说明.pdf'
      })
      expect(userMessage.attachments![1].dataUrl).toBeUndefined()

      await waitFor(() => ctx.service.get(group.id).running === false)
      expect(ctx.requests.length).toBe(group.members.length)
      expect(ctx.requests[0].attachments).toEqual([
        { name: '设计稿.png', path: '/tmp/design/设计稿.png', size: 2048 },
        { name: '需求说明.pdf', path: '/tmp/design/需求说明.pdf', size: 4096 }
      ])
      expect(ctx.requests[0].prompt).toContain('请查看图片和附件')
      expect(ctx.requests[0].prompt).toContain('设计稿.png')
      expect(ctx.requests[0].prompt).toContain('/tmp/design/需求说明.pdf')
      expect(ctx.requests[0].prompt).not.toContain('data:image/png;base64')

      ctx.db.close()
      const db2 = new Db(ctx.file)
      await db2.open()
      try {
        const bus: Broadcaster = { emit: () => undefined }
        const reopened = new GroupChatService(db2, {} as AdapterRegistry, new SettingsService(ctx.dir, false), bus)
        const stored = reopened.get(group.id).messages.find((m) => m.id === userMessage.id)
        expect(stored?.attachments).toHaveLength(2)
        expect(stored?.attachments?.[0]).toMatchObject({ name: '设计稿.png', kind: 'image', dataUrl: imageDataUrl })
        expect(stored?.attachments?.[1]).toMatchObject({ name: '需求说明.pdf', kind: 'file', path: '/tmp/design/需求说明.pdf' })
      } finally {
        db2.close()
      }
    } finally {
      try {
        ctx.db.close()
      } catch {
        // 已在上面的持久化测试中关闭
      }
    }
  })

  it('允许只发送图片而不填写文字，也继续拒绝空消息', async () => {
    const ctx = await setup()
    try {
      const group = ctx.service.list().find((g) => !g.running)!
      await expect(ctx.service.send(group.id, '', [])).rejects.toThrow('消息内容与附件不能同时为空')
      const image: GroupChatAttachmentInput = {
        name: '截图.png',
        path: '/tmp/截图.png',
        size: 128,
        mime: 'image/png',
        kind: 'image',
        dataUrl: `data:image/png;base64,${Buffer.from('png').toString('base64')}`
      }
      const sent = await ctx.service.send(group.id, '   ', [image])
      const userMessage = sent.messages[sent.messages.length - 1]
      expect(userMessage.content).toBe('')
      expect(userMessage.attachments).toHaveLength(1)
      await waitFor(() => ctx.service.get(group.id).running === false)
      expect(ctx.requests.length).toBe(group.members.length)
    } finally {
      ctx.db.close()
    }
  })

  it('校验附件数量上限、文件大小与可用路径，图片预览只接受安全位图 data URL', async () => {
    const ctx = await setup()
    try {
      const group = ctx.service.list().find((g) => !g.running)!
      const tooMany: GroupChatAttachmentInput[] = Array.from({ length: MAX_GROUP_ATTACHMENTS + 1 }, (_, i) => ({
        name: `附件${i + 1}.txt`,
        path: `/tmp/附件${i + 1}.txt`,
        size: 10,
        kind: 'file'
      }))
      await expect(ctx.service.send(group.id, '请查看', tooMany)).rejects.toThrow(`最多发送 ${MAX_GROUP_ATTACHMENTS} 个附件`)
      await expect(ctx.service.send(group.id, '请查看', [{ name: '不存在.txt', size: 10, kind: 'file' }])).rejects.toThrow(
        '缺少可用的文件路径'
      )
      await expect(
        ctx.service.send(group.id, '请查看', [
          { name: '超大图片.png', path: '/tmp/超大图片.png', size: 9 * 1024 * 1024, kind: 'image', mime: 'image/png' }
        ])
      ).rejects.toThrow('超过 8MB')

      const rawImage: GroupChatAttachmentInput = {
        name: '图片.png',
        path: '/tmp/图片.png',
        size: 120,
        mime: 'image/png',
        kind: 'image',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+'
      }
      const sent = await ctx.service.send(group.id, '', [rawImage])
      const stored = sent.messages[sent.messages.length - 1].attachments![0]
      expect(stored.kind).toBe('image')
      expect(stored.dataUrl).toBeUndefined()
      expect(ctx.service.list()).toHaveLength(3)
      await ctx.service.stop(group.id)
      await waitFor(() => ctx.service.get(group.id).running === false)
    } finally {
      ctx.db.close()
    }
  })
})
