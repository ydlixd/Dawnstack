import type { CustomModelConfig } from './types'

/** 自定义模型列表 / 详情使用的品牌标识键（对应渲染端内置的官方 SVG）。 */
export type ModelBrandKey =
  | 'openai'
  | 'claude'
  | 'deepseek'
  | 'gemini'
  | 'gemma'
  | 'qwen'
  | 'kimi'
  | 'doubao'
  | 'volcengine'
  | 'zhipu'
  | 'chatglm'
  | 'minimax'
  | 'hunyuan'
  | 'wenxin'
  | 'spark'
  | 'baichuan'
  | 'stepfun'
  | 'mistral'
  | 'meta'
  | 'grok'
  | 'ollama'
  | 'siliconcloud'
  | 'openrouter'
  | 'groq'
  | 'bytedance'

export const MODEL_BRAND_LABELS: Record<ModelBrandKey, string> = {
  openai: 'OpenAI',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
  gemma: 'Gemma',
  qwen: '通义千问 Qwen',
  kimi: 'Kimi',
  doubao: '豆包大模型',
  volcengine: '火山方舟',
  zhipu: '智谱 GLM',
  chatglm: 'ChatGLM',
  minimax: 'MiniMax',
  hunyuan: '腾讯混元',
  wenxin: '文心一言',
  spark: '讯飞星火',
  baichuan: '百川智能',
  stepfun: '阶跃星辰',
  mistral: 'Mistral',
  meta: 'Meta Llama',
  grok: 'Grok（xAI）',
  ollama: 'Ollama',
  siliconcloud: 'SiliconCloud',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  bytedance: '字节跳动'
}

/**
 * 匹配优先级：先匹配模型品牌（如 gpt / claude / deepseek），再匹配网关或本地服务品牌。
 * 未知品牌返回 generic（由界面显示通用模型图标，不使用首字母）。
 */
const RULES: [ModelBrandKey, RegExp][] = [
  ['gemma', /gemma/i],
  ['gemini', /gemini|generativelanguage\.googleapis\.com|googleapis\.com/i],
  ['claude', /claude|anthropic/i],
  ['deepseek', /deepseek/i],
  ['kimi', /kimi|moonshot/i],
  ['qwen', /qwen|qwq|tongyi|通义|千问/i],
  ['chatglm', /chatglm/i],
  ['zhipu', /\bglm(?:[-\s]|\d)|zhipu|智谱/i],
  ['minimax', /minimax|abab\d/i],
  ['doubao', /doubao|豆包|\bseed[-\s]?\d/i],
  ['hunyuan', /hunyuan|混元/i],
  ['wenxin', /wenxin|ernie|文心/i],
  ['baichuan', /baichuan|百川/i],
  ['stepfun', /stepfun|step[-\s]?\d/i],
  ['spark', /spark|星火/i],
  ['mistral', /mistral|mixtral|codestral|magistral/i],
  ['grok', /\bgrok\b|xai|x\.ai/i],
  ['meta', /\bllama\b|llama\d|\bmeta[-_ ]?(?:llama|ai)\b/i],
  ['openai', /\bgpt\b|gpt-|chatgpt|openai|\bcodex\b|\bo[134](?:[-\s]|$)/i],
  ['volcengine', /volcengine|volcano|火山|方舟|\bark\b|volces\.com/i],
  ['bytedance', /bytedance|字节/i],
  ['siliconcloud', /siliconflow|siliconcloud|硅基流动/i],
  ['openrouter', /openrouter/i],
  ['groq', /\bgroq\b/i],
  ['ollama', /ollama|11434/i]
]

/**
 * 按「模型 ID → 显示名称 → Base URL」推断品牌；模型 ID 最能代表实际模型，
 * 网关地址只用于没有知名模型名的本地 / 代理服务兜底。
 */
export function resolveModelBrand(
  model: Pick<CustomModelConfig, 'name' | 'modelId' | 'baseUrl'>
): { key: ModelBrandKey | 'generic'; label: string } {
  const haystack = `${model.modelId}\n${model.name}\n${model.baseUrl || ''}`
  for (const [key, pattern] of RULES) {
    if (pattern.test(haystack)) return { key, label: MODEL_BRAND_LABELS[key] }
  }
  return { key: 'generic', label: '自定义大模型' }
}
