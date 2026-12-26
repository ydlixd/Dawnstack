/**
 * 进程树终止工具（安全修复 M-05：移除已停止维护的 tree-kill@1.2.2 依赖）。
 *
 * 背景（见 docs/08-代码安全漏洞扫描报告 V1.3.13 §5.5）：
 * - `tree-kill@1.2.2` 长期未维护，Windows 侧靠拼接 `taskkill` 参数、依赖 shell 行为结束进程树；
 * - 其 POSIX 分支使用 `ps -o pid --no-headers --ppid`，长选项在 BSD/macOS 上不可用，
 *   在 macOS 上会静默失败导致子进程残留。
 *
 * 实现同等语义，但只用 Node 内置能力：
 * - Windows：`taskkill /PID <pid> /T /F`，数组传参 + `shell: false`，不经过 shell 解析；
 * - POSIX：一次 `ps -A -o pid= -o ppid=` 构建父子表，自底向上（先子后父）按信号终止，
 *   `ps` 不可用时退化为只终止根进程。
 *
 * 语义差异说明：taskkill 不支持指定信号，Windows 下与 tree-kill 一致固定为强制结束；
 * POSIX 下按调用方传入的 signal 处理（SIGTERM 优雅 → SIGKILL 兜底）。
 *
 * add by ydlixd 2026-12-22
 */
import { execFileSync, spawn } from 'node:child_process'

/** ps 调用的超时，避免异常环境阻塞主进程 */
const PS_TIMEOUT_MS = 2000

/**
 * pid 合法性校验：只接受正整数（>1，避开 0 与 -1 的「进程组 / 全部进程」语义），
 * 使 pid 不可能被拼成任意命令行内容。
 */
function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1
}

/**
 * 收集 pid 的全部子孙进程，顺序为**深度优先的后序**（最深的子孙在前，直接子进程在后），
 * 便于调用方自底向上终止，避免先杀父进程导致子进程被 init 收养后找不到。
 * ps 不可用或解析失败时返回空数组（调用方会退化为只终止根进程）。
 */
export function collectDescendants(pid: number): number[] {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    const childrenOf = new Map<number, number[]>()
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (!m) continue
      const child = Number(m[1])
      const parent = Number(m[2])
      if (!Number.isInteger(child) || !Number.isInteger(parent)) continue
      const siblings = childrenOf.get(parent)
      if (siblings) siblings.push(child)
      else childrenOf.set(parent, [child])
    }
    const ordered: number[] = []
    const seen = new Set<number>([pid])
    const walk = (current: number): void => {
      for (const child of childrenOf.get(current) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        walk(child)
        ordered.push(child)
      }
    }
    walk(pid)
    return ordered
  } catch {
    return []
  }
}

/** Windows：taskkill /T 结束整棵进程树；数组传参、shell: false，不使用 shell 解析 */
function killOnWindows(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    try {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false
      })
      child.once('error', done)
      child.once('close', done)
    } catch {
      done()
    }
  })
}

/** POSIX：先子后父按信号终止，进程已退出或无权限时忽略该节点 */
function killOnPosix(pid: number, signal: NodeJS.Signals): Promise<void> {
  const targets = [...collectDescendants(pid), pid]
  for (const target of targets) {
    try {
      process.kill(target, signal)
    } catch {
      // ESRCH（已退出）或 EPERM（无权限）：忽略，继续处理其余节点
    }
  }
  return Promise.resolve()
}

/**
 * 终止进程树。**永不抛错**：pid 非法或进程已退出时静默返回，调用方无需 try/catch。
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!isValidPid(pid)) return Promise.resolve()
  if (process.platform === 'win32') return killOnWindows(pid)
  return killOnPosix(pid, signal)
}
