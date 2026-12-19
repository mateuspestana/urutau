import { useEffect, useState } from 'react'
import { api, type ObsObject } from './api'
import { clock } from './decoderUtil'
import { fmtNum, t } from './i18n'
import { useStored } from './useStored'

type Reading = { ts: number; data: Record<string, unknown> }

export function DeviceHistory({ device, visible }: { device: ObsObject; visible: boolean }) {
  const [rows, setRows] = useState<Reading[]>([])
  const [field, setField] = useState('')
  const [hours, setHours] = useState(24)
  const { key, source } = device
  useEffect(() => {
    if (!visible) return
    let cancelled = false
    const load = async () => {
      const since = Date.now() / 1000 - hours * 3600
      try {
        const points =
          source === 'ism'
            ? (await api.obsMessages(source, { key, limit: 500 })).reverse().filter((r) => r.ts >= since)
            : (await api.obsTrack(source, key, since)).map(({ ts, lat, lon, alt }) => ({ ts, data: { alt, lat, lon } }))
        if (!cancelled) setRows(points.slice(-500))
      } catch {
        if (!cancelled) setRows([])
      }
    }
    load()
    const timer = setInterval(load, 15000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [visible, key, source, hours])
  const fields = [...new Set(rows.flatMap((r) => Object.keys(r.data).filter((k) => typeof r.data[k] === 'number')))]
  const metric = fields.includes(field) ? field : (fields[0] ?? '')
  return (
    <div>
      <h3>{t('Histórico do dispositivo')}</h3>
      <div className="row">
        <select value={hours} aria-label="h" onChange={(e) => setHours(Number(e.target.value))}>
          {[1, 24, 168].map((n) => (
            <option key={n} value={n}>
              {n} h
            </option>
          ))}
        </select>
        {metric && (
          <select aria-label={t('Gráficos')} value={metric} onChange={(e) => setField(e.target.value)}>
            {fields.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        )}
      </div>
      {metric ? (
        <Series key={metric} id={JSON.stringify([source, key, metric])} metric={metric} rows={rows} />
      ) : (
        <p>{t('Sem amostras')}</p>
      )}
    </div>
  )
}

function Series({ rows, metric, id }: { rows: Reading[]; metric: string; id: string }) {
  const [threshold, setThreshold] = useStored('limit-' + id, '')
  const points = rows.flatMap((row) => {
    const v = row.data[metric]
    return typeof v === 'number' ? [{ v, ts: row.ts }] : []
  })
  const min = Math.min(...points.map((p) => p.v))
  const max = Math.max(...points.map((p) => p.v))
  const latest = points[points.length - 1]
  const exceeded = threshold !== '' && latest.v > Number(threshold)
  const coords = points.map((p) => [
    4 + (292 * (p.ts - points[0].ts)) / Math.max(1, latest.ts - points[0].ts),
    84 - (80 * (p.v - min)) / (max - min || 1),
  ])
  return (
    <>
      <svg viewBox="0 0 300 88" style={{ width: '100%', background: 'var(--bg-elev)' }}>
        <polyline points={coords.map((p) => p.join(',')).join(' ')} stroke="var(--info)" fill="none" />
        {coords.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r="2" fill="var(--info)">
            <title>
              {clock(points[i].ts)} · {fmtNum(points[i].v)}
            </title>
          </circle>
        ))}
      </svg>
      <p className="hint">
        {fmtNum(min)} – {fmtNum(max)} · n={points.length}
      </p>
      <label>
        {t('Limite superior')}
        <input type="number" step="any" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
      </label>
      <p role="status" className={exceeded ? 'warn-text' : ''}>
        {exceeded ? '⚠ ' : ''}
        {clock(latest.ts)} · {metric} {fmtNum(latest.v)}
      </p>
    </>
  )
}
