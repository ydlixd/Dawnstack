import { useMemo } from 'react'
import { highlightSegments, splitHighlightTerms } from '@shared/highlight'

export function Highlight({ text, query }: { text: string; query: string }): React.JSX.Element {
  const segs = useMemo(() => highlightSegments(text, splitHighlightTerms(query)), [text, query])
  return (
    <>
      {segs.map((s, i) =>
        s.match ? (
          <mark key={i} className="hl">
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        )
      )}
    </>
  )
}
