import { Icon } from './icons'
import { AGENT_KEYS } from '@shared/agents'

export type ModelsTabKey = 'default' | 'custom'

/** 「模型」节点内两个页签：每个引擎的默认模型 + 自定义大模型。 */
export function ModelsTabs({
  tab,
  customCount,
  onChange
}: {
  tab: ModelsTabKey
  customCount: number
  onChange: (tab: ModelsTabKey) => void
}): React.JSX.Element {
  return (
    <div className="mh-tabs" role="tablist" aria-label="模型类型">
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'default'}
        className={`mh-tab ${tab === 'default' ? 'on' : ''}`}
        onClick={() => onChange('default')}
      >
        <Icon name="layers" size={14} />
        默认模型 <span className="n">{AGENT_KEYS.length}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === 'custom'}
        className={`mh-tab ${tab === 'custom' ? 'on' : ''}`}
        onClick={() => onChange('custom')}
      >
        <Icon name="grid" size={14} />
        自定义模型 <span className="n">{customCount}</span>
      </button>
    </div>
  )
}
