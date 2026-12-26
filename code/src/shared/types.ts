export type AgentKey =
  | 'deveco'
  | 'kimi'
  | 'workbuddy'
  | 'hermes'
  | 'deepseek'
  | 'opencode'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'copilot'
  | 'cursor'
  | 'grok'
  | 'aider'
  | 'qwen'
  | 'doubao'
  | 'glm'
  | 'comate'
  | 'spark'
  | 'hunyuan'
  | 'minimax'

export type MessageRole = 'user' | 'assistant'
export type MessageStatus = 'running' | 'success' | 'error' | 'stopped' | 'interrupted'

export interface AgentInstallSpec {
  /** npm：安装到 node_modules/.bin；uv：uv tool install；shim：生成本地预置启动器 */
  kind: 'npm' | 'uv' | 'shim'
  package?: string
  bin: string
  version?: string
}

export interface AgentManifest {
  key: AgentKey
  name: string
  short: string
  description: string
  /** 已从预置列表移除、但需要继续展示历史会话的引擎 */
  legacy?: boolean
  /** 品牌色渐变，用于界面头像 */
  gradient: string
  models: string[]
  defaultModel: string
  /** 本机 CLI 可执行文件名（用于检测与启动） */
  command: string
  /** CLI 常见安装路径（Windows / macOS） */
  commonPaths: string[]
  /** 预置应用型 Agent：始终在线并以内置模拟引擎运行（不直接 spawn 该 GUI 应用） */
  simulatedOnly?: boolean
  /** 一键下载安装配方（未检测到本机 CLI 时使用） */
  install?: AgentInstallSpec
  /** 随安装包预置引擎目录内的可执行文件相对路径（如 WorkBuddy.exe / opencode.exe） */
  bundleBin?: string
}

export interface AgentStatus {
  key: AgentKey
  online: boolean
  version?: string
  path?: string
  reason?: string
  hint?: string
  /** 开发演示模式：未检测到真实 CLI 时以模拟引擎运行 */
  simulated?: boolean
  checkedAt: number
}

export interface Session {
  id: string
  /** 归属的本地登录账号（username）；统计节点只汇总该账号的会话。旧数据在首次登录本版本时迁移。 */
  owner?: string
  agentKey: AgentKey
  title: string
  model: string
  mode: string
  pinned: boolean
  unread: number
  createdAt: number
  updatedAt: number
  lastMessageAt: number
  lastPreview: string
  /** 会话工作目录（可选） */
  workDir?: string
  running?: boolean
}

export interface ProcessStep {
  id: string
  seq: number
  type: 'think' | 'tool'
  title: string
  detail: string
  durationMs: number
  ok: boolean
}

export interface Message {
  id: string
  sessionId: string
  seq: number
  role: MessageRole
  content: string
  model?: string
  status: MessageStatus
  thinkCount: number
  callCount: number
  durationMs: number
  errorMsg?: string
  steps?: ProcessStep[]
  createdAt: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  /** user attachments (files/images) of this message; assistants do not have them */
  attachments?: AttachmentRef[]
}

export interface StatsDailyPoint {
  date: string
  label: string
  sessions: number
  messages: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface StatsAgentRow {
  agentKey: AgentKey
  sessions: number
  messages: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface StatsModelRow {
  model: string
  messages: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface StatsSessionRow {
  id: string
  title: string
  agentKey: AgentKey
  model: string
  messageCount: number
  totalTokens: number
  updatedAt: number
}

export interface StatsOverview {
  generatedAt: number
  sessions: number
  activeSessions: number
  agentsUsed: number
  userMessages: number
  assistantMessages: number
  totalMessages: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  thinkCount: number
  callCount: number
  totalDurationMs: number
  daily: StatsDailyPoint[]
  byAgent: StatsAgentRow[]
  byModel: StatsModelRow[]
  recentSessions: StatsSessionRow[]
}

export interface NotificationItem {
  id: string
  type: 'ok' | 'info' | 'err'
  title: string
  /** 消息详情（可选，旧数据可能为空） */
  detail?: string
  read: boolean
  createdAt: number
}

export interface CloudSettings {
  enabled: boolean
  baseUrl: string
  autoSync: boolean
}

export interface CloudSyncState {
  autoSync: boolean
  loggedIn: boolean
  lastSyncAt: number
  lastError: string
  pending: boolean
  cursor: number
  syncing: boolean
}

export interface WechatShareResult {
  status: 'ready' | 'need_login' | 'not_installed' | 'error'
  copied: boolean
  detected: boolean
  launched: boolean
  message?: string
}

export type ThemePreference = 'system' | 'light' | 'dark'
export type BackgroundMode = 'default' | 'color' | 'image'

export interface AuthUser {
  username: string
  displayName: string
}

/** 自定义大模型（OpenAI 兼容 Chat Completions 接口直连） */
export type CustomModelProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama'

export interface CustomModelConfig {
  id: string
  name: string
  /** 发送给接口的 model 字段，例如 deepseek-chat / qwen-plus */
  modelId: string
  /** OpenAI 兼容接口地址，例如 https://api.deepseek.com/v1 */
  baseUrl: string
  apiKey: string
  /** 适用的 Agent；空数组表示全部 Agent 均可选择 */
  agentKeys: AgentKey[]
  createdAt: number
  /** 是否启用；缺省视为启用。停用后保留配置与密钥，但不再出现在新建会话、编排和默认模型的模型选择器中 */
  enabled?: boolean
  /** 输入单价：元 / 百万 tokens（用于成本估算，可选） */
  inputPricePerM?: number
  /** 输出单价：元 / 百万 tokens（用于成本估算，可选） */
  outputPricePerM?: number
  /** 接口协议类型，默认 openai（OpenAI 兼容 /chat/completions） */
  protocol?: CustomModelProtocol
  /**
   * 仅运行时状态：API Key 在本机是否可用（不持久化）。
   * - ok：已解密或明文可用
   * - missing：未填写
   * - undecryptable：密文由其他电脑 / 系统用户的安全存储加密，本机无法解密，需要重新输入原始 API Key
   */
  apiKeyState?: 'ok' | 'missing' | 'undecryptable'
}

export interface Settings {
  defaultModelBehavior: 'perSession' | 'global'
  notifyOnComplete: boolean
  logRetentionDays: number
  customAgentPaths: Partial<Record<AgentKey, string>>
  demoMode: boolean
  cloud: CloudSettings
  theme: ThemePreference
  /** 界面整体缩放（0.8 - 1.3），对所有主界面与弹窗生效 */
  uiScale: number
  customModels: CustomModelConfig[]
  /** 新建会话默认模型；空字符串表示自动（优先使用首个适用的自定义大模型） */
  newSessionModel: string
  /** 按引擎分别配置的新建会话默认模型；未配置时回退 newSessionModel / 引擎预置默认模型 */
  engineDefaultModels: Partial<Record<AgentKey, string>>
  /** 按引擎控制新建会话是否自动继承默认模型（缺省为 true） */
  engineModelInherit: Partial<Record<AgentKey, boolean>>
  /** 按引擎配置的临时切换回退模型 */
  engineFallbackModels: Partial<Record<AgentKey, string>>
  /** 新建会话首选的引擎 */
  preferredNewSessionEngine?: AgentKey
  /** 新建会话默认开启独立上下文 */
  independentContextDefault: boolean
  /** 消息通知面板宽度（px） */
  notifyPanelWidth: number
  /** 消息通知面板最大高度（px） */
  notifyPanelHeight: number
  /** 主题背景：默认 / 纯色 / 图片 */
  bgMode: BackgroundMode
  /** 自定义背景色（#rrggbb） */
  bgColor: string
  /** 自定义背景图片（data URL） */
  bgImage: string
  /** 引擎一键下载安装目录 */
  agentInstallDir: string
  /** 更新清单 URL（JSON：version/notes/url/sha256） */
  updateFeedUrl: string
  /** 启动后自动检查更新 */
  autoCheckUpdate: boolean
  /** 自定义快捷键 */
  shortcutNewSession: string
  shortcutSearch: string
  shortcutToggleTheme: string
  shortcutOpenSettings: string
}

export interface CloudUser {
  id: number
  username: string
  displayName: string
  email?: string
}

export interface CloudStatus {
  enabled: boolean
  baseUrl: string
  loggedIn: boolean
  user?: CloudUser
  refreshTokenTtlOk?: boolean
}

export interface CloudTeam {
  id: number
  name: string
  ownerId: number
  role: string
  memberCount: number
  kbEditPolicy?: string
}

export interface CloudMember {
  userId: number
  username: string
  displayName: string
  role: string
  joinedAt?: string
}

export interface CloudSharedSession {
  id: number
  teamId: number
  sessionId: string
  title: string
  agentKey: string
  sharedBy: number
  createdAt?: string
  updatedAt?: string
  snapshot?: unknown
}

export interface CloudShareLink {
  id: number
  token: string
  sharedSessionId: number
  expiresAt?: string
  createdAt?: string
}

export interface CloudComment {
  id: number
  sharedSessionId: number
  messageId?: string
  authorId: number
  authorName: string
  content: string
  createdAt: string
}

export interface CloudAuditLog {
  id: number
  teamId: number
  actorId?: number
  actorName?: string
  action: string
  resourceType?: string
  resourceId?: string
  detail?: string
  ip?: string
  createdAt: string
}

export interface CloudSyncResult {
  cursor: number
  pushed: number
  conflicts: number
  pulled: number
  applied: number
  skipped: number
}

export interface AttachmentRef {
  name: string
  path?: string
  size?: number
  /** user-selected image attachment */
  kind?: 'image' | 'file'
  mime?: string
  /** small (<=8MB) bitmap preview passed to renderer / multimodal models; only for image attachments */
  dataUrl?: string
}

export interface SendInput {
  sessionId: string
  text: string
  attachments?: AttachmentRef[]
  model?: string
  mode?: string
  /** 内部调用可选：明确本次是否为实现类任务。缺省时按文本意图推断。 */
  requiresEdit?: boolean
  /** 内部调用可选：覆盖本次自定义模型工具循环的最大轮次。 */
  maxToolRounds?: number
  /** 工作流内部调用：不把大体积图片 dataUrl 重复写入每条节点消息（仍传给模型） */
  persistAttachments?: boolean
}

export interface BootstrapData {
  user: AuthUser | null
  agents: AgentManifest[]
  statuses: AgentStatus[]
  sessions: Session[]
  notifications: NotificationItem[]
  settings: Settings
  unread: number
  appVersion: string
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } }

/** 登录阶段自动更新进度（主进程 -> 登录窗口） */
export type UpdateProgressPhase =
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'preparing'
  | 'applying'
  | 'restarting'
  | 'latest'
  | 'error'

export interface UpdateProgressPayload {
  phase: UpdateProgressPhase
  version?: string
  message?: string
  /** 总进度 0-100 */
  percent?: number
  transferred?: number
  total?: number
  /** 自动更新失败时可手动下载的完整安装包地址 */
  fullDownloadUrl?: string
}

// ---------------- 发布版本（Git 仓库 → CI 构建 → 更新服务） ----------------

/** full：仅全量安装包；incremental：仅增量更新包；both：两者都发 */
export type ReleaseScope = 'full' | 'incremental' | 'both'
/** 正式发布平台：Windows x64 与 macOS aarch64（后续如需 linux 可扩展） */
export type ReleasePlatform = 'windows' | 'macos'
export type ReleaseRecordStatus = 'running' | 'paused' | 'success' | 'error' | 'interrupted' | 'cancelled'

export interface ReleaseLogLine {
  at: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface ReleaseArtifactSummary {
  name: string
  size?: number
  digest?: string
  downloadUrl?: string
}

export interface ReleaseRecord {
  id: string
  version: string
  tag: string
  repoDir: string
  branch: string
  commit?: string
  targetRepo: string
  scope: ReleaseScope
  status: ReleaseRecordStatus
  stage: string
  progress: number
  message: string
  logs: ReleaseLogLine[]
  error?: string
  releaseUrl?: string
  artifacts?: ReleaseArtifactSummary[]
  startedAt: number
  finishedAt?: number
  source?: 'page' | 'workflow'
  /** 发布任务续传所需的持久化上下文 */
  releaseNotes?: string
  changedFiles?: string[]
  afterPush?: boolean
  pausedAt?: number
  /** 需求1：本条记录所属产品 id（缺省=当前仓库单产品旧记录） */
  productId?: string
  /** 需求1：产品展示名，便于历史列表直接显示 */
  productName?: string
  /** 需求1：多产品批量发布时的批次标识，同批记录共享 */
  batchId?: string
  /** 需求2：本次发布选中的平台（缺省视为全平台） */
  platforms?: ReleasePlatform[]
  /**
   * 多工程源码目录发布时，本次记录涉及的全部源码目录（归一化、去重后的绝对路径）。
   * 缺省（不传）等价于旧行为：只使用 `repoDir` 单目录。
   */
  repoDirs?: string[]
  /** 每个产品对应的源码目录映射，便于历史列表与续传时还原多源码目录选择。 */
  productRepos?: Array<{ productId?: string; repoDir: string }>
}

export interface ReleaseRepoInfo {
  repoDir: string
  isGit: boolean
  branch: string
  headShort: string
  remoteUrl: string
  targetRepo: string
  packageVersion: string
  latestTag: string
  suggestedVersion: string
  dirtyCount: number
  requiredFilesOk: boolean
  problems: string[]
  existingNotes: string
  suggestedNotes: string
  runnerHint: string
}

export interface ReleaseRemoteRecord {
  tag: string
  version: string
  name: string
  publishedAt: string
  url: string
  notes: string
  prerelease: boolean
  draft: boolean
  assets: ReleaseArtifactSummary[]
  /** 该版本主发布流水线（release job）的耗时（毫秒），来自本机 Gitea Actions；无法获取时省略。 */
  durationMs?: number
  /** 流水线开始时间（ISO 字符串） */
  startedAt?: string
  /** 流水线结束时间（ISO 字符串） */
  finishedAt?: string
}

export interface ReleaseHistoryResult {
  repoDir: string
  records: ReleaseRecord[]
  remote: ReleaseRemoteRecord[]
  remoteError?: string
}

export interface ReleaseStartInput {
  repoDir?: string
  /**
   * 多工程源码目录选择（需求3）：与 `products` 一起使用，允许多个产品分布在不同的源码目录。
   * 缺省（不传或空数组）时按现有 `repoDir` 单目录路径执行，行为与现状完全等价。
   * 传了 `products` 且每个产品需要独立目录时，通过 `repoDirs` 或 `productRepos` 指定映射。
   */
  repoDirs?: string[]
  /**
   * 产品 id → 源码目录的显式映射（优先级高于 `repoDirs` 顺序匹配）。
   * 缺省时：单个产品用 `repoDirs[0]` / `repoDir`，多个产品按 `repoDirs` 顺序对应 `products` 顺序。
   */
  productRepos?: Array<{ productId?: string; repoDir: string }>
  version?: string
  scope?: ReleaseScope
  notes?: string
  source?: 'page' | 'workflow'
  /** 产品 id 列表（取自内置产品登记表）；缺省=单仓库路径 */
  products?: string[]
  /** 需求2：目标平台；缺省=['windows','macos'] */
  platforms?: ReleasePlatform[]
  /** 失败策略：默认 true（fail-fast），首个产品失败即终止批次 */
  stopOnError?: boolean
}

export interface ReleaseNodeConfig {
  /** 默认 both：同时发布全量安装包与增量更新包 */
  scope?: ReleaseScope
  /** 留空使用仓库检查得到的推荐版本 */
  version?: string
  /** 留空时使用已有发布说明或根据最近提交自动生成 */
  notes?: string
  /** 留空使用发布页保存的仓库 */
  repoDir?: string
  /**
   * 多工程源码目录选择：可同时勾选多个源码目录配置多产品发布。
   * 缺省（不传或空数组）时沿用 `repoDir` 单目录路径，行为与现状等价。
   */
  repoDirs?: string[]
  /** 产品 id → 源码目录的显式映射（可选，缺省按 `repoDirs` 顺序与 `products` 对应） */
  productRepos?: Array<{ productId?: string; repoDir: string }>
  /** 需求1：产品 id 列表；缺省=当前仓库单产品 */
  products?: string[]
  /** 需求2：目标平台；缺省=全平台 */
  platforms?: ReleasePlatform[]
}

// ---------------- 工作流编排（V1.3 本地编排 MVP） ----------------

export interface WorkflowStep {
  id: string
  name: string
  agentKey: AgentKey
  promptTemplate: string
  model?: string
  /** 节点运行模式：default / code / auto / readonly（缺省为 default） */
  mode?: string
  /** 节点独立工作目录（可选，覆盖工作流协作目录） */
  workDir?: string
  /** 该节点的最终期望交付/验收结果 */
  expectedResult?: string
  /** 该节点是否必须实际修改工程源码（实现类任务会获得更大的工具轮次预算与施工督导） */
  requiresEdit?: boolean
  /** 并行分组：相邻且同名分组（非空）的节点同时执行 */
  parallelGroup?: string
  /** 节点执行超时（秒，缺省 180） */
  timeoutSec?: number
  /** 节点类型：agent 普通 Agent 节点；approval 人工审批节点；release 发布版本节点 */
  kind?: 'agent' | 'approval' | 'release'
  /** 发布版本节点配置（kind = release 时生效） */
  release?: ReleaseNodeConfig
  /** 条件表达式（空表示始终执行）：nonempty / empty / contains:xxx / not_contains:xxx / equals:xxx / not_equals:xxx / true / false */
  condition?: string
  /** 文件范围声明（相对工作目录路径/glob，用于并行写入路径锁与冲突降低） */
  fileScope?: string[]
  /** 循环次数（1-10，默认 1） */
  loopCount?: number
  /** 循环提前终止条件：输出包含指定文本时停止 */
  loopUntil?: string
  /** 失败重试次数（0-5） */
  retryCount?: number
  /** 失败策略：abort 中止流程（默认）；continue 记录失败并继续后续节点 */
  onError?: 'abort' | 'continue'
  /** DAG 依赖的前置节点 id（任意依赖，不再局限于相邻并行分组） */
  dependsOn?: string[]
}

export type WorkflowMode = 'steps' | 'supervisor'
export type WorkflowStepRole = 'worker' | 'supervisor' | 'reviewer' | 'summary' | 'approval' | 'release'

export interface SupervisorConfig {
  /** 负责拆解任务与输出的主管 Agent */
  agentKey: AgentKey
  model?: string
  /** 交叉验证 / 方案评审 Agent */
  reviewerAgentKey: AgentKey
  reviewerModel?: string
  /** 最终汇总 Agent */
  aggregatorAgentKey: AgentKey
  aggregatorModel?: string
  /** 最多拆解子任务数（1-10，默认 6） */
  maxNodes?: number
  /** 主管 / 评审 / 汇总节点默认超时（秒） */
  timeoutSec?: number
  /** 可选：只允许把子任务分配给这些智能体（Bot 仅传入当前在线可用的智能体） */
  allowedAgents?: AgentKey[]
  /** Bot 统一指定：所有由本主管计划产生的节点强制使用该模型 */
  forcedModel?: string
  /** Bot 统一指定：所有节点强制使用该运行模式 */
  forcedMode?: string
}

export interface SupervisorTask {
  id?: string
  name: string
  agentKey: AgentKey
  model?: string
  mode?: string
  prompt: string
  workDir?: string
  /** 该子任务最终期望交付/验收的结果 */
  expectedResult?: string
  /** 该子任务是否必须直接修改源码。纯分析/评审/验证/写文档任务为 false。 */
  requiresEdit?: boolean
  parallelGroup?: string
  /** 依赖的前置任务 id；为空表示可独立并行执行 */
  dependsOn?: string[]
  timeoutSec?: number
  fileScope?: string[]
}

export interface SupervisorPlan {
  summary?: string
  tasks: SupervisorTask[]
}

export interface WorkflowSchedule {
  enabled: boolean
  /** interval：每 N 分钟；daily：每天 HH:mm */
  mode: 'interval' | 'daily'
  intervalMinutes?: number
  dailyTime?: string
  /** 定时触发时使用的输入内容 */
  input?: string
}

export interface Workflow {
  id: string
  name: string
  description: string
  /** steps = 固定节点编排；supervisor = 主管 Agent 动态拆解调度 */
  mode?: WorkflowMode
  supervisor?: SupervisorConfig
  /** 共享变量：提示词中通过 {{vars.xxx}} 引用 */
  variables?: Record<string, string>
  steps: WorkflowStep[]
  /** 协作工作目录：所有节点共享，作为 Agent 运行的 cwd */
  workDir?: string
  /** 工程协同隔离：none 不隔离；worktree 使用 git worktree（非 Git 自动目录副本）；copy 始终目录副本 */
  isolation?: 'none' | 'worktree' | 'copy'
  /** 合并前人工审核 Diff */
  mergeReview?: boolean
  /** 定时运行配置 */
  schedule?: WorkflowSchedule
  /** 上次定时触发时间戳 */
  lastScheduledAt?: number
  builtin?: boolean
  createdAt: number
  updatedAt: number
}

export type WorkflowStepStatus = 'pending' | 'running' | 'waiting_approval' | 'success' | 'error' | 'stopped' | 'skipped'

export type WorkflowArtifactKind = 'patch' | 'diff' | 'report' | 'summary' | 'conflict' | 'file'

export interface RunIntegrationStep {
  stepIndex: number
  stepName: string
  baseDir: string
  applied: boolean
  files: string[]
  conflicts?: string[]
}

export interface RunIntegration {
  mode: 'none' | 'worktree' | 'copy'
  status: 'not_applicable' | 'pending_review' | 'merged' | 'partial' | 'conflict' | 'rejected' | 'rolled_back'
  mergedSteps?: RunIntegrationStep[]
  conflictedFiles?: string[]
  backupRoot?: string
  rolledBackAt?: number
}

export interface WorkflowArtifact {
  id: string
  name: string
  kind: WorkflowArtifactKind
  path: string
  stepIndex?: number
  stepName?: string
  size?: number
  createdAt: number
  summary?: string
}

export interface WorkflowStepRun {
  index: number
  stepId: string
  name: string
  agentKey: AgentKey
  mode?: string
  model?: string
  workDir?: string
  parallelGroup?: string
  role?: WorkflowStepRole
  source?: 'workflow' | 'supervisor'
  kind?: 'agent' | 'approval' | 'release'
  prompt?: string
  /** 该节点等待的前置节点 id（主管动态规划） */
  dependsOn?: string[]
  /** 任务最终期望交付/验收的结果 */
  expectedResult?: string
  /** 本节点是否是必须实际修改工程源码的实现任务 */
  requiresEdit?: boolean
  sessionId?: string
  messageId?: string
  status: WorkflowStepStatus
  output: string
  error?: string
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  attempts?: number
  /** 发布版本节点：当前发布进度与阶段（运行中实时更新） */
  progress?: number
  stage?: string
  message?: string
  releaseId?: string
  baseWorkDir?: string
  isolatedWorkDir?: string
  isolation?: 'none' | 'worktree' | 'copy'
  diffPath?: string
  changedFiles?: string[]
  mergeStatus?: 'not_applicable' | 'pending' | 'merged' | 'conflict' | 'skipped'
  conflictFiles?: string[]
}

export interface WorkflowRun {
  id: string
  workflowId: string
  workflowName: string
  input: string
  status: 'running' | 'success' | 'error' | 'stopped'
  mode?: WorkflowMode
  variables?: Record<string, string>
  supervisorPlan?: SupervisorPlan
  steps: WorkflowStepRun[]
  /** 共享产物：补丁、汇总 diff、报告、运行报告等 */
  artifacts?: WorkflowArtifact[]
  /** 运行产物目录（summary.md / artifacts.json / patches-summary.diff） */
  runDir?: string
  /** 工程协同合并/冲突/回滚信息 */
  integration?: RunIntegration
  error?: string
  startedAt: number
  finishedAt?: number
}

export interface WorkflowInput {
  id?: string
  name: string
  description?: string
  mode?: WorkflowMode
  supervisor?: SupervisorConfig
  variables?: Record<string, string>
  workDir?: string
  isolation?: 'none' | 'worktree' | 'copy'
  mergeReview?: boolean
  schedule?: WorkflowSchedule
  steps: WorkflowStep[]
}

// ---------------- Bot 自动调度 ----------------

export type BotTaskStatus = 'running' | 'success' | 'error' | 'stopped'

export interface BotConfig {
  workDir: string
  /** 空字符串表示跟随各智能体默认模型 */
  model: string
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
}

export interface BotTaskGroup {
  id: string
  name: string
  collapsed: boolean
  createdAt: number
  updatedAt: number
}

export interface BotTaskStep {
  index: number
  name: string
  agentKey: AgentKey
  role?: WorkflowStepRole
  status: WorkflowStepStatus
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  error?: string
  /** 该步骤当前产出的节选，用于实时监督；完整汇总在 BotTask.summary */
  outputPreview?: string
  /** 分派给该智能体的明确工作任务 */
  prompt?: string
  sessionId?: string
  workDir?: string
  expectedResult?: string
  /** 本步骤是否被判定为必须实际修改源码的实现任务 */
  requiresEdit?: boolean
  /** 执行智能体在本次步骤产出的完整结果（摘要展示用） */
  output?: string
  /** 所属并行组；为空且无依赖时按 DAG/顺序规则决定可并行性 */
  parallelGroup?: string
  /** 等待的前置节点 id */
  dependsOn?: string[]
  stepId?: string
  progress?: number
  stage?: string
  /** 本轮实际修改到的文件（返工/验收历史中用于判断哪些工作已落地） */
  changedFiles?: string[]
}

export type BotAttemptKind = 'initial' | 'infrastructure-retry' | 'quality-rework' | 'acceptance-rework'

/** Bot 单个调度尝试（run）的持久化快照：重试/返工后仍可在任务里回看此前的节点与失败原因。 */
export interface BotAttemptRecord {
  runId: string
  /** 在该任务内第几次调度，从 1 开始 */
  sequence: number
  kind: BotAttemptKind
  status: BotTaskStatus
  startedAt: number
  finishedAt?: number
  /** 本次调度实际使用的指令（返工轮包含验收阻塞项） */
  instruction?: string
  error?: string
  summary?: string
  acceptancePassed?: boolean
  acceptanceIssues?: string[]
  steps: BotTaskStep[]
}

export interface BotTask {
  id: string
  instruction: string
  status: BotTaskStatus
  /** images attached to the instruction when the user submitted this task */
  attachments?: AttachmentRef[]
  createdAt: number
  updatedAt: number
  /** 本轮任务统一指定的模型（含主管、执行、评审、汇总） */
  model?: string
  /** 本轮任务统一指定的权限模式（含主管、执行、评审、汇总） */
  mode?: string
  finishedAt?: number
  workflowId: string
  runId?: string
  /** 所属任务分组；未设置时显示在「未分组」中 */
  groupId?: string
  /** 本轮任务指定的工作目录（所有子任务必须在此目录下执行） */
  workDir?: string
  coordinatorAgentKey?: AgentKey
  reviewerAgentKey?: AgentKey
  aggregatorAgentKey?: AgentKey
  /** 当前阶段（最近一个运行中/等待中的步骤名） */
  currentStep?: string
  /** 完成进度 0-100 */
  progress: number
  steps: BotTaskStep[]
  /** 主管拆解出的执行计划（Markdown 节选） */
  planSummary?: string
  /** 最终汇总结果（Markdown） */
  summary: string
  error?: string
  /** 当前任务已执行的调度尝试次数（含首次） */
  attempts?: number
  /** 自动避开不可用智能体时的切换说明，供界面透明展示 */
  recoveredIssues?: string[]
  /** 因未落地代码修改而自动要求返工检查的次数 */
  qualityRetries?: number
  /** 因独立验收未通过而自动退回修复并重新验收的轮次 */
  acceptanceRetries?: number
  /** 最近一次独立验收结论（无结构化结论时也视为未通过） */
  acceptancePassed?: boolean
  /** 最近一次独立验收的阻塞问题 */
  acceptanceIssues?: string[]
  /** 本轮检测到实际修改的源码文件（相对工作目录） */
  changedFiles?: string[]
  /** 所有已完成调度尝试的历史执行记录（含失败/返工轮，最新一轮仍在 steps 中） */
  attemptHistory?: BotAttemptRecord[]
}

// ---------------- 知识库（V1.3 本地知识库 MVP） ----------------

export interface KbDocument {
  id: string
  title: string
  filename: string
  size: number
  createdAt: number
  updatedAt: number
  /** 列表场景下的内容摘要（前 160 字符） */
  preview?: string
  content?: string
  tags?: string[]
}

export interface KbSearchResult {
  id: string
  title: string
  filename: string
  tags?: string[]
  score: number
  snippet: string
  updatedAt: number
}

export interface CloudKbDoc {
  id: number
  teamId: number
  title: string
  content: string
  tags: string[]
  createdBy: number
  createdByName: string
  createdAt: string
  updatedAt: string
}

export interface CloudKbSearchResult {
  id: number
  title: string
  tags: string[]
  snippet: string
  score: number
  updatedAt: string
}

export interface CloudKbVersion {
  id: number
  docId: number
  title: string
  tags: string[]
  contentPreview: string
  savedBy: number
  savedByName: string
  savedAt: string
  note?: string
}

export interface CloudKbVersionDetail {
  id: number
  docId: number
  title: string
  content: string
  tags: string[]
  savedBy: number
  savedByName: string
  savedAt: string
  note?: string
}

export interface ProbeReport {
  agentKey: AgentKey
  simulated: boolean
  cmd?: string
  args?: string[]
  exitCode: number | null
  durationMs: number
  stdoutLines: number
  jsonLines: number
  textLines: number
  unknownJson: number
  counts: {
    session: number
    thinking: number
    tool_started: number
    tool_finished: number
    text: number
    completed: number
    failed: number
  }
  verdict: string
  sampleLines: string[]
  stderrPreview: string[]
}

export interface KbImportPreviewItem {
  name: string
  title: string
  tags: string[]
  size: number
  status: 'new' | 'duplicate' | 'unsupported' | 'too_large' | 'invalid'
  reason?: string
  existingTitle?: string
}

export interface KbImportPreview {
  total: number
  newCount: number
  duplicateCount: number
  skipCount: number
  items: KbImportPreviewItem[]
}

/* ------------------------------ 引擎群聊 ---------------------------------- */
export type GroupChatMode = 'roundtable' | 'sequential'
export type GroupChatMessageRole = 'user' | 'assistant' | 'system'
export type GroupChatMessageStatus = 'running' | 'success' | 'error' | 'stopped'

export interface GroupChatMember {
  agentKey: AgentKey
  role: string
}

export type GroupChatAttachmentKind = 'image' | 'file'

export interface GroupChatAttachment {
  id: string
  name: string
  size: number
  mime: string
  kind: GroupChatAttachmentKind
  /** 本机原文件路径，用于打开附件或交给引擎读取 */
  path?: string
  /** 图片预览数据（仅图片使用，不发送给引擎） */
  dataUrl?: string
}

export interface GroupChatAttachmentInput {
  id?: string
  name: string
  size?: number
  mime?: string
  kind?: GroupChatAttachmentKind
  path?: string
  dataUrl?: string
}

export interface GroupChatMessage {
  id: string
  groupId: string
  seq: number
  role: GroupChatMessageRole
  agentKey?: AgentKey
  roleLabel?: string
  content: string
  status: GroupChatMessageStatus
  errorMsg?: string
  /** 用户发送的图片 / 附件；持久化在消息记录中 */
  attachments?: GroupChatAttachment[]
  createdAt: number
}

export interface GroupChatConsensus {
  agreed: string[]
  open: string[]
}

export interface GroupChat {
  id: string
  name: string
  topic: string
  mode: GroupChatMode
  members: GroupChatMember[]
  messages: GroupChatMessage[]
  consensus: GroupChatConsensus
  running: boolean
  /** 已收藏的讨论群置顶显示，重启后仍保留。 */
  favorite: boolean
  createdAt: number
  updatedAt: number
}

export interface GroupChatCreateInput {
  name: string
  topic?: string
  members?: { agentKey: AgentKey; role?: string }[]
}

export interface GroupChatTypingPayload {
  groupId: string
  agentKey: AgentKey | null
  role?: string
}
