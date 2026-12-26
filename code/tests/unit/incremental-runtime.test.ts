import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const script = path.resolve(process.cwd(), '..', 'scripts', 'make-incremental-update.cjs')
const created: string[] = []
// engine-bundles 本机为 gitignore 的大目录，干净的 CI checkout 不含它；有其它 7za 时照常运行，没有则跳过依赖外部工具的列包断言。
const sevenZip = [
  path.resolve(process.cwd(), 'engine-bundles', '7za.exe'),
  path.resolve(process.cwd(), 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files\\7-Zip\\7za.exe'
].find((candidate) => fs.existsSync(candidate))

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'win32' || !sevenZip)('增量更新运行时一致性', () => {
  it('Electron 主程序变化时必须进入增量包，不能只替换 DLL/资源', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-incremental-runtime-'))
    created.push(dir)
    for (const [name, exe] of [['old', 'old-electron-33-exe'], ['new', 'new-electron-45-exe']] as const) {
      const base = path.join(dir, name)
      fs.mkdirSync(path.join(base, 'resources'), { recursive: true })
      fs.writeFileSync(path.join(base, 'Dawnstack.exe'), exe)
      fs.writeFileSync(path.join(base, 'resources', 'app.asar'), 'same-asar-content')
      fs.writeFileSync(path.join(base, 'resources', 'provenance.json'), '{"version":"9.9.9"}')
    }
    const out = path.join(dir, 'out')
    const result = spawnSync(
      process.execPath,
      [
        script,
        'build',
        '--from-dir', path.join(dir, 'old'),
        '--new-dir', path.join(dir, 'new'),
        '--version', '9.9.9',
        '--from-version', '9.9.8',
        '--out', out,
        '--no-sign'
      ],
      { encoding: 'utf8', timeout: 30_000 }
    )
    expect(result.status, result.stderr || result.stdout).toBe(0)
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'update.json'), 'utf8'))
    expect(manifest.files.map((f: { path: string }) => f.path)).toContain('Dawnstack.exe')
    expect(manifest.deleted).not.toContain('Dawnstack.exe')
    expect(manifest.files.some((f: { path: string }) => f.path === 'resources/app.asar')).toBe(false)

    const listed = spawnSync(sevenZip as string, ['l', path.join(out, manifest.file)], {
      encoding: 'utf8',
      timeout: 30_000
    })
    expect(listed.status).toBe(0)
    expect(listed.stdout).toContain('Dawnstack.exe')
  })
})
