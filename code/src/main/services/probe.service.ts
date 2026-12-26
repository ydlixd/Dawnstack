// add by ydlixd 2026-12-22: 安全修复 M-03，`spawn` 已由 `spawnSafe` 取代（不再使用 shell: true）
import { spawnSync } from 'node:child_process'
import type { AgentKey, ProbeReport } from '@shared/types'
import { AppError } from '@shared/errors'
import { normalizeOutputLine } from '../adapters/protocol'
import type { AdapterRegistry } from '../adapters/registry'
import type { AgentAdapter } from '../adapters/types'
import { prependNodeRuntimePath } from '../utils/node-runtime'
// add by ydlixd 2026-12-22: 安全修复 M-03，子进程统一经 spawnSafe 启动（不使用 shell: true 拼接）
import { spawnSafe } from '../utils/spawn-safe'

const PROBE_PROMPT = '请简单介绍一下当前工作目录。'

/**
 * 客户端内协议探测：以非交互方式调用当前 Agent 的真实 CLI（参数取适配器 getCommand），
 * 使用与正式运行相同的 normalizeOutputLine 分类统计，给出接入结论，供「环境检测」弹窗展示。
 */
export class ProbeService {
  constructor(private readonly registry: AdapterRegistry) {}

  async probe(agentKey: AgentKey, prompt: string = PROBE_PROMPT, timeoutMs = 12000): Promise<ProbeReport> {
    const adapter = this.registry.get(agentKey) as AgentAdapter & { getCommand?: (req: unknown) => { cmd: string; args: string[] } }
    const status = this.registry.getStatus(agentKey)
    const emptyCounts = { session: 0, thinking: 0, tool_started: 0, tool_finished: 0, text: 0, completed: 0, failed: 0 }

    if (status.simulated || !status.online) {
      if (!status.online) {
        throw new AppError('AGENT_OFFLINE', status.hint || 'Agent 离线，无法探测协议')
      }
      return {
        agentKey,
        simulated: true,
        exitCode: null,
        durationMs: 0,
        stdoutLines: 0,
        jsonLines: 0,
        textLines: 0,
        unknownJson: 0,
        counts: emptyCounts,
        verdict: '当前为演示模拟模式（未检测到真实 CLI）；关闭演示模式并安装 CLI 后可探测真实输出协议',
        sampleLines: [],
        stderrPreview: []
      }
    }
    if (typeof adapter.getCommand !== 'function') {
      throw new AppError('INVALID_INPUT', '该适配器不支持命令探测')
    }
    const cmdInfo = adapter.getCommand({ runId: 'probe', prompt, model: adapter.manifest.defaultModel, mode: 'workspace-write' })
    const startedAt = Date.now()
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    let stdoutBuf = ''
    let stderrBuf = ''
    let exitCode: number | null = null

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (stdoutBuf.trim()) stdoutLines.push(stdoutBuf.replace(/\r$/, ''))
        if (stderrBuf.trim()) stderrLines.push(stderrBuf.replace(/\r$/, ''))
        resolve()
      }
      // add by ydlixd 2026-12-22: 安全修复 M-03，移除 shell: true 整行拼接分支。
      // 旧实现：Windows 下 .cmd/.bat 走 `spawn("cmd" "arg1" ..., { shell: true })`，
      // 仅对双引号做 `\"` 转义，`& | ^ < > % !` 等元字符仍会被系统 shell 解析，
      // 而 prompt 等参数含用户可控内容，存在命令注入风险。
      // 新实现：统一经 spawnSafe（shell: false + 逐参转义），不把参数交给 shell 解析。
      const probeEnv = prependNodeRuntimePath({ ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' })
      const child = spawnSafe(cmdInfo.cmd, cmdInfo.args.map((a) => String(a)), {
        windowsHide: true,
        env: probeEnv
      })
      const timer = setTimeout(() => {
        try {
          child.kill()
          if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
        } catch {
          // ignore
        }
        finish()
      }, Math.max(1000, timeoutMs))
      child.on('error', (e) => {
        stderrLines.push(`[probe] 启动失败：${e.message}`)
        finish()
      })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk
        let idx: number
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          stdoutLines.push(stdoutBuf.slice(0, idx).replace(/\r$/, ''))
          stdoutBuf = stdoutBuf.slice(idx + 1)
        }
      })
      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk
        let idx: number
        while ((idx = stderrBuf.indexOf('\n')) >= 0) {
          if (stderrLines.length < 50) stderrLines.push(stderrBuf.slice(0, idx).replace(/\r$/, ''))
          stderrBuf = stderrBuf.slice(idx + 1)
        }
      })
      child.on('close', (code) => {
        exitCode = code
        finish()
      })
      try {
        child.stdin.write(prompt + '\n')
        child.stdin.end()
      } catch {
        // stdin already closed
      }
    })
    return this.buildReport(agentKey, cmdInfo, stdoutLines, stderrLines, Date.now() - startedAt, exitCode)
  }

  buildReport(
    agentKey: AgentKey,
    cmdInfo: { cmd: string; args: string[] },
    rawLines: string[],
    stderrLines: string[],
    durationMs: number,
    exitCode: number | null = null
  ): ProbeReport {
    const counts = { session: 0, thinking: 0, tool_started: 0, tool_finished: 0, text: 0, completed: 0, failed: 0 }
    let jsonLines = 0
    let textLines = 0
    let unknownJson = 0
    const nonEmpty = rawLines.filter((l) => l.trim().length > 0)
    const ctx = { runId: 'probe', seq: 0, started: new Map<string, { tool: string; args: string; at: number }>() }
    for (const line of nonEmpty) {
      const trimmed = line.trim()
      const isJson = trimmed.startsWith('{') && trimmed.endsWith('}')
      const events = normalizeOutputLine(line, ctx)
      if (isJson) jsonLines += 1
      else if (events.length && events.every((e) => e.type === 'text_delta')) textLines += 1
      else continue
      for (const ev of events) {
        if (ev.type === 'session_started') counts.session += 1
        else if (ev.type === 'thinking') counts.thinking += 1
        else if (ev.type === 'tool_started') counts.tool_started += 1
        else if (ev.type === 'tool_finished') counts.tool_finished += 1
        else if (ev.type === 'text_delta') {
          if (isJson) counts.text += 1
        } else if (ev.type === 'completed') counts.completed += 1
        else if (ev.type === 'failed') counts.failed += 1
        else if (ev.type === 'raw_log' && isJson) unknownJson += 1
      }
    }
    const recognized = counts.session + counts.thinking + counts.tool_started + counts.tool_finished + counts.text + counts.completed + counts.failed
    let verdict: string
    if (stderrLines.some((l) => l.startsWith('[probe] 启动失败'))) verdict = 'CLI 启动失败：请检查可执行文件路径与参数'
    else if (nonEmpty.length === 0) verdict = '无 stdout 输出：请检查命令参数、是否支持 stdin 传递提示词、或是否需要 TTY'
    else if (recognized > 0 && textLines === 0) verdict = 'NDJSON 事件流：可直接接入（BaseAdapter.normalizeOutputLine）'
    else if (recognized > 0 && textLines > 0) verdict = '混合输出：建议将该 CLI 调整为纯 JSONL 输出；非 JSON 行会降级为文本增量'
    else if (textLines > 0 && jsonLines === 0) verdict = '纯文本输出：将走纯文本降级模式（每行作为 text_delta，无法统计思考/工具调用）'
    else if (unknownJson > 0) verdict = '存在 JSON 行但事件类型未识别：需在 protocol.ts 映射中补充字段/类型'
    else verdict = '未识别输出形态'

    return {
      agentKey,
      simulated: false,
      cmd: cmdInfo.cmd,
      args: cmdInfo.args,
      exitCode,
      durationMs,
      stdoutLines: nonEmpty.length,
      jsonLines,
      textLines,
      unknownJson,
      counts,
      verdict,
      sampleLines: nonEmpty.slice(0, 12),
      stderrPreview: stderrLines.slice(0, 5)
    }
  }
}
