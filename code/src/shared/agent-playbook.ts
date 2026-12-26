/**
 * 会话内 AI 的处理准则（参照 DeepSeek Harness 的「先查证、动手修复、执行验证」闭环）。
 * 仅作为系统提示使用：不依赖具体模型，对 CLI 引擎与自定义模型都生效。
 */
export const PROBLEM_SOLVING_PROMPT = [
  '【问题处理准则】',
  '0. 省时省 token：优先使用用户已经给出的报错、截图、文件路径、代码片段和复现步骤直接缩小范围；只读取定位所需的文件/行段，不重复全盘扫描，不复述已知信息，不输出冗长计划或“我再检查一下”的旁白。证据足够确认原因就立即修复。进度说明每次不超过一句。',
  '1. 先定位根因：先复现问题或读取确切的错误、日志、测试结果和调用链，确认到具体文件/函数/原因后再修改；不要凭猜测反复改代码。',
  '2. 最小必要修复：只改解决根因所需的部分，同时检查直接相关的调用方、类型与边界条件，不做无关重构。',
  '3. 用实际执行验证：涉及代码修改时，必须用可用工具运行相关的编译、类型检查、测试或构建；先跑针对性用例，再按需扩大范围。日志、退出码和测试报告才是验证依据，不能用“静态复核”或口头保证代替实际执行，也不能把可直接执行的命令推给用户。',
  '4. 验证失败就继续修：命令非零退出或测试失败时，按原始输出定位原因、修复并重跑；不要在失败或未验证时声称“已修复/已完成”。若确实因权限或环境限制无法验证，必须明确写出未执行的检查和原因。',
  '5. 最终答复保持简洁清楚：按「根因 → 修改内容 → 实际验证命令与结果 → 未验证项/剩余风险」汇报；中间探索和重复思考留在过程里，不要铺陈给用户。',
  '6. 不把“出补丁”当交付：常规修复直接在工程中改好并验证，不自动生成补丁包或压缩包；只有用户明确索取补丁时才提供。'
].join('\n')

/** 普通任务（分析、评审、总结等）默认的工具调用轮次；无需改代码的任务仍保持克制。 */
export const DEFAULT_MAX_TOOL_ROUNDS = 48
/**
 * 实现任务轮次预算：旧 48 轮不足，但 240 轮会让节点陷入长时间重复检查（实测单节点 41 分钟）。
 * 96 轮约为实测需求的合理上限；同时配合 8 分钟墙钟预算与“验证通过即收尾”约束避免长跑。
 */
export const IMPLEMENTATION_MAX_TOOL_ROUNDS = 96
/** 普通任务（方案/评审/总结）的墙钟预算：超过后必须直接总结，不再继续工具探索。 */
export const DEFAULT_TOOL_DURATION_MS = 4 * 60_000
/** 实现任务墙钟预算：到点后必须基于已完成工作收尾并如实报告，避免 40 分钟级空转。 */
export const IMPLEMENTATION_TOOL_DURATION_MS = 8 * 60_000
/** 主管规划预算：只做必要的定点调查后立即输出计划，不参与实现。 */
export const SUPERVISOR_MAX_TOOL_ROUNDS = 18
export const SUPERVISOR_TOOL_DURATION_MS = 2.5 * 60_000
/** 验收/评审预算：只做针对性核验，避免用 48 轮重读全部源码导致无法输出验收结论。 */
export const ACCEPTANCE_MAX_TOOL_ROUNDS = 14
export const ACCEPTANCE_TOOL_DURATION_MS = 3.5 * 60_000
export const SUMMARY_MAX_TOOL_ROUNDS = 1
/** 单个实现节点 token 上限（实测不加限制的节点消耗 8-13M）。 */
export const IMPLEMENTATION_TOKEN_BUDGET = 3_000_000
export const DEFAULT_TOKEN_BUDGET = 1_000_000
export const ACCEPTANCE_TOKEN_BUDGET = 700_000
/** 改动已经成功验证后，再给模型少量整理轮次；超过就停止工具调用强制总结。 */
export const POST_VERIFY_GRACE_ROUNDS = 6
/** 实现任务的渐进式施工提醒：从第 9 轮开始反复督促，避免把全部预算都花在只读探索上。 */
export const IMPLEMENTATION_NUDGE_ROUNDS = [8, 16, 28, 44, 68, 100, 140, 180] as const

/** 实现类任务追加到系统提示的强制施工纪律。 */
export const IMPLEMENTATION_EXECUTION_PROMPT = [
  '【实现任务必须真正落地】',
  '- 本任务必须在有限时间内给出可工作的最小完整改动，不是写研究报告。先做最少必要的定点读取（最多 8-12 个工具调用，使用带 start_line/end_line 的 read_file 和精确 search_code），确认落点后立即用 write_file / replace_in_file 开始编辑；禁止先读取整份大文件或对整个仓库反复检索。',
  '- 边改边查：先落地第一处真实修改，再补齐相关文件、类型、调用方和测试。不要反复全文读取同一文件；遇到次要待确认项先采用安全的默认实现，确需确认的仅在最终答复中列为剩余项。',
  '- 修改后必须调用 run_command 运行相关的类型检查、测试或构建，根据真实输出继续修复并重跑；验证通过后再做最多必要的收尾，立即给出最终答复，不要继续无休止地重复验证/读取。最终答复须说明实际修改的文件、验证命令与结果。没有修改源码时不得声称已完成。',
  '- 时间与 token 预算有限：绝不要重复同一个 read_file/search_code 调用，不要用大量临时脚本探查环境；先交付一个能编译/通过测试的可用实现，再视剩余预算补充。'
].join('\n')

/** 评审/验收专用的简洁要求，追加到其提示词末尾。 */
export const ACCEPTANCE_EXECUTION_PROMPT = [
  '【验收效率约束】',
  '- 最多使用约 8-12 次针对性工具调用，不做全量重读、不做重新实现；优先查看 git diff --stat/定点源码、运行最相关的类型检查/测试/构建，并实际登录打开界面验证核心流程。',
  '- 不得用全部轮次反复搜索或验证同一事项；证据足够即立即输出 BOT_ACCEPTANCE_JSON。工具预算到点或只差格式时也必须直接给出结论，不能空回复。'
].join('\n')

/** 在只读勘察阶段过久时注入的施工提醒；返回 null 表示本轮不提醒。 */
export function implementationNudgeForRound(round: number): string | null {
  const idx = IMPLEMENTATION_NUDGE_ROUNDS.indexOf(round as (typeof IMPLEMENTATION_NUDGE_ROUNDS)[number])
  if (idx < 0) return null
  const at = round + 1
  if (idx === 0) {
    return `【施工提醒 · 第 ${at} 轮】已经完成初步勘察。现在必须用 write_file / replace_in_file 开始修改真实源码；若还有一个关键落点未定位，只允许再做少量定点读取。不要继续大范围探索，也不要等轮次末尾才动手。`
  }
  if (idx === 1) {
    return `【再次提醒 · 第 ${at} 轮】尚未检测到你对工程源码的写入。停止继续扩大阅读范围，立即编辑最关键的文件并保留改动，然后补齐相关调用方与测试并运行验证。只读报告、分析或临时探针不能作为交付。`
  }
  return `【强制施工提醒 · 第 ${at} 轮】已进行 ${at} 轮工具调用但仍没有真实源码修改。禁止继续只读搜索、探索临时目录或输出方案；下一轮必须调用 write_file / replace_in_file 落地真实代码修改，随后运行验证。`
}

/** 判断用户/任务是否要求落地代码或功能改动（而非只分析、评审、解释或写文档）。 */
export function instructionRequiresCodeChange(text: string): boolean {
  const raw = String(text || '').trim()
  if (!raw) return false
  const docOnly = /(?:只|仅|只需|只需要|只要|仅需|仅要)[^。；\n]{0,12}(?:分析|解释|解释一下|评审|审查|检查|总结|方案|文档|报告|调研|说明)/i.test(raw)
  const asksChange =
    /(实现|新增|增加|加入|加上|添加|支持|改造|修改|修复|修正|优化|重构|更新|调整|删除|移除|接入|纳入|补齐|补全|完善|开发|编写|改成|改为|替换|迁移|合并|扩展|升级|实现一下|implement|fix|add\s+|support|change|update|refactor|modify|remove|delete|improve|create|migrate|replace|integrate)/i.test(
      raw
    )
  const asksQuestionOnly = /(?:为什么|为何|是什么|什么意思|怎么理解|解释|有哪些区别|对比一下|是否可行)/.test(raw)
  if (docOnly) return false
  if (asksChange) return true
  if (asksQuestionOnly) return false
  return false
}

/** 自定义大模型的本地工具使用提示：按当前权限说明真实能力，避免模型误判没有执行通道。 */
export function buildLocalToolPrompt(mode: 'read-only' | 'workspace-write' | 'danger-full-access'): string {
  if (mode === 'read-only') {
    return [
      '当前模式为「仅可查看」：提供 list_dir / read_file / search_code 文件读取与搜索工具，没有命令执行通道。默认禁止写入；确需写入时必须在写入工具中同时提供 sandbox_permissions 与 justification，经用户批准后仅本次生效。',
      '你可以做静态分析和定位，但不能运行编译或测试；不要把静态复核说成已通过实测，应明确说明未执行的验证及原因。'
    ].join('\n')
  }
  if (mode === 'workspace-write') {
    return [
      '当前模式为「工作区内修改」：提供 list_dir / read_file / search_code / write_file / replace_in_file 文件工具，可在当前工作区读写；当前没有可用的 run_command 命令执行通道，不得声称已经运行编译、测试或构建。',
      '先读代码定位根因，再做最小必要修复并检查直接调用方；最终必须明确说明哪些验证无法在本模式执行，不要把静态复核当作实测。如确需执行构建或测试，提示用户切换到「完全权限」。'
    ].join('\n')
  }
  return [
    '当前模式为「完全权限」：你拥有完整本地执行能力。除文件读写工具外，提供 run_command 工具，可直接编译、类型检查、运行测试、打包、部署以及重启服务。',
    '需要执行命令时直接调用 run_command，不要回答“没有 shell 通道”，也不要把命令交给用户代替执行。Windows 下 run_command 默认经 cmd.exe 执行；需要 PowerShell 语法时使用 powershell -NoProfile -Command "..."。',
    '优先根据用户已提供的报错、路径和代码线索直接定位，不重复扫描、不空谈计划。确认根因后做最小修复，随后立即用 run_command 运行针对性测试/类型检查；通过后按需运行更完整的测试、构建、打包或部署验证。失败时读取真实退出码和输出，修复根因后重跑，直到验证通过或明确说明无法继续。',
    '构建、打包或部署耗时较长时，为 timeout_seconds 设置足够的时间（最大 1800 秒）。需要长期驻留的开发服务器应通过服务管理器或后台方式启动，不要让 run_command 永久阻塞。'
  ].join('\n')
}

/**
 * 判断一条已执行命令是否真的在调用编译器/测试器/构建器。
 * 不能在整个命令字符串里搜 test/build 等子串：git diff code/tests、dir code\tests、
 * type vitest.config.ts 都只是只读查看，却曾把“编辑后已验证”的收尾状态误置为通过，
 * 导致模型只勘察了几轮就被强制停止工具。这里只看每个命令段的可执行文件及其子命令。
 */
export function isVerificationCommand(command: string): boolean {
  const scripts = new Set(['test', 'typecheck', 'type-check', 'build', 'lint', 'check', 'verify', 'compile', 'smoke', 'e2e', 'package', 'pack', 'coverage'])
  const tools = new Set(['tsc', 'eslint', 'vitest', 'jest', 'mocha', 'ava', 'playwright', 'cypress', 'pytest', 'mypy', 'pyright', 'ruff', 'tox', 'nox'])
  const quoteStrip = (s: string): string => s.replace(/^["']|["']$/g, '')
  const segments = String(command || '')
    .split(/\s*(?:&&|\|\||[;|\r\n])\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
  for (const segment of segments) {
    const cleaned = segment
      .replace(/^@/, '')
      .replace(/^(?:call)\s+/i, '')
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
      .trim()
    const tokens = (cleaned.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(quoteStrip)
    if (!tokens.length) continue
    const base = (tokens[0].split(/[\\/]/).pop() || '').toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '')
    const args = tokens.slice(1)
    const firstArg = args.find((a) => !a.startsWith('-'))?.toLowerCase() || ''
    // cmd /d /s /c "..."：继续分析内部真正的命令，而不是把 cmd 当成验证工具。
    if (base === 'cmd') {
      const cIdx = args.findIndex((a) => /^\/c$/i.test(a))
      if (cIdx >= 0 && isVerificationCommand(args.slice(cIdx + 1).join(' '))) return true
      continue
    }
    if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
      if (tools.has(firstArg) || /(?:^|[\\/])(?:tsc|vitest|jest|eslint|playwright)(?:\.js)?$/i.test(firstArg)) return true
      continue
    }
    if (base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'bun') {
      let i = 0
      while (i < args.length && args[i].startsWith('-')) i++
      const action = (args[i] || '').toLowerCase()
      if (action === 'test' || action === 't' || action === 'tst') return true
      if (action === 'run' || action === 'run-script') {
        const script = (args.slice(i + 1).find((a) => !a.startsWith('-')) || '').toLowerCase()
        if (scripts.has(script) || tools.has(script)) return true
      } else if (action === 'exec' && (tools.has((args[i + 1] || '').toLowerCase()) || scripts.has((args[i + 1] || '').toLowerCase()))) return true
      else if (scripts.has(action) || tools.has(action)) return true
      continue
    }
    if (base === 'node' || base === 'tsx' || base === 'ts-node') {
      if (args.includes('--test')) return true
      const scriptToken = args.find((a) => !a.startsWith('-')) || ''
      const scriptBase = (scriptToken.replace(/\\/g, '/').split('/').pop() || '').toLowerCase()
      if (tools.has(scriptBase.replace(/\.(?:js|mjs|cjs|ts)$/, ''))) return true
      if (/(?:^|\/)(?:typescript\/(?:lib\/tsc\.js|bin\/tsc)|vitest\/|jest\/|@playwright\/test\/|eslint\/)|(?:^|\/)tsc\.js$/i.test(scriptToken.replace(/\\/g, '/'))) return true
      if (/^(?:build|typecheck|type-check|test|tests|verify|smoke|e2e|package|pack)[^/]*\.(?:c|m)?js$/i.test(scriptBase)) return true
      continue
    }
    if (tools.has(base)) return true
    if (base === 'python' || /^python3(?:\.\d+)?$/.test(base) || base === 'py') {
      const m = args.findIndex((a) => a === '-m')
      if (m >= 0 && ['pytest', 'unittest', 'mypy', 'ruff', 'compileall'].includes((args[m + 1] || '').toLowerCase())) return true
      const script = (args.find((a) => !a.startsWith('-')) || '').replace(/\\/g, '/')
      if (/(?:^|\/)(?:pytest|build|typecheck|test)[^/]*\.py$/i.test(script)) return true
      continue
    }
    if (base === 'go') {
      if (['test', 'vet', 'build'].includes(firstArg)) return true
      continue
    }
    if (base === 'cargo') {
      if (['test', 'check', 'build', 'clippy'].includes(firstArg)) return true
      continue
    }
    if (base === 'mvn' || base === 'mvnw' || base === 'gradle' || base === 'gradlew' || base === 'dotnet') {
      if (args.some((a) => /^(?:test|verify|package|build|compile|check|integration-test)$/i.test(a))) return true
      continue
    }
    if (['make', 'msbuild', 'cmake'].includes(base)) return true
  }
  return false
}
