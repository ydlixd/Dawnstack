import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const MIN_NODE_MAJOR = 18
let cachedPath: string | null | undefined

function nodeMajor(exe: string): number | null {
  try {
    const out = execFileSync(exe, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    const m = /^v?(\d+)\./.exec(out)
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

function candidateNodePaths(): string[] {
  const list: string[] = []
  const add = (p?: string): void => {
    if (p) list.push(p)
  }
  if (process.env.DAWNSTACK_NODE_EXE) add(process.env.DAWNSTACK_NODE_EXE)
  // 安装包内置 Node 运行时（extraResources/engine-bundles/node.exe）
  if (process.resourcesPath) {
    add(path.join(process.resourcesPath, 'engine-bundles', 'node.exe'))
    add(path.join(process.resourcesPath, 'node.exe'))
    add(path.join(process.resourcesPath, 'node', 'node.exe'))
  }
  // 开发/测试环境路径
  add(path.join(__dirname, '../../engine-bundles/node.exe'))
  add(path.join(__dirname, '../../../engine-bundles/node.exe'))
  add(path.join(process.cwd(), 'engine-bundles', 'node.exe'))
  // 常见系统安装位置
  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) add(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'))
    if (process.env['ProgramFiles(x86)']) add(path.join(process.env['ProgramFiles(x86)']!, 'nodejs', 'node.exe'))
    if (process.env.LOCALAPPDATA) add(path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'))
    if (process.env.NVM_SYMLINK) add(path.join(process.env.NVM_SYMLINK, 'node.exe'))
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      const d = dir.trim().replace(/^"|"$/g, '')
      if (d) add(path.join(d, 'node.exe'))
    }
  } else {
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      const d = dir.trim()
      if (d) add(path.join(d, 'node'))
    }
  }
  return list
}

/** 查找可用的现代 Node.js（>=18）运行时；npm 安装的 .cmd 引擎垫片依赖它 */
export function findNodeRuntime(): string | undefined {
  if (cachedPath !== undefined) return cachedPath || undefined
  const seen = new Set<string>()
  for (const raw of candidateNodePaths()) {
    const p = path.resolve(raw)
    const key = process.platform === 'win32' ? p.toLowerCase() : p
    if (seen.has(key)) continue
    seen.add(key)
    if (!fs.existsSync(p)) continue
    const major = nodeMajor(p)
    if (major !== null && major >= MIN_NODE_MAJOR) {
      cachedPath = p
      return p
    }
  }
  cachedPath = null
  return undefined
}

/** 返回 Node 运行时所在目录（用于注入子进程 PATH） */
export function nodeRuntimeBinDir(): string | undefined {
  const exe = findNodeRuntime()
  return exe ? path.dirname(exe) : undefined
}

/** 将现代 Node 运行时目录放到 PATH 最前面，保证 .cmd 垫片中的 node 解析到可用版本 */
export function prependNodeRuntimePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = nodeRuntimeBinDir()
  if (!bin) return env
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const cur = String(env[pathKey] || '')
  const parts = cur.split(path.delimiter).filter(Boolean)
  const normalize = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
  if (parts[0] && normalize(parts[0]) === normalize(bin)) return env
  return { ...env, [pathKey]: bin + path.delimiter + cur }
}

/** 仅供测试重置缓存 */
export function resetNodeRuntimeCache(): void {
  cachedPath = undefined
}
