import { create } from 'zustand'
import type { NotificationItem } from '@shared/types'

export type ModalState =
  | null
  | { kind: 'newSession'; agentKey?: import('@shared/types').AgentKey }
  | { kind: 'env' }
  | { kind: 'about' }
  | { kind: 'update' }
  | { kind: 'splitPicker'; sessionId: string }
  | { kind: 'share'; content: string; title?: string }
  | { kind: 'confirm'; title: string; text: string; confirmText?: string; danger?: boolean; onConfirm: () => void }
  | { kind: 'sessionMore'; sessionId: string }

export type NavKey =
  | 'bot'
  | 'chat'
  | 'group'
  | 'flow'
  | 'release'
  | 'stats'
  | 'engines'
  | 'models'
  | 'records'
  | 'settings'
  | 'team'
  | 'notify'

export interface ToastItem {
  id: number
  text: string
}

interface UiState {
  nav: NavKey
  /** 会话界面左侧会话列表是否展开；折叠为窄栏，选择会记在本机。 */
  sessionPanelOpen: boolean
  inspectorOpen: boolean
  modal: ModalState
  popover: 'model' | 'mode' | 'menu' | null
  notifyOpen: boolean
  splitSessionId: string | null
  notifications: NotificationItem[]
  unread: number
  toasts: ToastItem[]
  composerInsert: { text: string; ts: number } | null
  setComposerInsert: (v: { text: string; ts: number } | null) => void
  setNav: (nav: NavKey) => void
  setSessionPanelOpen: (open: boolean) => void
  setInspectorOpen: (open: boolean) => void
  openModal: (m: ModalState) => void
  closeModal: () => void
  setPopover: (p: 'model' | 'mode' | 'menu' | null) => void
  setNotifyOpen: (open: boolean) => void
  setSplitSession: (id: string | null) => void
  setNotifications: (list: NotificationItem[], unread: number) => void
  addNotification: (item: NotificationItem, unread: number) => void
  setUnread: (unread: number) => void
  toast: (text: string) => void
  removeToast: (id: number) => void
}

let toastId = 0

const SESSION_PANEL_KEY = 'dawnstack.sessionPanelOpen'

function readSessionPanelOpen(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true
    return window.localStorage.getItem(SESSION_PANEL_KEY) !== '0'
  } catch {
    return true
  }
}

export const useUiStore = create<UiState>((set) => ({
  nav: 'chat',
  sessionPanelOpen: readSessionPanelOpen(),
  inspectorOpen: true,
  modal: null,
  popover: null,
  notifyOpen: false,
  splitSessionId: null,
  notifications: [],
  unread: 0,
  toasts: [],
  composerInsert: null,
  setComposerInsert: (composerInsert) => set({ composerInsert }),
  setNav: (nav) => set({ nav }),
  setSessionPanelOpen: (sessionPanelOpen) => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(SESSION_PANEL_KEY, sessionPanelOpen ? '1' : '0')
      }
    } catch {
      // 本地存储不可用时仅影响下次启动的偏好记忆，不阻断展开 / 收起。
    }
    set({ sessionPanelOpen })
  },
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  openModal: (modal) => set({ modal, popover: null }),
  closeModal: () => set({ modal: null }),
  setPopover: (popover) => set({ popover }),
  setNotifyOpen: (notifyOpen) => set({ notifyOpen }),
  setSplitSession: (splitSessionId) => set({ splitSessionId }),
  setNotifications: (notifications, unread) => set({ notifications, unread }),
  addNotification: (item, unread) => set((s) => ({ notifications: [item, ...s.notifications].slice(0, 100), unread })),
  setUnread: (unread) => set({ unread }),
  toast: (text) => {
    const id = ++toastId
    set((s) => ({ toasts: [...s.toasts, { id, text }] }))
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }, 2200)
  },
  removeToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
}))
