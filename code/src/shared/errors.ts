export type ErrorCode =
  | 'AGENT_OFFLINE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_BUSY'
  | 'MESSAGE_NOT_FOUND'
  | 'ADAPTER_START_FAILED'
  | 'PROCESS_EXITED'
  | 'EVENT_STREAM_ERROR'
  | 'INVALID_INPUT'
  | 'SUPERVISOR_PLAN_INVALID'
  | 'BOT_NO_AGENT'
  | 'BOT_BUSY'
  | 'BOT_NO_WORKDIR'
  | 'DB_WRITE_FAILED'
  | 'EXPORT_FAILED'
  | 'INSTALL_FAILED'
  | 'INSTALL_TIMEOUT'
  | 'INSTALL_UNSUPPORTED'
  | 'INSTALL_BIN_NOT_FOUND'
  | 'UPDATE_FAILED'
  | 'PROVENANCE_INVALID'
  | 'UNKNOWN'

export class AppError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message?: string) {
    super(message || code)
    this.name = 'AppError'
    this.code = code
  }
}

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  AGENT_OFFLINE: '该 Agent 当前离线，请先完成环境检测',
  SESSION_NOT_FOUND: '会话不存在或已被删除',
  SESSION_BUSY: '当前会话正在执行中',
  MESSAGE_NOT_FOUND: '消息不存在或已被删除',
  ADAPTER_START_FAILED: 'Agent 进程启动失败',
  PROCESS_EXITED: 'Agent 进程异常退出',
  EVENT_STREAM_ERROR: '事件流解析异常',
  INVALID_INPUT: '输入参数不合法',
  SUPERVISOR_PLAN_INVALID: '主管规划结果格式不正确',
  BOT_NO_AGENT: '当前没有在线可用的智能体',
  BOT_BUSY: 'Bot 正在执行当前任务',
  BOT_NO_WORKDIR: '请先为 Bot 选择工作目录',
  DB_WRITE_FAILED: '本地数据写入失败',
  EXPORT_FAILED: '导出失败',
  INSTALL_FAILED: '下载安装失败',
  INSTALL_TIMEOUT: '下载安装超时',
  INSTALL_UNSUPPORTED: '该引擎暂不支持一键安装',
  INSTALL_BIN_NOT_FOUND: '安装完成但未找到可执行文件',
  UPDATE_FAILED: '自动更新失败',
  PROVENANCE_INVALID: '安装包校验异常，已禁止登录。请从项目发布页重新下载安装包。',
  UNKNOWN: '未知错误'
}

export function toErrorPayload(err: unknown): { code: string; message: string } {
  if (err instanceof AppError) {
    return { code: err.code, message: err.message || ERROR_MESSAGES[err.code] }
  }
  if (err instanceof Error) return { code: 'UNKNOWN', message: err.message }
  return { code: 'UNKNOWN', message: String(err) }
}
