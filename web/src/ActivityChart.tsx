import { useEffect, useState } from 'react'
import { api, type HourSample } from './api'
import { fmtDate, fmtNum, t } from './i18n'

export function ActivityChart({ visible, hours = 24 }: { visible: boolean; hours?: number }) {
  const [rows, setRows] = useState<HourSample[]>([])
  const [metric, setMetric] = useState<'aircraft' | 'km' | 'rssi'>('aircraft')
  const [focus, setFocus] = useState<number>()
  useEffect(() => {
    if (!visible) return
    let cancelled = false
    const load = () =>
      api
        .telemetry(hours)
        .then((r) => {
          if (!cancelled) setRows(r)
        })
        .catch(() => {})
    load()
    const id = setInterval(load, 60000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [visible, hours])
  const values = rows.flatMap((r) => r[metric] ?? [])
  const floor = metric === 'rssi' ? Math.floor(Math.min(-1, ...values)) - 1 : 0
  const span = Math.max(1, Math.max(...values) - floor)
  const unit = { aircraft: '', km: ' km', rssi: ' dBFS' }[metric]
  const time = (row: HourSample) =>
    fmtDate(row.hour, { ...(hours > 24 ? { weekday: 'short' as const } : {}), hour: '2-digit', minute: '2-digit' })
  const describe = (row: HourSample) =>
    time(row) +
    ' · ' +
    (row[metric] == null ? t('Sem amostras') : fmtNum(row[metric], metric === 'aircraft' ? 0 : 1) + unit)
  const selected = rows.find((row) => row.hour === focus) ?? rows.at(-1)
  return (
    <section className="panel activity">
      <div className="panel-head">
        <h2>ADS-B · {hours} h</h2>
        <select value={metric} aria-label={t('Gráficos')} onChange={(e) => setMetric(e.target.value as typeof metric)}>
          <option value="aircraft">{t('Aeronaves com posição')}</option>
          <option value="km">{t('Alcance')} · km</option>
          <option value="rssi">RSSI · dBFS</option>
        </select>
      </div>
      <div className="hours-scroll">
        <div
          className="hour-bars"
          style={{ minWidth: hours * 5, gap: hours > 48 ? 1 : undefined }}
          onMouseLeave={() => setFocus(undefined)}
        >
          {rows.map((row) => (
            <button
              key={row.hour}
              title={describe(row)}
              aria-label={describe(row)}
              aria-pressed={row === selected}
              onFocus={() => setFocus(row.hour)}
              onClick={() => setFocus(row.hour)}
              onMouseEnter={() => setFocus(row.hour)}
            >
              {row[metric] != null && <i style={{ height: Math.max(3, ((row[metric] - floor) / span) * 100) + '%' }} />}
            </button>
          ))}
        </div>
      </div>
      <div className="hour-scale">
        <span>{rows[0] && time(rows[0])}</span>
        <b>{selected ? describe(selected) : '—'}</b>
        <span>{rows.length > 0 && time(rows[rows.length - 1])}</span>
      </div>
    </section>
  )
}
