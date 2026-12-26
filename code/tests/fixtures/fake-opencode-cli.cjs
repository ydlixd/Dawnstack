#!/usr/bin/env node
// 测试用：回放真实 OpenCode CLI 录制样本（tests/fixtures/opencode/sample.jsonl）
const fs = require('node:fs')
const path = require('node:path')
process.stdin.resume()
process.stdin.on('end', () => {
  const file = path.join(__dirname, 'opencode', 'sample.jsonl')
  process.stdout.write(fs.readFileSync(file, 'utf8'))
})
