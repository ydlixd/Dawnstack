import type { NotificationItem } from '@shared/types'
import { IPC } from '@shared/ipc'
import type { NotificationRepo } from '../storage/repositories'
import type { Broadcaster } from './broadcaster'

let counter = 0
export function newId(prefix: string): string {
  counter = (counter + 1) % 1_000_000
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36).padStart(3, '0')}`
}

export class NotificationService {
  constructor(
    private readonly repo: NotificationRepo,
    private readonly bus: Broadcaster
  ) {}

  list(): NotificationItem[] {
    return this.repo.list(100)
  }

  unread(): number {
    return this.list().filter((n) => !n.read).length
  }

  push(type: NotificationItem['type'], title: string, detail = ''): NotificationItem {
    const item: NotificationItem = { id: newId('n'), type, title, detail, read: false, createdAt: Date.now() }
    this.repo.add(item)
    this.repo.prune(100)
    this.bus.emit(IPC.evtNotifyNew, { item, unread: this.unread() })
    return item
  }

  markRead(id?: string): number {
    this.repo.markRead(id)
    const unread = this.unread()
    this.bus.emit(IPC.evtNotifyRead, { unread })
    return unread
  }
}
