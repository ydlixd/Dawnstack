import type { AgentEvent } from '@shared/events'
import { truncate } from '@shared/format'

export interface ParseContext {
  runId: string
  seq: number
  /** callId -> { tool, args, at } */
  started: Map<string, { tool: string; args: string; at: number }>
}

function str(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k]
  }
  return undefined
}

/**
 * 将一行引擎输出归一化为标准 AgentEvent[]。
 * 支持两类输出：
 *  1) NDJSON 事件流（常见字段：type/event、reasoning/thinking、tool_use/tool_call、tool_result、text_delta/content、result/done、error）；
 *  2) 纯文本输出（非 JSON 行 → text_delta）。
 * 各真实 CLI 的字段命名差异可在此集中适配，并由 tests/fixtures 下的录制样本做契约回归。
 */
export function normalizeOutputLine(line: string, ctx: ParseContext, now: () => number = Date.now): AgentEvent[] {
  const rawLine = line.replace(/\r$/, '')
  if (!rawLine.trim()) return []
  const runId = ctx.runId

  let obj: Record<string, unknown> | null = null
  const trimmed = rawLine.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>
    } catch {
      obj = null
    }
  }

  // 非 JSON 行：按纯文本增量处理
  if (!obj) {
    return [{ type: 'text_delta', runId, delta: rawLine + '\n' }]
  }

  // ---- Grok CLI / MiniMax CLI 的会话记录式输出：{"role":"assistant","content":"..."} ----
  if (obj.role === 'user') return []
  if (obj.role === 'assistant' && typeof obj.content === 'string') {
    return obj.content ? [{ type: 'text_delta', runId, delta: obj.content }] : []
  }

  const typeRaw = String(pick(obj, ['type', 'event', 'kind', 'msg_type']) ?? '').toLowerCase()
  const type = typeRaw.replace(/[.\-]/g, '_')
  const part = obj.part && typeof obj.part === 'object' && !Array.isArray(obj.part) ? (obj.part as Record<string, unknown>) : null
  const partType = part ? String(part.type ?? '').toLowerCase().replace(/[.\-]/g, '_') : ''

  // ---- OpenCode 真实 CLI 事件（顶层 type + part 嵌套结构） ----
  if (type === 'step_start') {
    const sid = pick(obj, ['sessionID', 'session_id']) ?? (part ? pick(part, ['sessionID', 'session_id']) : undefined)
    return [{ type: 'session_started', runId, engineSessionId: sid == null ? undefined : String(sid) }]
  }
  if (type === 'step_finish') {
    // reason=tool-calls 表示中间步骤（还有工具调用），仅 stop 视为本次任务完成
    return part && String(part.reason ?? '').toLowerCase() === 'stop' ? [{ type: 'completed', runId }] : []
  }
  if (type === 'reasoning' || partType === 'reasoning') {
    const text = str((part ? pick(part, ['text', 'content']) : undefined) ?? pick(obj, ['text', 'content', 'summary']))
    if (!text.trim()) return []
    ctx.seq += 1
    return [{ type: 'thinking', runId, seq: ctx.seq, title: '深度思考', text: truncate(text, 8000) }]
  }
  if (type === 'text' && partType === 'text') {
    const text = str(part ? pick(part, ['text']) : undefined)
    if (!text) return []
    return [{ type: 'text_delta', runId, delta: text }]
  }
  if (partType === 'tool' || type === 'tool') {
    const stateObj = part && part.state && typeof part.state === 'object' ? (part.state as Record<string, unknown>) : {}
    const callId = String((part ? pick(part, ['callID', 'call_id', 'id']) : undefined) ?? `call-${runId}-${ctx.seq + 1}`)
    const tool = String((part ? pick(part, ['tool', 'name']) : undefined) ?? 'tool')
    const status = String(stateObj.status ?? '').toLowerCase()
    const argsVal = stateObj.input ?? pick(obj, ['input', 'args', 'arguments'])
    const args = typeof argsVal === 'string' ? argsVal : str(argsVal)
    if (status === 'completed' || status === 'error') {
      const started = ctx.started.get(callId)
      let durationMs = 0
      const time = stateObj.time && typeof stateObj.time === 'object' ? (stateObj.time as Record<string, unknown>) : null
      if (time && time.start != null && time.end != null) durationMs = Math.max(0, Number(time.end) - Number(time.start))
      else if (started) durationMs = Math.max(0, now() - started.at)
      ctx.started.delete(callId)
      ctx.seq += 1
      return [
        {
          type: 'tool_finished',
          runId,
          seq: ctx.seq,
          callId,
          tool,
          ok: status !== 'error',
          result: truncate(str(stateObj.output ?? stateObj.error ?? ''), 4000),
          durationMs
        }
      ]
    }
    ctx.started.set(callId, { tool, args, at: now() })
    ctx.seq += 1
    return [{ type: 'tool_started', runId, seq: ctx.seq, callId, tool, args: truncate(args, 4000) }]
  }

  // ---- 会话初始化 ----
  if (['session_started', 'session', 'init', 'system', 'start', 'session_created'].includes(type)) {
    const engineSessionId = pick(obj, ['session_id', 'sessionId', 'id'])
    return [{ type: 'session_started', runId, engineSessionId: engineSessionId == null ? undefined : String(engineSessionId) }]
  }

  // ---- 深度思考 ----
  if (['thinking', 'reasoning', 'thought', 'reasoning_delta', 'thinking_delta'].includes(type)) {
    const text = str(pick(obj, ['text', 'content', 'delta', 'summary', 'thinking', 'reasoning']))
    const title = pick(obj, ['title', 'label'])
    const durationMs = Number(pick(obj, ['duration_ms', 'durationMs', 'elapsed_ms']) ?? 0)
    ctx.seq += 1
    const ev: AgentEvent = {
      type: 'thinking',
      runId,
      seq: ctx.seq,
      title: title == null ? undefined : String(title),
      text: truncate(text, 8000),
      durationMs: durationMs > 0 ? durationMs : undefined
    }
    return [ev]
  }

  // ---- 工具调用开始 ----
  if (['tool_use', 'tool_call', 'tool_started', 'tool_start', 'function_call', 'function_started'].includes(type)) {
    const callId = String(pick(obj, ['id', 'call_id', 'callId', 'tool_use_id', 'toolUseId']) ?? `call-${runId}-${ctx.seq + 1}`)
    const tool = String(pick(obj, ['name', 'tool', 'tool_name', 'toolName', 'function']) ?? 'tool')
    const argsVal = pick(obj, ['input', 'args', 'arguments', 'parameters', 'params'])
    const args = typeof argsVal === 'string' ? argsVal : str(argsVal)
    ctx.started.set(callId, { tool, args, at: now() })
    ctx.seq += 1
    return [{ type: 'tool_started', runId, seq: ctx.seq, callId, tool, args: truncate(args, 4000) }]
  }

  // ---- 工具调用结束 ----
  if (['tool_result', 'tool_finished', 'tool_end', 'function_result', 'function_finished'].includes(type)) {
    const callId = String(pick(obj, ['id', 'call_id', 'callId', 'tool_use_id', 'toolUseId']) ?? '')
    const started = ctx.started.get(callId)
    const tool = String(pick(obj, ['name', 'tool', 'tool_name', 'toolName']) ?? started?.tool ?? 'tool')
    const isError = Boolean(pick(obj, ['is_error', 'isError', 'error'])) || String(pick(obj, ['status']) ?? '').toLowerCase() === 'error'
    const resultVal = pick(obj, ['content', 'result', 'output', 'text', 'error'])
    const result = typeof resultVal === 'string' ? resultVal : str(resultVal)
    let durationMs = Number(pick(obj, ['duration_ms', 'durationMs', 'elapsed_ms']) ?? 0)
    if (!durationMs && started) durationMs = Math.max(0, now() - started.at)
    if (callId) ctx.started.delete(callId)
    ctx.seq += 1
    return [
      {
        type: 'tool_finished',
        runId,
        seq: ctx.seq,
        callId: callId || `call-${runId}-${ctx.seq}`,
        tool,
        ok: !isError,
        result: truncate(result, 4000),
        durationMs
      }
    ]
  }

  // ---- 文本增量 ----
  if (['text_delta', 'assistant_delta', 'content_delta', 'text', 'assistant', 'message', 'delta', 'output_text'].includes(type)) {
    const deltaVal = pick(obj, ['delta', 'text', 'content', 'message'])
    let delta = ''
    if (typeof deltaVal === 'string') delta = deltaVal
    else if (Array.isArray(deltaVal)) {
      delta = deltaVal
        .map((part) => {
          if (typeof part === 'string') return part
          if (part && typeof part === 'object') return String((part as Record<string, unknown>).text ?? '')
          return ''
        })
        .join('')
    } else delta = str(deltaVal)
    if (!delta) return []
    return [{ type: 'text_delta', runId, delta }]
  }

  // ---- 完成 ----
  if (['result', 'completed', 'done', 'finish', 'finished', 'end'].includes(type)) {
    const durationMs = Number(pick(obj, ['duration_ms', 'durationMs', 'elapsed_ms']) ?? 0)
    const isError = Boolean(pick(obj, ['is_error', 'isError'])) || String(pick(obj, ['subtype', 'status']) ?? '').toLowerCase() === 'error'
    if (isError) {
      return [{ type: 'failed', runId, code: 'ENGINE_ERROR', message: str(pick(obj, ['error', 'message', 'result'])) || '引擎返回错误' }]
    }
    const resultText = pick(obj, ['result', 'content'])
    const events: AgentEvent[] = []
    // 部分 CLI 在 result 事件中才携带最终文本
    if (typeof resultText === 'string' && resultText.trim()) {
      events.push({ type: 'text_delta', runId, delta: resultText })
    }
    events.push({ type: 'completed', runId, durationMs: durationMs > 0 ? durationMs : undefined })
    return events
  }

  // ---- 失败 ----
  if (['error', 'failed', 'failure', 'exception'].includes(type)) {
    const message = str(pick(obj, ['message', 'error', 'detail', 'reason'])) || '引擎返回错误'
    const code = String(pick(obj, ['code', 'error_code']) ?? 'ENGINE_ERROR')
    return [{ type: 'failed', runId, code, message }]
  }

  // ---- 其他：记录原始日志，不进入正文 ----
  return [{ type: 'raw_log', runId, stream: 'stdout', line: truncate(trimmed, 1000) }]
}

export function parseGoalFromLine(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const o = JSON.parse(trimmed) as Record<string, unknown>
    const t = String(o.type ?? o.event ?? '').toLowerCase()
    return t || null
  } catch {
    return null
  }
}
