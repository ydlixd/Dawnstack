import { create } from 'zustand'
import type { AgentKey, AgentManifest, AgentStatus } from '@shared/types'

interface AgentState {
  manifests: AgentManifest[]
  statuses: Partial<Record<AgentKey, AgentStatus>>
  appVersion: string
  setAppVersion: (v: string) => void
  setAll: (manifests: AgentManifest[], statuses: AgentStatus[]) => void
  setStatus: (status: AgentStatus) => void
  manifest: (key: AgentKey) => AgentManifest | undefined
  status: (key: AgentKey) => AgentStatus | undefined
}

export const useAgentStore = create<AgentState>((set, get) => ({
  manifests: [],
  statuses: {},
  appVersion: '1.0.0',
  setAppVersion: (appVersion) => set({ appVersion }),
  setAll: (manifests, statuses) =>
    set(() => ({
      manifests,
      statuses: Object.fromEntries(statuses.map((s) => [s.key, s])) as Partial<Record<AgentKey, AgentStatus>>
    })),
  setStatus: (status) => set((s) => ({ statuses: { ...s.statuses, [status.key]: status } })),
  manifest: (key) => get().manifests.find((m) => m.key === key),
  status: (key) => get().statuses[key]
}))
