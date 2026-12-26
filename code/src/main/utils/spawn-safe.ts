/**
 * 安全子进程启动工具（安全修复 M-03：消除 shell: true 命令拼接）。
 *
 * 背景：
 * - 旧实现用 `shell: true` 把「命令 + 参数」拼成一整行交给系统 shell 解析，
 *   仅用 `replace(/"/g, '\\"')` 处理引号，无法覆盖 `& | ^ < > % !` 等 shell 元字符，
 *   当参数含用户可控内容（模型名、工作目录、prompt、自定义 Agent 路径）时可触发命令注入。
 * - 本模块统一改为 `shell: false`；Windows 下 .cmd/.bat 无法直接 spawn，
 *   显式经 `ComSpec`（cmd.exe）执行，并对每个参数单独转义，避免整行交 shell 解析。
 *
 * add by ydlixd 2026-12-22
 */
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'

/**
 * 判断是否需要经 cmd.exe 执行（仅 Windows 的 .cmd/.bat）。
 *
 * add by ydlixd 2026-12-22
 */
export function isCmdLike(p: string): boolean {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(p)
}

/**
 * 单个参数的 cmd.exe 转义：拒绝换行（防命令行截断），含 shell 元字符时整体加引号，
 * 内部引号按 cmd 规则双写。
 *
 * add by ydlixd 2026-12-22
 */
export function quoteWinCmdArg(value: string): string {
  const s = String(value)
  if (/[\r\n]/.test(s)) throw new Error('参数含非法换行')
  if (s === '') return '""'
  return /[\s"^&|<>()%!]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/**
 * 不经过系统 shell 的 spawn。
 *
 * - 普通可执行文件：`shell: false`，参数以数组直传，不参与任何 shell 解析。
 * - Windows .cmd/.bat：显式使用 `ComSpec` + `/d /s /c` + 逐参转义 + `windowsVerbatimArguments`，
 *   等价于「只让 cmd.exe 解析一次且参数已被转义」，而非 `shell: true` 的整行拼接。
 *
 * add by ydlixd 2026-12-22
 */
export function spawnSafe(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcessWithoutNullStreams {
  if (isCmdLike(cmd)) {
    const comspec = process.env.ComSpec || 'cmd.exe'
    // 命令本体与参数分别转义后拼成一行，整行再以 /s 语义加外层引号交由 cmd.exe 执行
    const line = `"${cmd.replace(/"/g, '')}" ${args.map((a) => quoteWinCmdArg(a)).join(' ')}`
    return spawn(comspec, ['/d', '/s', '/c', `"${line}"`], {
      ...opts,
      shell: false,
      windowsVerbatimArguments: true
    }) as ChildProcessWithoutNullStreams
  }
  return spawn(cmd, args, { ...opts, shell: false }) as ChildProcessWithoutNullStreams
}
