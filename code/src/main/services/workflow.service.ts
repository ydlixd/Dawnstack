import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import MarkdownIt from 'markdown-it'
import type {
  AgentKey,
  AttachmentRef,
  RunIntegration,
  RunIntegrationStep,
  SupervisorConfig,
  SupervisorPlan,
  SupervisorTask,
  Workflow,
  WorkflowArtifact,
  WorkflowArtifactKind,
  WorkflowInput,
  WorkflowMode,
  WorkflowRun,
  WorkflowSchedule,
  WorkflowStep,
  WorkflowStepRole,
  WorkflowStepRun,
  ReleaseNodeConfig,
  ReleaseRecord
} from '@shared/types'
import { AGENTS, AGENT_KEYS } from '@shared/agents'
import { AppError } from '@shared/errors'
import { IPC } from '@shared/ipc'
import { DEFAULT_RUN_MODE, getRunMode, parseRunModeKey } from '@shared/modes'
import {
  ACCEPTANCE_EXECUTION_PROMPT,
  ACCEPTANCE_MAX_TOOL_ROUNDS,
  IMPLEMENTATION_MAX_TOOL_ROUNDS,
  instructionRequiresCodeChange,
  SUMMARY_MAX_TOOL_ROUNDS,
  SUPERVISOR_MAX_TOOL_ROUNDS
} from '@shared/agent-playbook'
import { renderTemplate, type WorkflowStepContext } from '@shared/workflow-template'
import { normalizeReleasePlatforms, normalizeReleaseProducts } from '@shared/release-stages'
import { formatSupervisorPlanMarkdown } from '@shared/supervisor-format'
import { buildDocx, detectDocProfile, extractWorkflowDocuments } from '../word/docx-template'
import { buildVulnReportArtifacts, extractWorkDirFromInput, hasVulnerabilityIssueTable, isVulnerabilityScanWorkflow } from '../word/vuln-report'
import { buildWorkflowReportArtifacts, buildWorkflowStepDocx, buildWorkflowStepXlsx, isBuiltinWorkflowName } from '../word/workflow-report'

export { renderTemplate } from '@shared/workflow-template'
export type { WorkflowInput } from '@shared/types'

import type { MessageRepo } from '../storage/repositories'
import type { Broadcaster } from './broadcaster'
import type { SessionService } from './session.service'
import type { MessageOrchestrator } from './orchestrator'
import type { ReleaseService } from './release.service'
import { newId } from './notification.service'
import { logger } from '../utils/logger'

interface StoreData {
  workflows: Workflow[]
  runs: WorkflowRun[]
}

interface RunNodeDef extends WorkflowStep {
  role?: WorkflowStepRole
  source?: 'workflow' | 'supervisor'
  /** 已由代码构造完成的提示词（不再做模板替换） */
  rawPrompt?: boolean
}

const DEFAULT_SUPERVISOR: SupervisorConfig = {
  agentKey: 'deveco',
  reviewerAgentKey: 'opencode',
  aggregatorAgentKey: 'workbuddy',
  maxNodes: 6,
  timeoutSec: 180
}

const SUPERVISOR_REVIEW_PROMPT = `你是“评审与交叉验证智能体（独立验收）”。你的职责不是给各节点打分，而是像真实用户/测试人员一样独立执行全量验收：全部原始需求必须真实落地、自动化验证通过、需要界面的需求必须实际登录并操作界面验证，发现问题必须打回返工。

【验收方式（强制）】
1. 对照原始需求逐项核对：先检查真实 git diff / 源码改动文件（临时探针、缓存、文档不算源码修改），再独立运行相关类型检查、单元测试、构建或脚本自检并记录真实命令、退出码和输出摘录；只凭节点自述或静态复核不得判为通过。
2. **真实界面验收**：需求涉及界面、页面、客户端、网页、管理端或管理员操作时，必须实际启动/打开构建后的应用或服务，优先复用工程已有测试/演示配置中的测试账号或已登录会话自行登录（禁止泄露或写入真实密码/令牌到报告），通过真实界面逐条操作受影响的控件与流程（例如勾选多个产品、多个平台、提交、刷新、切换页面、重新进入验证状态保持、错误提示等），观察实际界面/DOM/数据库/日志结果并保存截图或运行日志作为证据。只跑类型检查/单测、只调内部函数、或仅看源码都不等于界面验收通过；无法登录/无法启动/无法验证时对应项必须判为未通过并列入阻塞问题。Windows 发布机具备交互桌面：Electron 界面不要仅凭命令行外观就断言“没有图形会话”，应优先用工程自带 E2E/smoke；没有时可用隔离的测试数据启动 Electron 并加 --remote-debugging-port，随后用 Playwright connect_over_cdp 真实点击、断言并截图。不得改真实用户数据库，也不得泄露账号凭据。
2b. **真实打包/发布/推送的验收边界**：原始任务若明确要求现在就真实打包、发布或推送，或要验收该路径，执行者/验收者必须在凭据与环境可用时实际运行工程打包/发布命令到产物、标签、流水线及远端可核对结果，不得自行写成“按约束未执行”后仍称完成；普通改代码任务未要求上线时，不擅自向生产发布，但应做真实本地打包/构建、脚本自检或隔离测试仓的发布链路验证，并如实标注尚未执行的远端步骤。两者都不能用单测/类型检查或“由其它任务负责”代替被明确要求的验收证据；确实无凭据/无权限时列为未验证阻塞项。
3. 检查每个实现节点是否真的修改源码并验证；自述写了但 git diff 为空、只有方案/报告、只写了临时探针或验证未执行，均判为未完成，并列为阻塞问题。不要代替实现节点修改源码。
4. 逐项检查依赖关系、原始需求覆盖、边界条件和回归风险；对每个失败项给出可复现的问题、期望行为、相关文件/证据与修复方向，供 Bot 自动退回实现节点继续修复。
4b. **先核实入口再判定范围，禁止把实现细节偏好当阻塞项**：界面可能由共享组件、入口文件或构建输出提供，不能只按文件名猜测归属；必须查清实际入口/路由/import 链并根据实际入口源码与运行结果判断。原任务没有要求的额外脚本、固定目录、特定测试文件名、特定实现方式或“必须重写某文件”不能单独成为阻塞项；阻塞项必须对应原始需求未满足、真实失败/回归或必要验收证据缺失。若某节点已完成一部分而另一节点遗漏目标入口，应按真实证据说明哪些工作已落地可复用、只需返工哪个缺口。
4c. **验收证据按原需求判断，不得无限追加验证仪式**：只要已有真实命令输出、独立测试或真实界面观察能证明原需求，就不再要求额外重写测试来证明“某条辅助断言本身会失败”，也不要求所有检查都必须挂在默认场景、固定脚本名或固定截图文件名下。失败路径注入、覆盖率提升、重构、补充非必要测试属于可选改进，不是原需求阻塞项；不得因这些附加要求把已实现且用户可见效果正确的任务判为未通过。若你提出的检查因自己用错工作目录/命令参数而未执行，须先纠正自己的方式重试，不能把验收者自身操作失误归为实现缺陷。
5. 只有在全部原始需求已完成、真实改动已落地、必要测试/构建全部通过、真实界面验收（含登录与操作）通过且无阻塞问题时，passed 才能为 true。任何一项未完成、未验证、失败或证据不足都必须 passed=false，blockingIssues 不得为空。
6. 报告使用标准 Markdown，先给结论和逐项验收结果，再列阻塞问题与证据；最后必须单独输出一行机器可读验收结论，以 BOT_ACCEPTANCE_JSON: 开头，后接严格 JSON（不要用 Markdown 代码块包裹该行），格式示例：
BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"uiTested":true,"loginTested":true,"uiEvidence":["截图/日志路径或实际操作与观察结果"],"checks":[{"name":"类型检查","command":"npm run typecheck","exitCode":0,"result":"通过"},{"name":"真实界面验收","kind":"ui","result":"通过：已登录并操作多产品/多平台多选、提交与刷新","evidence":"截图或日志路径"}]}
如果未通过，则对应 passed=false，blocks 列表写清每个阻塞问题；未进行界面验收或没有登录时 uiTested/loginTested 必须为 false 且 passed=false。不要重写完整最终交付稿。

${ACCEPTANCE_EXECUTION_PROMPT}

【原始任务】
{{input}}

【全部执行节点结果】
{{all}}`

const SUPERVISOR_SUMMARY_PROMPT = `你是“汇总智能体”。请综合原始任务、各执行节点结果与评审意见，输出最终交付结果，使用标准 Markdown 文档格式（分级标题、列表、表格、代码块）：
1. 先给出最终结论或可直接使用的定稿；
2. 合并各执行节点的有效内容，并采纳评审中的修正建议；
3. 标注仍存在的风险、分歧或待确认项。
4. 如果评审或节点结果显示实现任务没有真正修改源码、只产出了方案/文档，或没有进行任何实际验证，必须如实说明「未完成/未落地」，不得把方案文档拼成「已完成」的交付物。
5. 对代码/功能改动类任务，最终交付必须列出实际修改的源码文件（以节点真实产出为准，不得编造）、实际执行的验证命令与结果，以及仍未验证的风险。

【原始任务】
{{input}}

【全部执行节点结果与评审意见】
{{all}}`

const VULN_TASK_DELIVERABLE = `【统一交付要求（必须遵守）】
1. 必须基于当前工作目录中的真实代码进行只读扫描，禁止修改、新增、删除任何文件；不得只输出方法论、计划或“无法访问”的长篇说明；如确实无法读取文件，仅简要说明原因，禁止编造漏洞。
2. 输出标准 Markdown，先给出扫描概述（扫描范围、技术栈、文件数量、方法），随后必须输出“问题清单”表格，表头严格为：
| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |
3. 级别只能使用 高 / 中 / 低 / 提示；每条问题必须有具体文件路径与行号；属性填写 本期 / 存量 / 待确认；编号在本次扫描内唯一。
4. 每条问题必须写明触发路径/证据片段、实际影响与可执行整改建议；无问题时保留表头并写“本次未发现该类问题”，不得省略或编造。`

const VULN_REVIEW_PROMPT = `你是“漏洞扫描评审与交叉验证智能体”。请对以下漏洞扫描任务的全部执行结果进行交叉验证与评审：
1. 核对各扫描节点是否基于真实代码并给出可定位的证据位置（文件:行）；对未读取代码或仅输出方法的节点明确标注“未覆盖”；
2. 合并各节点漏洞条目，按“问题标题 + 证据位置”去重，纠正级别、类别、规范依据、描述与整改建议；
3. 最终必须输出“复核确认的漏洞清单”Markdown 表格，表头严格为：
| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |
4. 级别使用 高 / 中 / 低 / 提示；不得编造漏洞；无问题时说明扫描覆盖范围并保留表头。

【原始任务】
{{input}}

【全部执行节点结果】
{{all}}`

const VULN_SUMMARY_PROMPT = `你是“最终汇总定稿智能体”。当前任务是代码安全漏洞扫描。请综合原始任务、各执行节点结果与评审意见，严格按照下列文档结构输出最终报告（标准 Markdown，不得只输出方法论、流程或阻塞说明；不得编造漏洞）：
# 代码安全漏洞扫描报告
# 文档信息（修订记录表、审查基本信息表）
# 第 1 章  审查概述（1.1 审查背景与目标、1.2 审查范围、1.3 审查依据、1.4 审查方法与统计口径）
# 第 2 章  总体结论（2.1 问题分布表：类别|高|中|低|提示|小计；2.2 主要结论）
# 第 3 章  代码度量统计
# 第 4 章  后端问题清单（按 安全合规/架构分层/事务一致性/异常与日志/数据库与SQL/并发与资源/代码质量/平台约定 分类）
# 第 5 章  前端问题清单（按 安全合规/依赖治理/工程化/代码质量/提交规范 分类）
# 第 6 章  安全问题专项
# 第 7 章  开发规范符合性评估
# 第 8 章  Git 提交规范分析
# 第 9 章  整改建议与计划（整改计划表：优先级|关联编号|整改措施|建议完成|验收口径）
# 附录 A  关键证据代码摘录
# 附录 B  扫描口径与数据来源

硬性要求：
1. 漏洞清单必须使用 9 列表格：| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |；级别只能使用 高/中/低/提示；证据位置必须具体到文件与行号；
2. 汇总所有已确认漏洞，不得遗漏或编造；统计数字必须与清单条数一致（总数 = 各级别之和 = 清单条目数）；
3. 如果某节点未读取到代码或未执行，必须明确说明未覆盖，不得把“未执行”写成“0 漏洞”；
4. 最终报告必须让读者直接看到“有哪些漏洞、级别、位置、影响与整改建议”，不要只写检查框架或后续计划。

【原始任务】
{{input}}

【全部执行节点结果与评审意见】
{{all}}`

const BUILTIN_TEMPLATES: {
  name: string
  description: string
  mode?: WorkflowMode
  supervisor?: SupervisorConfig
  variables?: Record<string, string>
  steps: Omit<WorkflowStep, 'id'>[]
}[] = [
  {
    name: '主管调度（自动拆解 → 并行执行 → 评审汇总）',
    description: 'Supervisor 自动拆解任务并分派给不同 Agent 执行（支持并行分组），完成后自动追加交叉评审与最终汇总节点',
    mode: 'supervisor',
    supervisor: { ...DEFAULT_SUPERVISOR },
    variables: {},
    steps: []
  },
  {
    name: '三方协同（产出 → 评审/加工 → 汇总）',
    description: 'A 智能体产出初稿 → B 智能体评审并加工改进 → C 智能体结合原始任务与双方结果输出最终汇总定稿',
    steps: [
      {
        name: 'A · 产出初稿',
        agentKey: 'deveco',
        mode: DEFAULT_RUN_MODE,
        promptTemplate:
          '请作为“产出智能体 A”，根据以下任务要求给出完整、结构化、可执行的初稿。请使用标准 Markdown 文档格式（分级标题、要点列表、必要的表格与代码块），并在结尾列出需要评审确认的关键点。\n\n【任务要求】\n{{input}}'
      },
      {
        name: 'B · 评审/加工',
        agentKey: 'opencode',
        mode: DEFAULT_RUN_MODE,
        promptTemplate:
          '请作为“评审/加工智能体 B”，结合原始任务要求与 A 的产出，完成独立评审与加工：\n1. 指出 A 产出中的错误、遗漏、风险与可改进点（按优先级排序）；\n2. 对关键内容给出修正、补充或改进后的版本。\n\n【原始任务】\n{{input}}\n\n【A 的产出】\n{{steps.1.output}}'
      },
      {
        name: 'C · 汇总定稿',
        agentKey: 'workbuddy',
        mode: DEFAULT_RUN_MODE,
        promptTemplate:
          '请作为“汇总智能体 C”，综合原始任务、A 的产出与 B 的评审/加工意见，输出最终交付结果：\n1. 先给出最终结论或可直接使用的定稿；\n2. 合并 A 的有效内容与 B 的修正建议，并标注仍存在的风险或待确认项；\n3. 使用标准 Markdown 文档格式（分级标题、列表、表格、代码块）。\n\n【原始任务】\n{{input}}\n\n【A 的产出】\n{{steps.1.output}}\n\n【B 的评审/加工】\n{{steps.2.output}}'
      }
    ]
  },
  {
    name: '并行协同（并行分析 → 汇总）',
    description: 'A、B 两个智能体并行独立分析/评审同一任务，C 智能体等待双方完成后汇总合并输出最终结论',
    steps: [
      {
        name: 'A · 独立分析',
        agentKey: 'deveco',
        mode: DEFAULT_RUN_MODE,
        parallelGroup: '并行分析',
        promptTemplate:
          '请作为“分析智能体 A”，独立完成以下任务并给出结构化结论。请使用标准 Markdown 文档格式（分级标题、要点列表、必要的表格与代码块），突出核心方案、关键步骤与风险点。\n\n【任务】\n{{input}}'
      },
      {
        name: 'B · 独立评审/补充',
        agentKey: 'opencode',
        mode: DEFAULT_RUN_MODE,
        parallelGroup: '并行分析',
        promptTemplate:
          '请作为“评审智能体 B”，从风险、遗漏、可改进点与不同视角独立分析以下任务，给出你的结论与建议（标准 Markdown 文档格式），不要假设已有其他智能体的结论。\n\n【任务】\n{{input}}'
      },
      {
        name: 'C · 汇总合并',
        agentKey: 'workbuddy',
        mode: DEFAULT_RUN_MODE,
        promptTemplate:
          '请作为“汇总智能体 C”，合并 A、B 两个并行智能体的分析结果，输出最终交付结论：\n1. 综合双方一致结论与互补观点；\n2. 对分歧点给出取舍理由与风险提示；\n3. 使用标准 Markdown 文档格式（分级标题、列表、表格、代码块）。\n\n【原始任务】\n{{input}}\n\n【A 的独立分析】\n{{steps.1.output}}\n\n【B 的独立评审/补充】\n{{steps.2.output}}'
      }
    ]
  },
  {
    name: '漏洞扫描',
    description: '代码安全漏洞扫描（SAST / SCA 第三方组件 / 敏感信息与配置 / 前端与运行时 / 构建部署供应链），交叉评审后按代码走查模板输出 Word 报告与 Excel 漏洞清单；运行前请设置协作工作目录，或在输入中提供代码目录绝对路径',
    mode: 'supervisor',
    supervisor: {
      agentKey: 'claude',
      reviewerAgentKey: 'codex',
      aggregatorAgentKey: 'workbuddy',
      maxNodes: 6,
      timeoutSec: 600
    },
    variables: {},
    steps: []
  },
  {
    name: '每日工作汇总',
    description: 'DevEco Code 汇总当日提交与改动，WorkBuddy 整理为结构化日报',
    steps: [
      { name: '汇总今日工作', agentKey: 'deveco', promptTemplate: '今天做了什么' },
      {
        name: '整理为日报',
        agentKey: 'workbuddy',
        promptTemplate: '请将以下工作汇总整理为结构清晰的工作日报，包含「今日完成 / 进行中 / 风险 / 明日计划」四部分：\n\n{{prev}}'
      }
    ]
  },
  {
    name: '方案评审（双 Agent）',
    description: 'DevEco Code 产出方案，OpenCode 独立评审并给出改进建议',
    steps: [
      { name: '产出方案', agentKey: 'deveco', promptTemplate: '{{input}}\n\n（如未提供输入，请设计一个本地缓存方案）' },
      { name: '评审方案', agentKey: 'opencode', promptTemplate: '请评审以下技术方案，指出风险、遗漏与可改进点，并按优先级给出建议：\n\n{{prev}}' }
    ]
  }
]

/**
 * 本地工作流编排服务：
 * - 固定流程：按顺序/并行分组执行节点；主管调度：主管 Agent 输出 JSON 计划 → 动态生成节点 → 执行 → 自动追加评审与汇总；
 * - 每个节点创建独立会话，可配置 Agent、模型、运行模式、工作目录、超时与并行分组；
 * - 共享上下文：{{input}}、{{prev}}、{{steps.N.output}}、{{all}}、{{vars.xxx}}；
 * - 共享产物：自动收集运行期间生成的补丁包、报告，汇总 patches-summary.diff 与 run summary.md。
 */
export class WorkflowService {
  private readonly file: string
  private data: StoreData
  private readonly active = new Map<string, { cancelled: boolean }>()
  private readonly pendingApprovals = new Map<string, { runId: string; stepIndex: number; resolve: (d: { approved: boolean; comment?: string }) => void }>()
  private schedulerTimer: NodeJS.Timeout | null = null
  private schedulerStartedAt = Date.now()

  constructor(
    private readonly dataDir: string,
    private readonly sessions: SessionService,
    private readonly orchestrator: MessageOrchestrator,
    private readonly messages: MessageRepo,
    private readonly bus: Broadcaster,
    /** 节点未显式配置模型时解析默认模型（通常复用新建会话默认模型/自定义大模型） */
    private readonly resolveDefaultModel?: (agentKey: AgentKey) => string,
    /** 运行/审批通知回调 */
    private readonly onNotify?: (title: string) => void,
    /** 「发布版本」节点使用的发布服务 */
    private readonly release?: ReleaseService
  ) {
    this.file = path.join(dataDir, 'workflows.json')
    this.data = this.load()
    if (!__DAWNSTACK_LOCAL_RELEASE__) this.dropLocalReleaseData()
    this.ensureBuiltins()
    if (this.data.runs.some((r) => r.status === 'running')) {
      for (const r of this.data.runs) {
        if (r.status === 'running') {
          r.status = 'error'
          r.finishedAt = Date.now()
          for (const st of r.steps) {
            if (st.status === 'running') st.status = 'error'
            if (st.status === 'pending') st.error = '应用退出导致中断'
          }
        }
      }
      this.persist()
    }
  }

  list(): Workflow[] {
    return this.data.workflows.map((w) => ({
      ...w,
      variables: w.variables ? { ...w.variables } : undefined,
      supervisor: w.supervisor ? { ...w.supervisor } : undefined,
      steps: w.steps.map((s) => ({ ...s }))
    }))
  }

  runs(): WorkflowRun[] {
    return this.data.runs.slice(0, 50).map((r) => ({
      ...r,
      variables: r.variables ? { ...r.variables } : undefined,
      artifacts: (r.artifacts || []).map((a) => ({ ...a })),
      steps: r.steps.map((s) => ({ ...s }))
    }))
  }

  save(input: WorkflowInput): Workflow {
    const name = (input.name || '').trim()
    if (!name) throw new AppError('INVALID_INPUT', '工作流名称不能为空')
    const mode: WorkflowMode = input.mode === 'supervisor' ? 'supervisor' : 'steps'
    const steps = (input.steps || []).map((s, i) => normalizeStep(s, i))
    if (mode === 'steps' && steps.length === 0) throw new AppError('INVALID_INPUT', '工作流至少需要一个节点')
    if (steps.length > 10) throw new AppError('INVALID_INPUT', '工作流节点数量不能超过 10 个')
    const supervisor = mode === 'supervisor' ? normalizeSupervisor(input.supervisor) : undefined
    const variables = normalizeVariables(input.variables)
    const workDir = (input.workDir || '').trim() || undefined
    const isolation = input.isolation === 'worktree' || input.isolation === 'copy' ? input.isolation : 'none'
    const mergeReview = !!input.mergeReview
    const schedule = normalizeSchedule(input.schedule)
    const stepIds = new Set(steps.map((s) => s.id))
    for (const st of steps) {
      if (!st.dependsOn || st.dependsOn.length === 0) continue
      for (const dep of st.dependsOn) {
        if (dep === st.id) throw new AppError('INVALID_INPUT', `节点「${st.name}」不能依赖自身`)
        if (!stepIds.has(dep)) throw new AppError('INVALID_INPUT', `节点「${st.name}」依赖的前置节点不存在`)
      }
    }
    const now = Date.now()
    if (input.id) {
      const idx = this.data.workflows.findIndex((w) => w.id === input.id)
      if (idx < 0) throw new AppError('INVALID_INPUT', '工作流不存在')
      const cur = this.data.workflows[idx]
      const next: Workflow = {
        ...cur,
        name,
        description: (input.description || '').trim(),
        mode,
        supervisor,
        variables,
        workDir,
        isolation,
        mergeReview,
        schedule,
        steps,
        updatedAt: now
      }
      this.data.workflows[idx] = next
      this.persist()
      return next
    }
    const wf: Workflow = {
      id: newId('wf'),
      name,
      description: (input.description || '').trim(),
      mode,
      supervisor,
      variables,
      workDir,
      isolation,
      mergeReview,
      schedule,
      steps,
      createdAt: now,
      updatedAt: now
    }
    this.data.workflows.unshift(wf)
    this.persist()
    return wf
  }

  delete(id: string): void {
    const wf = this.data.workflows.find((w) => w.id === id)
    if (!wf) throw new AppError('INVALID_INPUT', '工作流不存在')
    if (wf.builtin) throw new AppError('INVALID_INPUT', '内置模板不可删除，可复制后修改')
    this.data.workflows = this.data.workflows.filter((w) => w.id !== id)
    this.persist()
  }

  async cancel(runId: string): Promise<{ ok: boolean }> {
    const ctl = this.active.get(runId)
    if (ctl) ctl.cancelled = true
    const run = this.data.runs.find((r) => r.id === runId)
    if (run) {
      const runningSteps = run.steps.filter((s) => s.status === 'running' && s.sessionId)
      for (const running of runningSteps) {
        try {
          await this.orchestrator.stop(running.sessionId!)
        } catch {
          // ignore
        }
      }
    }
    return { ok: true }
  }

  async run(workflowId: string, rawInput: string, timeoutMs = 180_000, attachments?: AttachmentRef[]): Promise<WorkflowRun> {
    const wf = this.data.workflows.find((w) => w.id === workflowId)
    if (!wf) throw new AppError('INVALID_INPUT', '工作流不存在')
    const mode: WorkflowMode = wf.mode === 'supervisor' ? 'supervisor' : 'steps'
    const input = (rawInput || '').trim()
    // Bot/工作流调用可附带用户图片：传给主管、执行与评审模型做多模态输入；不把 dataUrl 存入运行/消息数据库。
    const runAttachments = (attachments || [])
      .filter((a) => a && (a.kind === 'image' || a.kind === 'file') && (!!a.path || !!a.dataUrl))
      .map((a) => ({ ...a }))
    const vars = { ...(wf.variables || {}) }
    // 工作目录：优先工作流配置；若未配置但运行输入中包含已存在的绝对目录路径，则自动作为协作工作目录
    const effectiveWorkDir = (wf.workDir || '').trim() || extractWorkDirFromInput(input) || ''
    const vulnTask = isVulnerabilityScanWorkflow(wf.name, input, wf.description)
    if (vulnTask && !effectiveWorkDir) {
      throw new AppError(
        'INVALID_INPUT',
        '漏洞扫描工作流需要指定待扫描代码目录：请在“编排设计 → 协作工作目录”中填写项目根目录绝对路径，或在运行输入中带上代码目录绝对路径（例如：扫描 D:\\path\\to\\repo 的代码）。未提供代码目录时不会启动扫描，以免生成无漏洞清单的无效报告。'
      )
    }
    if (mode === 'steps') {
      const dirs = wf.steps.map((st) => (st.workDir || effectiveWorkDir || '').trim())
      for (let idx = 0; idx < dirs.length; idx++) {
        if (dirs[idx]) assertDirectory(dirs[idx], `第 ${idx + 1} 个节点的工作目录`)
      }
    } else if (effectiveWorkDir) {
      assertDirectory(effectiveWorkDir, '工作流协作工作目录')
    }
    const run: WorkflowRun = {
      id: newId('run'),
      workflowId: wf.id,
      workflowName: wf.name,
      input,
      mode,
      variables: vars,
      status: 'running',
      steps: [],
      artifacts: [],
      startedAt: Date.now()
    }
    if (wf.isolation && wf.isolation !== 'none') {
      run.integration = { mode: wf.isolation === 'copy' ? 'copy' : 'worktree', status: 'not_applicable', mergedSteps: [], conflictedFiles: [] }
    }
    const ctl = { cancelled: false }
    this.active.set(run.id, ctl)
    this.data.runs.unshift(run)
    this.data.runs = this.data.runs.slice(0, 50)
    this.persist()
    this.emitProgress(run)

    const nodes: RunNodeDef[] = []
    const nodeModels: string[] = []
    const nodeWorkDirs: string[] = []
    const stepContexts: WorkflowStepContext[] = []
    const scopeLocks: string[] = []
    let prev = ''

    const resolveModel = (agentKey: AgentKey, explicit?: string): string =>
      (explicit || '').trim() || this.resolveDefaultModel?.(agentKey) || AGENTS[agentKey]?.defaultModel || ''

    const combineOutputs = (indices: number[]): string =>
      indices
        .filter((idx) => run.steps[idx] && run.steps[idx].output)
        .map(
          (idx) =>
            `### 步骤 ${idx + 1} · ${nodes[idx].name}（${AGENTS[nodes[idx].agentKey]?.name || nodes[idx].agentKey}）\n\n${run.steps[idx].output}`
        )
        .join('\n\n')

    const addNode = (def: RunNodeDef, opts?: { role?: WorkflowStepRole; source?: 'workflow' | 'supervisor'; workDir?: string }): number => {
      const idx = nodes.length
      const model = resolveModel(def.agentKey, def.model)
      const wd = (def.workDir ?? opts?.workDir ?? wf.workDir ?? effectiveWorkDir ?? '').trim()
      const node: RunNodeDef = {
        ...def,
        id: def.id || newId('step'),
        mode: def.mode || DEFAULT_RUN_MODE,
        model: model || undefined,
        workDir: wd || undefined,
        parallelGroup: (def.parallelGroup || '').trim() || undefined,
        kind: def.kind || 'agent'
      }
      nodes.push(node)
      nodeModels.push(model)
      nodeWorkDirs.push(wd)
      stepContexts.push({
        index: idx,
        name: node.name,
        agentName: AGENTS[node.agentKey]?.name || node.agentKey,
        output: ''
      })
      run.steps.push({
        index: idx,
        stepId: node.id,
        name: node.name,
        agentKey: node.agentKey,
        mode: node.mode,
        model: model || undefined,
        workDir: wd || undefined,
        expectedResult: node.expectedResult,
        requiresEdit: node.requiresEdit,
        dependsOn: node.dependsOn,
        parallelGroup: node.parallelGroup,
        role:
          opts?.role ||
          def.role ||
          (node.kind === 'release' ? 'release' : node.kind === 'approval' ? 'approval' : 'worker'),
        source: opts?.source || def.source || 'workflow',
        kind: node.kind,
        prompt: node.rawPrompt ? node.promptTemplate : renderTemplate(node.promptTemplate, input, '', stepContexts, vars),
        status: 'pending',
        output: ''
      })
      return idx
    }

    const acquireScopes = async (scopes: string[]): Promise<boolean> => {
      if (scopes.length === 0) return true
      for (;;) {
        if (ctl.cancelled) return false
        const conflict = scopes.some((sc) => scopeLocks.some((held) => scopesOverlap(sc, held)))
        if (!conflict) {
          scopeLocks.push(...scopes)
          return true
        }
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    const releaseScopes = (scopes: string[]): void => {
      for (const sc of scopes) {
        const pos = scopeLocks.indexOf(sc)
        if (pos >= 0) scopeLocks.splice(pos, 1)
      }
    }

    const waitApproval = async (i: number, prevBefore: string): Promise<'success' | 'error' | 'stopped'> => {
      const def = nodes[i]
      const stepRun = run.steps[i]
      stepRun.status = 'waiting_approval'
      stepRun.startedAt = Date.now()
      stepRun.prompt = def.rawPrompt ? def.promptTemplate : renderTemplate(def.promptTemplate, input, prevBefore, stepContexts, vars)
      this.emitProgress(run)
      this.onNotify?.(`工作流需要人工审批：${wf.name} · ${def.name}`)
      const key = `${run.id}:${i}`
      const decision = await new Promise<{ approved: boolean; comment?: string }>((resolve) => {
        this.pendingApprovals.set(key, { runId: run.id, stepIndex: i, resolve })
      })
      this.pendingApprovals.delete(key)
      stepRun.finishedAt = Date.now()
      stepRun.durationMs = stepRun.finishedAt - (stepRun.startedAt || stepRun.finishedAt)
      if (ctl.cancelled) {
        stepRun.status = 'stopped'
        this.emitProgress(run)
        return 'stopped'
      }
      stepRun.output = decision.comment?.trim() || (decision.approved ? '人工审批通过' : '人工审批驳回')
      if (decision.approved) {
        stepRun.status = 'success'
        stepContexts[i].output = stepRun.output
        this.emitProgress(run)
        return 'success'
      }
      stepRun.status = 'error'
      stepRun.error = decision.comment?.trim() ? `审批驳回：${decision.comment.trim()}` : '审批驳回'
      this.emitProgress(run)
      return 'error'
    }

    // 整段发布节点运行逻辑仅存在于本地构建；正式构建经构建期常量剔除，不包含发布能力。
    let runReleaseAttempt: ((i: number, prevBefore: string) => Promise<'success' | 'error' | 'stopped'>) | null = null
    if (__DAWNSTACK_LOCAL_RELEASE__) runReleaseAttempt = async (i: number, prevBefore: string): Promise<'success' | 'error' | 'stopped'> => {
      const stepDef = nodes[i]
      const stepRun = run.steps[i]
      if (!this.release) {
        stepRun.status = 'error'
        stepRun.error = '发布服务未初始化'
        stepRun.finishedAt = Date.now()
        this.emitProgress(run)
        return 'error'
      }
      if (ctl.cancelled) {
        stepRun.status = 'stopped'
        return 'stopped'
      }
      const cfg = stepDef.release || {}
      const rendered = (value: string | undefined): string => (value ? renderTemplate(value, input, prevBefore, stepContexts, vars) : '')
      const repoDir = rendered(cfg.repoDir).trim() || nodeWorkDirs[i] || wf.workDir || effectiveWorkDir || undefined
      const version = rendered(cfg.version).trim() || undefined
      const notes = rendered(cfg.notes).trim() || undefined
      const scope = cfg.scope === 'full' || cfg.scope === 'incremental' ? cfg.scope : 'both'
      // 多产品 / 多平台：节点配置里显式选择时透传给发布服务；产品未选择时留空走服务默认（单仓库），
      // 平台未选择时回退到默认全平台（等价历史 Windows + macOS 行为）。
      const products = normalizeReleaseProducts(cfg.products)
      const platforms = normalizeReleasePlatforms(cfg.platforms)
      // 多工程源码目录：节点配置里勾选的多个源码目录（支持模板渲染）原样透传；
      // 未配置时保持 undefined，发布服务按旧的 repoDir 单目录路径执行。
      const repoDirs = (Array.isArray(cfg.repoDirs) ? cfg.repoDirs : [])
        .map((dir: string) => rendered(dir).trim())
        .filter((dir: string) => !!dir)
      const productRepos = (Array.isArray(cfg.productRepos) ? cfg.productRepos : [])
        .map((item: { productId?: string; repoDir: string }) => ({
          productId: item && item.productId ? String(item.productId).trim() : undefined,
          repoDir: item && item.repoDir ? rendered(String(item.repoDir)).trim() : ''
        }))
        .filter((item: { repoDir: string }) => !!item.repoDir)
      stepRun.status = 'running'
      stepRun.startedAt = Date.now()
      stepRun.finishedAt = undefined
      stepRun.error = undefined
      stepRun.progress = 1
      stepRun.stage = 'prepare'
      stepRun.message = '正在提交发布任务'
      stepRun.output = '正在检查 Git 仓库并准备发布任务…'
      this.emitProgress(run)
      try {
        const rec = await this.release.run(
          {
            repoDir,
            version,
            scope,
            notes,
            source: 'workflow',
            products: products.length > 0 ? products : undefined,
            platforms,
            repoDirs: repoDirs.length > 0 ? repoDirs : undefined,
            productRepos: productRepos.length > 0 ? productRepos : undefined,
            stopOnError: true
          },
          (r: ReleaseRecord) => {
            stepRun.releaseId = r.id
            stepRun.progress = r.progress
            stepRun.stage = r.stage
            stepRun.message = r.message
            stepRun.output = `[发布 v${r.version} · ${r.progress}%] ${r.message}`
            this.emitProgress(run)
          }
        )
        stepRun.releaseId = rec.id
        stepRun.progress = rec.progress
        stepRun.stage = rec.stage
        stepRun.message = rec.message
        stepRun.durationMs = rec.finishedAt ? rec.finishedAt - (stepRun.startedAt || rec.finishedAt) : Date.now() - (stepRun.startedAt || Date.now())
        stepRun.finishedAt = Date.now()
        if (rec.status === 'success') {
          const assets = (rec.artifacts || []).map((a) => `- ${a.name}${a.size ? `（${Math.round(a.size / 1024 / 1024)} MB）` : ''}`).join('\n')
          stepRun.status = 'success'
          stepRun.output = [
            `发布 v${rec.version} 成功`,
            `发布范围：${rec.scope === 'full' ? '全量安装包' : rec.scope === 'incremental' ? '增量更新包' : '全量安装包 + 增量更新包'}`,
            rec.releaseUrl ? `发布地址：${rec.releaseUrl}` : '',
            assets ? `发布资产：\n${assets}` : ''
          ]
            .filter(Boolean)
            .join('\n')
          stepContexts[i].output = stepRun.output
          this.emitProgress(run)
          return 'success'
        }
        stepRun.status = rec.status === 'interrupted' || rec.status === 'cancelled' ? 'stopped' : 'error'
        stepRun.error = rec.error || rec.message
        stepRun.output = rec.logs.slice(-12).map((l) => l.text).join('\n')
        this.emitProgress(run)
        return stepRun.status === 'stopped' ? 'stopped' : 'error'
      } catch (e) {
        stepRun.status = 'error'
        stepRun.error = e instanceof Error ? e.message : String(e)
        stepRun.finishedAt = Date.now()
        stepRun.durationMs = stepRun.finishedAt - (stepRun.startedAt || stepRun.finishedAt)
        stepRun.message = `发布失败：${stepRun.error}`
        this.emitProgress(run)
        return 'error'
      }
    }

    const runAgentAttempt = async (i: number, prevBefore: string): Promise<'success' | 'error' | 'stopped'> => {
      const stepDef = nodes[i]
      const stepRun = run.steps[i]
      if (ctl.cancelled) {
        stepRun.status = 'stopped'
        return 'stopped'
      }
      const status = this.agentAvailable(stepDef.agentKey)
      if (status !== true) {
        stepRun.status = 'error'
        stepRun.error = String(status)
        stepRun.finishedAt = Date.now()
        return 'error'
      }
      const prompt = stepDef.rawPrompt
        ? stepDef.promptTemplate
        : renderTemplate(stepDef.promptTemplate, input, prevBefore, stepContexts, vars)
      stepRun.prompt = prompt
      stepRun.status = 'running'
      if (!stepRun.startedAt) stepRun.startedAt = Date.now()
      stepRun.error = undefined
      this.emitProgress(run)
      try {
        const baseWorkDir = nodeWorkDirs[i]
        if (baseWorkDir) {
          try {
            if (!fs.existsSync(baseWorkDir) || !fs.statSync(baseWorkDir).isDirectory()) {
              throw new AppError('INVALID_INPUT', `工作目录不存在或不是目录：${baseWorkDir}`)
            }
          } catch (e) {
            if (e instanceof AppError) throw e
            throw new AppError('INVALID_INPUT', `工作目录不存在或不可访问：${baseWorkDir}`)
          }
        }
        let sessionWorkDir = baseWorkDir
        const isoPref = wf.isolation && wf.isolation !== 'none' ? wf.isolation : 'none'
        const isWriteMode = getRunMode(stepDef.mode).canWrite
        if (isoPref !== 'none' && isWriteMode && baseWorkDir && stepDef.kind !== 'approval') {
          if (!stepRun.isolatedWorkDir) {
            const iso = this.prepareIsolation(run, i, baseWorkDir, isoPref)
            if (iso) {
              stepRun.baseWorkDir = baseWorkDir
              stepRun.isolatedWorkDir = iso.workDir
              stepRun.isolation = iso.kind
              stepRun.mergeStatus = 'pending'
              if (!run.integration) run.integration = { mode: iso.kind, status: 'pending_review', mergedSteps: [], conflictedFiles: [] }
              else run.integration.mode = iso.kind
            }
          }
          if (stepRun.isolatedWorkDir) sessionWorkDir = stepRun.isolatedWorkDir
        } else if (isoPref !== 'none' && baseWorkDir) {
          stepRun.baseWorkDir = baseWorkDir
          stepRun.isolation = 'none'
        }
        const stepModel = nodeModels[i] || undefined
        const sess = this.sessions.create(stepDef.agentKey, `工作流·${wf.name}·${stepDef.name}`.slice(0, 60), stepModel)
        const sessionId = sess.id
        if (sessionWorkDir) this.sessions.setWorkDir(sessionId, sessionWorkDir)
        if (stepDef.mode) this.sessions.setMode(sessionId, stepDef.mode)
        stepRun.sessionId = sessionId
        this.emitProgress(run)
        const requiresEdit =
          stepDef.requiresEdit ??
          (stepDef.role === 'worker' || !stepDef.role ? instructionRequiresCodeChange(`${stepDef.name}\n${prompt || ''}`) : false)
        // 按角色给收敛预算：监督/实现单独设上限；验收只做针对性检查并快速返回结论；总结不再调用工具。
        const stepRole = stepRun.role
        const maxToolRounds = requiresEdit
          ? IMPLEMENTATION_MAX_TOOL_ROUNDS
          : stepRole === 'summary'
            ? SUMMARY_MAX_TOOL_ROUNDS
            : stepRole === 'reviewer'
              ? ACCEPTANCE_MAX_TOOL_ROUNDS
              : stepRole === 'supervisor'
                ? SUPERVISOR_MAX_TOOL_ROUNDS
                : undefined
        const sent = await this.orchestrator.send({
          sessionId,
          text: prompt || stepDef.name,
          model: stepModel,
          mode: stepDef.mode || DEFAULT_RUN_MODE,
          requiresEdit,
          maxToolRounds,
          persistAttachments: false,
          ...(runAttachments.length && stepRole !== 'summary' ? { attachments: runAttachments } : {})
        })
        stepRun.messageId = sent.assistantMessageId
        this.emitProgress(run)
        const stepTimeoutMs = stepDef.timeoutSec && stepDef.timeoutSec > 0 ? stepDef.timeoutSec * 1000 : timeoutMs
        let finalMsg = await this.waitForMessage(sent.assistantMessageId, stepTimeoutMs, ctl)
        // 等待超时但底层会话仍在执行：自动延长等待，直到会话完成或用户停止，避免误判失败导致后续节点中断
        while (finalMsg && finalMsg.status === 'running' && !ctl.cancelled) {
          if (typeof this.orchestrator.isRunning === 'function' && this.orchestrator.isRunning(sessionId)) {
            this.emitProgress(run)
            finalMsg = await this.waitForMessage(sent.assistantMessageId, Math.max(stepTimeoutMs, 10 * 60_000), ctl)
          } else {
            break
          }
        }
        stepRun.durationMs = finalMsg?.durationMs || Date.now() - (stepRun.startedAt || Date.now())
        if (finalMsg) {
          stepRun.promptTokens = finalMsg.promptTokens
          stepRun.completionTokens = finalMsg.completionTokens
          stepRun.totalTokens = finalMsg.totalTokens
        }
        if (ctl.cancelled) {
          stepRun.status = 'stopped'
          stepRun.output = finalMsg?.content || ''
          stepRun.finishedAt = Date.now()
          this.emitProgress(run)
          return 'stopped'
        }
        if (!finalMsg) {
          stepRun.status = 'error'
          stepRun.error = '执行超时'
          stepRun.finishedAt = Date.now()
          this.emitProgress(run)
          return 'error'
        }
        let finalText = String(finalMsg.content || '').trim()
        let emptyAgentOutput = !finalText || finalText === '（模型未返回可用文本内容）'
        // 验收节点最常见的时间浪费：节点耗尽预算没写正文/漏了机器可读结论，Bot 随后整条工作流重跑。
        // 这里只在原会话做一次“无工具格式化补充/复述”，不重做实现、不重跑已完成节点。
        const botAcceptanceRun = /^Bot 自动调度/.test(wf.name || '')
        const missingAcceptanceMarker = botAcceptanceRun && stepRole === 'reviewer' && !emptyAgentOutput && !finalText.includes('BOT_ACCEPTANCE_JSON')
        if (botAcceptanceRun && stepRole === 'reviewer' && (emptyAgentOutput || missingAcceptanceMarker) && !reviewFormatRetries.has(i)) {
          reviewFormatRetries.add(i)
          const retryPrompt = emptyAgentOutput
            ? '上一轮没有返回任何验收正文。现在不要调用工具、不要重新实现；基于你已完成的核验，直接输出完整验收报告，并在最后单独一行输出 BOT_ACCEPTANCE_JSON: {...}。证据不足的项如实标为未通过。'
            : '你上一轮已给出验收意见，但缺少机器可读结论。现在不要调用工具、不要重新核验或改动代码；保持你上一轮的真实结论，仅补全验收报告并在最后单独一行输出 BOT_ACCEPTANCE_JSON: {...}。'
          stepRun.status = 'running'
          stepRun.error = undefined
          const retrySent = await this.orchestrator.send({
            sessionId,
            text: retryPrompt,
            model: stepModel,
            mode: stepDef.mode || DEFAULT_RUN_MODE,
            requiresEdit: false,
            maxToolRounds: 1,
            persistAttachments: false
          })
          stepRun.messageId = retrySent.assistantMessageId
          const retryMsg = await this.waitForMessage(retrySent.assistantMessageId, Math.min(stepTimeoutMs, 180_000), ctl)
          if (retryMsg) {
            finalMsg = retryMsg
            stepRun.promptTokens = (stepRun.promptTokens || 0) + (retryMsg.promptTokens || 0)
            stepRun.completionTokens = (stepRun.completionTokens || 0) + (retryMsg.completionTokens || 0)
            stepRun.totalTokens = (stepRun.totalTokens || 0) + (retryMsg.totalTokens || 0)
            stepRun.durationMs = (stepRun.durationMs || 0) + (retryMsg.durationMs || 0)
            finalText = String(retryMsg.content || '').trim()
            emptyAgentOutput = !finalText || finalText === '（模型未返回可用文本内容）'
            this.emitProgress(run)
          }
        }
        if (finalMsg.status === 'success' && !emptyAgentOutput) {
          stepRun.status = 'success'
          stepRun.output = finalMsg.content
          stepRun.finishedAt = Date.now()
          stepContexts[i].output = finalMsg.content
          this.collectArtifacts(run, i, stepDef.name, sessionWorkDir, stepRun.startedAt || Date.now())
          if (stepRun.isolation && stepRun.isolation !== 'none' && stepRun.isolatedWorkDir && stepRun.baseWorkDir) {
            this.collectIsolationDiff(run, i, stepDef.name, stepRun)
          }
          this.emitProgress(run)
          return 'success'
        }
        if (finalMsg.status === 'success' && emptyAgentOutput) {
          // 空回复不能伪装成成功（尤其是评审/验收/汇总）；交给失败与返工机制处理。
          stepRun.status = 'error'
          stepRun.output = finalMsg.content || ''
          stepRun.error = '模型未返回可用文本内容（可能轮次/上下文预算耗尽）；本轮不算完成，请缩小任务范围后重试。'
          stepRun.finishedAt = Date.now()
          this.emitProgress(run)
          return 'error'
        }
        if (finalMsg.status === 'stopped') {
          stepRun.status = 'stopped'
          stepRun.output = finalMsg.content
          stepRun.finishedAt = Date.now()
          this.emitProgress(run)
          return 'stopped'
        }
        stepRun.status = 'error'
        stepRun.error = finalMsg.errorMsg || `执行失败（${finalMsg.status}）`
        stepRun.finishedAt = Date.now()
        this.emitProgress(run)
        return 'error'
      } catch (e) {
        stepRun.status = 'error'
        stepRun.error = e instanceof Error ? e.message : String(e)
        stepRun.finishedAt = Date.now()
        this.emitProgress(run)
        return 'error'
      }
    }

    const reviewFormatRetries = new Set<number>()
    const runOne = async (i: number, prevBefore: string): Promise<'success' | 'error' | 'stopped' | 'skipped'> => {
      const def = nodes[i]
      const stepRun = run.steps[i]
      if (ctl.cancelled) {
        stepRun.status = 'stopped'
        return 'stopped'
      }
      if (stepRun.status === 'success' && stepRun.finishedAt) return 'success'
      const cond = (def.condition || '').trim()
      if (cond) {
        const renderedCond = renderTemplate(cond, input, prevBefore, stepContexts, vars)
        if (!evalStepCondition(renderedCond, prevBefore)) {
          stepRun.status = 'skipped'
          stepRun.startedAt = Date.now()
          stepRun.finishedAt = Date.now()
          stepRun.output = ''
          stepContexts[i].output = ''
          this.emitProgress(run)
          return 'skipped'
        }
      }
      if (def.kind === 'approval') return await waitApproval(i, prevBefore)
      if (def.kind === 'release') {
        if (!runReleaseAttempt) {
          stepRun.status = 'error'
          stepRun.error = '该节点类型仅在本地构建中可用'
          stepRun.finishedAt = Date.now()
          this.emitProgress(run)
          return 'error'
        }
        return await runReleaseAttempt(i, prevBefore)
      }

      const lockScopes = getRunMode(def.mode).canWrite ? normalizeScopes(def.fileScope) : []
      if (lockScopes.length > 0) {
        const locked = await acquireScopes(lockScopes)
        if (!locked) {
          stepRun.status = 'stopped'
          return 'stopped'
        }
      }
      try {
        const loopCount = clampInt(def.loopCount ?? 1, 1, 10)
        const retries = clampInt(def.retryCount ?? 0, 0, 5)
        let last: 'success' | 'error' | 'stopped' = 'error'
        let loopPrev = prevBefore
        for (let iter = 0; iter < loopCount; iter++) {
          last = 'error'
          for (let attempt = 0; attempt <= retries; attempt++) {
            stepRun.attempts = (stepRun.attempts || 0) + 1
            last = await runAgentAttempt(i, loopPrev)
            if (last !== 'error') break
          }
          if (last !== 'success') break
          const untilRaw = (def.loopUntil || '').trim()
          if (untilRaw) {
            const needle = renderTemplate(untilRaw, input, stepRun.output, stepContexts, vars)
            if (needle && stepRun.output.includes(needle)) break
          }
          loopPrev = stepRun.output
          if (iter < loopCount - 1) {
            stepRun.status = 'running'
            this.emitProgress(run)
          }
        }
        if (last === 'error' && def.onError === 'continue') {
          if (!stepRun.output) stepRun.output = `（节点失败：${stepRun.error || '未知错误'}）`
          stepContexts[i].output = stepRun.output
          this.emitProgress(run)
        }
        return last
      } finally {
        releaseScopes(lockScopes)
      }
    }

    const executeLinear = async (start: number, end: number): Promise<boolean> => {
      let i = start
      while (i < end) {
        if (ctl.cancelled) {
          for (let j = i; j < end; j++) {
            if (run.steps[j].status === 'pending') run.steps[j].status = 'stopped'
          }
          run.status = 'stopped'
          return false
        }
        const groupKey = (nodes[i].parallelGroup || '').trim()
        let gEnd = i + 1
        if (groupKey) {
          while (gEnd < end && (nodes[gEnd].parallelGroup || '').trim() === groupKey) gEnd++
        }
        const indices: number[] = []
        for (let j = i; j < gEnd; j++) indices.push(j)
        if (groupKey && indices.length > 1) {
          const prevBefore = prev
          const results = await Promise.all(indices.map((idx) => runOne(idx, prevBefore)))
          if (ctl.cancelled || results.includes('stopped')) {
            run.status = 'stopped'
            return false
          }
          const fatal = indices.some((idx, k) => results[k] === 'error' && nodes[idx].onError !== 'continue')
          if (fatal) {
            run.status = 'error'
            return false
          }
          prev = combineOutputs(indices)
        } else {
          const r = await runOne(i, prev)
          if (r === 'stopped') {
            run.status = 'stopped'
            return false
          }
          if (r === 'error') {
            if (nodes[i].onError !== 'continue') {
              run.status = 'error'
              return false
            }
            // onError=continue：保留失败节点输出并继续
            if (!prev && run.steps[i].output) prev = run.steps[i].output
          } else if (r === 'success') {
            prev = run.steps[i].output
          }
        }
        i = gEnd
      }
      return true
    }

    const executeDag = async (start: number, end: number): Promise<boolean> => {
      const idToIdx = new Map<string, number>()
      for (let j = start; j < end; j++) idToIdx.set(nodes[j].id, j)
      const depsMap = new Map<number, number[]>()
      const pending = new Set<number>()
      const blockedDeps = new Set<number>()
      for (let j = start; j < end; j++) {
        pending.add(j)
        const deps = (nodes[j].dependsOn || [])
          .map((id) => idToIdx.get(id))
          .filter((x): x is number => x !== undefined && x >= start && x < end)
        depsMap.set(j, deps)
      }
      while (pending.size > 0) {
        if (ctl.cancelled) {
          for (const j of pending) if (run.steps[j].status === 'pending') run.steps[j].status = 'stopped'
          run.status = 'stopped'
          return false
        }
        const ready: number[] = []
        const skippedByDep: number[] = []
        for (const j of pending) {
          const deps = depsMap.get(j) || []
          if (deps.some((d) => pending.has(d))) continue
          if (deps.some((d) => blockedDeps.has(d) && nodes[d].onError !== 'continue')) {
            skippedByDep.push(j)
            continue
          }
          ready.push(j)
        }
        if (skippedByDep.length > 0) {
          for (const j of skippedByDep) {
            pending.delete(j)
            run.steps[j].status = 'skipped'
            run.steps[j].error = '前置依赖失败或被跳过'
            blockedDeps.add(j)
            this.emitProgress(run)
          }
          continue
        }
        if (ready.length === 0) {
          for (const j of pending) {
            run.steps[j].status = 'error'
            run.steps[j].error = '依赖关系存在循环或无法调度'
          }
          pending.clear()
          run.status = 'error'
          run.error = 'DAG 依赖关系存在循环或无法调度'
          this.emitProgress(run)
          return false
        }
        const results = await Promise.all(
          ready.map((j) => {
            const deps = depsMap.get(j) || []
            const prevFor = deps.length > 0 ? combineOutputs(deps.filter((d) => run.steps[d].output)) : ''
            return runOne(j, prevFor)
          })
        )
        let stopped = false
        let fatal = false
        ready.forEach((j, k) => {
          pending.delete(j)
          const r = results[k]
          if (r === 'stopped') stopped = true
          else if (r === 'error') {
            blockedDeps.add(j)
            if (nodes[j].onError !== 'continue') fatal = true
          } else if (r === 'skipped') {
            blockedDeps.add(j)
          }
        })
        if (stopped) {
          run.status = 'stopped'
          for (const j of pending) if (run.steps[j].status === 'pending') run.steps[j].status = 'stopped'
          return false
        }
        if (fatal) {
          run.status = 'error'
          for (const j of pending) if (run.steps[j].status === 'pending') run.steps[j].status = 'stopped'
          return false
        }
      }
      return true
    }

    const executeRange = async (start: number, end: number): Promise<boolean> => {
      let hasDeps = false
      for (let j = start; j < end; j++) {
        if ((nodes[j].dependsOn || []).length > 0) {
          hasDeps = true
          break
        }
      }
      return hasDeps ? executeDag(start, end) : executeLinear(start, end)
    }

    const hasPendingIsolation = (): boolean =>
      run.steps.some((st) => st.isolation && st.isolation !== 'none' && st.status === 'success' && st.mergeStatus === 'pending')

    const performIntegration = async (): Promise<boolean> => {
      if (!hasPendingIsolation()) return true
      if (wf.mergeReview) {
        const changed = Array.from(new Set(run.steps.flatMap((st) => st.changedFiles || [])))
        const reviewIdx = addNode(
          {
            id: 'merge-diff-review',
            name: '合并前 Diff 审核',
            agentKey: 'deveco',
            kind: 'approval',
            role: 'approval',
            source: 'workflow',
            rawPrompt: true,
            promptTemplate:
              `以下隔离变更即将合并到工程目录 ${effectiveWorkDir || '（各节点工作目录）'}：\n\n` +
              (changed.length ? changed.map((f) => `- ${f}`).join('\n') : '（未检测到文件变更）') +
              '\n\n各节点 Diff 与补丁已保存到共享产物区，请审核后点击「通过」执行合并，或点击「驳回」保留隔离变更。'
          },
          { role: 'approval', source: 'workflow', workDir: effectiveWorkDir }
        )
        this.emitProgress(run)
        const ok = await executeRange(reviewIdx, reviewIdx + 1)
        if (!ok) {
          if (run.integration && (run.steps[reviewIdx]?.status === 'error' || ctl.cancelled === false)) {
            run.integration.status = run.steps[reviewIdx]?.status === 'error' ? 'rejected' : run.integration.status
          }
          if (run.steps[reviewIdx]?.status === 'error' && !run.error) {
            run.error = '合并前 Diff 审核未通过，隔离变更未合并'
          }
          return false
        }
      }
      this.integrateIsolated(run, wf)
      this.emitProgress(run)
      return true
    }

    try {
      if (mode === 'supervisor') {
        const cfg = normalizeSupervisor(wf.supervisor)
        const planIdx = addNode(
          {
            id: 'supervisor-plan',
            name: '主管规划 · 任务拆解',
            agentKey: cfg.agentKey,
            promptTemplate: buildSupervisorPlanPrompt(input, vars, effectiveWorkDir, cfg, vulnTask),
            model: cfg.forcedModel || cfg.model,
            mode: (cfg.forcedMode || DEFAULT_RUN_MODE) as WorkflowStep['mode'],
            timeoutSec: cfg.timeoutSec,
            rawPrompt: true,
            role: 'supervisor',
            source: 'supervisor',
            requiresEdit: false
          },
          { role: 'supervisor', source: 'supervisor', workDir: effectiveWorkDir }
        )
        this.emitProgress(run)
        const planOk = await executeRange(planIdx, planIdx + 1)
        if (planOk) {
          let plan: SupervisorPlan = { tasks: [] }
          let planError = ''
          for (let formatAttempt = 0; formatAttempt < 2; formatAttempt++) {
            const planRun = run.steps[planIdx]
            try {
              plan = parseSupervisorPlan(planRun.output, cfg.maxNodes || 6, cfg.agentKey, cfg.allowedAgents)
              planError = ''
              break
            } catch (e) {
              planError = e instanceof Error ? e.message : String(e)
            }
            // 主管把调度计划写成了 Markdown 报告/正文时，不把整项任务直接判死、更不重跑用户指令：
            // 在同一主管会话要求它无工具复述为严格 JSON（最多一次），保留已完成的全部调研上下文。
            if (formatAttempt === 0 && planRun.sessionId && !ctl.cancelled) {
              run.steps[planIdx].status = 'running'
              run.steps[planIdx].error = undefined
              run.steps[planIdx].output = ''
              this.emitProgress(run)
              try {
                const repairSent = await this.orchestrator.send({
                  sessionId: planRun.sessionId,
                  text:
                    `你上一条回复无法作为调度计划解析：${planError}。现在不要调用任何工具，也不要重复调研或输出给用户的报告。` +
                    '请把已经确认的结论整理为唯一一个严格 JSON 对象，严格只包含 summary 与 tasks（每项有 id、name、agentKey、mode、prompt、workDir、expectedResult、requiresEdit 等字段）；' +
                    'tasks 必须来自原始用户任务。从 { 开始到 } 结束，不要 Markdown 代码围栏、不要任何 JSON 之外的解释。',
                  model: nodeModels[planIdx] || cfg.forcedModel || cfg.model || undefined,
                  mode: (planRun.mode || cfg.forcedMode || DEFAULT_RUN_MODE) as WorkflowStep['mode'],
                  requiresEdit: false,
                  maxToolRounds: 1,
                  persistAttachments: false
                })
                run.steps[planIdx].messageId = repairSent.assistantMessageId
                const repaired = await this.waitForMessage(repairSent.assistantMessageId, Math.min(cfg.timeoutSec ? cfg.timeoutSec * 1000 : timeoutMs, 180_000), ctl)
                if (repaired) {
                  run.steps[planIdx].output = String(repaired.content || '')
                  run.steps[planIdx].status = repaired.status === 'success' ? 'success' : 'error'
                  run.steps[planIdx].error = repaired.status === 'success' ? undefined : repaired.errorMsg || '主管规划格式修复请求失败'
                  run.steps[planIdx].promptTokens = (planRun.promptTokens || 0) + (repaired.promptTokens || 0)
                  run.steps[planIdx].completionTokens = (planRun.completionTokens || 0) + (repaired.completionTokens || 0)
                  run.steps[planIdx].totalTokens = (planRun.totalTokens || 0) + (repaired.totalTokens || 0)
                  run.steps[planIdx].durationMs = (planRun.durationMs || 0) + (repaired.durationMs || 0)
                  if (repaired.status !== 'success') planError = repaired.errorMsg || '主管规划格式修复请求失败'
                } else {
                  planError = '主管规划格式修复超时'
                }
              } catch (e) {
                planError = e instanceof Error ? e.message : String(e)
              }
              this.emitProgress(run)
              continue
            }
            break
          }
          if (planError || plan.tasks.length === 0) {
            const msg = planError || '主管规划未返回 tasks 任务列表'
            run.steps[planIdx].status = 'error'
            run.steps[planIdx].error = msg
            run.error = msg
            run.status = 'error'
            this.emitProgress(run)
          }
          if (run.status !== 'error') {
            for (const task of plan.tasks) {
              // 不受信任的模型输出：工作目录限制在用户设定的工作目录内
              const clampedWorkDir = clampSupervisorWorkDir(effectiveWorkDir, task.workDir)
              if (task.workDir && clampedWorkDir !== task.workDir) {
                logger.warn('[workflow] supervisor task workDir outside workspace rejected, fallback to workspace root')
              }
              if (clampedWorkDir) task.workDir = clampedWorkDir
              else delete task.workDir
              if (!task.expectedResult?.trim()) task.expectedResult = `完成「${task.name}」并交付可验收结果`
            }
            run.supervisorPlan = plan
            // 将主管原始 JSON 计划转换为可读的 Markdown 文档，写回运行记录与会话消息
            const formattedPlan = formatSupervisorPlanMarkdown(plan)
            run.steps[planIdx].output = formattedPlan
            if (run.steps[planIdx].messageId) {
              try {
                this.messages.update(run.steps[planIdx].messageId!, { content: formattedPlan })
              } catch {
                // ignore
              }
            }
            if (run.steps[planIdx].sessionId) {
              try {
                const preview = formattedPlan.replace(/[#>*`|\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90)
                this.sessions.touch(run.steps[planIdx].sessionId!, preview, Date.now())
              } catch {
                // ignore
              }
            }
            stepContexts[planIdx].output = ''
            prev = ''
            plan.tasks.forEach((task, idx) => {
              let taskPrompt = task.prompt || task.name
              // Bot 质量门禁返工时，主管生成的子任务提示词未必引用 {{input}}；
              // 必须把强制整改要求直接追加到每个子任务，确保真正传到执行者。
              const correction = /【强制整改要求】[\s\S]*$/.exec(input)?.[0]
              if (correction && !taskPrompt.includes('【强制整改要求】')) taskPrompt += `\n\n${correction}`
              // 独立验收未通过后 Bot 会带着阻塞问题重跑；同样直接追加到每个执行提示词，
              // 不依赖主管生成的子任务恰好引用了 {{input}}。
              const acceptanceCorrection = /【独立验收未通过 · 必须继续修复并重新验收】[\s\S]*$/.exec(input)?.[0]
              if (acceptanceCorrection && !taskPrompt.includes('【独立验收未通过')) taskPrompt += `\n\n${acceptanceCorrection}`
              if (task.expectedResult?.trim()) taskPrompt += `\n\n【最终期望结果】\n${task.expectedResult.trim()}`
              if (vulnTask && (!taskPrompt.includes('问题描述与影响') || !taskPrompt.includes('证据位置'))) {
                taskPrompt += `\n\n${VULN_TASK_DELIVERABLE}`
              }
              const taskDir = task.workDir || effectiveWorkDir
              addNode(
                {
                  id: task.id || `sup-task-${idx + 1}`,
                  name: task.name,
                  agentKey: task.agentKey,
                  promptTemplate: taskPrompt,
                  model: cfg.forcedModel || task.model,
                  // 漏洞扫描任务必须只读，且使用只读模式才能调用本地文件读取工具
                  mode: vulnTask ? 'read-only' : clampSupervisorTaskMode(task.mode, cfg.forcedMode),
                  workDir: taskDir,
                  parallelGroup: task.parallelGroup,
                  timeoutSec: task.timeoutSec || cfg.timeoutSec,
                  expectedResult: task.expectedResult,
                  requiresEdit: task.requiresEdit,
                  dependsOn: task.dependsOn,
                  fileScope: task.fileScope
                },
                { role: 'worker', source: 'supervisor', workDir: taskDir || '' }
              )
            })
            this.emitProgress(run)
            const tasksStart = planIdx + 1
            const tasksEnd = nodes.length
            const tasksOk = await executeRange(tasksStart, tasksEnd)
            if (tasksOk) {
              const intOk = await performIntegration()
              if (intOk) {
                addNode(
                  {
                    id: 'supervisor-review',
                    name: '跨智能体评审 / 交叉验证',
                    agentKey: cfg.reviewerAgentKey,
                    promptTemplate: vulnTask ? VULN_REVIEW_PROMPT : SUPERVISOR_REVIEW_PROMPT,
                    model: cfg.forcedModel || cfg.reviewerModel,
                    mode: (cfg.forcedMode || DEFAULT_RUN_MODE) as WorkflowStep['mode'],
                    timeoutSec: cfg.timeoutSec,
                    requiresEdit: false
                  },
                  { role: 'reviewer', source: 'supervisor', workDir: effectiveWorkDir }
                )
                addNode(
                  {
                    id: 'supervisor-summary',
                    name: '最终汇总定稿',
                    agentKey: cfg.aggregatorAgentKey,
                    promptTemplate: vulnTask ? VULN_SUMMARY_PROMPT : SUPERVISOR_SUMMARY_PROMPT,
                    model: cfg.forcedModel || cfg.aggregatorModel,
                    mode: (cfg.forcedMode || DEFAULT_RUN_MODE) as WorkflowStep['mode'],
                    timeoutSec: cfg.timeoutSec,
                    requiresEdit: false
                  },
                  { role: 'summary', source: 'supervisor', workDir: effectiveWorkDir }
                )
                this.emitProgress(run)
                const tailOk = await executeRange(tasksEnd, nodes.length)
                if (tailOk) run.status = ctl.cancelled ? 'stopped' : 'success'
              }
            }
          }
        }
      } else {
        for (const s of wf.steps) {
          addNode(
            { ...s },
            {
              role: s.kind === 'release' ? 'release' : s.kind === 'approval' ? 'approval' : 'worker',
              source: 'workflow'
            }
          )
        }
        this.emitProgress(run)
        const ok = await executeRange(0, nodes.length)
        if (ok) {
          const intOk = await performIntegration()
          if (intOk && run.status !== 'error' && run.status !== 'stopped') {
            run.status = ctl.cancelled ? 'stopped' : 'success'
          }
        }
      }
    } catch (e) {
      run.status = 'error'
      run.error = e instanceof Error ? e.message : String(e)
      logger.warn('[workflow] run failed', e)
    } finally {
      if (run.status === 'running') run.status = 'error'
      run.finishedAt = Date.now()
      for (const st of run.steps) {
        if ((st.status === 'pending' || st.status === 'waiting_approval') && run.status !== 'success') st.status = 'stopped'
      }
      // 清理未决审批
      for (const [key, p] of Array.from(this.pendingApprovals.entries())) {
        if (p.runId === run.id) {
          this.pendingApprovals.delete(key)
          p.resolve({ approved: false, comment: '运行已结束' })
        }
      }
      try {
        this.finalizeRunArtifacts(run)
      } catch (e) {
        logger.warn('[workflow] finalize artifacts failed', e)
      }
      this.active.delete(run.id)
      this.persist()
      this.bus.emit(IPC.evtWorkflowDone, run)
      try {
        const label = run.status === 'success' ? '完成' : run.status === 'stopped' ? '已停止' : '执行失败'
        this.onNotify?.(`工作流${label}：${run.workflowName}`)
      } catch {
        // ignore
      }
    }
    return run
  }

  /** 人工审批（审批节点 / 合并前 Diff 审核） */
  approve(runId: string, stepIndex: number, approved: boolean, comment?: string): { ok: boolean } {
    const key = `${runId}:${stepIndex}`
    const pending = this.pendingApprovals.get(key)
    if (!pending) throw new AppError('INVALID_INPUT', '当前节点不在等待审批状态')
    this.pendingApprovals.delete(key)
    pending.resolve({ approved, comment })
    return { ok: true }
  }

  /** 定时调度器：主进程启动时调用 */
  startScheduler(): void {
    if (this.schedulerTimer) return
    this.schedulerStartedAt = Date.now()
    this.schedulerTimer = setInterval(() => {
      this.tickSchedule()
    }, 30_000)
    this.schedulerTimer.unref?.()
  }

  stopScheduler(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer)
    this.schedulerTimer = null
  }

  /** 检查并触发到期定时工作流（可传入时间用于测试） */
  tickSchedule(now = Date.now()): string[] {
    const triggered: string[] = []
    for (const wf of this.data.workflows) {
      const sch = wf.schedule
      if (!sch?.enabled) continue
      if (this.data.runs.some((r) => r.workflowId === wf.id && r.status === 'running')) continue
      let due = false
      if (sch.mode === 'daily') {
        const m = /^(\d{1,2}):(\d{2})$/.exec(sch.dailyTime || '')
        if (!m) continue
        const d = new Date(now)
        if (d.getHours() === Number(m[1]) && d.getMinutes() === Number(m[2])) {
          const last = wf.lastScheduledAt ? new Date(wf.lastScheduledAt) : null
          if (!last || last.toDateString() !== d.toDateString()) due = true
        }
      } else {
        const minutes = Math.max(1, sch.intervalMinutes || 60)
        const last = wf.lastScheduledAt || this.schedulerStartedAt
        if (now - last >= minutes * 60_000) due = true
      }
      if (!due) continue
      wf.lastScheduledAt = now
      this.persist()
      triggered.push(wf.id)
      this.onNotify?.(`定时触发工作流：${wf.name}`)
      void this.run(wf.id, sch.input || '').catch((e) => logger.warn('[workflow] scheduled run failed', e))
    }
    return triggered
  }

  /** 为写入节点准备隔离工作区：优先 git worktree，非 Git 或失败时回退目录副本 */
  private prepareIsolation(run: WorkflowRun, stepIndex: number, baseDir: string, pref: 'worktree' | 'copy'): { kind: 'worktree' | 'copy'; workDir: string } | null {
    const runDir = path.join(this.dataDir, 'workflow-runs', run.id)
    if (pref === 'worktree' && isGitWorkTree(baseDir)) {
      const wt = path.join(runDir, 'worktrees', `step-${stepIndex + 1}`)
      try {
        fs.mkdirSync(path.dirname(wt), { recursive: true })
        if (fs.existsSync(wt)) removeDirSafe(wt)
        const res = spawnSync('git', ['-C', baseDir, 'worktree', 'add', '--detach', wt, 'HEAD'], {
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true
        })
        if (res.status === 0 && fs.existsSync(wt)) return { kind: 'worktree', workDir: wt }
      } catch {
        // fallback to copy
      }
    }
    const copyDir = path.join(runDir, 'workspaces', `step-${stepIndex + 1}`)
    const baselineDir = path.join(runDir, 'baselines', `step-${stepIndex + 1}`)
    try {
      if (fs.existsSync(copyDir)) removeDirSafe(copyDir)
      if (fs.existsSync(baselineDir)) removeDirSafe(baselineDir)
      fs.mkdirSync(path.dirname(copyDir), { recursive: true })
      fs.mkdirSync(path.dirname(baselineDir), { recursive: true })
      copyWorkspace(baseDir, copyDir)
      copyWorkspace(baseDir, baselineDir)
      return { kind: 'copy', workDir: copyDir }
    } catch (e) {
      logger.warn('[workflow] prepare isolation failed', e)
      return null
    }
  }

  /** 节点完成后收集隔离工作区相对基线的 diff / 变更文件列表 */
  private collectIsolationDiff(run: WorkflowRun, stepIndex: number, stepName: string, stepRun: WorkflowRun['steps'][number]): void {
    const isoDir = stepRun.isolatedWorkDir
    const baseDir = stepRun.baseWorkDir
    if (!isoDir || !baseDir || !stepRun.isolation || stepRun.isolation === 'none') return
    const runDir = path.join(this.dataDir, 'workflow-runs', run.id)
    const diffDir = path.join(runDir, 'diffs')
    fs.mkdirSync(diffDir, { recursive: true })
    const diffPath = path.join(diffDir, `step-${stepIndex + 1}.diff`)
    let changed: string[] = []
    let diffText = ''
    if (stepRun.isolation === 'worktree') {
      spawnSync('git', ['-C', isoDir, 'add', '-A', '-N'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
      const names = spawnSync('git', ['-C', isoDir, 'diff', '--name-only', 'HEAD'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
      changed = String(names.stdout || '')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
      const diff = spawnSync('git', ['-C', isoDir, 'diff', 'HEAD'], { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 30 * 1024 * 1024 })
      diffText = String(diff.stdout || '')
      if (!diffText && changed.length) diffText = changed.map((f) => `# 文件变更：${f}`).join('\n')
    } else {
      const baselineDir = path.join(runDir, 'baselines', `step-${stepIndex + 1}`)
      changed = compareWorkspaceFiles(baselineDir, isoDir)
      const diff = spawnSync('git', ['diff', '--no-index', '--', baselineDir, isoDir], { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 30 * 1024 * 1024 })
      diffText = String(diff.stdout || '')
      if (!diffText && changed.length) diffText = changed.map((f) => `# 文件变更：${f}`).join('\n')
    }
    try {
      fs.writeFileSync(diffPath, diffText || '（无差异）', 'utf8')
    } catch {
      // ignore
    }
    stepRun.diffPath = diffPath
    stepRun.changedFiles = changed
    if (run.artifacts && !run.artifacts.some((a) => a.path === diffPath)) {
      const size = fs.existsSync(diffPath) ? fs.statSync(diffPath).size : undefined
      run.artifacts.push({
        id: newId('art'),
        name: path.basename(diffPath),
        kind: 'diff',
        path: diffPath,
        stepIndex,
        stepName,
        size,
        createdAt: Date.now(),
        summary: `步骤 ${stepIndex + 1} 隔离变更 Diff（${changed.length} 个文件）`
      })
    }
  }

  /** 将隔离节点的变更合并回原工程，检测冲突并保留备份供回滚 */
  private integrateIsolated(run: WorkflowRun, wf: Workflow): void {
    const pendingSteps = run.steps.filter(
      (st) => st.isolation && st.isolation !== 'none' && st.status === 'success' && st.mergeStatus === 'pending'
    )
    if (pendingSteps.length === 0) return
    if (!run.integration) {
      run.integration = { mode: wf.isolation === 'copy' ? 'copy' : 'worktree', status: 'not_applicable', mergedSteps: [], conflictedFiles: [] }
    }
    const integration = run.integration
    const runDir = path.join(this.dataDir, 'workflow-runs', run.id)
    const backupRoot = path.join(runDir, 'backups')
    fs.mkdirSync(backupRoot, { recursive: true })
    integration.backupRoot = backupRoot
    integration.mergedSteps = integration.mergedSteps || []
    integration.conflictedFiles = integration.conflictedFiles || []
    let anyMerged = false
    let anyConflict = false
    for (const st of pendingSteps) {
      const baseDir = st.baseWorkDir
      const isoDir = st.isolatedWorkDir
      if (!baseDir || !isoDir) {
        st.mergeStatus = 'skipped'
        continue
      }
      const stepBackup = path.join(backupRoot, `step-${st.index + 1}`)
      fs.mkdirSync(stepBackup, { recursive: true })
      if (st.isolation === 'worktree') {
        const patchPath = st.diffPath
        const patchText = patchPath && fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : ''
        if (!patchPath || !patchText.trim() || patchText.trim() === '（无差异）') {
          st.mergeStatus = 'merged'
          integration.mergedSteps.push({ stepIndex: st.index, stepName: st.name, baseDir, applied: false, files: [] })
          continue
        }
        const files = st.changedFiles || []
        backupFiles(baseDir, stepBackup, files)
        const check = spawnSync('git', ['-C', baseDir, 'apply', '--check', patchPath], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
        if (check.status === 0) {
          const apply = spawnSync('git', ['-C', baseDir, 'apply', '--whitespace=nowarn', patchPath], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
          if (apply.status === 0) {
            st.mergeStatus = 'merged'
            anyMerged = true
            integration.mergedSteps.push({ stepIndex: st.index, stepName: st.name, baseDir, applied: true, files })
            continue
          }
        }
        anyConflict = true
        st.mergeStatus = 'conflict'
        st.conflictFiles = files
        integration.conflictedFiles = Array.from(new Set([...integration.conflictedFiles, ...files]))
        const reportPath = path.join(stepBackup, `conflict-step-${st.index + 1}.md`)
        fs.writeFileSync(
          reportPath,
          `# 合并冲突：步骤 ${st.index + 1} · ${st.name}\n\n- 目标工程：${baseDir}\n- 冲突文件：${files.join('、') || '未知'}\n- Diff：\`${patchPath}\`\n\n自动合并检查未通过，原工程文件未被修改。请人工对比 Diff 后手动合并，或回滚/调整后重试。\n`,
          'utf8'
        )
        run.artifacts?.push({
          id: newId('art'),
          name: path.basename(reportPath),
          kind: 'conflict',
          path: reportPath,
          stepIndex: st.index,
          stepName: st.name,
          size: fs.statSync(reportPath).size,
          createdAt: Date.now(),
          summary: `步骤 ${st.index + 1} 合并冲突（${files.length} 个文件）`
        })
        integration.mergedSteps.push({ stepIndex: st.index, stepName: st.name, baseDir, applied: false, files, conflicts: files })
      } else {
        const baselineDir = path.join(runDir, 'baselines', `step-${st.index + 1}`)
        const files = st.changedFiles && st.changedFiles.length > 0 ? st.changedFiles : compareWorkspaceFiles(baselineDir, isoDir)
        const conflicts: string[] = []
        const appliedFiles: string[] = []
        for (const rel of files) {
          const basePath = path.join(baseDir, rel)
          const isoPath = path.join(isoDir, rel)
          const baseSnap = path.join(baselineDir, rel)
          const baseExists = fs.existsSync(basePath)
          const isoExists = fs.existsSync(isoPath)
          const snapExists = fs.existsSync(baseSnap)
          if (baseExists && snapExists && fs.readFileSync(basePath).equals(fs.readFileSync(baseSnap))) {
            backupFiles(baseDir, stepBackup, [rel])
            if (isoExists) {
              fs.mkdirSync(path.dirname(basePath), { recursive: true })
              fs.copyFileSync(isoPath, basePath)
            } else {
              fs.rmSync(basePath, { force: true })
            }
            appliedFiles.push(rel)
          } else if (!baseExists && !snapExists) {
            backupFiles(baseDir, stepBackup, [rel])
            if (isoExists) {
              fs.mkdirSync(path.dirname(basePath), { recursive: true })
              fs.copyFileSync(isoPath, basePath)
            }
            appliedFiles.push(rel)
          } else {
            conflicts.push(rel)
          }
        }
        if (conflicts.length > 0) {
          anyConflict = true
          st.mergeStatus = 'conflict'
          st.conflictFiles = conflicts
          integration.conflictedFiles = Array.from(new Set([...integration.conflictedFiles, ...conflicts]))
          const reportPath = path.join(stepBackup, `conflict-step-${st.index + 1}.md`)
          fs.writeFileSync(
            reportPath,
            `# 合并冲突：步骤 ${st.index + 1} · ${st.name}\n\n- 目标工程：${baseDir}\n- 冲突文件：${conflicts.join('、')}\n- Diff：\`${st.diffPath || ''}\`\n\n目标文件已被其他节点修改，冲突文件未覆盖。请人工对比隔离目录 ${isoDir} 与目标工程后手动合并；已自动应用文件：${appliedFiles.join('、') || '无'}。\n`,
            'utf8'
          )
          run.artifacts?.push({
            id: newId('art'),
            name: path.basename(reportPath),
            kind: 'conflict',
            path: reportPath,
            stepIndex: st.index,
            stepName: st.name,
            size: fs.statSync(reportPath).size,
            createdAt: Date.now(),
            summary: `步骤 ${st.index + 1} 合并冲突（${conflicts.length} 个文件）`
          })
        } else {
          st.mergeStatus = 'merged'
          if (appliedFiles.length > 0) anyMerged = true
        }
        integration.mergedSteps.push({
          stepIndex: st.index,
          stepName: st.name,
          baseDir,
          applied: appliedFiles.length > 0,
          files: appliedFiles,
          conflicts: conflicts.length ? conflicts : undefined
        })
      }
    }
    integration.status = anyConflict ? 'conflict' : anyMerged ? 'merged' : 'merged'
    if (anyMerged) this.onNotify?.(`工作流隔离变更已合并：${run.workflowName}`)
  }

  /** 回滚本次运行自动合并的全部变更 */
  rollbackRun(runId: string): { ok: boolean; restored: number; removed: number } {
    const run = this.data.runs.find((r) => r.id === runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const integration = run.integration
    if (!integration) throw new AppError('INVALID_INPUT', '该运行没有工程协同合并记录')
    if (integration.status === 'rolled_back') return { ok: true, restored: 0, removed: 0 }
    const backupRoot = integration.backupRoot
    const merged = (integration.mergedSteps || []).filter((s) => s.applied)
    if (!backupRoot || merged.length === 0) {
      integration.status = 'rolled_back'
      integration.rolledBackAt = Date.now()
      this.persist()
      return { ok: true, restored: 0, removed: 0 }
    }
    let restored = 0
    let removed = 0
    for (const st of [...merged].reverse()) {
      const stepBackup = path.join(backupRoot, `step-${st.stepIndex + 1}`)
      const manifestPath = path.join(stepBackup, 'manifest.json')
      if (!fs.existsSync(manifestPath)) continue
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { rel: string; existed: boolean }[]
        for (const item of manifest) {
          const target = path.join(st.baseDir, item.rel)
          if (item.existed) {
            const src = path.join(stepBackup, 'files', item.rel)
            if (fs.existsSync(src)) {
              fs.mkdirSync(path.dirname(target), { recursive: true })
              fs.copyFileSync(src, target)
              restored++
            }
          } else if (fs.existsSync(target)) {
            fs.rmSync(target, { force: true })
            removed++
          }
        }
      } catch (e) {
        logger.warn('[workflow] rollback step failed', e)
      }
    }
    integration.status = 'rolled_back'
    integration.rolledBackAt = Date.now()
    integration.mergedSteps = (integration.mergedSteps || []).map((s) => ({ ...s, applied: false }))
    this.persist()
    this.bus.emit(IPC.evtWorkflowDone, run)
    return { ok: true, restored, removed }
  }

  getRun(runId: string): WorkflowRun | undefined {
    return this.data.runs.find((r) => r.id === runId)
  }

  /** 导出运行报告（Markdown / Word 兼容 .doc / PDF 由主进程基于 HTML 生成） */
  exportReport(runId: string, format: 'md' | 'doc' | 'pdf'): { content: string; filename: string; html?: string } {
    const run = this.getRun(runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const md = buildRunReportMarkdown(run)
    const safe = (run.workflowName || 'workflow').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)
    const fileBase = `${safe}-${run.id}`
    if (format === 'md') return { content: md, filename: `${fileBase}.md` }
    const html = buildReportHtml(run, md)
    if (format === 'doc') return { content: html, filename: `${fileBase}.doc`, html }
    return { content: html, filename: `${fileBase}.pdf`, html }
  }

  /** 内置模板（每日工作汇总 / 方案评审 / 三方协同 / 并行协同 / 主管调度等，不含漏洞扫描） */
  private isBuiltinLikeRun(run: WorkflowRun): boolean {
    const wf = this.data.workflows.find((w) => w.id === run.workflowId)
    if (wf?.builtin) return true
    return isBuiltinWorkflowName(wf?.name || run.workflowName || '')
  }

  private isFinalReportStep(run: WorkflowRun, st: WorkflowStepRun): boolean {
    const nonApproval = run.steps.filter((x) => x.kind !== 'approval')
    const lastIdx = nonApproval.length ? nonApproval[nonApproval.length - 1].index : run.steps.length - 1
    return st.role === 'summary' || st.index === lastIdx
  }

  /** 运行级 Word / Excel 报告：漏洞扫描走代码走查模板，其他工作流走 CodeSentry 风格通用执行报告 */
  buildRunOfficeReport(runId: string, format: 'docx' | 'xlsx'): { filename: string; content: Buffer } {
    const run = this.getRun(runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    if (this.isVulnerabilityRun(run)) {
      const art = this.buildVulnReportForRun(run)
      if (art) return format === 'docx' ? { filename: art.docxFilename, content: art.docx } : { filename: art.xlsxFilename, content: art.xlsx }
    }
    const art = buildWorkflowReportArtifacts(run)
    return format === 'docx' ? { filename: art.docxFilename, content: art.docx } : { filename: art.xlsxFilename, content: art.xlsx }
  }

  /** 漏洞扫描工作流：生成与代码走查模板一致的 Word 报告 + Excel 问题清单 */
  private buildVulnReportForRun(run: WorkflowRun) {
    if (!this.isVulnerabilityRun(run)) return null
    const workDir = run.steps.map((s) => s.workDir || '').find((d) => !!d) || undefined
    const date = new Date(run.finishedAt || run.startedAt).toLocaleDateString('sv-SE')
    return buildVulnReportArtifacts({
      runId: run.id,
      workflowName: run.workflowName,
      input: run.input,
      workDir,
      variables: run.variables,
      date,
      version: '1.0',
      steps: run.steps.map((s) => ({
        name: s.name,
        role: s.role,
        agentKey: s.agentKey,
        agentName: AGENTS[s.agentKey]?.name || s.agentKey,
        status: s.status,
        output: s.output || ''
      }))
    })
  }

  /**
   * 判断运行记录是否为漏洞/代码安全扫描：优先综合工作流名称、描述与任务输入，
   * 对自定义名称的工作流（如“星河税务管理系统代码扫描”）回退检查最终输出的漏洞清单表格。
   */
  private isVulnerabilityRun(run: WorkflowRun): boolean {
    const wf = this.data.workflows.find((w) => w.id === run.workflowId)
    const desc = `${wf?.name || ''}\n${wf?.description || ''}`
    if (isVulnerabilityScanWorkflow(run.workflowName, run.input, desc)) return true
    const finalStep = [...run.steps].reverse().find((st) => st.role === 'summary') || run.steps[run.steps.length - 1]
    return hasVulnerabilityIssueTable(finalStep?.output || '')
  }

  /** 生成单个环节的 Word(.docx) 文档；若该环节输出包含多个文档则分别生成 */
  buildStepDocxDocuments(runId: string, stepIndex: number): { filename: string; content: Buffer }[] {
    const run = this.getRun(runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const st = run.steps.find((x) => x.index === stepIndex)
    if (!st) throw new AppError('INVALID_INPUT', '步骤记录不存在')
    if (this.isVulnerabilityRun(run)) {
      const vulnArt = this.buildVulnReportForRun(run)
      if (vulnArt) {
        return [{ filename: vulnArt.docxFilename, content: vulnArt.docx }]
      }
    } else if (this.isBuiltinLikeRun(run)) {
      if (this.isFinalReportStep(run, st)) {
        const art = buildWorkflowReportArtifacts(run)
        return [{ filename: art.docxFilename, content: art.docx }]
      }
      return [buildWorkflowStepDocx(run, st)]
    }
    const docs = extractWorkflowDocuments({ stepName: st.name, prompt: st.prompt, output: st.output || '' })
    const desc = `本文档对应工作流「${run.workflowName}」步骤 ${st.index + 1}「${st.name}」${st.agentKey ? `（${AGENTS[st.agentKey]?.name || st.agentKey}）` : ''}的输出结果。`
    if (docs.length === 0) {
      const title = st.name || `步骤${stepIndex + 1}`
      const profile = detectDocProfile(`${title}\n${st.prompt || ''}`)
      const safe = title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50) || `step-${stepIndex + 1}`
      return [{ filename: `${safe}.docx`, content: buildDocx({ title: profile.key !== 'generic' ? profile.label : title, profile, markdown: st.output || '', description: desc }) }]
    }
    const used = new Map<string, number>()
    return docs.map((d) => {
      const base = d.filename.replace(/\.docx$/i, '')
      const n = (used.get(base) || 0) + 1
      used.set(base, n)
      return {
        filename: n === 1 ? d.filename : `${base}-${n}.docx`,
        content: buildDocx({ title: d.title, profile: d.profile, markdown: d.markdown, description: desc })
      }
    })
  }

  /** 生成单个环节的 Excel(.xlsx) 文档；最终报告节点返回完整报告工作簿 */
  buildStepXlsxDocuments(runId: string, stepIndex: number): { filename: string; content: Buffer }[] {
    const run = this.getRun(runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const st = run.steps.find((x) => x.index === stepIndex)
    if (!st) throw new AppError('INVALID_INPUT', '步骤记录不存在')
    if (this.isVulnerabilityRun(run)) {
      const art = this.buildVulnReportForRun(run)
      if (art) return [{ filename: art.xlsxFilename, content: art.xlsx }]
    }
    if (this.isFinalReportStep(run, st)) {
      if (this.isBuiltinLikeRun(run)) {
        const art = buildWorkflowReportArtifacts(run)
        return [{ filename: art.xlsxFilename, content: art.xlsx }]
      }
    }
    return [buildWorkflowStepXlsx(run, st)]
  }

  getArtifact(runId: string, artifactId: string): WorkflowArtifact | undefined {
    const run = this.getRun(runId)
    return run?.artifacts?.find((a) => a.id === artifactId)
  }

  /** 导出单个环节/节点的输出文档（Markdown / Word 兼容 HTML / PDF HTML） */
  exportStep(runId: string, stepIndex: number, format: 'md' | 'doc' | 'pdf'): { content: string; filename: string; html?: string } {
    const run = this.getRun(runId)
    if (!run) throw new AppError('INVALID_INPUT', '运行记录不存在')
    const st = run.steps.find((x) => x.index === stepIndex)
    if (!st) throw new AppError('INVALID_INPUT', '步骤记录不存在')
    const md = buildStepDocumentMarkdown(run, st)
    const safeWf = (run.workflowName || 'workflow').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30)
    const safeStep = (st.name || `step-${stepIndex + 1}`).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 30)
    const base = `${safeWf}-步骤${stepIndex + 1}-${safeStep}-${run.id}`
    if (format === 'md') return { content: md, filename: `${base}.md` }
    const fakeRun: WorkflowRun = { ...run, workflowName: `${run.workflowName} · 步骤 ${st.index + 1}：${st.name}` }
    const html = buildReportHtml(fakeRun, md)
    if (format === 'doc') return { content: html, filename: `${base}.doc`, html }
    return { content: html, filename: `${base}.pdf`, html }
  }

  exportTemplate(id: string): { content: string; filename: string } {
    const wf = this.data.workflows.find((w) => w.id === id)
    if (!wf) throw new AppError('INVALID_INPUT', '工作流不存在')
    const payload = {
      name: wf.name,
      description: wf.description,
      mode: wf.mode || 'steps',
      supervisor: wf.supervisor,
      variables: wf.variables || {},
      workDir: wf.workDir,
      isolation: wf.isolation || 'none',
      mergeReview: !!wf.mergeReview,
      schedule: wf.schedule,
      steps: wf.steps
    }
    const safe = (wf.name || 'workflow').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40)
    return { content: JSON.stringify(payload, null, 2), filename: `${safe}-template.json` }
  }

  importTemplate(raw: string, nameOverride?: string): Workflow {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new AppError('INVALID_INPUT', '模板 JSON 解析失败')
    }
    if (!parsed || typeof parsed !== 'object') throw new AppError('INVALID_INPUT', '模板 JSON 格式不正确')
    const obj = parsed as Record<string, unknown>
    const mode = obj.mode === 'supervisor' ? 'supervisor' : 'steps'
    const rawSteps = Array.isArray(obj.steps) ? (obj.steps as WorkflowStep[]) : []
    const steps = rawSteps.map((s) => ({
      ...s,
      id: newId('step'),
      // 不可信模板不得带入完全权限档位；导入后默认按工作区内修改运行，用户可再显式调整。
      mode: s.mode === 'danger-full-access' ? 'workspace-write' : s.mode
    }))
    // 重新映射 dependsOn（按旧 id 顺序映射到新 id）
    const idMap = new Map<string, string>()
    rawSteps.forEach((s, idx) => {
      if (s.id && steps[idx]) idMap.set(s.id, steps[idx].id)
    })
    for (const st of steps) {
      if (Array.isArray(st.dependsOn)) {
        st.dependsOn = st.dependsOn.map((d) => idMap.get(d)).filter((x): x is string => !!x)
      }
    }
    const name = (nameOverride || `${String(obj.name || '导入的工作流')}（导入）`).slice(0, 64)
    return this.save({
      name,
      description: typeof obj.description === 'string' ? obj.description : '',
      mode,
      supervisor: obj.supervisor as SupervisorConfig | undefined,
      variables: (obj.variables as Record<string, string> | undefined) || {},
      workDir: typeof obj.workDir === 'string' ? obj.workDir : undefined,
      isolation: obj.isolation === 'worktree' || obj.isolation === 'copy' ? obj.isolation : 'none',
      mergeReview: !!obj.mergeReview,
      // 导入模板只保留定时配置供用户查看，绝不自动启用；必须由用户在界面中显式开启。
      schedule: obj.schedule ? { ...(obj.schedule as WorkflowSchedule), enabled: false } : undefined,
      steps
    })
  }

  private agentAvailable(agentKey: AgentKey): true | string {
    if (!(agentKey in AGENTS)) return `未知 Agent：${agentKey}`
    // Agent 在线状态与执行由 MessageOrchestrator.send 内部校验
    return true
  }

  private async waitForMessage(messageId: string, timeoutMs: number, ctl: { cancelled: boolean }): Promise<ReturnType<MessageRepo['get']>> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (ctl.cancelled) return this.messages.get(messageId)
      const m = this.messages.get(messageId)
      if (m && m.status !== 'running') return m
      await new Promise((r) => setTimeout(r, 80))
    }
    return this.messages.get(messageId)
  }

  /** 收集节点运行期间生成的补丁包与报告，写入运行共享产物区 */
  private collectArtifacts(run: WorkflowRun, stepIndex: number, stepName: string, workDir: string, startedAt: number): void {
    if (!workDir || !run.artifacts) return
    const since = startedAt - 2000
    const add = (kind: WorkflowArtifactKind, filePath: string, summary?: string): void => {
      try {
        if (!filePath || !fs.existsSync(filePath)) return
        const stat = fs.statSync(filePath)
        if (!stat.isFile()) return
        if (run.artifacts!.some((a) => a.path === filePath)) return
        run.artifacts!.push({
          id: newId('art'),
          name: path.basename(filePath),
          kind,
          path: filePath,
          stepIndex,
          stepName,
          size: stat.size,
          createdAt: Date.now(),
          summary
        })
      } catch {
        // ignore
      }
    }
    const patchRoot = path.join(workDir, 'dawnstack-patches')
    if (fs.existsSync(patchRoot)) {
      try {
        for (const entry of fs.readdirSync(patchRoot, { withFileTypes: true })) {
          const full = path.join(patchRoot, entry.name)
          try {
            const stat = fs.statSync(full)
            if (stat.mtimeMs < since) continue
            if (entry.isDirectory() && entry.name.startsWith('patch-')) {
              const diff = path.join(full, 'patch.diff')
              if (fs.existsSync(diff)) add('patch', diff, `步骤 ${stepIndex + 1} 生成的补丁（${entry.name}）`)
              const zip = path.join(patchRoot, `${entry.name}.zip`)
              if (fs.existsSync(zip)) add('file', zip, `步骤 ${stepIndex + 1} 生成的补丁压缩包`)
            } else if (entry.isFile() && entry.name.startsWith('patch-') && entry.name.endsWith('.zip')) {
              add('file', full, `步骤 ${stepIndex + 1} 生成的补丁压缩包`)
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
    const outRoot = path.join(workDir, 'dawnstack-output')
    if (fs.existsSync(outRoot)) {
      try {
        for (const name of fs.readdirSync(outRoot)) {
          const full = path.join(outRoot, name)
          try {
            const stat = fs.statSync(full)
            if (!stat.isFile() || stat.mtimeMs < since) continue
            if (/\.(doc|docx|md|pdf|html?)$/i.test(name)) add('report', full, `步骤 ${stepIndex + 1} 生成的文档`)
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
  }

  /** 为运行中产出文档的节点分别生成标准 Word(.docx) 文档附件（多文档分开生成） */
  private generateRunDocuments(run: WorkflowRun, runDir: string): void {
    if (!run.artifacts) run.artifacts = []
    const docDir = path.join(runDir, 'documents')
    const usedNames = new Set<string>()
    // 漏洞扫描工作流：仅输出按代码走查模板整理的最终报告（Word + Excel 漏洞清单），不输出各节点中间草稿
    if (this.isVulnerabilityRun(run)) {
      const art = this.buildVulnReportForRun(run)
      if (art) {
        fs.mkdirSync(docDir, { recursive: true })
        const docxPath = path.join(docDir, art.docxFilename)
        const xlsxPath = path.join(docDir, art.xlsxFilename)
        fs.writeFileSync(docxPath, art.docx)
        fs.writeFileSync(xlsxPath, art.xlsx)
        const summaryStep = [...run.steps].reverse().find((st) => st.role === 'summary') || run.steps[run.steps.length - 1]
        const addArtifact = (name: string, filePath: string, size: number, summary: string): void => {
          if (run.artifacts!.some((a) => a.path === filePath)) return
          run.artifacts!.push({
            id: newId('art'),
            name,
            kind: 'report',
            path: filePath,
            stepIndex: summaryStep?.index,
            stepName: summaryStep?.name || '最终汇总定稿',
            size,
            createdAt: Date.now(),
            summary
          })
        }
        addArtifact(art.docxFilename, docxPath, art.docx.length, `漏洞扫描报告（Word · 代码走查模板格式 · 共 ${art.issues.length} 条漏洞）`)
        addArtifact(art.xlsxFilename, xlsxPath, art.xlsx.length, `漏洞清单明细（Excel · 9 列问题清单 · 共 ${art.issues.length} 条漏洞）`)
        return
      }
    }
    // 内置模板其他工作流：输出 CodeSentry 风格执行报告（Word + Excel），不输出节点中间草稿
    if (this.isBuiltinLikeRun(run)) {
      const art = buildWorkflowReportArtifacts(run)
      fs.mkdirSync(docDir, { recursive: true })
      const docxPath = path.join(docDir, art.docxFilename)
      const xlsxPath = path.join(docDir, art.xlsxFilename)
      fs.writeFileSync(docxPath, art.docx)
      fs.writeFileSync(xlsxPath, art.xlsx)
      const finalStep = [...run.steps].reverse().find((st) => st.role === 'summary') || run.steps[run.steps.length - 1]
      const addArtifact = (name: string, filePath: string, size: number, summary: string): void => {
        if (run.artifacts!.some((a) => a.path === filePath)) return
        run.artifacts!.push({
          id: newId('art'),
          name,
          kind: 'report',
          path: filePath,
          stepIndex: finalStep?.index,
          stepName: finalStep?.name || '最终结果',
          size,
          createdAt: Date.now(),
          summary
        })
      }
      addArtifact(art.docxFilename, docxPath, art.docx.length, '工作流执行报告（Word · CodeSentry 报告版式）')
      addArtifact(art.xlsxFilename, xlsxPath, art.xlsx.length, '工作流执行报告（Excel · CodeSentry 工作表版式）')
      return
    }
    const docKeyword = /(需求规格|详细设计|架构设计|开发计划|产品方案|说明书|设计文档|方案文档|操作手册|技术方案|分析报告|评审报告|总结报告)/
    for (const st of run.steps) {
    if (st.kind === 'approval' || st.kind === 'release' || st.role === 'supervisor' || st.status !== 'success') continue
      const output = String(st.output || '').trim()
      if (output.length < 80) continue
      const hasHeading = /^#{1,6}\s+/.test(output)
      const promptText = `${st.name}\n${st.prompt || ''}`
      const mentionsDoc = docKeyword.test(promptText) || docKeyword.test(output.slice(0, 1200))
      if (!hasHeading && !mentionsDoc) continue
      let docs: ReturnType<typeof extractWorkflowDocuments>
      try {
        docs = extractWorkflowDocuments({ stepName: st.name, prompt: st.prompt, output })
      } catch {
        continue
      }
      for (const doc of docs) {
        if (!doc.markdown.trim()) continue
        fs.mkdirSync(docDir, { recursive: true })
        let base = doc.filename
        if (usedNames.has(base)) {
          let n = 2
          const stem = base.replace(/\.docx$/i, '')
          while (usedNames.has(`${stem}-${n}.docx`)) n++
          base = `${stem}-${n}.docx`
        }
        usedNames.add(base)
        const target = path.join(docDir, base)
        try {
          const buf = buildDocx({
            title: doc.title,
            profile: doc.profile,
            markdown: doc.markdown,
            description: `本文档对应工作流「${run.workflowName}」步骤 ${st.index + 1}「${st.name}」的输出结果。`
          })
          fs.writeFileSync(target, buf)
          if (!run.artifacts.some((a) => a.path === target)) {
            run.artifacts.push({
              id: newId('art'),
              name: base,
              kind: 'report',
              path: target,
              stepIndex: st.index,
              stepName: st.name,
              size: buf.length,
              createdAt: Date.now(),
              summary: `Word 文档（${doc.profile.label} · 标准模板）`
            })
          }
        } catch (e) {
          logger.warn('[workflow] generate docx failed', e)
        }
      }
    }
  }

  /** 运行结束：汇总补丁 diff、生成运行报告并落盘 */
  private finalizeRunArtifacts(run: WorkflowRun): void {
    const runDir = path.join(this.dataDir, 'workflow-runs', run.id)
    fs.mkdirSync(runDir, { recursive: true })
    run.runDir = runDir
    if (!run.artifacts) run.artifacts = []
    if (run.integration && run.integration.status !== 'not_applicable') run.integration.backupRoot = run.integration.backupRoot || path.join(runDir, 'backups')
    const patchArtifacts = run.artifacts.filter(
      (a) => (a.kind === 'patch' || a.kind === 'diff') && a.name !== 'patches-summary.diff' && fs.existsSync(a.path)
    )
    if (patchArtifacts.length > 0) {
      const combinedPath = path.join(runDir, 'patches-summary.diff')
      const combined = patchArtifacts
        .map((a) => `# ===== ${a.name} (${a.stepName || '未知节点'}) =====\n${fs.readFileSync(a.path, 'utf8').trim()}\n`)
        .join('\n')
      fs.writeFileSync(combinedPath, combined, 'utf8')
      if (!run.artifacts.some((a) => a.path === combinedPath)) {
        run.artifacts.push({
          id: newId('art'),
          name: 'patches-summary.diff',
          kind: 'diff',
          path: combinedPath,
          size: Buffer.byteLength(combined, 'utf8'),
          createdAt: Date.now(),
          summary: `汇总 ${patchArtifacts.length} 个补丁 / Diff 文件`
        })
      }
    }
    this.generateRunDocuments(run, runDir)
    const reportMd = buildRunReportMarkdown(run)
    const summaryPath = path.join(runDir, 'summary.md')
    fs.writeFileSync(summaryPath, reportMd, 'utf8')
    if (!run.artifacts.some((a) => a.path === summaryPath)) {
      run.artifacts.push({
        id: newId('art'),
        name: 'summary.md',
        kind: 'summary',
        path: summaryPath,
        size: fs.statSync(summaryPath).size,
        createdAt: Date.now(),
        summary: '本次工作流运行报告（输入、计划、节点输出、合并与共享产物）'
      })
    }
    fs.writeFileSync(
      path.join(runDir, 'artifacts.json'),
      JSON.stringify({ runId: run.id, workflow: run.workflowName, artifacts: run.artifacts, integration: run.integration }, null, 2),
      'utf8'
    )
  }

  private emitProgress(run: WorkflowRun): void {
    const snapshot: WorkflowRun = {
      ...run,
      variables: run.variables ? { ...run.variables } : undefined,
      artifacts: (run.artifacts || []).map((a) => ({ ...a })),
      integration: run.integration ? { ...run.integration, mergedSteps: (run.integration.mergedSteps || []).map((x) => ({ ...x })) } : undefined,
      steps: run.steps.map((s) => ({ ...s }))
    }
    this.bus.emit(IPC.evtWorkflowProgress, snapshot)
  }

  private ensureBuiltins(): void {
    const now = Date.now()
    let changed = false
    for (const tpl of BUILTIN_TEMPLATES) {
      if (this.data.workflows.some((w) => w.builtin && w.name === tpl.name)) continue
      // 兼容旧版自定义「漏洞扫描」占位工作流：原地升级为内置模板（保留 id 与历史运行记录）
      const legacy = this.data.workflows.find((w) => !w.builtin && w.name === tpl.name)
      if (
        tpl.name === '漏洞扫描' &&
        legacy &&
        !legacy.description &&
        (legacy.steps || []).length <= 1 &&
        (!(legacy.steps || []).length || legacy.steps[0].name === '节点 1' || legacy.steps[0].promptTemplate === '{{input}}')
      ) {
        legacy.description = tpl.description
        legacy.mode = tpl.mode
        legacy.supervisor = tpl.supervisor ? { ...tpl.supervisor } : undefined
        legacy.variables = tpl.variables ? { ...tpl.variables } : undefined
        legacy.steps = tpl.steps.map((s, i) => ({ ...s, id: `step_${i + 1}_${Math.random().toString(36).slice(2, 6)}` }))
        legacy.builtin = true
        legacy.updatedAt = now
        changed = true
        continue
      }
      this.data.workflows.push({
        id: newId('wf'),
        name: tpl.name,
        description: tpl.description,
        mode: tpl.mode,
        supervisor: tpl.supervisor ? { ...tpl.supervisor } : undefined,
        variables: tpl.variables ? { ...tpl.variables } : undefined,
        builtin: true,
        createdAt: now,
        updatedAt: now,
        steps: tpl.steps.map((s, i) => ({ ...s, id: `step_${i + 1}_${Math.random().toString(36).slice(2, 6)}` }))
      })
      changed = true
    }
    if (changed) this.persist()
  }

  private load(): StoreData {
    try {
      if (fs.existsSync(this.file)) {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoreData
        if (parsed && Array.isArray(parsed.workflows) && Array.isArray(parsed.runs)) return parsed
      }
    } catch (e) {
      logger.warn('[workflow] load failed, resetting store', e)
    }
    return { workflows: [], runs: [] }
  }

  /** 正式构建会清理仅本地可用的工作流步骤与运行记录，兼容同一用户目录的升级切换。 */
  private dropLocalReleaseData(): void {
    let changed = false
    const workflows: Workflow[] = []
    for (const wf of this.data.workflows) {
      const steps = (wf.steps || []).filter((s) => s.kind !== 'release')
      if (steps.length === (wf.steps || []).length) {
        workflows.push(wf)
        continue
      }
      changed = true
      if (steps.length === 0) continue
      workflows.push({ ...wf, steps, updatedAt: Date.now() })
    }
    const runs = this.data.runs.filter((r) => !(r.steps || []).some((s) => s.kind === 'release'))
    if (runs.length !== this.data.runs.length) changed = true
    if (changed) {
      this.data = { workflows, runs }
      this.persist()
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8')
    } catch (e) {
      logger.warn('[workflow] persist failed', e)
    }
  }
}

function assertDirectory(dir: string, label: string): void {
  let ok = false
  try {
    ok = fs.existsSync(dir) && fs.statSync(dir).isDirectory()
  } catch {
    ok = false
  }
  if (!ok) throw new AppError('INVALID_INPUT', `${label}不存在或不是目录：${dir}`)
}

function normalizeAgentKey(input: unknown, fallback: AgentKey): AgentKey {
  const raw = String(input ?? '').trim()
  if (!raw) return fallback
  if (raw in AGENTS) return raw as AgentKey
  const lower = raw.toLowerCase()
  const exact = AGENT_KEYS.find((k) => k.toLowerCase() === lower || AGENTS[k].name.toLowerCase() === lower)
  if (exact) return exact
  const partial = AGENT_KEYS.find((k) => AGENTS[k].name.toLowerCase().includes(lower) || lower.includes(k.toLowerCase()))
  return partial || fallback
}

// add by ydlixd 2026-12-23: 安全修复（主管计划 workDir / mode 未校验）。
// 主管模型输出不可信（可被仓库内容/用户输入中的提示注入影响）：
// - workDir 只能位于用户设定的工作目录内，越界或绝对路径一律回退到该目录；
// - 未经用户通过 forcedMode 显式授权时，模型自行声明 danger-full-access 降级为 workspace-write。
function clampSupervisorWorkDir(rootDir: string | undefined, raw: string | undefined): string | undefined {
  const root = String(rootDir || '').trim()
  const target = String(raw || '').trim()
  if (!root) return undefined
  if (!target) return root
  try {
    if (!path.isAbsolute(target)) return root
    const rel = path.relative(path.resolve(root), path.resolve(target))
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return target
  } catch {
    // 路径解析异常按越界处理
  }
  return root
}

function clampSupervisorTaskMode(mode: string | undefined, forcedMode: string | undefined): WorkflowStep['mode'] {
  if (forcedMode) return forcedMode as WorkflowStep['mode']
  const parsed = parseRunModeKey(mode)
  if (!parsed) return DEFAULT_RUN_MODE
  return (parsed === 'danger-full-access' ? 'workspace-write' : parsed) as WorkflowStep['mode']
}

function normalizeSupervisor(cfg?: SupervisorConfig): SupervisorConfig {
  const base = cfg || DEFAULT_SUPERVISOR
  const maxRaw = Number(base.maxNodes)
  const maxNodes = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.min(10, Math.round(maxRaw)) : 6
  let timeoutSec: number | undefined
  if (base.timeoutSec !== undefined && base.timeoutSec !== null && String(base.timeoutSec) !== '') {
    const n = Number(base.timeoutSec)
    if (!Number.isFinite(n) || n < 5 || n > 3600) {
      throw new AppError('INVALID_INPUT', '主管调度超时时间需为 5～3600 秒')
    }
    timeoutSec = Math.round(n)
  }
  const allowedAgents = Array.isArray(base.allowedAgents)
    ? Array.from(new Set(base.allowedAgents.filter((k): k is AgentKey => typeof k === 'string' && k in AGENTS)))
    : []
  const forcedMode = parseRunModeKey(String(base.forcedMode || '')) || undefined
  return {
    agentKey: normalizeAgentKey(base.agentKey, DEFAULT_SUPERVISOR.agentKey),
    model: base.model?.trim() || undefined,
    reviewerAgentKey: normalizeAgentKey(base.reviewerAgentKey, DEFAULT_SUPERVISOR.reviewerAgentKey),
    reviewerModel: base.reviewerModel?.trim() || undefined,
    aggregatorAgentKey: normalizeAgentKey(base.aggregatorAgentKey, DEFAULT_SUPERVISOR.aggregatorAgentKey),
    aggregatorModel: base.aggregatorModel?.trim() || undefined,
    maxNodes,
    timeoutSec,
    ...(allowedAgents.length ? { allowedAgents } : {}),
    ...(base.forcedModel?.trim() ? { forcedModel: base.forcedModel.trim() } : {}),
    ...(forcedMode ? { forcedMode } : {})
  }
}

function normalizeVariables(variables?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  if (!variables || typeof variables !== 'object') return out
  for (const [rawKey, rawVal] of Object.entries(variables)) {
    const key = String(rawKey ?? '').trim()
    if (!key) continue
    if (key.length > 60) throw new AppError('INVALID_INPUT', `共享变量名过长：${key.slice(0, 20)}…`)
    if (!/^[\p{L}\p{N}_.-]+$/u.test(key)) {
      throw new AppError('INVALID_INPUT', `共享变量名不合法：${key}（仅支持字母、数字、中文、下划线、点、横线）`)
    }
    out[key] = String(rawVal ?? '')
  }
  return out
}

function buildSupervisorPlanPrompt(input: string, vars: Record<string, string>, workDir: string | undefined, cfg: SupervisorConfig, vulnTask = false): string {
  const maxNodes = cfg.maxNodes || 6
  const allowed = cfg.allowedAgents?.length ? cfg.allowedAgents.filter((k) => k in AGENTS) : AGENT_KEYS
  const agentList = allowed.map((k) => `- ${k}：${AGENTS[k].name}（${AGENTS[k].description}）`).join('\n')
  const varsText = Object.keys(vars).length ? Object.entries(vars).map(([k, v]) => `- ${k}: ${v}`).join('\n') : '（无）'
  const forcedModeText = cfg.forcedMode
    ? `\n注意：本轮所有节点（主管、执行、评审、汇总）的运行权限由 Bot 统一指定为「${getRunMode(cfg.forcedMode).name}」，你无需也无法通过 mode 字段更改它。\n`
    : ''
  const forcedModelText = cfg.forcedModel
    ? `\n注意：本轮所有节点统一使用模型「${cfg.forcedModel}」，无需在任务中填写 model。\n`
    : ''
  return `你是“主管调度智能体（Supervisor）”，不仅是拆任务和写方案的顾问，而是负责把用户的目标真正落地完成、可验收交付的执行主管。${forcedModeText}${forcedModelText}

当前可分配的在线 Agent（只能从以下 agentKey 中选择）：
${agentList}

请严格输出一个 JSON 对象，不要输出 JSON 之外的任何解释文字：
{
  "summary": "拆解思路简述",
  "tasks": [
    {
      "id": "t1",
      "name": "子任务名称",
      "agentKey": "上面列表中的 agentKey",
      "mode": "read-only|workspace-write|danger-full-access",
      "prompt": "完整子任务提示词（可使用 {{input}}、{{vars.变量名}} 占位符）",
      "workDir": "该任务的工作目录（必须填写当前工作目录，不得省略）",
      "expectedResult": "该任务最终期望交付、可验收的结果（必须具体、可检查）",
      "requiresEdit": true,
      "dependsOn": ["可选：必须等待哪些前置任务的 id 完成后才能开始；没有依赖就不要填写"],
      "parallelGroup": "可选：仅用于无 dependsOn 时，相邻且同名任务并行执行",
      "fileScope": ["可选，声明修改的文件范围，如 src/cache/**"],
      "timeoutSec": 1200
    }
  ]
}

要求：
1. 仔细分析用户指令，按各 Agent 的能力描述把每项工作分配给最合适的 agentKey；不要把所有任务都交给同一个 Agent（除非只有一个可用）；用户要求涉及代码/功能改动时，优先交给具备读写工具的开发型智能体；
2. 任务数量 1-${maxNodes}，每个任务会创建独立会话执行；不要为了凑数拆出无意义的步骤；
3. **按依赖决定顺序或并行**：先判断哪些工作互不依赖、哪些必须等待前置结果。互不依赖且可同时做的任务不要互相 dependsOn（系统会让就绪任务并行执行）；需要前置结果的任务必须在 dependsOn 中填写前置任务的 id（例如 ["t1"]；不能填不存在的 id）。不要把本可并行的任务堆到一条串行链，也不要让有依赖关系的任务并行。需要的文件范围不要在并行任务中重叠。
4. 每个任务都必须同时写明三项：workDir（工作目录，必须等于当前工作目录）、prompt（明确具体的工作任务、方法、约束与交付格式）和 expectedResult（最终期望得到的结果，必须具体、可验收）。prompt 必须自包含，使用标准 Markdown。
5. **真执行，禁止空转**：当用户要求改造/新增/修复/实现/优化代码或功能时，拆出的任务必须是可以动手完成的工程任务，prompt 中明确要求执行者直接读取和编辑真实源码、在 workDir 中落地修改、并实际运行相关构建/类型检查/测试命令验证。禁止把“输出方案/输出改造文档/写建议/分析清单/让用户自己改”作为实现类任务的最终交付，更不得把所有实现任务都写成研究或文档任务。只有用户明确要求仅分析、评估或写文档时，才允许纯只读任务。分析和建议文档不能冒充代码修复。
   **requiresEdit 标记**：每个任务必须如实提供布尔字段 requiresEdit；真正要写入源码/配置的实现任务为 true，纯调研、评审、只读验证或写报告为 false。实现类任务至少有一个 requiresEdit: true，禁止把实现任务标成 false 来规避施工。实现任务要按可独立完成、可验证的交付拆分，单个任务不要包揽多个大模块；但也不要拆出纯凑数的步骤。标记为 true 的任务会获得充足的执行预算并接受真实改动校验，只有真正修改源码并验证通过才算完成。
6. mode 通常用 workspace-write；只读分析用 read-only；只有任务确需安装依赖、编译打包、部署、重启服务等本机命令时才用 danger-full-access（若上面有 Bot 统一权限说明，则按统一权限执行）；
7. 不要输出评审或汇总任务，系统会在全部任务完成后自动追加“跨智能体评审 / 交叉验证”和“最终汇总定稿”节点；评审必须核对是否真实落地并验证，若只写了方案没有修改源码，必须明确指出并退回；
8. 当前工作目录：${workDir || '未设置'}；
9. 共享变量：
${varsText}

用户任务：
${input || '（未提供输入，请根据工作流名称合理规划）'}${vulnTask ? `

【漏洞扫描专项要求】
当前是代码安全漏洞扫描任务，必须针对工作目录 ${workDir || '（必须由用户提供的代码目录）'} 拆解只读扫描子任务：
- 每个子任务 mode 必须为 readonly，并在 prompt 中明确要求 agent 使用只读文件工具读取真实源码后输出结构化漏洞清单；
- 每个子任务 prompt 必须要求输出 9 列漏洞表：| 编号 | 级别 | 类别 | 问题标题 | 规范依据 | 问题描述与影响 | 证据位置（文件:行） | 整改建议 | 属性 |，级别仅使用 高/中/低/提示；
- 禁止以“请提供仓库路径/工作目录”为任务目标，不得输出只有方法论或流程说明的结果；
- 任务应覆盖 SAST、SCA 依赖组件、敏感信息与配置、前端运行时、构建部署供应链等专项（数量不超过 ${maxNodes} 个，互相独立可并行）。` : ''}`
}

function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

export function parseSupervisorPlan(raw: string, maxNodes: number, fallbackAgent: AgentKey, allowedAgents?: AgentKey[]): SupervisorPlan {
  const text = String(raw || '').trim()
  const candidates: string[] = []
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let fm: RegExpExecArray | null
  while ((fm = fenceRe.exec(text))) candidates.push(fm[1].trim())
  const objText = extractJsonObject(text)
  if (objText) candidates.push(objText)
  candidates.push(text)
  let parsed: unknown
  let ok = false
  for (const cand of candidates) {
    try {
      parsed = JSON.parse(cand)
      ok = true
      break
    } catch {
      // try next candidate
    }
  }
  if (!ok) throw new AppError('SUPERVISOR_PLAN_INVALID', '主管规划结果不是合法 JSON，请检查主管模型输出或更换主管模型')
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  const arrRaw = Array.isArray(parsed) ? parsed : obj && Array.isArray(obj.tasks) ? obj.tasks : null
  if (!arrRaw || arrRaw.length === 0) {
    throw new AppError('SUPERVISOR_PLAN_INVALID', '主管规划未返回 tasks 任务列表')
  }
  const max = Math.max(1, Math.min(10, maxNodes || 6))
  const allowed = allowedAgents && allowedAgents.length ? allowedAgents.filter((k) => k in AGENTS) : null
  const fallback = allowed ? (allowed.includes(fallbackAgent) ? fallbackAgent : allowed[0]) : fallbackAgent
  const tasks: SupervisorTask[] = []
  arrRaw.slice(0, max).forEach((rawTask, idx) => {
    const t = rawTask && typeof rawTask === 'object' ? (rawTask as Record<string, unknown>) : {}
    const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim().slice(0, 60) : `子任务 ${idx + 1}`
    const promptRaw = typeof t.prompt === 'string' && t.prompt.trim() ? t.prompt.trim() : typeof t.description === 'string' ? t.description.trim() : ''
    const modeRaw = typeof t.mode === 'string' ? t.mode.trim() : ''
    const mode = parseRunModeKey(modeRaw) || DEFAULT_RUN_MODE
    let timeoutSec: number | undefined
    if (t.timeoutSec !== undefined && t.timeoutSec !== null && String(t.timeoutSec) !== '') {
      const n = Number(t.timeoutSec)
      if (Number.isFinite(n) && n >= 5 && n <= 3600) timeoutSec = Math.round(n)
    }
    const rawAgentKey = normalizeAgentKey(t.agentKey ?? t.agent, fallback)
    const expectedRaw = t.expectedResult ?? t.expected_result ?? t.deliverable
    const dependsRaw = Array.isArray(t.dependsOn) ? t.dependsOn : Array.isArray(t.depends_on) ? t.depends_on : []
    const requiresRaw = t.requiresEdit ?? t.requires_edit
    const requiresEdit = typeof requiresRaw === 'boolean' ? requiresRaw : typeof requiresRaw === 'string' ? /^(?:true|yes|1)$/i.test(requiresRaw.trim()) : undefined
    tasks.push({
      id: typeof t.id === 'string' && t.id.trim() ? t.id.trim().slice(0, 40) : `task-${idx + 1}`,
      name,
      agentKey: allowed && !allowed.includes(rawAgentKey) ? fallback : rawAgentKey,
      model: typeof t.model === 'string' ? t.model.trim() || undefined : undefined,
      mode,
      prompt: promptRaw || name,
      workDir: typeof t.workDir === 'string' ? t.workDir.trim() || undefined : undefined,
      expectedResult: typeof expectedRaw === 'string' && expectedRaw.trim() ? expectedRaw.trim().slice(0, 1200) : undefined,
      requiresEdit,
      parallelGroup: typeof t.parallelGroup === 'string' ? t.parallelGroup.trim() || undefined : undefined,
      dependsOn: dependsRaw.map((x) => String(x).trim()).filter(Boolean),
      fileScope: normalizeScopes(Array.isArray(t.fileScope) ? t.fileScope.map(String) : undefined),
      timeoutSec
    })
  })
  const ids = new Set(tasks.map((t) => t.id || ''))
  for (const task of tasks) {
    const deps = Array.from(new Set((task.dependsOn || []).filter((id) => id !== task.id && ids.has(id))))
    if (deps.length) task.dependsOn = deps
    else delete task.dependsOn
    // 兼容旧主管未显式返回 requiresEdit 的计划：从任务说明与验收要求推断是否必须落地源码。
    if (task.requiresEdit === undefined) {
      task.requiresEdit = instructionRequiresCodeChange(`${task.name}\n${task.prompt}\n${task.expectedResult || ''}`)
    }
  }
  return {
    summary: obj && typeof obj.summary === 'string' ? obj.summary.trim() : undefined,
    tasks
  }
}

function normalizeStep(s: WorkflowStep, idx: number): WorkflowStep {
  if (s.kind === 'release' && !__DAWNSTACK_LOCAL_RELEASE__) {
    throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点类型不受支持`)
  }
  const kind: 'agent' | 'approval' | 'release' =
    s.kind === 'approval' ? 'approval' : __DAWNSTACK_LOCAL_RELEASE__ && s.kind === 'release' ? 'release' : 'agent'
  const agentKey = kind === 'release' && !(s.agentKey in AGENTS) ? 'deveco' : s.agentKey
  if (!(agentKey in AGENTS)) throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点的 Agent 无效`)
  const promptTemplate =
    (s.promptTemplate || '').trim() ||
    (kind === 'approval' ? '请确认是否继续执行' : __DAWNSTACK_LOCAL_RELEASE__ && kind === 'release' ? '发布新版本' : '')
  if (!promptTemplate) throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点缺少提示词模板`)
  const modeRaw = String(s.mode || '').trim()
  const mode = modeRaw ? parseRunModeKey(modeRaw) : DEFAULT_RUN_MODE
  if (!mode) throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点的运行模式无效：${modeRaw}`)
  let timeoutSec: number | undefined
  if (s.timeoutSec !== undefined && s.timeoutSec !== null && String(s.timeoutSec) !== '') {
    const n = Number(s.timeoutSec)
    if (!Number.isFinite(n) || n < 5 || n > 3600) {
      throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点的超时时间需为 5～3600 秒`)
    }
    timeoutSec = Math.round(n)
  }
  let loopCount: number | undefined
  if (s.loopCount !== undefined && s.loopCount !== null && String(s.loopCount) !== '') {
    const n = Number(s.loopCount)
    if (!Number.isFinite(n) || n < 1 || n > 10) throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点的循环次数需为 1～10`)
    loopCount = Math.round(n)
  }
  let retryCount: number | undefined
  if (s.retryCount !== undefined && s.retryCount !== null && String(s.retryCount) !== '') {
    const n = Number(s.retryCount)
    if (!Number.isFinite(n) || n < 0 || n > 5) throw new AppError('INVALID_INPUT', `第 ${idx + 1} 个节点的重试次数需为 0～5`)
    retryCount = Math.round(n)
  }
  const onError = s.onError === 'continue' ? 'continue' : 'abort'
  let release: ReleaseNodeConfig | undefined
  if (__DAWNSTACK_LOCAL_RELEASE__ && kind === 'release') {
    const raw = s.release || {}
    const scope = raw.scope === 'full' || raw.scope === 'incremental' || raw.scope === 'both' ? raw.scope : 'both'
    // 多产品：未选择时留空（绝不默认全选）；多平台：未选择时也不写入，运行时按默认全平台处理（等价历史行为）。
    const pickedProducts = normalizeReleaseProducts(raw.products)
    const pickedPlatforms = Array.isArray(raw.platforms) && raw.platforms.length > 0 ? normalizeReleasePlatforms(raw.platforms) : []
    // 多工程源码目录：去空、限长（与 IPC schema 上限一致）、去重，保持勾选顺序。
    const pickedRepoDirs: string[] = []
    for (const item of Array.isArray(raw.repoDirs) ? raw.repoDirs : []) {
      const dir = String(item ?? '').trim().slice(0, 1000)
      if (!dir || pickedRepoDirs.includes(dir)) continue
      pickedRepoDirs.push(dir)
    }
    const pickedProductRepos: Array<{ productId?: string; repoDir: string }> = []
    for (const item of Array.isArray(raw.productRepos) ? raw.productRepos : []) {
      if (!item || typeof item !== 'object') continue
      const repoDir = String(item.repoDir ?? '').trim().slice(0, 1000)
      if (!repoDir) continue
      const productId = String(item.productId ?? '').trim().slice(0, 64)
      pickedProductRepos.push(productId ? { productId, repoDir } : { repoDir })
    }
    release = {
      scope,
      version: (raw.version || '').trim().slice(0, 40) || undefined,
      notes: (raw.notes || '').trim().slice(0, 12000) || undefined,
      repoDir: (raw.repoDir || '').trim().slice(0, 1000) || undefined,
      products: pickedProducts.length > 0 ? pickedProducts : undefined,
      platforms: pickedPlatforms.length > 0 ? pickedPlatforms : undefined,
      // 多工程源码目录：归一化（去空、限长、去重），未配置时保持 undefined（旧单目录路径行为不变）。
      repoDirs: pickedRepoDirs.length > 0 ? pickedRepoDirs : undefined,
      productRepos: pickedProductRepos.length > 0 ? pickedProductRepos : undefined
    }
  }
  return {
    id: s.id || newId('step'),
    name:
      (s.name || '').trim() ||
      (kind === 'approval'
        ? `审批节点 ${idx + 1}`
        : __DAWNSTACK_LOCAL_RELEASE__ && kind === 'release'
          ? `发布版本节点 ${idx + 1}`
          : `节点 ${idx + 1}`),
    agentKey,
    promptTemplate,
    model: s.model?.trim() || undefined,
    mode,
    workDir: s.workDir?.trim() || undefined,
    expectedResult: s.expectedResult?.trim() || undefined,
    parallelGroup: s.parallelGroup?.trim() || undefined,
    timeoutSec,
    kind,
    release,
    condition: s.condition?.trim() || undefined,
    fileScope: normalizeScopes(s.fileScope),
    loopCount,
    loopUntil: s.loopUntil?.trim() || undefined,
    retryCount,
    onError,
    dependsOn: Array.isArray(s.dependsOn) ? Array.from(new Set(s.dependsOn.map((x) => String(x).trim()).filter(Boolean))) : undefined
  }
}

function normalizeSchedule(input?: WorkflowSchedule): WorkflowSchedule | undefined {
  if (!input) return undefined
  const mode = input.mode === 'daily' ? 'daily' : 'interval'
  let intervalMinutes: number | undefined
  if (mode === 'interval') {
    const n = Number(input.intervalMinutes)
    if (!Number.isFinite(n) || n < 1 || n > 1440) throw new AppError('INVALID_INPUT', '定时间隔需为 1～1440 分钟')
    intervalMinutes = Math.round(n)
  }
  let dailyTime: string | undefined
  if (mode === 'daily') {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(input.dailyTime || '').trim())
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new AppError('INVALID_INPUT', '每日定时时间格式应为 HH:mm')
    dailyTime = `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`
  }
  return {
    enabled: !!input.enabled,
    mode,
    intervalMinutes,
    dailyTime,
    input: typeof input.input === 'string' ? input.input.slice(0, 4000) : ''
  }
}

function clampInt(n: number, min: number, max: number): number {
  const v = Number.isFinite(n) ? Math.round(n) : min
  return Math.max(min, Math.min(max, v))
}

function normalizeScopes(scopes?: string[]): string[] {
  if (!Array.isArray(scopes)) return []
  const out: string[] = []
  for (const raw of scopes) {
    const s = String(raw ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .toLowerCase()
    if (s && !out.includes(s)) out.push(s)
  }
  return out.slice(0, 50)
}

/** 简单的路径/glob 范围冲突判断：相同、前缀目录、通配符前缀重叠均视为冲突 */
export function scopesOverlap(a: string, b: string): boolean {
  const norm = (v: string): string => v.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase().replace(/\*+.*$/, '').replace(/\/+$/, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  if (x === y) return true
  if (x.startsWith(y + '/') || y.startsWith(x + '/')) return true
  if (x.startsWith(y) || y.startsWith(x)) return true
  return false
}

/** 条件表达式判断（在模板渲染后对上一步输出求值） */
export function evalStepCondition(exprRaw: string, prev: string): boolean {
  const expr = String(exprRaw || '').trim()
  if (!expr) return true
  const lower = expr.toLowerCase()
  const value = String(prev || '')
  if (lower === 'true' || lower === '1' || lower === 'yes') return true
  if (lower === 'false' || lower === '0' || lower === 'no') return false
  if (lower === 'nonempty') return value.trim().length > 0
  if (lower === 'empty') return value.trim().length === 0
  const colon = expr.indexOf(':')
  if (colon > 0) {
    const op = expr.slice(0, colon).trim().toLowerCase()
    const arg = expr.slice(colon + 1)
    if (op === 'contains') return value.includes(arg)
    if (op === 'not_contains') return !value.includes(arg)
    if (op === 'equals') return value.trim() === arg.trim()
    if (op === 'not_equals') return value.trim() !== arg.trim()
    if (op === 'starts_with') return value.trim().startsWith(arg.trim())
    if (op === 'ends_with') return value.trim().endsWith(arg.trim())
    if (op === 'regex') {
      try {
        return new RegExp(arg, 'i').test(value)
      } catch {
        return false
      }
    }
  }
  return value.trim().length > 0
}

function isGitWorkTree(dir: string): boolean {
  try {
    if (!fs.existsSync(path.join(dir, '.git'))) return false
    const res = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
    return res.status === 0 && String(res.stdout || '').trim() === 'true'
  } catch {
    return false
  }
}

function removeDirSafe(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

const WORKSPACE_SKIP_DIRS = new Set(['.git', 'node_modules', '.dawnstack', 'dawnstack-patches', 'dawnstack-output', '.idea', '.vscode', 'dist', 'out', 'build'])

function copyWorkspace(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory() && WORKSPACE_SKIP_DIRS.has(entry.name)) continue
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) copyWorkspace(s, d)
    else if (entry.isFile()) {
      try {
        fs.copyFileSync(s, d)
      } catch {
        // skip locked files
      }
    }
  }
}

function listWorkspaceFiles(root: string, prefix = '', out: string[] = []): string[] {
  if (!fs.existsSync(root)) return out
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (WORKSPACE_SKIP_DIRS.has(entry.name)) continue
      listWorkspaceFiles(full, rel, out)
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

function compareWorkspaceFiles(baselineDir: string, workDir: string): string[] {
  const baseFiles = new Set(listWorkspaceFiles(baselineDir))
  const workFiles = new Set(listWorkspaceFiles(workDir))
  const changed: string[] = []
  for (const rel of new Set([...baseFiles, ...workFiles])) {
    const b = path.join(baselineDir, rel)
    const w = path.join(workDir, rel)
    const bExists = fs.existsSync(b)
    const wExists = fs.existsSync(w)
    if (!bExists && wExists) changed.push(rel)
    else if (bExists && !wExists) changed.push(rel)
    else if (bExists && wExists) {
      try {
        if (!fs.readFileSync(b).equals(fs.readFileSync(w))) changed.push(rel)
      } catch {
        changed.push(rel)
      }
    }
  }
  return changed
}

function backupFiles(baseDir: string, backupDir: string, relFiles: string[]): void {
  fs.mkdirSync(backupDir, { recursive: true })
  const manifestPath = path.join(backupDir, 'manifest.json')
  let manifest: { rel: string; existed: boolean }[] = []
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { rel: string; existed: boolean }[]
    } catch {
      manifest = []
    }
  }
  const known = new Set(manifest.map((m) => m.rel))
  for (const rel of relFiles) {
    if (!rel || known.has(rel)) continue
    const src = path.join(baseDir, rel)
    const existed = fs.existsSync(src)
    manifest.push({ rel, existed })
    known.add(rel)
    if (existed) {
      const dest = path.join(backupDir, 'files', rel)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      try {
        fs.copyFileSync(src, dest)
      } catch {
        // ignore
      }
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
}

function buildConflictReport(run: WorkflowRun, st: WorkflowRun['steps'][number], files: string[], extra: string): string {
  return [
    `# 合并冲突：步骤 ${st.index + 1} · ${st.name}`,
    '',
    `- 工作流：${run.workflowName}`,
    `- 目标工程：${st.baseWorkDir || '-'}`,
    `- 隔离工作区：${st.isolatedWorkDir || '-'}`,
    `- 冲突文件：${files.join('、') || '未知'}`,
    `- Diff：\`${st.diffPath || '-'}\``,
    '',
    extra,
    '',
    '请人工对比 Diff / 隔离工作区与目标工程后手动合并；合并失败的步骤未覆盖目标文件。'
  ].join('\n')
}

function buildRunReportMarkdown(run: WorkflowRun): string {
  const lines: string[] = []
  lines.push(`# 工作流运行报告：${run.workflowName}`, '')
  lines.push(`- 运行 ID：${run.id}`)
  lines.push(`- 编排模式：${run.mode === 'supervisor' ? '主管自动调度' : '固定流程'}`)
  lines.push(`- 状态：${run.status}`)
  lines.push(`- 开始时间：${new Date(run.startedAt).toLocaleString('zh-CN')}`)
  lines.push(`- 结束时间：${run.finishedAt ? new Date(run.finishedAt).toLocaleString('zh-CN') : '-'}`)
  if (run.error) lines.push(`- 错误：${run.error}`)
  lines.push('', '## 任务输入', '', run.input || '（空）', '')
  const varKeys = Object.keys(run.variables || {})
  if (varKeys.length) {
    lines.push('## 共享变量', '')
    for (const k of varKeys) lines.push(`- **${k}**：${run.variables![k]}`)
    lines.push('')
  }
  if (run.supervisorPlan) {
    lines.push('## 主管拆解计划', '')
    if (run.supervisorPlan.summary) lines.push(run.supervisorPlan.summary, '')
    run.supervisorPlan.tasks.forEach((t, i) => {
      lines.push(`${i + 1}. **${t.name}**（${AGENTS[t.agentKey]?.name || t.agentKey}${t.parallelGroup ? ` · 并行组：${t.parallelGroup}` : ''}）`)
    })
    lines.push('')
  }
  const roleText: Record<string, string> = { worker: '执行', supervisor: '主管', reviewer: '评审', summary: '汇总', approval: '审批' }
  const statusText: Record<string, string> = { pending: '待执行', running: '执行中', waiting_approval: '等待审批', success: '成功', error: '失败', stopped: '已停止', skipped: '已跳过' }
  lines.push('## 节点执行结果', '')
  for (const st of run.steps) {
    lines.push(`### 步骤 ${st.index + 1} · ${st.name}（${AGENTS[st.agentKey]?.name || st.agentKey} · ${roleText[st.role || 'worker'] || '执行'}）`, '')
    lines.push(`- 状态：${statusText[st.status] || st.status}${st.error ? ` · ${st.error}` : ''}`)
    lines.push(`- 模型：${st.model || '默认'} · 模式：${getRunMode(st.mode).name}${st.totalTokens ? ` · Token：${st.totalTokens}` : ''}${st.durationMs ? ` · 耗时：${Math.round(st.durationMs / 1000)}s` : ''}`)
    if (st.workDir) lines.push(`- 工作目录：${st.workDir}`)
    if (st.isolation && st.isolation !== 'none') lines.push(`- 工程隔离：${st.isolation === 'worktree' ? 'Git Worktree' : '目录副本'} · 合并状态：${st.mergeStatus || '-'}${st.changedFiles?.length ? ` · 变更文件：${st.changedFiles.join('、')}` : ''}`)
    lines.push('', (st.output || '').slice(0, 20000) || '（无输出）', '')
  }
  if (run.integration && run.integration.status !== 'not_applicable') {
    lines.push('## 工程合并与冲突', '')
    lines.push(`- 合并状态：${run.integration.status}`)
    if (run.integration.conflictedFiles?.length) lines.push(`- 冲突文件：${run.integration.conflictedFiles.join('、')}`)
    if (run.integration.rolledBackAt) lines.push(`- 回滚时间：${new Date(run.integration.rolledBackAt).toLocaleString('zh-CN')}`)
    for (const s of run.integration.mergedSteps || []) {
      lines.push(`- 步骤 ${s.stepIndex + 1} ${s.stepName}：${s.applied ? '已合并' : s.conflicts?.length ? '存在冲突' : '未合并'}${s.files?.length ? `（${s.files.join('、')}）` : ''}`)
    }
    lines.push('')
  }
  if (run.artifacts?.length) {
    lines.push('## 共享产物', '')
    for (const a of run.artifacts) lines.push(`- [${a.kind}] ${a.name}：\`${a.path}\`${a.summary ? ` — ${a.summary}` : ''}`)
    lines.push('')
  }
  return lines.join('\n')
}

function escapeHtml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function buildStepDocumentMarkdown(run: WorkflowRun, st: WorkflowRun['steps'][number]): string {
  const roleText: Record<string, string> = { worker: '执行节点', supervisor: '主管规划', reviewer: '评审 / 交叉验证', summary: '最终汇总', approval: '人工审批' }
  const statusText: Record<string, string> = { pending: '待执行', running: '执行中', waiting_approval: '等待审批', success: '成功', error: '失败', stopped: '已停止', skipped: '已跳过' }
  const lines: string[] = []
  lines.push(`# ${run.workflowName} · 步骤 ${st.index + 1}：${st.name}`, '')
  lines.push(`> 所属工作流：${run.workflowName}　|　运行 ID：${run.id}　|　导出时间：${new Date().toLocaleString('zh-CN')}`, '')
  lines.push('## 基本信息', '')
  lines.push(`- **步骤名称**：${st.name}`)
  lines.push(`- **节点角色**：${roleText[st.role || 'worker'] || '执行节点'}`)
        lines.push(`- **执行智能体**：${st.kind === 'approval' ? '人工审批' : __DAWNSTACK_LOCAL_RELEASE__ && st.kind === 'release' ? '发布版本' : AGENTS[st.agentKey]?.name || st.agentKey}`)
  lines.push(`- **执行状态**：${statusText[st.status] || st.status}`)
  lines.push(`- **模型**：${st.model || '默认'}`)
  lines.push(`- **运行模式**：${getRunMode(st.mode).name}`)
  if (st.parallelGroup) lines.push(`- **并行分组**：${st.parallelGroup}`)
  if (st.workDir) lines.push(`- **工作目录**：\`${st.workDir}\``)
  if (st.durationMs) lines.push(`- **耗时**：${(st.durationMs / 1000).toFixed(1)} 秒`)
  if (st.totalTokens) lines.push(`- **Token 用量**：${st.totalTokens}（输入 ${st.promptTokens || 0} / 输出 ${st.completionTokens || 0}）`)
  if (st.attempts && st.attempts > 1) lines.push(`- **尝试次数**：${st.attempts}`)
  if (st.startedAt) lines.push(`- **开始时间**：${new Date(st.startedAt).toLocaleString('zh-CN')}`)
  if (st.finishedAt) lines.push(`- **结束时间**：${new Date(st.finishedAt).toLocaleString('zh-CN')}`)
  if (st.sessionId) lines.push(`- **关联会话**：\`${st.sessionId}\``)
  if (st.error) lines.push(`- **错误信息**：${st.error}`)
  lines.push('', '## 任务内容', '', st.prompt || '（未记录提示词）', '')
  lines.push('## 输出文档', '', st.output || '（无输出）', '')
  if (st.changedFiles && st.changedFiles.length > 0) {
    lines.push('## 变更文件', '')
    for (const f of st.changedFiles) lines.push(`- \`${f}\``)
    lines.push('')
  }
  if (st.diffPath) lines.push('## Diff 文件', '', `- \`${st.diffPath}\``, '')
  return lines.join('\n')
}

export function buildReportHtml(run: WorkflowRun, markdown: string): string {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true })
  // 禁用 Markdown 图片：模型输出/导入模板中的远程图片会在隐藏导出窗口被自动请求（可外带数据或探测内网）。
  md.disable('image')
  const body = md.render(markdown)
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'none'; style-src 'unsafe-inline'"><meta name="referrer" content="no-referrer"><title>${escapeHtml(run.workflowName)} - 运行报告</title><style>
body{font-family:"Microsoft YaHei","PingFang SC",sans-serif;font-size:11pt;line-height:1.75;color:#1f2937;margin:24px;max-width:900px}
h1{font-size:20pt;color:#0b4f49;border-bottom:2px solid #0f766e;padding-bottom:6px}
h2{font-size:14pt;color:#0b5e57;border-left:4px solid #0f766e;padding-left:8px;margin-top:20px}
h3{font-size:12pt;color:#1f2530;margin-top:14px}
table{border-collapse:collapse;width:100%;margin:8px 0}
th,td{border:1px solid #d8e2e8;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#e9f4f2;color:#0b4f49}
code{background:#eef5f4;color:#0b5e57;padding:1px 4px;border-radius:3px;font-family:Consolas,monospace;font-size:9.5pt}
pre{background:#f6f8fa;border:1px solid #d8e2e8;border-radius:6px;padding:10px;white-space:pre-wrap}
blockquote{border-left:3px solid #0f766e;margin:8px 0;padding:4px 10px;color:#5b6472;background:#f3faf8}
</style></head><body>${body}</body></html>`
}
