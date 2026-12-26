import { create } from 'zustand'
import type { Message, ProcessStep } from '@shared/types'
import type { ChatAbortedPayload, ChatDeltaPayload, ChatDonePayload, ChatStatusPayload, ChatStepPayload } from '@shared/ipc'
import { call } from '../api'
import { IPC } from '@shared/ipc'

interface ChatState {
  messagesBySession: Record<string, Message[]>
  runningBySession: Record<string, boolean>
  phases: Record<string, string>
  openProc: Record<string, boolean>
  loaded: Record<string, boolean>
  load: (sessionId: string) => Promise<void>
  applyStatus: (p: ChatStatusPayload) => void
  applyDelta: (p: ChatDeltaPayload) => void
  applyStep: (p: ChatStepPayload) => void
  applyDone: (p: ChatDonePayload) => void
  applyAborted: (p: ChatAbortedPayload) => void
  toggleProc: (messageId: string) => void
  setRunningLocal: (sessionId: string, running: boolean, phase?: string) => void
  dropSession: (sessionId: string) => void
}

function updateMsg(
  state: ChatState,
  sessionId: string,
  messageId: string,
  fn: (m: Message) => Message
): Partial<ChatState> {
  const list = state.messagesBySession[sessionId] || []
  const next = list.map((m) => (m.id === messageId ? fn(m) : m))
  return { messagesBySession: { ...state.messagesBySession, [sessionId]: next } }
}

export const useChatStore = create<ChatState>((set, get) => ({
  messagesBySession: {},
  runningBySession: {},
  phases: {},
  openProc: {},
  loaded: {},

  load: async (sessionId) => {
    try {
      const msgs = await call<Message[]>(IPC.messageList, { sessionId, limit: 200 })
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
        loaded: { ...s.loaded, [sessionId]: true },
        runningBySession: {
          ...s.runningBySession,
          [sessionId]: msgs.some((m) => m.status === 'running') || !!s.runningBySession[sessionId]
        }
      }))
    } catch {
      set((s) => ({ loaded: { ...s.loaded, [sessionId]: true } }))
    }
  },

  applyStatus: (p) =>
    set((s) => ({
      phases: { ...s.phases, [p.messageId]: p.phase || '' },
      runningBySession: { ...s.runningBySession, [p.sessionId]: true },
      ...updateMsg(s, p.sessionId, p.messageId, (m) => (m.status === 'running' ? m : { ...m, status: 'running' }))
    })),

  applyDelta: (p) =>
    set((s) => updateMsg(s, p.sessionId, p.messageId, (m) => ({ ...m, content: m.content + p.delta }))),

  applyStep: (p) =>
    set((s) =>
      updateMsg(s, p.sessionId, p.messageId, (m) => {
        const steps: ProcessStep[] = m.steps ? [...m.steps] : []
        const idx = steps.findIndex((x) => x.id === p.step.id)
        if (idx >= 0) steps[idx] = { ...p.step }
        else steps.push(p.step)
        return { ...m, steps }
      })
    ),

  applyDone: (p) =>
    set((s) => ({
      runningBySession: { ...s.runningBySession, [p.sessionId]: false },
      ...updateMsg(s, p.sessionId, p.messageId, (m) => ({
        ...m,
        content: p.content ?? m.content,
        status: p.status,
        thinkCount: p.thinkCount,
        callCount: p.callCount,
        durationMs: p.durationMs,
        errorMsg: p.errorMsg,
        steps: p.steps ?? m.steps
      }))
    })),

  applyAborted: (p) =>
    set((s) => ({
      runningBySession: { ...s.runningBySession, [p.sessionId]: false },
      ...updateMsg(s, p.sessionId, p.messageId, (m) => ({
        ...m,
        content: p.content,
        status: 'stopped',
        thinkCount: p.thinkCount,
        callCount: p.callCount,
        durationMs: p.durationMs,
        steps: p.steps
      }))
    })),

  toggleProc: (messageId) => set((s) => ({ openProc: { ...s.openProc, [messageId]: !s.openProc[messageId] } })),
  setRunningLocal: (sessionId, running, phase) =>
    set((s) => ({
      runningBySession: { ...s.runningBySession, [sessionId]: running },
      phases: phase ? { ...s.phases, [sessionId]: phase } : s.phases
    })),
  dropSession: (sessionId) => {
    const s = get()
    const messagesBySession = { ...s.messagesBySession }
    delete messagesBySession[sessionId]
    const runningBySession = { ...s.runningBySession }
    delete runningBySession[sessionId]
    set({ messagesBySession, runningBySession })
  }
}))
