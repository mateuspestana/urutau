import { useEffect, useState } from 'react'
import { api, type StationEvent } from './api'
import { eventKind, fmtDate, t } from './i18n'
import { ActivityChart } from './ActivityChart'

export function StationHistory({ visible }: { visible: boolean }) {
  const [items, setItems] = useState<StationEvent[]>([])
  const [filter, setFilter] = useState('')
  const [hours, setHours] = useState(48)
  const [offline, setOffline] = useState(false)
  useEffect(() => {
    if (!visible) return
    let stopped = false
    const load = async () => {
      try {
        const [events, alerts] = await Promise.all([api.logEvents(250), api.alerts({ limit: 100 })])
        if (stopped) return
        const rows = alerts.items.map((a) => ({ ts: a.ts, kind: a.kind, detail: a.title }))
        setItems([...events, ...rows].sort((a, b) => b.ts - a.ts))
        setOffline(false)
      } catch {
        if (!stopped) setOffline(true)
      }
    }
    load()
    const id = setInterval(load, 30000)
    return () => {
      stopped = true
      clearInterval(id)
    }
  }, [visible])
  const rows = items.filter((e) =>
    [eventKind(e.kind), e.detail].join(' ').toLowerCase().includes(filter.toLowerCase().trim()),
  )
  return (
    <>
      <div className="row">
        {[24, 48, 168].map((n) => (
          <button key={n} aria-pressed={n === hours} className={n === hours ? 'on' : ''} onClick={() => setHours(n)}>
            {n} h
          </button>
        ))}
      </div>
      <ActivityChart visible={visible} hours={hours} />
      <section className="panel">
        <div className="panel-head">
          <h2>{t('Eventos e alertas')}</h2>
          <input
            type="search"
            value={filter}
            aria-label={t('Filtrar eventos')}
            placeholder={t('Filtrar eventos')}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        {offline && <p role="status">{t('sem conexão com a estação')}</p>}
        <div className="table-wrap" style={{ maxHeight: 320 }}>
          <table>
            <tbody>
              {rows.map((e, i) => (
                <tr key={i}>
                  <td>{fmtDate(e.ts, { dateStyle: 'short', timeStyle: 'medium' })}</td>
                  <td>{eventKind(e.kind)}</td>
                  <td>{e.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <p>{t('Sem amostras')}</p>}
        </div>
      </section>
    </>
  )
}
