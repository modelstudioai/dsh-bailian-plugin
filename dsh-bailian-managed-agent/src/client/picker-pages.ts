import { useEffect, useState } from 'react'

export function usePickerPages<T extends { id: string }>(enabled: boolean,
  list: (after: string, signal: AbortSignal) => Promise<{ items: T[]; cursor: string | null }>,
) {
  const [items, setItems] = useState<T[]>([])
  const [after, setAfter] = useState('')
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setLoading(true)
    setFailed(false)
    void list(after, controller.signal).then(page => {
      if (controller.signal.aborted) return
      setItems(previous => [...new Map([...previous, ...page.items].map(item => [item.id, item])).values()])
      setCursor(page.cursor)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [after, attempt, enabled, list])

  return { items, cursor, loading, failed,
    more: () => { if (cursor) setAfter(cursor) },
    retry: () => setAttempt(value => value + 1),
    reset: () => { setAfter(''); setCursor(null); setItems([]); setFailed(false) },
  }
}
