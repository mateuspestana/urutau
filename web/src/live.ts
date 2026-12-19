import { useEffect, useState, useSyncExternalStore } from 'react'
import { api } from './api'

function subscribe(notify: () => void) {
  document.addEventListener('visibilitychange', notify)
  return () => document.removeEventListener('visibilitychange', notify)
}

export function useForeground() {
  return useSyncExternalStore(subscribe, () => !document.hidden)
}

export type Frame = Awaited<ReturnType<typeof api.aircraft>>

/** Um fluxo por painel. Se o proxy não transmite SSE, usa o endpoint HTTP antigo. */
export function useTraffic(enabled: boolean, active: boolean, refresh: () => void) {
  const [frame, setFrame] = useState<Frame>()
  useEffect(() => {
    if (!enabled) return
    let closed = false
    let source: EventSource | undefined
    let retry = 0
    let timer = 0
    let generation = 0
    const fallback = async (id: number) => {
      try {
        const data = await api.aircraft()
        if (!closed && id === generation) setFrame(data)
      } catch {
        /* o status sinaliza quando a estação fica offline */
      }
      if (!closed && id === generation) timer = window.setTimeout(() => fallback(id), active ? 1000 : 5000)
    }
    const connect = () => {
      const id = ++generation
      clearTimeout(timer)
      const fail = () => {
        if (closed || id !== generation) return
        source?.close()
        clearTimeout(timer)
        void fallback(++generation)
        retry = window.setTimeout(connect, 30000)
      }
      if (!window.EventSource) return fail()
      source = new EventSource('/api/events/stream?active=' + active)
      const watchdog = () => {
        clearTimeout(timer)
        timer = window.setTimeout(fail, 12000)
      }
      watchdog()
      let initial = true
      source.addEventListener('mode', () => {
        if (!initial) refresh()
        initial = false
      })
      source.addEventListener('aircraft', (event) => {
        if (id !== generation || closed) return
        watchdog()
        try {
          setFrame(JSON.parse(event.data))
        } catch {
          fail()
        }
      })
      source.onerror = fail
    }
    connect()
    return () => {
      closed = true
      source?.close()
      clearTimeout(timer)
      clearTimeout(retry)
    }
  }, [enabled, active, refresh])
  return frame
}
