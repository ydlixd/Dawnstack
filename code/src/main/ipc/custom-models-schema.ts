import { z } from 'zod'
import { MAX_CUSTOM_MODELS } from '@shared/models'

export { MAX_CUSTOM_MODELS }

/** 自定义大模型的单条结构（设置保存时由 IPC 层校验）。 */
export const customModelPatchSchema = z.object({
  id: z.string().max(64).optional(),
  name: z.string().min(1).max(60),
  modelId: z.string().min(1).max(120),
  baseUrl: z.string().min(4).max(300),
  apiKey: z.string().max(300).optional(),
  agentKeys: z.array(z.string().max(60)).optional(),
  createdAt: z.number().optional(),
  enabled: z.boolean().optional(),
  inputPricePerM: z.number().min(0).max(100000).optional(),
  outputPricePerM: z.number().min(0).max(100000).optional(),
  protocol: z.enum(['openai', 'anthropic', 'gemini', 'ollama']).optional()
})

/** 设置保存（settings.set）请求中的 customModels 字段。 */
export const customModelsPatchSchema = z.array(customModelPatchSchema).max(MAX_CUSTOM_MODELS)
