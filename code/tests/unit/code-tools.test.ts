import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveWorkspaceRoot, stripDsmlBlocks, WorkspaceTools, writeWordDocument } from '@main/adapters/custom-tools'
import type { ToolApprovalRequest } from '@main/adapters/types'

function mkProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-ws-'))
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo Project\n这是示例工程\n', 'utf8')
  fs.writeFileSync(path.join(root, 'src', 'calc.ts'), 'export function add(a: number, b: number) {\n  return a - b\n}\n', 'utf8')
  return root
}

describe('权限模式本地工具与补丁包', () => {
  it('完全权限：run_command 可执行命令、返回真实退出码并支持工作目录', async () => {
    const root = mkProject()
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
    const tools = new WorkspaceTools(root, 'danger-full-access')
    expect(tools.definitions.some((d) => d.function.name === 'run_command')).toBe(true)
    expect(new WorkspaceTools(root, 'workspace-write').definitions.some((d) => d.function.name === 'run_command')).toBe(false)
    expect(new WorkspaceTools(root, 'read-only').definitions.some((d) => d.function.name === 'run_command')).toBe(false)

    const ok = await tools.execute('run_command', { command: 'echo hello-world', workdir: 'sub' })
    expect(ok).toMatch(/^\[exit code: 0\]/)
    expect(ok).toContain('hello-world')
    expect(tools.lastCommand).toMatchObject({ exitCode: 0, timedOut: false, cancelled: false })
    expect(tools.lastCommand?.cwd).toBe(path.join(root, 'sub'))

    const failed = await tools.execute('run_command', { command: process.platform === 'win32' ? 'exit /b 7' : 'exit 7' })
    expect(failed).toMatch(/^\[exit code: 7\]/)
    expect(tools.lastCommand?.exitCode).toBe(7)

    await expect(
      new WorkspaceTools(root, 'workspace-write').execute('run_command', { command: 'echo should-not-run' })
    ).rejects.toThrow(/仅在「完全权限」模式下可用/)
  })

  it('完全权限：run_command 超时会终止命令并返回超时标记', async () => {
    const root = mkProject()
    const tools = new WorkspaceTools(root, 'danger-full-access')
    const command = process.platform === 'win32' ? 'ping -n 8 127.0.0.1 >nul' : 'sleep 8'
    const started = Date.now()
    const out = await tools.execute('run_command', { command, timeout_seconds: 1 })
    expect(out).toMatch(/^\[timeout\]/)
    expect(Date.now() - started).toBeLessThan(6000)
    expect(tools.lastCommand).toMatchObject({ timedOut: true })
  }, 15000)

  it('从提问中解析工程路径', () => {
    const root = mkProject()
    const ws = resolveWorkspaceRoot(`请分析源码工程 ${root} 并给出方案`, undefined)
    expect(ws?.root).toBe(path.resolve(root))
  })

  it('显式会话工作目录优先于提示中引用的 Node/其它工程路径', () => {
    const root = mkProject()
    const other = mkProject()
    const prompt = `请验收 ${root}。上次命令输出：${process.execPath} --version；参考其它工程 ${other} 的报告。`
    const ws = resolveWorkspaceRoot(prompt, root)
    expect(ws?.root).toBe(path.resolve(root))
    // 没有显式工作目录时仍保留从用户提示解析工程路径的旧能力。
    const inferred = resolveWorkspaceRoot(`请分析 ${other}`, undefined)
    expect(inferred?.root).toBe(path.resolve(other))
  })

  it('清理 DSML 工具调用标记并保留正文', () => {
    const raw = '分析如下。\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">\n<｜｜DSML｜｜ parameter name="command">ls</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
    expect(stripDsmlBlocks(raw)).toBe('分析如下。')
  })

  it('仅可查看：读取可用，写入被沙箱拒绝；用户批准后可一次性写入', async () => {
    const root = mkProject()
    const approvals: ToolApprovalRequest[] = []
    const tools = new WorkspaceTools(root, 'read-only', async (request) => {
      approvals.push(request)
      return true
    })
    const tree = await tools.execute('list_dir', { depth: 2 })
    expect(tree).toContain('src/')
    expect(tree).toContain('calc.ts')
    const file = await tools.execute('read_file', { path: 'src/calc.ts' })
    expect(file).toContain('1| export function add')
    expect(file).toContain('2|   return a - b')
    const search = await tools.execute('search_code', { query: 'a - b' })
    expect(search).toContain('src/calc.ts:2')

    // 写入工具仍会列出以便申请审批，但默认执行会被 read-only 沙箱拒绝。
    const writeDef = tools.definitions.find((d) => d.function.name === 'write_file')
    expect(writeDef).toBeTruthy()
    const properties = (writeDef!.function.parameters as { properties: Record<string, unknown> }).properties
    expect(properties.sandbox_permissions).toBeTruthy()
    await expect(tools.execute('write_file', { path: 'x.txt', content: 'x' })).rejects.toThrow(/file access denied under read-only/)
    expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(false)
    await expect(tools.execute('write_file', { path: 'x.txt', content: 'x', justification: '只给理由' })).rejects.toThrow(/justification 只能与 sandbox_permissions 一起使用/)

    // 申请工作区内权限 → 询问用户 → 仅本次调用生效。
    const res = await tools.execute('write_file', {
      path: 'x.txt',
      content: 'approved once',
      sandbox_permissions: 'workspace-write',
      justification: '需要写入修复文件'
    })
    expect(res).toContain('已新建文件')
    expect(fs.readFileSync(path.join(root, 'x.txt'), 'utf8')).toBe('approved once')
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({
      tool: 'write_file',
      currentMode: 'read-only',
      requestedMode: 'workspace-write',
      justification: '需要写入修复文件'
    })
    // 权限只放宽这一次，下一次写入仍需重新申请。
    await expect(tools.execute('write_file', { path: 'y.txt', content: 'y' })).rejects.toThrow(/file access denied under read-only/)
    expect(fs.existsSync(path.join(root, 'y.txt'))).toBe(false)
  })

  it('用户拒绝或没有确认界面时，申请更高权限的操作不会执行', async () => {
    const root = mkProject()
    const denied = new WorkspaceTools(root, 'read-only', async () => false)
    await expect(
      denied.execute('write_file', {
        path: 'denied.txt',
        content: 'x',
        sandbox_permissions: 'danger-full-access',
        justification: '需要更高权限'
      })
    ).rejects.toThrow(/未批准/)
    expect(fs.existsSync(path.join(root, 'denied.txt'))).toBe(false)

    const headless = new WorkspaceTools(root, 'read-only')
    await expect(
      headless.execute('replace_in_file', {
        path: 'src/calc.ts',
        old_text: 'return a - b',
        new_text: 'return a + b',
        sandbox_permissions: 'workspace-write',
        justification: '需要修复计算逻辑'
      })
    ).rejects.toThrow(/没有可用的权限确认界面/)
    expect(fs.readFileSync(path.join(root, 'src', 'calc.ts'), 'utf8')).toContain('return a - b')
  })

  it('可将 Markdown 分析方案生成 Word 文档', () => {
    const root = mkProject()
    const doc = writeWordDocument(root, '分析方案', '# 标题\n\n正文内容')
    expect(fs.existsSync(doc)).toBe(true)
    expect(doc.endsWith('.docx')).toBe(true)
    expect(fs.readFileSync(doc).subarray(0, 2).toString()).toBe('PK')
    const raw = fs.readFileSync(doc).toString('utf8')
    expect(raw).toContain('word/document.xml')
    expect(raw).toContain('正文内容')
  })

  it('工作区内修改：可修改工作区文件并生成补丁包，工作区外写入被拒绝', async () => {
    const root = mkProject()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-outside-'))
    const tools = new WorkspaceTools(root, 'workspace-write')
    const res = await tools.execute('replace_in_file', {
      path: 'src/calc.ts',
      old_text: 'return a - b',
      new_text: 'return a + b'
    })
    expect(res).toContain('替换 1 处')
    await tools.execute('write_file', { path: 'src/new.ts', content: 'export const ok = true\n' })
    const pkg = tools.buildPatchPackage()
    expect(pkg).toBeTruthy()
    expect(pkg!.files.sort()).toEqual(['src/calc.ts', 'src/new.ts'])
    expect(fs.existsSync(pkg!.diffPath)).toBe(true)
    expect(fs.readFileSync(pkg!.diffPath, 'utf8')).toContain('return a + b')
    expect(fs.existsSync(path.join(pkg!.dir, 'files', 'src', 'calc.ts'))).toBe(true)
    expect(fs.existsSync(path.join(pkg!.dir, 'README.md'))).toBe(true)
    if (process.platform === 'win32') expect(pkg!.zipPath && fs.existsSync(pkg!.zipPath)).toBe(true)

    // 工作区外的写入被拒绝，工作区外的读取也不可用（受限模式保持工程边界）。
    const outsideFile = path.join(outside, 'outside.txt')
    await expect(tools.execute('write_file', { path: outsideFile, content: 'nope' })).rejects.toThrow(/file access denied under workspace-write/)
    expect(fs.existsSync(outsideFile)).toBe(false)
    await expect(tools.execute('read_file', { path: outsideFile })).rejects.toThrow(/不在当前工作区范围/)
    await expect(tools.execute('read_file', { path: '../outside.txt' })).rejects.toThrow(/不在当前工作区范围/)
  })

  it('工作区内修改：申请 danger-full-access 获批后可一次性写入工作区外', async () => {
    const root = mkProject()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-outside-'))
    const outsideFile = path.join(outside, 'config.json')
    const approvals: ToolApprovalRequest[] = []
    const tools = new WorkspaceTools(root, 'workspace-write', async (request) => {
      approvals.push(request)
      return true
    })
    await expect(
      tools.execute('write_file', {
        path: outsideFile,
        content: '{"ok":true}',
        sandbox_permissions: 'workspace-write',
        justification: '相同模式不需要审批但仍在工作区外，应被拒绝'
      })
    ).rejects.toThrow(/file access denied under workspace-write/)
    expect(approvals).toHaveLength(0)
    await expect(
      tools.execute('write_file', {
        path: outsideFile,
        content: '{"ok":true}',
        sandbox_permissions: 'danger-full-access'
      })
    ).rejects.toThrow(/必须提供 justification/)
    expect(approvals).toHaveLength(0)

    const res = await tools.execute('write_file', {
      path: outsideFile,
      content: '{"ok":true}',
      sandbox_permissions: 'danger-full-access',
      justification: '用户要求同步修改工作区外的配置文件'
    })
    expect(res).toContain('已新建文件')
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('{"ok":true}')
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ currentMode: 'workspace-write', requestedMode: 'danger-full-access' })
    // 仅本次生效：紧接着的越界写入再次被拒绝，不会改变会话模式。
    await expect(tools.execute('write_file', { path: outsideFile, content: 'second' })).rejects.toThrow(/file access denied under workspace-write/)
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('{"ok":true}')
    expect(tools.sandboxMode).toBe('workspace-write')
  })

  it('完全权限：可读写任意位置且无需审批，补丁包只记录工作区内变更', async () => {
    const root = mkProject()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-outside-'))
    const outsideFile = path.join(outside, 'outside.txt')
    const tools = new WorkspaceTools(root, 'danger-full-access')
    const writeDef = tools.definitions.find((d) => d.function.name === 'write_file')
    const properties = (writeDef!.function.parameters as { properties: Record<string, unknown> }).properties
    expect(properties.sandbox_permissions).toBeUndefined()
    expect(properties.justification).toBeUndefined()
    await tools.execute('write_file', { path: outsideFile, content: 'full access' })
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('full access')
    const read = await tools.execute('read_file', { path: outsideFile })
    expect(read).toContain('full access')
    await tools.execute('write_file', { path: 'inside.txt', content: 'inside' })
    const pkg = tools.buildPatchPackage()
    expect(pkg).toBeTruthy()
    expect(pkg!.files).toEqual(['inside.txt'])
    expect(pkg!.summary).not.toContain('outside.txt')
  })
})
