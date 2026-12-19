import { useEffect, useState } from 'react'
import { api, type RangeSummary } from './api'
import { t, fmtNum, fmtDate } from './i18n'
import { useStored } from './useStored'

type Baseline = { name: string; ts: number; km: number[]; samples: number }

export function Coverage({ range }: { range: RangeSummary }) {
  const [baseline, save] = useStored<Baseline | null>('coverage-baseline', null)
  const [name, setName] = useState('')
  const [bands, setBands] = useState<Awaited<ReturnType<typeof api.coverage>>>([])
  useEffect(() => {
    let gone = false
    const load = () =>
      api
        .coverage()
        .then((rows) => {
          if (!gone) setBands(rows)
        })
        .catch(() => {})
    load()
    const timer = setInterval(load, 60000)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [])
  const raw = range.polar_max_km ?? []
  const limit = Math.max(1, ...raw, ...(baseline?.km ?? []))
  function point(deg: number, km: number) {
    const angle = (deg * Math.PI) / 180
    const radius = (km / limit) * 123
    return [150 + Math.sin(angle) * radius, 150 - Math.cos(angle) * radius]
  }
  return (
    <div className="coverage">
      <svg viewBox="0 0 300 300" role="img" aria-label={t('Contorno de alcance')}>
        {[0.25, 0.5, 0.75, 1].map((r) => (
          <circle key={r} cx="150" cy="150" r={123 * r} fill="none" stroke="var(--line-strong)" />
        ))}
        <path d="M27 150h246M150 27v246" stroke="var(--line-strong)" />
        {baseline?.km.map(
          (km, i) => km > 0 && <path key={i} d={'M150 150L' + point(i, km)} stroke="var(--muted)" strokeWidth="1.8" />,
        )}
        {raw.map(
          (km, i) =>
            km > 0 && (
              <path key={i} d={'M150 150L' + point(i, km)} stroke="var(--info)" strokeWidth="1.6" opacity=".7">
                <title>
                  {i}° · {fmtNum(km, 1)} km
                </title>
              </path>
            ),
        )}
        {range.outline.map((p) => (
          <circle
            key={p.bearing}
            cx={point(p.bearing, p.km)[0]}
            cy={point(p.bearing, p.km)[1]}
            r="1.2"
            fill="var(--text)"
          />
        ))}
        {[0, 90, 180, 270].map((i) => (
          <text
            key={i}
            x={point(i, limit * 1.13)[0]}
            y={point(i, limit * 1.13)[1] + 4}
            fontSize="10"
            fill="currentColor"
            textAnchor="middle"
          >
            {i}°
          </text>
        ))}
      </svg>
      <div>
        <h3>{t('Comparar antenas')}</h3>
        <p className="hint">
          {fmtNum(limit, 1)} km · <b style={{ color: 'var(--info)' }}>{t('Bruto')}</b> · {t('Suave')} ●
        </p>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault()
            if (name.trim()) save({ name: name.trim(), ts: Date.now() / 1000, km: raw, samples: range.stats.positions })
          }}
        >
          <input
            aria-label={t('Referência')}
            placeholder={t('Referência')}
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button disabled={!name.trim() || !range.max_km}>{t('Salvar referência neste navegador')}</button>
        </form>
        {baseline && (
          <p className="muted">
            {t('Referência')} · {baseline.name} · {fmtDate(baseline.ts, { dateStyle: 'short' })} ·{' '}
            {fmtNum(Math.max(...baseline.km), 1)} km · {fmtNum(baseline.samples)} {t('Posições')}
            <button onClick={() => save(null)} aria-label={t('Fechar')}>
              ×
            </button>
          </p>
        )}
        <h3>{t('Posições por altitude')} · 24 h</h3>
        <div className="table-wrap" style={{ maxHeight: 210 }}>
          <table>
            <thead>
              <tr>
                <th>ft</th>
                <th>{t('Posições')}</th>
                <th>{t('Máx')} · km</th>
                <th>RSSI · dBFS</th>
              </tr>
            </thead>
            <tbody>
              {bands.map((b) => (
                <tr key={b.feet}>
                  <td>
                    {b.feet}–{b.feet + 4999}
                  </td>
                  <td>{b.samples}</td>
                  <td>{fmtNum(b.km, 1)}</td>
                  <td>{b.rssi == null ? '—' : fmtNum(b.rssi, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!bands.length && <p>{t('Sem amostras')}</p>}
        </div>
      </div>
    </div>
  )
}
