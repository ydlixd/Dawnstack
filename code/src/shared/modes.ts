import { PROBLEM_SOLVING_PROMPT } from './agent-playbook'

export type RunModeKey = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 与 DSH 权限预设一致的审批策略：ask 允许申请一次性更高权限，never 直接拒绝。 */
export type ApprovalPolicy = 'ask' | 'never'

/** 新会话默认使用工作区内修改，与 DeepSeek Harness 的默认权限预设一致。 */
export const DEFAULT_RUN_MODE: RunModeKey = 'workspace-write'

/**
 * 所有引擎共用的默认语言约束：用户没有明确指定其他语言时使用简体中文。
 * 代码、命令、路径、工具名与原文引用可保持原样，避免为了翻译破坏可执行内容。
 */
export const CHINESE_RESPONSE_PROMPT =
  '【默认语言：简体中文 · 适用于所有会话与全部智能体】除非用户在当轮明确要求使用其他语言，否则你的全部思考与输出都必须使用简体中文：包括内部推理（reasoning_content）、思考摘要、计划、工具调用之间的进度说明、评审、汇总与最终回答。不得因为模型默认语言、英文系统提示或英文代码环境而改用英文思考；代码、命令、路径、工具名、标识符、报错原文与必要引用可保持原样，但对它们的解释和推理必须使用中文。'

export interface RunModeDef {
  key: RunModeKey
  name: string
  desc: string
  /** 文件效果沙箱：read-only 禁止写入；workspace-write 只允许写入工作区；danger-full-access 不做限制。 */
  sandbox: RunModeKey
  /** 需要更高权限时的处理策略：ask 请求用户批准一次；never 不提供审批。 */
  approval: ApprovalPolicy
  /** 是否允许文件修改；读取、搜索与列表始终可用。 */
  canWrite: boolean
  /** 系统提示：约束自定义大模型与引擎行为 */
  systemPrompt: string
  /** 命令行引擎的提示前缀 */
  promptPrefix: string
}

export const RUN_MODES: RunModeDef[] = [
  {
    key: 'read-only',
    name: '仅可查看',
    desc: '仅可查看：允许读取、搜索和分析，禁止修改文件；需要更高权限的操作须经你确认。',
    sandbox: 'read-only',
    approval: 'ask',
    canWrite: false,
    systemPrompt:
      '你当前处于「仅可查看」权限模式：可以读取、搜索和分析工作区文件，但禁止创建、编辑、删除或重命名任何文件，也不要执行会修改文件系统或产生副作用的命令。若某个操作因权限被拒绝，请说明需要更高权限的原因并等待用户确认，不要尝试绕过限制。最终结果请按标准文档格式使用 Markdown 输出：用分级标题分节（## / ###）、要点列表、日志或对比数据用 Markdown 表格、代码和文件路径用行内代码或代码块，结构清晰。',
    promptPrefix: '【仅可查看】仅进行只读分析，不修改任何文件，不执行有副作用的命令；如需更高权限，请先说明原因并等待用户确认。'
  },
  {
    key: 'workspace-write',
    name: '工作区内修改',
    desc: '工作区内修改：可读取和修改当前工作区内的文件；工作区外的修改须经你确认。',
    sandbox: 'workspace-write',
    approval: 'ask',
    canWrite: true,
    systemPrompt:
      '你当前处于「工作区内修改」权限模式：可以在当前工作区目录内读取、创建、编辑和修改文件；不得修改工作区外的文件，也不要执行会写入工作区外或改变系统配置的命令。工作区外的修改需要先说明原因并取得用户批准，批准仅对当次操作生效。若某个操作因权限被拒绝，请停止绕过并说明原因。最终结果请按标准文档格式使用 Markdown 输出：用分级标题分节（## / ###）、要点列表、日志或对比数据用 Markdown 表格、代码和文件路径用行内代码或代码块，结构清晰。',
    promptPrefix: '【工作区内修改】可读取和修改当前工作区内的文件；不得修改工作区外的文件，如需更高权限请先说明原因并等待用户确认。'
  },
  {
    key: 'danger-full-access',
    name: '完全权限',
    desc: '完全权限：可读取、修改任意位置的文件并执行命令，不再逐次询问。',
    sandbox: 'danger-full-access',
    approval: 'never',
    canWrite: true,
    systemPrompt:
      '你当前处于「完全权限」模式：可以读取、创建、编辑和修改任意位置的文件，并执行命令，无需逐次请求确认；请仍然谨慎，只执行完成用户目标所需的操作，不要进行破坏性操作。最终结果请按标准文档格式使用 Markdown 输出：用分级标题分节（## / ###）、要点列表、日志或对比数据用 Markdown 表格、代码和文件路径用行内代码或代码块，结构清晰。',
    promptPrefix: '【完全权限】已获得完整文件与命令权限，可直接读取、修改任意位置的文件并执行命令；请谨慎操作。'
  }
]

/**
 * 旧版本运行模式迁移：
 * - default / readonly / plan → read-only（旧默认模式本就不调用工具，按最小权限迁移）
 * - code / auto → workspace-write（旧模式只允许写工作区，不能自动提升为完全权限）
 */
const LEGACY_MODE_ALIASES: Record<string, RunModeKey> = {
  default: 'read-only',
  readonly: 'read-only',
  plan: 'read-only',
  code: 'workspace-write',
  auto: 'workspace-write'
}

/** 解析当前或旧版模式键；未知值返回 null（调用方可拒绝写入）。 */
export function parseRunModeKey(mode: string | undefined | null): RunModeKey | null {
  const raw = String(mode ?? '').trim()
  if (!raw) return null
  const current = RUN_MODES.find((m) => m.key === raw)
  if (current) return current.key
  return LEGACY_MODE_ALIASES[raw] || null
}

/** 将当前或旧版模式归一为三种权限模式之一；未知值按最小权限 fail-closed 处理。 */
export function normalizeModeKey(mode: string | undefined): RunModeKey {
  return parseRunModeKey(mode) || 'read-only'
}

export function getRunMode(mode: string | undefined): RunModeDef {
  const key = normalizeModeKey(mode)
  return RUN_MODES.find((m) => m.key === key) || RUN_MODES[0]
}

export function modePromptPrefix(mode: string | undefined): string {
  const prefix = getRunMode(mode).promptPrefix
  return `${prefix ? `${prefix}\n\n` : ''}${CHINESE_RESPONSE_PROMPT}\n\n${PROBLEM_SOLVING_PROMPT}`
}

export function modeSystemPrompt(mode: string | undefined): string {
  const prompt = getRunMode(mode).systemPrompt
  return `${prompt ? `${prompt}\n\n` : ''}${CHINESE_RESPONSE_PROMPT}\n\n${PROBLEM_SOLVING_PROMPT}`
}
