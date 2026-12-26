import type { CustomModelConfig } from '@shared/types'
import { resolveModelBrand, type ModelBrandKey } from '@shared/model-brand'
import { Icon } from './icons'
import openaiIcon from '../assets/model-icons/openai.svg'
import claudeIcon from '../assets/model-icons/claude-color.svg'
import deepseekIcon from '../assets/model-icons/deepseek-color.svg'
import geminiIcon from '../assets/model-icons/gemini-color.svg'
import gemmaIcon from '../assets/model-icons/gemma-color.svg'
import qwenIcon from '../assets/model-icons/qwen-color.svg'
import kimiIcon from '../assets/model-icons/kimi-color.svg'
import doubaoIcon from '../assets/model-icons/doubao-color.svg'
import volcengineIcon from '../assets/model-icons/volcengine-color.svg'
import zhipuIcon from '../assets/model-icons/zhipu-color.svg'
import chatglmIcon from '../assets/model-icons/chatglm-color.svg'
import minimaxIcon from '../assets/model-icons/minimax-color.svg'
import hunyuanIcon from '../assets/model-icons/hunyuan-color.svg'
import wenxinIcon from '../assets/model-icons/wenxin-color.svg'
import sparkIcon from '../assets/model-icons/spark-color.svg'
import baichuanIcon from '../assets/model-icons/baichuan-color.svg'
import stepfunIcon from '../assets/model-icons/stepfun-color.svg'
import mistralIcon from '../assets/model-icons/mistral-color.svg'
import metaIcon from '../assets/model-icons/meta-color.svg'
import grokIcon from '../assets/model-icons/grok.svg'
import ollamaIcon from '../assets/model-icons/ollama.svg'
import siliconcloudIcon from '../assets/model-icons/siliconcloud-color.svg'
import openrouterIcon from '../assets/model-icons/openrouter-color.svg'
import groqIcon from '../assets/model-icons/groq.svg'
import bytedanceIcon from '../assets/model-icons/bytedance-color.svg'

/** 内置官方品牌标识（@lobehub/icons-static-svg v1.107.0，MIT；见 assets/model-icons/README.txt）。 */
const BRAND_ICONS: Record<ModelBrandKey, string> = {
  openai: openaiIcon,
  claude: claudeIcon,
  deepseek: deepseekIcon,
  gemini: geminiIcon,
  gemma: gemmaIcon,
  qwen: qwenIcon,
  kimi: kimiIcon,
  doubao: doubaoIcon,
  volcengine: volcengineIcon,
  zhipu: zhipuIcon,
  chatglm: chatglmIcon,
  minimax: minimaxIcon,
  hunyuan: hunyuanIcon,
  wenxin: wenxinIcon,
  spark: sparkIcon,
  baichuan: baichuanIcon,
  stepfun: stepfunIcon,
  mistral: mistralIcon,
  meta: metaIcon,
  grok: grokIcon,
  ollama: ollamaIcon,
  siliconcloud: siliconcloudIcon,
  openrouter: openrouterIcon,
  groq: groqIcon,
  bytedance: bytedanceIcon
}

/**
 * 自定义模型图标：显示对应厂商 / 模型的官方标准标识；未知品牌显示通用模型图标（不使用字母）。
 */
export function ModelBrandIcon({
  model,
  className = ''
}: {
  model: Pick<CustomModelConfig, 'name' | 'modelId' | 'baseUrl'>
  className?: string
}): React.JSX.Element {
  const brand = resolveModelBrand(model)
  const src = brand.key === 'generic' ? undefined : BRAND_ICONS[brand.key]
  return (
    <span className={`mh-av mh-brand-tile ${className}`} title={`${brand.label} 标准标识`} aria-label={`${brand.label} 标识`}>
      {src ? <img src={src} alt={`${brand.label} logo`} draggable={false} /> : <Icon name="models" size={18} />}
    </span>
  )
}
