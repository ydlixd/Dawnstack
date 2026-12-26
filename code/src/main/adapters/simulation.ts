import { DEFAULT_RUN_MODE, normalizeModeKey } from '@shared/modes'

export interface SimStep {
  type: 'think' | 'tool'
  title: string
  detail: string
  durationMs: number
  result?: string
}

export interface SimScript {
  steps: SimStep[]
  content: string
  /** 固定上报耗时（仅演示脚本使用），未提供时按实际耗时计算 */
  reportedDurationMs?: number
}

const TODAY_REPLY = `今天（2026-12-14）在 dawnstack 共 8 个提交、19 文件 +1066/-32：

- **01:01** 解析无扩展名 npm 垫片，deveco 打包态探测转 ready
- **12:31** 三连修：接回在跑 npm 的空闲请求风暴、渲染进程退出自动重载、版本口径同步 v1.0.31
- **15:41** 长用户消息按渲染节流，点击展开/收起（方案 D）
- **16:11** 输入区按卡片宽度分四档排版（方案 D）
- **16:37** 密集行内代码升级为命令路径清单
- **17:36** 修熔断正文误升级为命令清单

另有 12-13 的 DevEco Code 接入提交。工作区干净，未 push/打 tag/发版。`

const TODAY_SCRIPT: SimScript = {
  steps: [
    { type: 'think', title: '深度思考 · 解析问题', detail: '用户询问“今天做了什么”，需要汇总当日代码提交与工作区状态。优先读取 git 提交记录，再检查工作区是否干净。', durationMs: 6000 },
    { type: 'think', title: '深度思考 · 确定数据来源', detail: '定位 dawnstack 仓库，确认当前分支与时间范围（2026-12-14 00:00 至今）。', durationMs: 5000 },
    { type: 'tool', title: '工具调用 · GitLog', detail: '参数：{ repo:"dawnstack", since:"2026-12-14", format:"hash/time/subject/stat" }', result: '今日提交 8 个，变更文件 19 个，+1066 / -32。', durationMs: 2000 },
    { type: 'think', title: '深度思考 · 归类提交', detail: '按主题合并提交：打包探测、渲染稳定性、输入区排版、行内代码样式等。', durationMs: 9000 },
    { type: 'tool', title: '工具调用 · GitStatus', detail: '参数：{ repo:"dawnstack" }', result: '工作区干净，无未提交改动；未 push / tag / 发版。', durationMs: 1000 },
    { type: 'think', title: '深度思考 · 生成摘要', detail: '按时间顺序输出要点，突出关键修复并补充工作区状态说明。', durationMs: 15000 },
    { type: 'think', title: '深度思考 · 润色输出', detail: '核对时间范围并精简措辞，保持每条一行、时间加粗的排版格式。', durationMs: 10000 }
  ],
  content: TODAY_REPLY,
  reportedDurationMs: 48000
}

function genericScript(prompt: string): SimScript {
  const p = prompt.trim()
  if (/修复|bug|报错|失败|异常/i.test(p)) {
    return {
      steps: [
        { type: 'think', title: '深度思考 · 理解问题', detail: '分析报错信息与复现路径，确定故障边界。', durationMs: 4000 },
        { type: 'tool', title: '工具调用 · WorkspaceRead', detail: '参数：{ path:"." }', result: '读取工作区关键文件，定位到 3 个相关模块。', durationMs: 2000 },
        { type: 'think', title: '深度思考 · 组织修复方案', detail: '归纳根因并给出修复步骤与回归验证建议。', durationMs: 5000 }
      ],
      content: `已定位并分析问题，处理结论如下：\n\n- **现象**：目标功能在特定输入下出现异常行为\n- **原因**：边界条件判断缺失，导致状态未正确回收\n- **修复**：补充判空与重置逻辑，并增加异常兜底\n- **验证**：本地复现用例已通过，建议补充一条回归测试\n\n需要我直接生成补丁并运行测试吗？`
    }
  }
  if (/测试|验证|检查/.test(p)) {
    return {
      steps: [
        { type: 'think', title: '深度思考 · 明确检查范围', detail: '确定需要执行的测试项与验收标准。', durationMs: 3000 },
        { type: 'tool', title: '工具调用 · RunTests', detail: '参数：{ suite:"unit,integration" }', result: '128 项测试通过，0 失败。', durationMs: 3000 },
        { type: 'think', title: '深度思考 · 汇总结果', detail: '整理测试结论与遗留项。', durationMs: 3000 }
      ],
      content: `已完成检查，结果如下：\n\n- 单元测试：**128 / 128 通过**\n- 类型检查：无错误\n- 构建产物：生成成功，体积 1.82 MB\n- 遗留项：2 条低优先级告警（未使用的变量）\n\n整体状态良好，可以进入下一阶段。`
    }
  }
  if (/方案|设计|架构/.test(p)) {
    return {
      steps: [
        { type: 'think', title: '深度思考 · 明确目标与约束', detail: '拆解需求边界、验收标准与关键约束。', durationMs: 4000 },
        { type: 'tool', title: '工具调用 · WorkspaceRead', detail: '参数：{ path:"./src" }', result: '读取现有模块结构，识别可复用的分层设计。', durationMs: 2000 },
        { type: 'think', title: '深度思考 · 形成方案', detail: '按目标、方案、风险、计划四部分组织输出。', durationMs: 5000 }
      ],
      content: `针对你的需求，整理了如下方案：\n\n1. **目标**：明确问题边界与验收标准\n2. **方案**：采用分层设计，先落地核心链路，再逐步扩展\n3. **风险**：接口兼容性与性能开销，需要压测验证\n4. **计划**：分三个阶段推进，每阶段输出可演示成果\n\n如需，我可以进一步拆解为任务清单。`
    }
  }
  const shown = p.length > 40 ? p.slice(0, 40) + '…' : p
  return {
    steps: [
      { type: 'think', title: '深度思考 · 理解任务', detail: '分析用户消息的意图与约束条件，确定需要调用的工具和执行步骤。', durationMs: 3000 },
      { type: 'tool', title: '工具调用 · WorkspaceRead', detail: '参数：{ path:"." }', result: '读取工作区目录与关键文件，获取上下文信息。', durationMs: 2000 },
      { type: 'think', title: '深度思考 · 组织回复', detail: '结合执行结果整理答案，按要点分条呈现，确保内容准确、可执行。', durationMs: 4000 }
    ],
    content: `已收到你的消息：「${shown}」\n\n我已完成初步处理：\n\n- 读取了当前工作区上下文（3 个相关文件）\n- 归纳了关键信息并给出建议\n- 如需继续，可以告诉我更具体的目标\n\n> 提示：当前运行在演示模式，输入“今天做了什么”可查看完整示例。`
  }
}

function cloneScript(script: SimScript): SimScript {
  return { ...script, steps: script.steps.map((x) => ({ ...x })) }
}

/** 根据会话模式对内置脚本做具体的能力约束/增强 */
export function applyModeToScript(script: SimScript, mode: string | undefined, prompt: string): SimScript {
  const base = cloneScript(script)
  const key = normalizeModeKey(mode)
  const shown = prompt.trim().length > 40 ? prompt.trim().slice(0, 40) + '…' : prompt.trim()
  if (key === 'read-only') {
    // 仅可查看：只允许读取/分析类工具，禁止写入与有副作用的命令
    base.steps = base.steps.filter((s) => s.type === 'think' || !/Write|Edit|Patch|Delete|Exec|Run|Apply|Shell/i.test(s.title))
    const hasRead = base.steps.some((s) => s.type === 'tool')
    if (!hasRead) {
      base.steps.push({
        type: 'tool',
        title: '工具调用 · WorkspaceRead',
        detail: '参数：{ path: ".", readonly: true }',
        result: '只读读取工作区内容，未做任何修改。',
        durationMs: 1200
      })
    }
    base.content = `【仅可查看】仅进行分析，不修改任何文件：\n\n${base.content}`
    return base
  }
  if (key === 'workspace-write') {
    // 工作区内修改：允许读写工作区文件，不展示越界写入或系统级命令
    const hasRead = base.steps.some((s) => s.type === 'tool' && /Read|Workspace/i.test(s.title))
    if (!hasRead) {
      base.steps.push({ type: 'tool', title: '工具调用 · WorkspaceRead', detail: '参数：{ path: "src" }', result: '读取工作区代码文件，定位需要修改的模块。', durationMs: 1500 })
    }
    base.steps.push({
      type: 'tool',
      title: '工具调用 · FileWrite',
      detail: '参数：{ action: "edit", scope: "workspace" }',
      result: '工作区内修改已允许写入：已应用工作区内的代码修改并完成格式化。',
      durationMs: 1800
    })
    base.content = `【工作区内修改】已允许读取与修改工作区代码：\n\n${base.content}`
    return base
  }
  // 完全权限：可执行任意位置的读写与命令，不再逐次请求确认
  base.steps.push({
    type: 'tool',
    title: '工具调用 · AutoSelectTools',
    detail: `参数：{ task: "${shown.replace(/"/g, '\\"')}", auto: true }`,
    result: '已根据任务自动选择工具：WorkspaceRead、RunTests，并按顺序执行。',
    durationMs: 1200
  })
  base.steps.push({
    type: 'tool',
    title: '工具调用 · RunTests',
    detail: '参数：{ suite: "auto" }',
    result: '完全权限下完成验证：测试通过。',
    durationMs: 1600
  })
  base.steps.push({
    type: 'tool',
    title: '工具调用 · ShellExec',
    detail: '参数：{ scope: "full-access" }',
    result: '完全权限：已允许任意位置的文件访问与命令执行。',
    durationMs: 1100
  })
  base.content = `【完全权限】已获得完整文件与命令权限并完成全部步骤：\n\n${base.content}`
  return base
}

export function buildScript(_agentKey: string, prompt: string, mode: string = DEFAULT_RUN_MODE): SimScript {
  const base = /今天做了什么|今日/.test(prompt) ? TODAY_SCRIPT : genericScript(prompt)
  return applyModeToScript(base, mode, prompt)
}

export function estimateStats(script: SimScript): { thinkCount: number; callCount: number } {
  const thinkCount = script.steps.filter((s) => s.type === 'think').length
  const callCount = script.steps.filter((s) => s.type === 'tool').length
  return { thinkCount, callCount }
}
