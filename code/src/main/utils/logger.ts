/** 轻量日志封装：统一前缀与等级，便于主进程与测试环境共用（不依赖 Electron） */
type Level = 'debug' | 'info' | 'warn' | 'error'

function write(level: Level, args: unknown[]): void {
  const ts = new Date().toISOString()
  const line = `[${ts}] [${level.toUpperCase()}]`
  if (level === 'error') console.error(line, ...args)
  else if (level === 'warn') console.warn(line, ...args)
  else if (level === 'debug') {
    if (process.env.DAWNSTACK_DEBUG) console.debug(line, ...args)
  } else console.log(line, ...args)
}

export const logger = {
  debug: (...args: unknown[]) => write('debug', args),
  info: (...args: unknown[]) => write('info', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args)
}
