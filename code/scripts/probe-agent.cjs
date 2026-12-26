#!/usr/bin/env node
/**
 * Agent CLI 协议探测脚本：以非交互方式调用真实（或假）CLI，统计输出形态并生成录制样本，
 * 帮助确认该引擎应走 NDJSON 事件流还是纯文本降级模式。
 *
 * 用法：
 *   node scripts/probe-agent.cjs --agent deveco --cmd <可执行文件> --args "--print --model x" [--prompt "你好"] [--out <file>]
 * 示例（使用内置假 CLI 自测）：
 *   node scripts/probe-agent.cjs --agent deveco --cmd node --args "tests/fixtures/fake-cli.cjs"
 */
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

function parseArgs(argv) {
  const out = { agent: 'deveco', cmd: '', args: '', prompt: '请简单介绍一下当前工作目录。', timeout: 15000, out: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--agent') out.agent = argv[++i] || out.agent
    else if (a === '--cmd') out.cmd = argv[++i] || ''
    else if (a === '--args') out.args = argv[++i] || ''
    else if (a === '--prompt') out.prompt = argv[++i] || out.prompt
    else if (a === '--timeout') out.timeout = Number(argv[++i]) || out.timeout
    else if (a === '--out') out.out = argv[++i] || ''
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

function splitArgs(str) {
  const res = []
  let cur = ''
  let quote = ''
  for (const ch of str || '') {
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (cur) {
        res.push(cur)
        cur = ''
      }
    } else cur += ch
  }
  if (cur) res.push(cur)
  return res
}

const TYPE_MAP = {
  session_started: 'session', session: 'session', init: 'session', system: 'session', start: 'session', session_created: 'session',
  thinking: 'thinking', reasoning: 'thinking', thought: 'thinking', reasoning_delta: 'thinking', thinking_delta: 'thinking',
  tool_use: 'tool_started', tool_call: 'tool_started', tool_started: 'tool_started', tool_start: 'tool_started', function_call: 'tool_started', function_started: 'tool_started',
  tool_result: 'tool_finished', tool_finished: 'tool_finished', tool_end: 'tool_finished', function_result: 'tool_finished', function_finished: 'tool_finished',
  text_delta: 'text', assistant_delta: 'text', content_delta: 'text', text: 'text', assistant: 'text', message: 'text', delta: 'text', output_text: 'text',
  result: 'completed', completed: 'completed', done: 'completed', finish: 'completed', finished: 'completed', end: 'completed',
  error: 'failed', failed: 'failed', failure: 'failed', exception: 'failed'
}

function classify(line) {
  const trimmed = line.trim()
  if (!trimmed) return { kind: 'empty' }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rawType = String(obj.type ?? obj.event ?? obj.kind ?? obj.msg_type ?? '').toLowerCase()
        let norm = rawType.replace(/[.\-]/g, '_')
        const part = obj.part && typeof obj.part === 'object' && !Array.isArray(obj.part) ? obj.part : null
        // 兼容 OpenCode 真实 CLI：顶层 type=step_start/step_finish/reasoning/text/tool + part 嵌套
        if (norm === 'step_start') {
          return { kind: 'json', rawType: 'step_start', category: 'session' }
        }
        if (norm === 'step_finish') {
          const reason = String((part && part.reason) || '').toLowerCase()
          if (reason === 'stop') return { kind: 'json', rawType: 'step_finish', category: 'completed' }
          return { kind: 'json', rawType: 'step_finish', category: 'progress' }
        }
        if (norm === 'reasoning' || (part && String(part.type || '').toLowerCase() === 'reasoning')) {
          return { kind: 'json', rawType: rawType || 'reasoning', category: 'thinking' }
        }
        if (norm === 'text' && part && String(part.type || '').toLowerCase() === 'text') {
          return { kind: 'json', rawType: 'text', category: 'text' }
        }
        if (part && String(part.type || '').toLowerCase() === 'tool') {
          const st = String((part.state && part.state.status) || '').toLowerCase()
          if (st === 'completed' || st === 'error') return { kind: 'json', rawType: 'tool', category: 'tool_finished' }
          return { kind: 'json', rawType: 'tool', category: 'tool_started' }
        }
        const category = TYPE_MAP[norm] || 'unknown_json'
        return { kind: 'json', rawType: rawType || '(无 type 字段)', category }
      }
    } catch {
      // fall through to text
    }
  }
  return { kind: 'text' }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.cmd) {
    console.log('用法：node scripts/probe-agent.cjs --agent <key> --cmd <可执行文件> --args "<参数>" [--prompt <文本>] [--timeout 15000] [--out <样本文件>]')
    console.log('说明：脚本会以 stdin 传入提示词，采集 stdout/stderr，按标准事件模型分类并输出结论；样本默认保存到 tests/fixtures/<agent>/probe-<时间戳>.jsonl')
    process.exit(opts.help ? 0 : 2)
  }

  const agent = opts.agent
  const cmd = opts.cmd
  const args = splitArgs(opts.args)
  const startedAt = Date.now()
  const stdoutLines = []
  const stderrLines = []
  let buf = ''
  let errBuf = ''

  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true })
  const timer = setTimeout(() => {
    try {
      child.kill()
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    } catch {}
  }, Math.max(1000, opts.timeout))

  child.on('error', (e) => {
    clearTimeout(timer)
    console.error(`[probe] 启动失败：${e.message}`)
    process.exit(2)
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      stdoutLines.push(buf.slice(0, idx).replace(/\r$/, ''))
      buf = buf.slice(idx + 1)
    }
  })
  child.stderr.on('data', (chunk) => {
    errBuf += chunk
    let idx
    while ((idx = errBuf.indexOf('\n')) >= 0) {
      if (stderrLines.length < 200) stderrLines.push(errBuf.slice(0, idx).replace(/\r$/, ''))
      errBuf = errBuf.slice(idx + 1)
    }
  })
  child.on('close', (code, signal) => {
    clearTimeout(timer)
    if (buf.trim()) stdoutLines.push(buf.replace(/\r$/, ''))
    if (errBuf.trim()) stderrLines.push(errBuf.replace(/\r$/, ''))
    report(code, signal)
  })

  try {
    child.stdin.write(opts.prompt + '\n')
    child.stdin.end()
  } catch {
    // stdin may be closed by CLI
  }

  function report(code, signal) {
    const nonEmpty = stdoutLines.filter((l) => l.trim().length > 0)
    const count = { session: 0, thinking: 0, tool_started: 0, tool_finished: 0, text: 0, completed: 0, failed: 0, unknown_json: 0, progress: 0, text_lines: 0 }
    let jsonLines = 0
    for (const line of nonEmpty) {
      const c = classify(line)
      if (c.kind === 'json') {
        jsonLines += 1
        if (count[c.category] === undefined) count.unknown_json += 1
        else count[c.category] += 1
      } else if (c.kind === 'text') count.text_lines += 1
    }
    const recognized = count.session + count.thinking + count.tool_started + count.tool_finished + count.text + count.completed + count.failed + count.progress
    const elapsed = Date.now() - startedAt

    console.log('================ Agent CLI 协议探测报告 ================')
    console.log(`Agent        : ${agent}`)
    console.log(`命令         : ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`)
    console.log(`耗时 / 退出  : ${elapsed} ms / exit=${code ?? 'null'}${signal ? ' signal=' + signal : ''}`)
    console.log(`stdout 行数  : ${nonEmpty.length}（JSON ${jsonLines} 行，纯文本 ${count.text_lines} 行，未知 JSON ${count.unknown_json} 行）`)
    console.log(`标准事件统计 : session=${count.session} thinking=${count.thinking} tool_started=${count.tool_started} tool_finished=${count.tool_finished} text=${count.text} completed=${count.completed} failed=${count.failed}`)
    console.log(`stderr 行数  : ${stderrLines.length}${stderrLines.length ? '（前 3 行：' + stderrLines.slice(0, 3).join(' | ').slice(0, 200) + '）' : ''}`)

    let verdict
    if (nonEmpty.length === 0) verdict = '无 stdout 输出：请检查命令参数、是否支持 stdin 传递提示词、或是否需要 TTY'
    else if (recognized > 0 && count.text_lines === 0) verdict = 'NDJSON 事件流：正在使用的解析器可直接接入（BaseAdapter.normalizeOutputLine）'
    else if (recognized > 0 && count.text_lines > 0) verdict = '混合输出：建议将该 CLI 调整为纯 JSONL 模式；当前会按行解析，非 JSON 行降级为文本增量'
    else if (count.text_lines > 0 && jsonLines === 0) verdict = '纯文本输出：将走纯文本降级模式（每行作为 text_delta，无法统计思考/工具调用）'
    else if (count.unknown_json > 0) verdict = '存在 JSON 行但事件类型未识别：需要在 protocol.ts 的映射中补充字段/类型'
    else verdict = '未识别输出形态'
    console.log(`结论         : ${verdict}`)

    const upper = String(agent).toUpperCase()
    console.log(`建议参数     : 若默认参数不匹配，可在启动客户端前设置 DAWNSTACK_ARGS_${upper}="${opts.args || '...'}"`)
    console.log(`录制样本     : 可将保存的 JSONL 放到 tests/fixtures/${agent}/ 作为协议契约回归样本`)

    const outFile = opts.out || path.join(__dirname, '..', 'tests', 'fixtures', agent, `probe-${Date.now()}.jsonl`)
    try {
      fs.mkdirSync(path.dirname(outFile), { recursive: true })
      fs.writeFileSync(outFile, stdoutLines.join('\n') + (stdoutLines.length ? '\n' : ''), 'utf8')
      if (stderrLines.length) fs.writeFileSync(outFile.replace(/\.jsonl$/, '.stderr.log'), stderrLines.join('\n') + '\n', 'utf8')
      console.log(`已保存       : ${outFile}`)
    } catch (e) {
      console.error(`[probe] 保存样本失败：${e.message}`)
    }
    process.exitCode = nonEmpty.length > 0 ? 0 : 1
  }
}

main()
