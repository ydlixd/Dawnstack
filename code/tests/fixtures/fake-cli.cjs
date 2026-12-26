#!/usr/bin/env node
/**
 * 测试用假 CLI：模拟真实 Agent CLI 的 NDJSON 事件输出，用于验证 BaseAdapter 的真实子进程路径
 * 用法：node fake-cli.cjs [--slow] [--fail] [--version]
 */
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('fake-cli 1.2.3')
  process.exit(0)
}
const slow = args.includes('--slow')
const fail = args.includes('--fail')
const warn = args.includes('--warn')

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

let stdinData = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdinData += chunk
})

process.stdin.on('end', async () => {
  try {
    if (warn) process.stderr.write('Warning: Node.js 24.15.0 can cause high temporary memory usage.\n')
    if (fail) {
      process.stderr.write('fake-cli: model service unavailable\n')
      process.exit(1)
      return
    }
    emit({ type: 'session_started', session_id: 'fake-session-1' })
    await sleep(30)
    emit({ type: 'thinking', title: '深度思考 · 分析输入', text: `收到输入长度 ${stdinData.trim().length}`, duration_ms: 1200 })
    await sleep(30)
    if (slow) {
      await sleep(15000)
      return
    }
    emit({ type: 'tool_use', id: 'call_1', name: 'WorkspaceRead', input: { path: '.' } })
    await sleep(40)
    emit({ type: 'tool_result', call_id: 'call_1', name: 'WorkspaceRead', is_error: false, content: '读取到 3 个文件', duration_ms: 900 })
    await sleep(30)
    emit({ type: 'assistant_delta', text: '已处理：' })
    await sleep(20)
    emit({ type: 'assistant_delta', text: '真实子进程事件流验证通过。' })
    await sleep(20)
    emit({ type: 'result', duration_ms: 2500 })
  } catch (e) {
    process.stderr.write(String(e) + '\n')
    process.exit(1)
  }
})
