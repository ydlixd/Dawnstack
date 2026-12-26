export interface WorkflowStepContext {
  /** 0-based 节点序号，模板中使用 1-based（{{steps.1.output}}） */
  index: number
  name: string
  agentName?: string
  output: string
}

/**
 * 工作流提示词模板渲染（单次扫描，避免用户输入或节点输出中的 {{...}} 被二次求值）：
 * - {{input}}            用户输入
 * - {{prev}}             上一步节点输出（并行组后为各节点带标签的合并输出）
 * - {{steps.N.output}}   第 N 个节点的输出（也支持 {{steps.N}} / {{stepN}}）
 * - {{steps.N.name}}     第 N 个节点的名称
 * - {{steps.N.agent}}    第 N 个节点的 Agent 名称（{{steps.N.role}} 同义）
 * - {{all}}              截止当前已产出的全部前序节点输出（{{allOutputs}} 同义）
 * - {{vars.xxx}}         工作流共享变量（也支持 {{var.xxx}}）
 */
export function renderTemplate(
  template: string,
  input: string,
  prev: string,
  steps: WorkflowStepContext[] = [],
  vars: Record<string, string> = {}
): string {
  const getStep = (num: number): WorkflowStepContext | undefined => steps.find((s) => s.index === num - 1)
  const allOutputs = (): string =>
    steps
      .filter((s) => s.output && s.output.trim())
      .map((s) => `### 步骤 ${s.index + 1} · ${s.name}${s.agentName ? `（${s.agentName}）` : ''}\n\n${s.output}`)
      .join('\n\n')

  return (template || '').replace(
    /\{\{\s*(?:vars?\.([\p{L}\p{N}_.-]+)|steps?\.?(\d+)(?:\.(output|name|agent|role))?|(input|prev|all|allOutputs))\s*\}\}/giu,
    (_match, varKey: string | undefined, numRaw: string | undefined, fieldRaw: string | undefined, simpleRaw: string) => {
      if (varKey !== undefined) {
        if (Object.prototype.hasOwnProperty.call(vars, varKey)) return vars[varKey] ?? ''
        const ciKey = Object.keys(vars).find((k) => k.toLowerCase() === varKey.toLowerCase())
        return ciKey !== undefined ? vars[ciKey] ?? '' : ''
      }
      const simple = (simpleRaw || '').toLowerCase()
      if (simple === 'input') return input ?? ''
      if (simple === 'prev') return prev ?? ''
      if (simple === 'all' || simple === 'alloutputs') return allOutputs()
      const step = getStep(Number(numRaw))
      if (!step) return ''
      const field = (fieldRaw || 'output').toLowerCase()
      if (field === 'name') return step.name || ''
      if (field === 'agent' || field === 'role') return step.agentName || ''
      return step.output || ''
    }
  )
}
