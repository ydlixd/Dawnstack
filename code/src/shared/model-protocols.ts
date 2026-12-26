import type { CustomModelProtocol } from './types'

/** 自定义大模型支持的协议类型、展示文案与 Base URL 示例。 */
export const MODEL_PROTOCOLS: { key: CustomModelProtocol; label: string; shortLabel: string; placeholder: string }[] = [
  {
    key: 'openai',
    label: 'OpenAI 兼容（/chat/completions）',
    shortLabel: 'OpenAI 兼容',
    placeholder: 'https://api.deepseek.com/v1（请求 {Base URL}/chat/completions）'
  },
  {
    key: 'anthropic',
    label: 'Anthropic Messages（/messages）',
    shortLabel: 'Anthropic',
    placeholder: 'https://api.anthropic.com/v1（请求 {Base URL}/messages）'
  },
  {
    key: 'gemini',
    label: 'Google Gemini（generateContent）',
    shortLabel: 'Google Gemini',
    placeholder: 'https://generativelanguage.googleapis.com/v1beta（自动拼接 models/{模型}:generateContent）'
  },
  {
    key: 'ollama',
    label: 'Ollama（/api/chat）',
    shortLabel: 'Ollama',
    placeholder: 'http://localhost:11434（请求 {Base URL}/api/chat）'
  }
]

export function protocolLabel(protocol?: string): string {
  return MODEL_PROTOCOLS.find((p) => p.key === (protocol || 'openai'))?.label || MODEL_PROTOCOLS[0].label
}

export function protocolShortLabel(protocol?: string): string {
  return MODEL_PROTOCOLS.find((p) => p.key === (protocol || 'openai'))?.shortLabel || MODEL_PROTOCOLS[0].shortLabel
}

export function protocolPlaceholder(protocol?: string): string {
  return MODEL_PROTOCOLS.find((p) => p.key === (protocol || 'openai'))?.placeholder || MODEL_PROTOCOLS[0].placeholder
}
