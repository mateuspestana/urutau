import { useEffect, useMemo, useState } from 'react'
import { AdsbMap } from './AdsbMap'
import { api, type Aircraft, type ReplayPoint } from './api'
import { fmtDate, fmtNum, t } from './i18n'

function localStart() {
  const date = new Date(Date.now() - 1800000)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function Replay({ center, visible }: { center: [number, number]; visible: boolean }) {
  const [start, setStart] = useState(localStart)
  const [minutes, setMinutes] = useState(30)
  const [points, setPoints] = useState<ReplayPoint[]>([])
  const [time, setTime] = useState(0)
  const [speed, setSpeed] = useState(0)
  const [density, setDensity] = useState(false)
  const [selected, select] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const end = points.at(-1)?.ts ?? 0
  const load = async () => {
    setSpeed(0)
    setBusy(true)
    select(null)
    setPoints([])
    try {
      const result = await api.replay(new Date(start).getTime() / 1000, minutes)
      setPoints(result.points)
      setTime(result.points[0]?.ts ?? 0)
      setNotice(
        result.truncated ? t('Janela incompleta. Reduza o período.') : result.points.length ? '' : t('Sem amostras'),
      )
    } catch {
      setNotice(t('sem conexão com a estação'))
    } finally {
      setBusy(false)
    }
  }
  const running = visible && !density && speed > 0 && time < end
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setTime((ts) => Math.min(ts + speed / 4, end)), 250)
    return () => clearInterval(timer)
  }, [speed, running, end])
  const frame = useMemo(() => {
    const latest = new Map<string, Aircraft>()
    for (const p of points) {
      if (p.ts > time) break
      if (p.ts < time - 20) continue
      latest.set(p.hex, {
        hex: p.hex,
        flight: p.flight ?? undefined,
        lat: p.lat,
        lon: p.lon,
        alt_baro: p.alt ?? undefined,
        track: p.track ?? undefined,
        gs: p.gs ?? undefined,
      })
    }
    return [...latest.values()]
  }, [points, time])
  const profile = useMemo(
    () => (selected ? points.filter((p) => p.hex === selected && p.alt != null) : []),
    [points, selected],
  )
  const ceiling = Math.max(1, ...profile.map((p) => p.alt!))
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{t('Reprodução histórica')} · ADS-B</h2>
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          void load()
        }}
      >
        <input
          type="datetime-local"
          required
          aria-label={t('Reprodução histórica')}
          value={start}
          onChange={(e) => setStart(e.target.value)}
        />
        <select aria-label="min" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
          {[5, 15, 30, 60].map((n) => (
            <option value={n} key={n}>
              {n} min
            </option>
          ))}
        </select>
        <button disabled={busy}>{t('Carregar período')}</button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {points.length > 0 && (
        <>
          <div className="row">
            <b>{fmtDate(time, { dateStyle: 'short', timeStyle: 'medium' })}</b>
            {[0, 1, 5, 30, 60].map((n) => (
              <button
                key={n}
                disabled={density}
                className={(running ? speed : 0) === n ? 'on' : ''}
                onClick={() => {
                  if (n && time === end) setTime(points[0].ts)
                  setSpeed(n)
                }}
              >
                {n ? n + '×' : 'Ⅱ'}
              </button>
            ))}
            <button aria-pressed={density} className={density ? 'on' : ''} onClick={() => setDensity(!density)}>
              {t('Densidade de posições')}
            </button>
          </div>
          <input
            aria-label={t('Reprodução histórica')}
            style={{ width: '100%' }}
            type="range"
            min={points[0].ts}
            max={end}
            step="any"
            value={time}
            disabled={density}
            onChange={(e) => setTime(Number(e.target.value))}
          />
          <div className="map-wrap">
            <AdsbMap
              center={center}
              aircraft={density ? [] : frame}
              markers={[]}
              visible={visible}
              selectedHex={selected}
              onSelect={select}
              density={density ? points : undefined}
            />
          </div>
          {!density && profile.length > 1 && (
            <>
              <b>
                {selected} · {fmtNum(ceiling, 0)} ft
              </b>
              <svg
                viewBox="0 0 600 75"
                style={{ width: '100%', height: 100 }}
                preserveAspectRatio="none"
                aria-label="ft"
              >
                <polyline
                  fill="none"
                  stroke="var(--info)"
                  strokeWidth="2"
                  points={profile
                    .map(
                      (p) =>
                        ((p.ts - points[0].ts) * 600) / Math.max(1, end - points[0].ts) +
                        ',' +
                        (72 - (70 * p.alt!) / ceiling),
                    )
                    .join(' ')}
                />
              </svg>
            </>
          )}
        </>
      )}
    </section>
  )
}
