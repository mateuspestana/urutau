// Autor: Matheus C. Pestana
// Dados das capturas de satélite: detalhe de uma passagem, estatísticas acumuladas e calendário de previsões.
import { Fragment, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api'
import type { SatCapture, SkyQuality, SatCaptureDetail, SatPass, SatSkyPoint, SatStatGroup, SatStats } from './api'
import { fmtBytes } from './decoderUtil'
import { fmtDate, fmtNum, t, tn } from './i18n'
import { VERDICT_LABEL, VERDICT_TONE, compass } from './satShared'
import { SkyPlot } from './SkyPlot'

const pct = (r: number | null | undefined) => (r == null ? '—' : `${Math.round(r * 100)}%`)
const deg = (v: number | null | undefined) => (v == null ? '—' : `${fmtNum(v, 0)}°`)
const db = (v: number | null | undefined) => (v == null ? '—' : `${fmtNum(v, 1)} dB`)
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`

function Dl({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="ac-fields sat-dl">
      {rows.map(([k, v]) => (
        <Fragment key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

/** Uma série no tempo (SNR ou elevação), com faixas onde o decodificador travou. Um eixo só. */
function TimeChart({
  points,
  value,
  unit,
  label,
  t0,
  t1,
  yMax,
  hover,
  setHover,
}: {
  points: SatSkyPoint[]
  value: (p: SatSkyPoint) => number | null | undefined
  unit: string
  label: string
  t0: number
  t1: number
  yMax: number
  hover: number | null
  setHover: (i: number | null) => void
}) {
  const W = 560
  const H = 120
  const L = 36
  const R = 8
  const T = 8
  const B = 20
  const x = (ts: number) => L + ((ts - t0) / Math.max(1, t1 - t0)) * (W - L - R)
  const y = (v: number) => T + (1 - Math.min(1, Math.max(0, v / yMax))) * (H - T - B)
  const pts = points.map((p, i) => ({ i, p, v: value(p) })).filter((q) => q.v != null) as { i: number; p: SatSkyPoint; v: number }[]
  const path = pts.map((q, k) => `${k ? 'L' : 'M'}${x(q.p.t).toFixed(1)} ${y(q.v).toFixed(1)}`).join(' ')
  // trechos contínuos com sync, para sombrear
  const bands: [number, number][] = []
  points.forEach((p, i) => {
    if (!p.sync) return
    const a = i > 0 ? (points[i - 1].t + p.t) / 2 : p.t
    const b = i < points.length - 1 ? (points[i + 1].t + p.t) / 2 : p.t
    const last = bands[bands.length - 1]
    if (last && Math.abs(last[1] - a) < 1) last[1] = b
    else bands.push([a, b])
  })
  const ticks = [0, yMax / 2, yMax]
  const minutes = Math.max(1, Math.round((t1 - t0) / 60))
  const xt = Array.from({ length: Math.min(6, minutes) + 1 }, (_, k) => t0 + (k * (t1 - t0)) / Math.min(6, minutes))
  const h = hover != null ? points[hover] : null
  const hv = h ? value(h) : null
  return (
    <figure className="sat-chart">
      <figcaption className="muted">{label}</figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={label}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          const ts = t0 + (((e.clientX - box.left) / box.width) * W - L) / (W - L - R) * (t1 - t0)
          let best: number | null = null
          let dist = Infinity
          points.forEach((p, i) => {
            const d = Math.abs(p.t - ts)
            if (d < dist) {
              dist = d
              best = i
            }
          })
          setHover(best)
        }}
      >
        {bands.map(([a, b], k) => (
          <rect key={k} x={x(a)} y={T} width={Math.max(1, x(b) - x(a))} height={H - T - B} className="sat-chart-sync" />
        ))}
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className="sat-chart-grid" />
            <text x={L - 4} y={y(v) + 3} textAnchor="end" className="sat-chart-tick">
              {fmtNum(v, 0)}
            </text>
          </g>
        ))}
        {xt.map((ts, k) => (
          <text
            key={ts}
            x={x(ts)}
            y={H - 6}
            textAnchor={k === 0 ? 'start' : k === xt.length - 1 ? 'end' : 'middle'}
            className="sat-chart-tick"
          >
            {mmss(ts - t0)}
          </text>
        ))}
        {path ? <path d={path} className="sat-chart-line" fill="none" /> : null}
        {h ? (
          <>
            <line x1={x(h.t)} x2={x(h.t)} y1={T} y2={H - B} className="sat-chart-cross" />
            {hv != null ? <circle cx={x(h.t)} cy={y(hv)} r={4} className="sat-chart-dot" /> : null}
          </>
        ) : null}
      </svg>
      <p className="sat-chart-read muted">
        {h
          ? `${mmss(h.t - t0)} · ${hv != null ? `${fmtNum(hv, 1)} ${unit}` : '—'} · az ${fmtNum(h.az, 0)}° · el ${fmtNum(h.el, 0)}° · ${h.sync ? t('travou') : t('sem travar')}`
          : t('Passe o mouse sobre o gráfico para ler os valores.')}
      </p>
    </figure>
  )
}

export function SatCaptureDetailModal({ dir, onClose }: { dir: string; onClose: () => void }) {
  const [det, setDet] = useState<SatCaptureDetail | null>(null)
  const [err, setErr] = useState('')
  const [hover, setHover] = useState<number | null>(null)
  useEffect(() => {
    let off = false
    api
      .satCapture(dir)
      .then((d) => !off && setDet(d))
      .catch((e) => !off && setErr(String(e)))
    return () => {
      off = true
    }
  }, [dir])

  const track = det?.sky_track || []
  const hasSnr = track.some((p) => p.snr != null)
  const t0 = track.length ? track[0].t : det?.start || 0
  const t1 = track.length ? track[track.length - 1].t : t0 + 1
  const snrMax = Math.max(6, ...track.map((p) => p.snr ?? 0))
  const hoverPt = hover != null ? track[hover] : null
  const ver = det?.verdict

  const rows: [string, string][] = det
    ? [
        [t('Início'), det.start ? fmtDate(det.start, { dateStyle: 'medium', timeStyle: 'medium' }) : '—'],
        [t('Duração gravada'), det.elapsed != null ? mmss(det.elapsed) : '—'],
        [t('Elev. máx'), deg(det.max_el)],
        [t('Trajeto'), det.aos_az != null && det.los_az != null ? `${compass(det.aos_az)} → ${compass(det.los_az)}` : '—'],
        [t('Ganho'), det.gain != null ? `${fmtNum(det.gain, 1)} dB` : '—'],
        [t('Pipeline'), (det.pipeline_used || '—').replace('meteor_m2-x_lrpt_80k', '80k').replace('meteor_m2-x_lrpt', '72k')],
        [t('SNR pico'), db(det.snr_peak)],
        [t('SNR médio'), db(det.snr_mean)],
        [t('Tempo travado'), det.sync_seconds != null ? mmss(det.sync_seconds) : '—'],
        [t('Trajeto travado'), det.track_points ? `${pct(det.sync_fraction)} (${det.sync_points}/${det.track_points})` : '—'],
        [
          t('Travou entre'),
          det.first_sync_el != null ? `${deg(det.first_sync_el)} → ${deg(det.last_sync_el)} · ${t('mínima')} ${deg(det.lowest_sync_el)}` : '—',
        ],
        [t('Elevação no SNR máximo'), deg(det.el_at_peak_snr)],
        [t('Piso de ruído'), det.noise_db != null ? `${db(det.noise_db)} (p10 ${db(det.noise_p10)})` : t('não medido')],
        [t('Imagens'), String(det.image_count)],
        [t('Tamanho total'), fmtBytes(det.bytes)],
        [t('Dados brutos (.cadu)'), det.cadu_bytes ? fmtBytes(det.cadu_bytes) : '—'],
        [t('Idade do TLE na captura'), det.tle_epoch && det.start ? t('{n} h', { n: fmtNum((det.start - det.tle_epoch) / 3600, 0) }) : '—'],
      ]
    : []

  // portal no body: dentro da aba o z-index do modal ficava preso abaixo do cabeçalho fixo
  return createPortal(
    <div
      className="sat-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={t('Detalhes da captura')}
      onClick={onClose}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="sat-viewer-panel sat-detail" onClick={(e) => e.stopPropagation()}>
        <div className="row sat-viewer-meta">
          <b>{det?.name || dir}</b>
          {ver ? <span className={`sat-verdict sat-verdict-${VERDICT_TONE[ver] || 'off'}`}>{t(VERDICT_LABEL[ver] || ver)}</span> : null}
          <span className="spacer" />
          <button type="button" className="ghost" onClick={onClose} autoFocus>
            {t('Fechar')}
          </button>
        </div>
        <div className="sat-detail-body">
          {err ? <p className="hint">{err}</p> : null}
          {!det && !err ? <p className="hint">{t('Carregando…')}</p> : null}
          {det ? (
            <>
              <div className="sat-detail-top">
                <div>
                  <SkyPlot
                    points={det.planned_track}
                    hits={track}
                    live={hoverPt ? { az: hoverPt.az, el: hoverPt.el } : null}
                    label={t('Arco previsto e pontos registrados')}
                    maxEl={det.max_el ?? undefined}
                  />
                  <p className="sky-plot-legend muted">
                    <span>
                      <i className="on" />
                      {t('travou')}
                    </span>
                    <span>
                      <i className="off" />
                      {t('sem travar')}
                    </span>
                  </p>
                </div>
                <Dl rows={rows} />
              </div>
              {track.length ? (
                <>
                  {hasSnr ? (
                    <TimeChart
                      points={track}
                      value={(p) => p.snr}
                      unit="dB"
                      label={t('SNR ao longo da passagem (dB) · faixa verde: decodificador travado')}
                      t0={t0}
                      t1={t1}
                      yMax={Math.ceil(snrMax)}
                      hover={hover}
                      setHover={setHover}
                    />
                  ) : (
                    <p className="hint">{t('Esta captura é anterior ao registro do SNR por ponto; só a elevação está disponível.')}</p>
                  )}
                  <TimeChart
                    points={track}
                    value={(p) => p.el}
                    unit="°"
                    label={t('Elevação do satélite (°) · faixa verde: decodificador travado')}
                    t0={t0}
                    t1={t1}
                    yMax={90}
                    hover={hover}
                    setHover={setHover}
                  />
                </>
              ) : (
                <p className="hint">{t('Sem pontos registrados nesta captura.')}</p>
              )}
              {det.image_list.length ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>{t('Imagem')}</th>
                        <th>{t('Produto')}</th>
                        <th>{t('Dimensões')}</th>
                        <th>{t('Tamanho')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {det.image_list.map((im) => (
                        <tr key={im.rel}>
                          <td>
                            <a href={api.satFileUrl(im.rel)} target="_blank" rel="noreferrer">
                              {im.rel.split('/').pop()}
                            </a>
                          </td>
                          <td>{im.product || '—'}</td>
                          <td>{im.w && im.h ? `${im.w} × ${im.h}` : '—'}</td>
                          <td>{fmtBytes(im.bytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** Barra horizontal de taxa (0–100%) com o número ao lado; a taxa é o dado, a cor é uma só. */
function RateBar({ g }: { g: SatStatGroup }) {
  const r = g.ok_rate ?? 0
  return (
    <span className="sat-rate" title={t('{ok} de {n} com imagem', { ok: g.ok, n: g.n })}>
      <span className="sat-rate-track">
        <span className="sat-rate-fill" style={{ width: `${Math.round(r * 100)}%` }} />
      </span>
      <span className="sat-rate-num">{pct(g.ok_rate)}</span>
    </span>
  )
}

function GroupTable({ title, rows }: { title: string; rows: { label: string; g: SatStatGroup }[] }) {
  if (!rows.length) return null
  return (
    <div className="sat-stat-table">
      <h3 className="sat-day-title">{title}</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th />
              <th>{t('Passagens')}</th>
              <th>{t('Com imagem')}</th>
              <th>{t('Travou')}</th>
              <th>{t('SNR pico médio')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ label, g }) => (
              <tr key={label}>
                <td>{label}</td>
                <td>{g.n}</td>
                <td>
                  <RateBar g={g} />
                </td>
                <td>{pct(g.lock_rate)}</td>
                <td>{db(g.snr_peak_avg)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function SatStatsPanel({ refreshKey, openDetail }: { refreshKey: number; openDetail: (dir: string) => void }) {
  const [st, setSt] = useState<SatStats | null>(null)
  useEffect(() => {
    api.satStats().then(setSt).catch(() => {})
  }, [refreshKey])
  if (!st) return null
  const tot = st.total
  const days = st.days.slice(-30)
  const dayMax = Math.max(1, ...days.map((d) => d.n))
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{t('Estatísticas das capturas')}</h2>
        <p>
          {tn('{n} passagem avaliada', '{n} passagens avaliadas', tot.n)}
          {st.interrupted ? ` · ${tn('{n} interrompida fica de fora', '{n} interrompidas ficam de fora', st.interrupted)}` : ''}
        </p>
      </div>
      <div className="row">
        <a className="ghost" href={api.satStatsCsvUrl()} download>
          {t('Exportar histórico (CSV)')}
        </a>
      </div>
      {!tot.n ? (
        <p className="hint">{t('Ainda não há capturas avaliadas.')}</p>
      ) : (
        <>
          <div className="sat-tiles">
            <div className="sat-tile">
              <span className="muted">{t('Com imagem')}</span>
              <b>{pct(tot.ok_rate)}</b>
              <span className="muted">{t('{ok} de {n}', { ok: tot.ok, n: tot.n })}</span>
            </div>
            <div className="sat-tile">
              <span className="muted">{t('Travou')}</span>
              <b>{pct(tot.lock_rate)}</b>
              <span className="muted">{t('{ok} de {n}', { ok: tot.locked, n: tot.n })}</span>
            </div>
            <div className="sat-tile">
              <span className="muted">{t('SNR pico médio')}</span>
              <b>{db(tot.snr_peak_avg)}</b>
            </div>
            <div className="sat-tile">
              <span className="muted">{t('Menor elev. máx com imagem')}</span>
              <b>{deg(st.lowest_ok_max_el)}</b>
            </div>
            <div className="sat-tile">
              <span className="muted">{t('Menor elevação em que travou')}</span>
              <b>{deg(st.lowest_sync_el)}</b>
            </div>
            <div className="sat-tile">
              <span className="muted">{t('Piso de ruído médio')}</span>
              <b>{db(st.noise.avg_db)}</b>
              <span className="muted">
                {st.noise.n ? tn('{n} medição', '{n} medições', st.noise.n) : t('medido a partir da 0.11')}
                {st.noise.ok_avg_db != null ? ` · ${t('nas boas')} ${db(st.noise.ok_avg_db)}` : ''}
              </span>
            </div>
          </div>
          <p className="hint">
            {st.suggest_min_el != null
              ? t('A partir de {e}° de elevação máxima, metade ou mais das suas passagens deu imagem. Bom valor para a elevação mínima.', {
                  e: fmtNum(st.suggest_min_el, 0),
                })
              : t('Ainda não há passagens suficientes (3 por faixa) para sugerir uma elevação mínima.')}
          </p>
          <GroupTable
            title={t('Por elevação máxima')}
            rows={st.by_el.filter((b) => b.n).map((b) => ({ label: `${fmtNum(b.from, 0)}–${fmtNum(b.to, 0)}°`, g: b }))}
          />
          <GroupTable title={t('Por satélite')} rows={st.by_sat.map((g) => ({ label: String(g.key), g }))} />
          <GroupTable title={t('Por ganho')} rows={st.by_gain.map((g) => ({ label: `${fmtNum(g.key, 1)} dB`, g }))} />
          <GroupTable
            title={t('Por pipeline')}
            rows={st.by_pipeline.map((g) => ({
              label: String(g.key).replace('meteor_m2-x_lrpt_80k', '80k').replace('meteor_m2-x_lrpt', '72k'),
              g,
            }))}
          />
          {days.length > 1 ? (
            <div className="sat-stat-table">
              <h3 className="sat-day-title">{t('Capturas por dia (últimos 30 com captura)')}</h3>
              <div className="sat-days" role="img" aria-label={t('Capturas por dia')}>
                {days.map((d) => (
                  <span key={d.day} className="sat-days-col" title={t('{d}: {n} capturas, {ok} com imagem', { d: d.day, n: d.n, ok: d.ok })}>
                    <span className="sat-days-bar" style={{ height: `${(d.n / dayMax) * 100}%` }}>
                      <span className="sat-days-ok" style={{ height: `${d.n ? (d.ok / d.n) * 100 : 0}%` }} />
                    </span>
                  </span>
                ))}
              </div>
              <p className="sky-plot-legend muted">
                <span>
                  <i className="sat-legend-all" />
                  {t('capturas')}
                </span>
                <span>
                  <i className="on" />
                  {t('com imagem')}
                </span>
              </p>
            </div>
          ) : null}
          {st.best.length ? (
            <div className="sat-stat-table">
              <h3 className="sat-day-title">{t('Melhores passagens (SNR pico)')}</h3>
              <div className="table-wrap">
                <table>
                  <tbody>
                    {st.best.map((b) => (
                      <tr key={b.dir}>
                        <td>{b.name || b.dir}</td>
                        <td>{b.start ? fmtDate(b.start, { dateStyle: 'short', timeStyle: 'short' }) : ''}</td>
                        <td>{db(b.snr_peak)}</td>
                        <td>{deg(b.max_el)}</td>
                        <td>{tn('{n} imagem', '{n} imagens', b.images)}</td>
                        <td>
                          <button type="button" className="ghost" onClick={() => openDetail(b.dir)}>
                            {t('Detalhes')}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

const dayStart = (ts: number) => {
  const d = new Date(ts * 1000)
  d.setHours(0, 0, 0, 0)
  return d.getTime() / 1000
}

/** Uma linha por dia, 24 h na horizontal; cada passagem é um bloco com a elevação máxima escrita. */
export function PassCalendar({
  passes,
  minEl,
  selId,
  onSelect,
}: {
  passes: SatPass[]
  minEl: number
  selId: string | null
  onSelect: (id: string) => void
}) {
  const days = useMemo(() => {
    const m = new Map<number, SatPass[]>()
    for (const p of passes) {
      const k = dayStart(p.aos)
      m.set(k, [...(m.get(k) || []), p])
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0])
  }, [passes])
  if (!days.length) return null
  return (
    <div className="sat-cal" role="table" aria-label={t('Calendário de passagens')}>
      <div className="sat-cal-row sat-cal-head" role="row">
        <span />
        <span className="sat-cal-hours">
          {[0, 6, 12, 18, 24].map((h) => (
            <i key={h} style={{ left: `${(h / 24) * 100}%` }}>
              {String(h).padStart(2, '0')}h
            </i>
          ))}
        </span>
      </div>
      {days.map(([d0, list]) => (
        <div key={d0} className="sat-cal-row" role="row">
          <span className="sat-cal-day">{fmtDate(d0, { weekday: 'short', day: '2-digit', month: '2-digit' })}</span>
          <span className="sat-cal-hours">
            {list.map((p) => {
              const left = ((p.aos - d0) / 86400) * 100
              const width = Math.max(1.6, ((p.los - p.aos) / 86400) * 100)
              const good = p.max_el >= minEl && !p.blocked
              // intensidade = elevação (um tom só, claro → escuro)
              const level = p.max_el >= 60 ? 4 : p.max_el >= 45 ? 3 : p.max_el >= 30 ? 2 : p.max_el >= 15 ? 1 : 0
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`sat-cal-pass lvl-${level} ${good ? '' : 'weak'} ${selId === p.id ? 'sel' : ''}`}
                  style={{ left: `${left}%`, minWidth: `${width}%` }}
                  title={`${p.name} · ${fmtDate(p.aos, { hour: '2-digit', minute: '2-digit' })} · ${t('Elev. máx')} ${fmtNum(p.max_el, 0)}° · ${compass(p.aos_az)} → ${compass(p.los_az)}`}
                  onClick={() => onSelect(p.id)}
                >
                  {fmtNum(p.max_el, 0)}°
                </button>
              )
            })}
          </span>
        </div>
      ))}
      <p className="sky-plot-legend muted">
        <span>{t('Cada bloco é uma passagem com a elevação máxima; mais escuro = mais alto.')}</span>
        <span>{t('Apagados: abaixo da elevação mínima ou atrás de obstáculo.')}</span>
      </p>
    </div>
  )
}

export function CaptureComparison({caps, sky}: {caps: SatCapture[]; sky: SkyQuality | null}) {
  const [ids, setIds] = useState(['',''])
  const [details,setDetails] = useState<SatCaptureDetail[]>([])
  const [failed,setFailed] = useState(false)
  useEffect(()=>{
    if (!ids.every(Boolean)) return
    let cancelled = false
    Promise.all(ids.map(id=>api.satCapture(id))).then(rows=>{
      if (!cancelled) setDetails(rows)
    }).catch(()=>{if (!cancelled) setFailed(true)})
    return ()=>{cancelled=true}
  },[ids])
  const tracks = details.map(d=>d.sky_track ?? [])
  const top = Math.max(1,...tracks.flatMap(tr=>tr.map(p=>p.snr ?? 0)))
  const sectors = sky?.sectors ?? []
  const az = [...new Set(sectors.map(s=>s.az_from))].sort((a,b)=>a-b)
  const el = [...new Set(sectors.map(s=>s.el_from))].sort((a,b)=>b-a)
  return <details className="panel">
    <summary>{t('Comparar capturas')} · {t('Sincronismo por setor')}</summary>
    <div className="row">
      {ids.map((id,i)=><label key={i}>{i?'B':'A'}
        <select value={id} style={{maxWidth:'70vw'}} onChange={e=>{
          setDetails([])
          setFailed(false)
          setIds(ids.map((v,k)=>k===i?e.target.value:v))
        }}>
          <option value="">—</option>
          {caps.map(c=><option key={c.dir} value={c.dir} disabled={ids[1-i]===c.dir}>
            {c.name ?? c.sat} · {c.start ? fmtDate(c.start,{dateStyle:'short',timeStyle:'medium'}) : c.dir}
          </option>)}
        </select>
      </label>)}
    </div>
    {failed && <p role="status">{t('Sem amostras')}</p>}
    {details.length===2 && <>
      {details.map((d,i)=>{
        const noise = caps.filter(c=>c.dir!==d.dir && c.sat===d.sat && c.gain===d.gain && c.gain!=null && c.noise_db!=null)
          .map(c=>c.noise_db!).sort((a,b)=>a-b)
        const median = (noise[Math.floor((noise.length-1)/2)] + noise[Math.floor(noise.length/2)])/2
        return <div key={d.dir}>
          <p><b style={{color:i?'var(--ok)':'var(--info)'}}>{i?'B':'A'}</b> · {d.name ?? d.sat} · {deg(d.max_el)} · {t('SNR')} {db(d.snr_peak)} · {t('travou')} {pct(d.sync_fraction)} · {t('Imagens')} {d.image_count} · {t('Ganho')} {db(d.gain)} · {t('Ruído')} {db(d.noise_db)}</p>
          {noise.length>=5 && d.noise_db!=null && d.noise_db>median &&
            <p className="warn-text">{t('Ruído acima da mediana')} · +{db(d.noise_db-median)} (n={noise.length})</p>}
        </div>
      })}
      <div className="hour-scale"><span>0%</span><b>SNR · 0–{db(top)}</b><span>100%</span></div>
      <svg viewBox="0 0 600 120" style={{width:'100%',height:140,background:'var(--bg-elev)'}} preserveAspectRatio="none">
        {tracks.map((track,i)=> <polyline key={i} fill="none" stroke={i?'var(--ok)':'var(--info)'} strokeWidth="2"
          points={track.filter(p=>p.snr!=null).map(p=>
            600*(p.t-track[0].t)/Math.max(1,track[track.length-1].t-track[0].t)+','+(118-116*Math.max(0,p.snr!)/top)).join(' ')} />)}
      </svg>
    </>}
    <h3>{t('Sincronismo por setor')}</h3>
    <div className="table-wrap"><table>
      <thead><tr><th>El ↓ / Az →</th>{az.map(a=><th key={a}>{a}°</th>)}</tr></thead>
      <tbody>{el.map(h=><tr key={h}><th>{h}°</th>{az.map(a=>{
        const cell=sectors.find(s=>s.el_from===h && s.az_from===a)
        return <td key={a} style={{background:cell?`color-mix(in oklab, var(--ok) ${cell.ratio*50}%, transparent)`:undefined}}>
          {cell ? pct(cell.ratio)+' · '+cell.synced+'/'+cell.n : '—'}</td>
      })}</tr>)}</tbody>
    </table></div>
    {!sectors.length && <p>{t('Sem amostras')}</p>}
  </details>
}
