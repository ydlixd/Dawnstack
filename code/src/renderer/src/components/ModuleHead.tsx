import type { ReactNode } from 'react'

export function ModuleHead({
  kicker,
  title,
  sub,
  actions
}: {
  kicker: string
  title: string
  sub?: string
  actions?: ReactNode
}): React.JSX.Element {
  return (
    <div className="module-head">
      <div className="module-head-main">
        <div className="module-kicker">
          <i />
          {kicker}
        </div>
        <h1 className="module-title">{title}</h1>
        {sub ? <p className="module-sub">{sub}</p> : null}
      </div>
      {actions ? <div className="module-actions">{actions}</div> : null}
    </div>
  )
}
