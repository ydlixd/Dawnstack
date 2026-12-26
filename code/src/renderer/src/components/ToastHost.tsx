import { useUiStore } from '../stores/ui.store'

export function ToastHost(): React.JSX.Element {
  const toasts = useUiStore((s) => s.toasts)
  return (
    <div className="toast-wrap">
      {toasts.map((t) => (
        <div className="toast" key={t.id}>
          {t.text}
        </div>
      ))}
    </div>
  )
}
