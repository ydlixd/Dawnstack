import type { TokenUsage } from './tokens'

export interface SessionStartedEvent {
  type: 'session_started'
  runId: string
  engineSessionId?: string
}
export interface ThinkingEvent {
  type: 'thinking'
  runId: string
  seq: number
  title?: string
  text: string
  durationMs?: number
}
export interface ToolStartedEvent {
  type: 'tool_started'
  runId: string
  seq: number
  callId: string
  tool: string
  args: string
}
export interface ToolFinishedEvent {
  type: 'tool_finished'
  runId: string
  seq: number
  callId: string
  tool: string
  ok: boolean
  result: string
  durationMs: number
}
export interface TextDeltaEvent {
  type: 'text_delta'
  runId: string
  delta: string
}
export interface CompletedEvent {
  type: 'completed'
  runId: string
  durationMs?: number
  usage?: TokenUsage
}
export interface FailedEvent {
  type: 'failed'
  runId: string
  code: string
  message: string
}
export interface RawLogEvent {
  type: 'raw_log'
  runId: string
  stream: 'stdout' | 'stderr'
  line: string
}

export type AgentEvent =
  | SessionStartedEvent
  | ThinkingEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | TextDeltaEvent
  | CompletedEvent
  | FailedEvent
  | RawLogEvent
