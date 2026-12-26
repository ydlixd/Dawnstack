import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const SCRIPT = path.resolve(__dirname, '../../scripts/probe-agent.cjs')
const FAKE_CLI = path.resolve(__dirname, '../fixtures/fake-cli.cjs')
const FAKE_TEXT = path.resolve(__dirname, '../fixtures/fake-text-cli.cjs')
const FAKE_OPENCODE = path.resolve(__dirname, '../fixtures/fake-opencode-cli.cjs')

function runProbe(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 15000 })
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

describe('Agent CLI 协议探测脚本（scripts/probe-agent.cjs）', () => {
  it('识别 NDJSON 事件流并保存样本', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-probe-'))
    const out = path.join(dir, 'sample.jsonl')
    const r = runProbe(['--agent', 'deveco', '--cmd', process.execPath, '--args', FAKE_CLI, '--prompt', '探测输入', '--out', out])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('NDJSON 事件流')
    expect(r.stdout).toContain('thinking=1')
    expect(r.stdout).toContain('tool_started=1')
    expect(r.stdout).toContain('completed=1')
    expect(r.stdout).toContain('DAWNSTACK_ARGS_DEVECO')
    expect(fs.existsSync(out)).toBe(true)
    const lines = fs.readFileSync(out, 'utf8').trim().split(/\r?\n/)
    expect(lines.length).toBe(7)
    expect(JSON.parse(lines[0]).type).toBe('session_started')
    const last = JSON.parse(lines[lines.length - 1])
    expect(last.type).toBe('result')
    expect(last.duration_ms).toBe(2500)
  }, 15000)

  it('识别 OpenCode 真实格式样本（step_start/text/step_finish）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-probe-oc-'))
    const out = path.join(dir, 'oc.jsonl')
    const r = runProbe(['--agent', 'opencode', '--cmd', process.execPath, '--args', FAKE_OPENCODE, '--out', out])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('NDJSON 事件流')
    expect(r.stdout).toContain('session=1')
    expect(r.stdout).toContain('completed=1')
    expect(r.stdout).toContain('未知 JSON 0 行')
    expect(r.stdout).toContain('DAWNSTACK_ARGS_OPENCODE')
  }, 15000)

  it('识别纯文本输出并建议文本降级模式', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-probe-text-'))
    const out = path.join(dir, 'text.jsonl')
    const r = runProbe(['--agent', 'kimi', '--cmd', process.execPath, '--args', FAKE_TEXT, '--out', out])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('纯文本输出')
    expect(r.stdout).toContain('纯文本 3 行')
    expect(fs.existsSync(out)).toBe(true)
  }, 15000)

  it('缺少 --cmd 时退出码非零并打印用法', () => {
    const r = runProbe([])
    expect(r.status).toBe(2)
    expect(r.stdout).toContain('用法')
  })

  it('命令不存在时明确报错', () => {
    const r = runProbe(['--agent', 'hermes', '--cmd', 'definitely-not-a-real-cli-xyz'])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('启动失败')
  })
})
