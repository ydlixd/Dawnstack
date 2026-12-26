import os from 'node:os'
import path from 'node:path'

/**
 * 默认的引擎安装目录放在当前用户主目录下，避免依赖固定盘符或 Program Files 写权限。
 * 用户仍可在设置中修改 agentInstallDir。
 */
export function defaultAgentInstallDir(): string {
  return path.join(os.homedir(), 'Dawnstack', 'agents')
}
