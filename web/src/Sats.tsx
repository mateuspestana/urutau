// Autor: Matheus C. Pestana
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api'
import type { Agenda, HorizonSector, SatCapture, SatInfo, SatLive, SatNow, SatPass, SatTrack, SkyQuality, StationStatus } from './api'
import { ago, fmtBytes, useConfigOnce } from './decoderUtil'
import { Icon } from './Icon'
import { NumField } from './NumField'
import { fmtDate, fmtNum, markApi, t, tApi, tn } from './i18n'
import { CaptureComparison, PassCalendar, SatCaptureDetailModal, SatStatsPanel } from './SatData'
import { VERDICT_LABEL, VERDICT_TONE, compass } from './satShared'
import { SkyPlot } from './SkyPlot'
import { useAuth } from './useAuth'
import { useStored } from './useStored'

type Props = {
  status: StationStatus | null
  busy: boolean
  visible: boolean
  run: (mode: string, opts: { gain?: number; sat?: string; duration?: number }) => Promise<void>
  flash: (msg: string) => void
  goto?: (tab: string) => void
}

const hhmm = (ts: number) => fmtDate(ts, { weekday: 'short', hour: '2-digit', minute: '2-digit' })
const dir = compass
const HORIZONS = [
  { h: 48, label: markApi('2 dias') },
  { h: 168, label: markApi('7 dias') },
  { h: 336, label: markApi('14 dias') },
]
const dayOf = (ts: number) => fmtDate(ts, { weekday: 'long', day: '2-digit', month: 'long' })

function until(ts: number, now: number): string {
  const s = ts - now
  if (s <= 0) return t('agora')
  if (s < 3600) return t('em {m} min {s} s', { m: Math.floor(s / 60), s: Math.floor(s % 60) })
  if (s < 86400) return t('em {h} h {m} min', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) })
  return t('em {d} d', { d: Math.floor(s / 86400) })
}

const VERDICT_HINT: Record<string, string> = {
  ok: markApi('A passagem gerou imagem.'),
  weak: markApi('chegou perto; uma antena externa deve bastar'),
  no_signal: markApi('o sinal nunca apareceu acima do ruído: verifique a antena (externa, com céu aberto)'),
  interrupted: markApi('Captura curta demais para avaliar o sinal.'),
  locked_no_image: markApi('O decodificador sincronizou, mas não saiu imagem (passagem curta ou SNR no limite).'),
}

/** Nomes SatDump → legíveis (RGB, canais, etc.), com o tipo de produto e "preenchida" no fim. */
function imageLabel(rel: string): string {
  const filled = /\(filled\)/i.test(rel)
  let base = (rel.split('/').pop() || rel).replace(/\.(png|jpe?g)$/i, '')
  const tags: string[] = []
  for (const [re, tag] of [
    [/_projected$/i, markApi('projetada')],
    [/_map$/i, markApi('com mapa')],
    [/_corrected$/i, markApi('corrigida')],
  ] as const) {
    if (re.test(base)) {
      tags.unshift(t(tag))
      base = base.replace(re, '')
    }
  }
  if (filled) tags.push(t('preenchida'))
  const suffix = tags.length ? ` · ${tags.join(' · ')}` : ''
  const low = base.toLowerCase()
  if (/rgb|composite/.test(low)) {
    const name = base
      .replace(/^(rgb_)?msu_mr_rgb_/i, '')
      .replace(/^msu_mr_/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return (name || t('Composto RGB')) + suffix
  }
  let s = base
    .replace(/^msu[-_]?mr[-_]?/i, 'MSU-MR ')
    .replace(/channel[-_]?(\d+)/i, (_, n: string) => t('Canal {n}', { n }))
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (s || base) + suffix
}

function dayKey(c: SatCapture): string {
  const ts = c.start || 0
  if (!ts) {
    const m = /^(\d{8})_/.exec(c.dir)
    return m ? m[1] : c.dir
  }
  const d = new Date(ts * 1000)
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  return `${y}${mo}${da}`
}

function dayLabel(key: string): string {
  if (/^\d{8}$/.test(key)) {
    const y = Number(key.slice(0, 4))
    const m = Number(key.slice(4, 6))
    const d = Number(key.slice(6, 8))
    return fmtDate(new Date(y, m - 1, d).getTime() / 1000, { dateStyle: 'full' })
  }
  return key
}

type Viewer = { cap: SatCapture; img: string; i: number }

const fmtDeg = (n: number) => String(Math.round(n * 10) / 10)

/** Máscara → texto editável: "60-120:40, 300-330:20". */
function maskToText(mask: HorizonSector[]): string {
  return mask.map((m) => `${fmtDeg(m.az_from)}-${fmtDeg(m.az_to)}:${fmtDeg(m.el)}`).join(', ')
}

/** Texto → máscara; devolve o trecho inválido em `bad` (vazio = sem obstáculos). */
function maskFromText(text: string): { mask: HorizonSector[]; bad: string | null } {
  const mask: HorizonSector[] = []
  for (const raw of text.split(/[,;\n]+/)) {
    const part = raw.trim()
    if (!part) continue
    const m = /^(\d+(?:\.\d+)?)\s*°?\s*-\s*(\d+(?:\.\d+)?)\s*°?\s*:\s*(\d+(?:\.\d+)?)\s*°?$/.exec(part)
    if (!m) return { mask: [], bad: part }
    const [a, b, el] = [m[1], m[2], m[3]].map(Number)
    if (a > 360 || b > 360 || el > 90 || el <= 0 || a === b) return { mask: [], bad: part }
    mask.push({ az_from: a % 360, az_to: b % 360, el })
  }
  return { mask, bad: null }
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`

export function Sats({ status, busy, visible, run, flash, goto }: Props) {
  const { canControl } = useAuth()
  const locked = busy || !canControl
  const [passes, setPasses] = useState<SatPass[]>([])
  const [sats, setSats] = useState<SatInfo[]>([])
  const [agenda, setAgenda] = useState<Agenda | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [live, setLive] = useState<SatLive | null>(null)
  const [caps, setCaps] = useState<SatCapture[]>([])
  const [now, setNow] = useState(() => Date.now() / 1000)
  const [gain, setGain] = useState(40)
  const [minEl, setMinEl] = useState(20)
  const [listMinEl, setListMinEl] = useState(5)
  // valores que estão gravados na config, para mostrar "não salvo" quando o campo diverge
  const [saved, setSaved] = useState({ gain: 40, minEl: 20, listMinEl: 5 })
  const [pipeline, setPipeline] = useState<'auto' | '72k' | '80k'>('auto')
  const [maskText, setMaskText] = useState('')
  const [minClear, setMinClear] = useState(120)
  const [sky, setSky] = useState<SkyQuality | null>(null)
  const [showHits, setShowHits] = useState(true)
  const [fillMissing, setFillMissing] = useState(true)
  const [project, setProject] = useState(true)
  const [reprocessing, setReprocessing] = useState<string | null>(null)
  const [onlyLrpt, setOnlyLrpt] = useState(true)
  const [horizon, setHorizon] = useStored<number>('urutau.sat.horizon', 48)
  const [passView, setPassView] = useStored<'table' | 'calendar'>('urutau.sat.passView', 'table')
  const [tleEpochs, setTleEpochs] = useState<Record<string, number>>({})
  const [detailDir, setDetailDir] = useState<string | null>(null)
  const [selId, setSelId] = useState<string | null>(null)
  const [track, setTrack] = useState<SatTrack | null>(null)
  const [skyNow, setSkyNow] = useState<SatNow[]>([])
  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [zoom, setZoom] = useState(1)
  const running = status?.mode === 'sat'

  useConfigOnce(status, (c) => {
    if (c.sat_gain != null) setGain(c.sat_gain)
    if (c.sat_min_el != null) setMinEl(c.sat_min_el)
    if (c.sat_list_min_el != null) setListMinEl(c.sat_list_min_el)
    setSaved({
      gain: c.sat_gain ?? 40,
      minEl: c.sat_min_el ?? 20,
      listMinEl: c.sat_list_min_el ?? 5,
    })
    if (c.sat_pipeline) setPipeline(c.sat_pipeline)
    if (c.sat_horizon_mask) setMaskText(maskToText(c.sat_horizon_mask))
    if (c.sat_min_clear_s != null) setMinClear(c.sat_min_clear_s)
    if (c.sat_fill_missing != null) setFillMissing(c.sat_fill_missing)
    if (c.sat_project != null) setProject(c.sat_project)
  })

  const parsedMask = useMemo(() => maskFromText(maskText), [maskText])

  const load = useCallback(
    (refresh = false) => {
      api
        .satPasses(refresh, horizon)
        .then((r) => {
          setPasses(r.passes)
          setTleEpochs(r.tle_epochs || {})
          setSats(r.sats)
          setAgenda(r.agenda)
          setLog(r.log)
          setLive(r.live)
        })
        .catch(() => {})
      api.satCaptures().then(setCaps).catch(() => {})
      api.satSkyQuality().then(setSky).catch(() => {})
    },
    [horizon],
  )

  useEffect(() => {
    if (!visible && !running) return
    load()
    const id = setInterval(() => load(), running ? 2000 : 60_000)
    const tick = setInterval(() => setNow(Date.now() / 1000), 1000)
    return () => {
      clearInterval(id)
      clearInterval(tick)
    }
  }, [visible, running, load])

  const shown = passes.filter((p) => (!onlyLrpt || p.kind === 'lrpt') && p.max_el >= saved.listMinEl)
  const captureDirty = gain !== saved.gain || minEl !== saved.minEl
  const listDirty = listMinEl !== saved.listMinEl
  // TLE mais antigo dos satélites listados: a previsão erra mais quanto mais longe da época
  const tleOldest = Math.min(...Object.values(tleEpochs), Infinity)
  const tleAgeDays = Number.isFinite(tleOldest) ? (now - tleOldest) / 86400 : null

  const activePass = useMemo(() => {
    if (selId) {
      const found = shown.find((p) => p.id === selId) || passes.find((p) => p.id === selId)
      if (found) return found
    }
    const inSky = shown.find((p) => p.aos <= now && now < p.los)
    return inSky || shown[0] || null
  }, [selId, shown, passes, now])

  const trackId = activePass?.id ?? null
  useEffect(() => {
    if (!trackId || !visible) return
    let cancelled = false
    api
      .satTrack(trackId)
      .then((tr) => {
        if (!cancelled) setTrack(tr)
      })
      .catch(() => {
        if (!cancelled) setTrack(null)
      })
    return () => {
      cancelled = true
    }
  }, [trackId, visible])
  const plotTrack = track && track.id === trackId ? track : null

  useEffect(() => {
    if (!visible) return
    const poll = () => {
      api
        .satNow()
        .then((r) => setSkyNow(r.sats))
        .catch(() => {})
    }
    poll()
    const id = setInterval(poll, 2000)
    return () => clearInterval(id)
  }, [visible])

  const livePos = useMemo(() => {
    if (!activePass) return null
    const s = skyNow.find((x) => x.sat === activePass.sat)
    if (!s || !s.above) return null
    return { az: s.az, el: s.el }
  }, [skyNow, activePass])

  const byDay = useMemo(() => {
    const map = new Map<string, SatCapture[]>()
    for (const c of caps) {
      const k = dayKey(c)
      const list = map.get(k) || []
      list.push(c)
      map.set(k, list)
    }
    return [...map.entries()]
  }, [caps])

  const saveAuto = async (on: boolean) => {
    if (!canControl) return
    try {
      await api.saveConfig({ sat_auto: on, sat_min_el: minEl, sat_gain: gain, sat_pipeline: pipeline })
      setSaved((v) => ({ ...v, gain, minEl }))
      flash(on ? t('Captura automática ligada (≥ {e}°)', { e: minEl }) : t('Captura automática desligada'))
      load()
    } catch (e) {
      flash(String(e))
    }
  }

  const savePipeline = async (p: 'auto' | '72k' | '80k') => {
    if (!canControl) return
    setPipeline(p)
    try {
      await api.saveConfig({ sat_pipeline: p, sat_gain: gain, sat_min_el: minEl })
      setSaved((v) => ({ ...v, gain, minEl }))
      flash(t('Pipeline LRPT: {p}', { p }))
    } catch (e) {
      flash(String(e))
    }
  }

  const saveCapture = async () => {
    if (!canControl) return
    if (!(minEl >= 0 && minEl <= 90)) {
      flash(t('A elevação precisa estar entre {a}° e 90°', { a: 0 }))
      return
    }
    try {
      await api.saveConfig({ sat_gain: gain, sat_min_el: minEl, sat_pipeline: pipeline })
      setSaved((v) => ({ ...v, gain, minEl }))
      flash(t('Captura salva: gravar passagens acima de {e}°', { e: minEl }))
      load()
    } catch (e) {
      flash(String(e))
    }
  }

  const saveListMin = async () => {
    if (!canControl) return
    if (!(listMinEl >= 5 && listMinEl <= 90)) {
      flash(t('A elevação precisa estar entre {a}° e 90°', { a: 5 }))
      return
    }
    try {
      await api.saveConfig({ sat_list_min_el: listMinEl })
      setSaved((v) => ({ ...v, listMinEl }))
      flash(t('Lista mostra passagens acima de {e}°', { e: listMinEl }))
    } catch (e) {
      flash(String(e))
    }
  }

  const saveMask = async () => {
    if (!canControl) return
    if (parsedMask.bad) {
      flash(t('Obstáculo inválido: {s}', { s: parsedMask.bad }))
      return
    }
    try {
      await api.saveConfig({ sat_horizon_mask: parsedMask.mask, sat_min_clear_s: minClear })
      setMaskText(maskToText(parsedMask.mask))
      flash(t('Obstáculos salvos'))
      load(true)
    } catch (e) {
      flash(String(e))
    }
  }

  const saveProducts = async (next: { sat_fill_missing?: boolean; sat_project?: boolean }) => {
    if (!canControl) return
    if (next.sat_fill_missing != null) setFillMissing(next.sat_fill_missing)
    if (next.sat_project != null) setProject(next.sat_project)
    try {
      await api.saveConfig(next)
      flash(t('Vale para as próximas capturas; use Reprocessar para refazer uma captura antiga.'))
    } catch (e) {
      flash(String(e))
    }
  }

  const reprocess = async (dir: string) => {
    if (!canControl || reprocessing) return
    setReprocessing(dir)
    try {
      const r = await api.satReprocess(dir)
      flash(tn('Reprocessada: {n} imagem', 'Reprocessada: {n} imagens', r.images))
      load()
    } catch (e) {
      flash(String(e))
    } finally {
      setReprocessing(null)
    }
  }

  const pruneEmpty = async () => {
    if (!canControl) return
    try {
      const r = await api.satPruneEmpty()
      flash(t('Apagadas {n} capturas vazias', { n: r.removed }))
      load()
    } catch (e) {
      flash(String(e))
    }
  }

  const removeCap = async (dir: string) => {
    if (!canControl) return
    try {
      await api.satDeleteCapture(dir)
      flash(t('Captura apagada'))
      setViewer(null)
      load()
    } catch (e) {
      flash(String(e))
    }
  }

  const openViewer = (cap: SatCapture, img: string) => {
    const i = cap.images.indexOf(img)
    setZoom(1)
    setViewer({ cap, img, i: Math.max(0, i) })
  }

  const shiftViewer = (delta: number) => {
    if (!viewer) return
    const imgs = viewer.cap.images
    if (!imgs.length) return
    const i = (viewer.i + delta + imgs.length) % imgs.length
    setZoom(1)
    setViewer({ ...viewer, img: imgs[i], i })
  }

  const capture = (p: SatPass) => run('sat', { sat: p.sat, duration: Math.max(60, Math.round(p.los - Date.now() / 1000 + 20)), gain })
  const params = status?.params as { sat?: string; until?: number; dir?: string } | undefined

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2>{t('Satélites')}</h2>
          <p>
            {t(
              'Imagens LRPT dos Meteor-M russos em 137,9 MHz, decodificadas pelo SatDump. Precisa de antena externa com vista do céu (V-dipolo ou QFH); dentro de casa quase não sai imagem. Os NOAA 15/18/19 foram desativados em 2025.',
            )}
          </p>
        </div>
        <div className="dec-form">
          <label>
            {t('Ganho (dB)')}
            <NumField value={gain} digits={1} onChange={setGain} />
          </label>
          <label>
            {t('Elevação mínima (°)')}
            <NumField value={minEl} digits={0} onChange={setMinEl} />
          </label>
          <label>
            {t('Pipeline LRPT')}
            <select value={pipeline} onChange={(e) => savePipeline(e.target.value as 'auto' | '72k' | '80k')}>
              <option value="auto">{t('auto (72k → 80k se preciso)')}</option>
              <option value="72k">72k</option>
              <option value="80k">80k</option>
            </select>
          </label>
          <button type="button" disabled={!canControl} onClick={saveCapture}>
            {t('Salvar')}
          </button>
          {captureDirty ? <span className="muted">{t('alterado, não salvo')}</span> : null}
        </div>
        <div className="dec-form">
          <label>
            {t('Obstáculos no horizonte')}
            <input
              className="sat-mask-input"
              value={maskText}
              placeholder={t('ex.: 60-120:40, 300-330:20')}
              aria-invalid={parsedMask.bad ? true : undefined}
              onChange={(e) => setMaskText(e.target.value)}
            />
          </label>
          <label>
            {t('Céu livre mínimo (s)')}
            <NumField value={minClear} digits={0} onChange={setMinClear} />
          </label>
          <button type="button" disabled={!canControl} onClick={saveMask}>
            {t('Salvar obstáculos')}
          </button>
        </div>
        <p className="hint">
          {t(
            'Cada obstáculo é um setor do azimute inicial ao final, no sentido horário, tapado até a elevação indicada: 60-120:40 é um prédio a leste que cobre o céu até 40°. Com obstáculos definidos, a agenda pula passagens com menos céu livre que o mínimo.',
          )}
        </p>
        <div className="row">
          <label className="check">
            <input
              type="checkbox"
              disabled={!canControl}
              checked={fillMissing}
              onChange={(e) => saveProducts({ sat_fill_missing: e.target.checked })}
            />
            {t('Gerar também versão com as linhas perdidas preenchidas')}
          </label>
          <label className="check">
            <input
              type="checkbox"
              disabled={!canControl}
              checked={project}
              onChange={(e) => saveProducts({ sat_project: e.target.checked })}
            />
            {t('Gerar imagem projetada no mapa da região')}
          </label>
        </div>
        <div className="row">
          <label className="check">
            <input
              type="checkbox"
              disabled={!canControl}
              checked={Boolean(agenda?.sat_auto)}
              onChange={(e) => saveAuto(e.target.checked)}
            />
            {t('Capturar sozinho toda passagem Meteor acima da elevação mínima')}
          </label>
          {running && (
            <button disabled={locked} onClick={() => run('adsb', {})}>
              <Icon name="stop" /> {t('Parar captura')}
            </button>
          )}
        </div>
        <p className="hint">
          {t('A agenda só assume o dongle se ele estiver em ADS-B ou livre, e devolve o modo anterior no fim.')}
          {agenda?.tle_fetched ? ' ' + t('Órbitas (TLE) do CelesTrak atualizadas há {t}.', { t: ago(agenda.tle_fetched) }) : ''}{' '}
          <a
            href="#agenda"
            onClick={(e) => {
              e.preventDefault()
              if (goto) goto('agenda')
              else location.hash = '#agenda'
            }}
          >
            {t('gerenciar na Agenda')}
          </a>
        </p>
        {running && (
          <div className="sat-live">
            <p className="dec-live">
              <span className="tab-badge live" /> {t('Capturando {s}', { s: params?.sat ?? '' })}
              {params?.until ? ' · ' + t('termina {w}', { w: until(params.until, now) }) : ''}
            </p>
            {live && (
              <div className="row sat-live-meter">
                <span>
                  {t('SNR')} {live.snr != null ? `${fmtNum(live.snr, 1)} dB` : '—'}
                  {live.snr_peak != null ? ` · ${t('pico')} ${fmtNum(live.snr_peak, 1)} dB` : ''}
                </span>
                <span className={`sat-lock ${live.synced ? 'on' : ''}`}>
                  {live.synced ? t('travou') : t('sem travar')}
                </span>
                {live.pipeline ? <span className="muted">{live.pipeline.replace('meteor_m2-x_lrpt', '72k').replace('_80k', '80k')}</span> : null}
              </div>
            )}
          </div>
        )}
        {agenda?.job?.label && !running ? <p className="hint">{t('Agenda: {l}', { l: agenda.job.label })}</p> : null}
        {log.length ? (
          <details className="dl-log">
            <summary>{t('Saída do {p}', { p: 'SatDump' })}</summary>
            <pre>{log.join('\n')}</pre>
          </details>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>{t('Próximas passagens')}</h2>
          <p>
            {t('{d} · elevação máxima acima de {e}°', {
              d: t(HORIZONS.find((x) => x.h === horizon)?.label || '2 dias'),
              e: saved.listMinEl,
            })}
          </p>
        </div>
        <div className="row">
          <span className="muted">{t('Prever')}</span>
          {HORIZONS.map((x) => (
            <button key={x.h} type="button" className={horizon === x.h ? 'on' : ''} onClick={() => setHorizon(x.h)}>
              {t(x.label)}
            </button>
          ))}
          <span className="spacer" />
          <button type="button" className={passView === 'table' ? 'on' : ''} onClick={() => setPassView('table')}>
            {t('Tabela')}
          </button>
          <button type="button" className={passView === 'calendar' ? 'on' : ''} onClick={() => setPassView('calendar')}>
            {t('Calendário')}
          </button>
        </div>
        {horizon > 168 ? (
          <p className="hint">
            {t('Além de 7 dias o horário previsto pode errar alguns minutos: as órbitas (TLE) perdem precisão e são atualizadas todo dia. Confira de novo perto da data.')}
          </p>
        ) : null}
        {tleAgeDays != null && tleAgeDays > 3 ? (
          <p className="hint">{t('O TLE mais antigo em uso tem {n} dias; a previsão pode estar deslocada.', { n: fmtNum(tleAgeDays, 0) })}</p>
        ) : null}
        <div className="dec-form">
          <label>
            {t('Mostrar passagens acima de (°)')}
            <NumField value={listMinEl} digits={0} onChange={setListMinEl} />
          </label>
          <button type="button" disabled={!canControl} onClick={saveListMin}>
            {t('Salvar')}
          </button>
          {listDirty ? <span className="muted">{t('alterado, não salvo')}</span> : null}
        </div>
        <div className="sat-passes-layout">
          <div>
            <div className="row">
              <button type="button" className={onlyLrpt ? 'on' : ''} onClick={() => setOnlyLrpt(!onlyLrpt)}>
                {t('Só Meteor (com imagem)')}
              </button>
              <button type="button" onClick={() => load(true)}>
                {t('Recalcular')}
              </button>
              <span className="muted">{sats.map((s) => `${s.name} ${s.freq} MHz`).join(' · ')}</span>
            </div>
            {passView === 'calendar' ? (
              <PassCalendar passes={shown} minEl={minEl} selId={activePass?.id ?? null} onSelect={setSelId} />
            ) : null}
            <div className="table-wrap" hidden={passView === 'calendar'}>
              <table>
                <thead>
                  <tr>
                    <th>{t('Satélite')}</th>
                    <th>{t('Início')}</th>
                    <th>{t('Quando')}</th>
                    <th>{t('Duração')}</th>
                    <th>{t('Elev. máx')}</th>
                    <th>{t('Céu livre')}</th>
                    <th>{t('Trajeto')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((p, i) => {
                    const isLive = p.aos <= now && now < p.los
                    const good = p.max_el >= minEl && !p.blocked
                    const sel = activePass?.id === p.id
                    const newDay = i === 0 || dayOf(shown[i - 1].aos) !== dayOf(p.aos)
                    return (
                      <Fragment key={p.id || `${p.sat}-${p.aos}`}>
                      {newDay ? (
                        <tr className="sat-day-row">
                          <td colSpan={8}>{dayOf(p.aos)}</td>
                        </tr>
                      ) : null}
                      <tr
                        className={`${isLive ? 'sel' : ''} ${sel ? 'sat-row-sel' : ''}`}
                        onClick={() => setSelId(p.id)}
                        style={{ cursor: 'pointer' }}
                      >
                        <td>
                          {p.name}
                          {p.kind === 'info' ? <span className="muted"> · {tApi(sats.find((s) => s.id === p.sat)?.note ?? '')}</span> : null}
                        </td>
                        <td>{hhmm(p.aos)}</td>
                        <td>{isLive ? <b className="glow">{t('no céu')}</b> : until(p.aos, now)}</td>
                        <td>{t('{n} min', { n: Math.round((p.los - p.aos) / 60) })}</td>
                        <td className={good ? '' : 'muted'}>{fmtNum(p.max_el, 0)}°</td>
                        <td className={p.blocked ? 'muted' : ''}>
                          {p.clear_s != null ? mmss(p.clear_s) : '—'}
                          {p.blocked ? <span className="muted"> · {t('atrás de obstáculo')}</span> : null}
                        </td>
                        <td>
                          {dir(p.aos_az)} → {dir(p.los_az)}
                        </td>
                        <td>
                          {p.kind === 'lrpt' && (isLive || p.aos - now < 120) && !running ? (
                            <button
                              type="button"
                              disabled={locked}
                              onClick={(e) => {
                                e.stopPropagation()
                                capture(p)
                              }}
                            >
                              <Icon name="record" /> {t('Capturar')}
                            </button>
                          ) : null}
                        </td>
                      </tr>
                      </Fragment>
                    )
                  })}
                  {!shown.length && (
                    <tr>
                      <td colSpan={8} className="muted">
                        {t('Sem passagens calculadas: defina a localização em Config e confira a internet do container (as órbitas vêm do CelesTrak).')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
          <div className="sky-plot-wrap">
            <h3 className="sky-plot-title">{t('Céu da passagem')}</h3>
            {plotTrack && plotTrack.points.length ? (
              <SkyPlot
                points={plotTrack.points}
                live={livePos}
                label={activePass?.name}
                maxEl={activePass?.max_el ?? plotTrack.max_el}
                mask={parsedMask.mask}
                hits={showHits ? sky?.points : undefined}
              />
            ) : (
              <p className="hint">{t('Selecione uma passagem na tabela para ver o arco no céu.')}</p>
            )}
            {livePos ? (
              <p className="hint">
                {t('agora')} · az {fmtNum(livePos.az, 0)}° · el {fmtNum(livePos.el, 0)}°
              </p>
            ) : null}
            {sky?.points.length ? (
              <>
                <label className="check">
                  <input type="checkbox" checked={showHits} onChange={(e) => setShowHits(e.target.checked)} />
                  {t('Mostrar onde já travou')}
                </label>
                <p className="sky-plot-legend muted">
                  <span>
                    <i className="on" />
                    {t('travou')}
                  </span>
                  <span>
                    <i className="off" />
                    {t('sem travar')}
                  </span>
                  {parsedMask.mask.length ? (
                    <span>
                      <i className="mask" />
                      {t('obstáculo')}
                    </span>
                  ) : null}
                  <span>{tn('{n} ponto registrado', '{n} pontos registrados', sky.points.length)}</span>
                </p>
              </>
            ) : parsedMask.mask.length ? (
              <p className="sky-plot-legend muted">
                <span>
                  <i className="mask" />
                  {t('obstáculo')}
                </span>
              </p>
            ) : null}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>{t('Galeria')}</h2>
          <p>
            {t('Capturas agrupadas por dia')} · <code>/data/sat</code>
          </p>
        </div>
        <div className="row">
          <button type="button" onClick={pruneEmpty}>
            {t('Apagar capturas vazias')}
          </button>
        </div>
        {byDay.map(([day, list]) => (
          <div key={day} className="sat-day">
            <h3 className="sat-day-title">{dayLabel(day)}</h3>
            {list.map((c) => {
              const ver = c.verdict
              const tone = ver ? VERDICT_TONE[ver] || 'off' : ''
              return (
                <div key={c.dir} className="sat-cap">
                  <div className="row">
                    <b>{c.name || c.dir}</b>
                    {ver ? (
                      <span className={`sat-verdict sat-verdict-${tone}`}>{t(VERDICT_LABEL[ver] || ver)}</span>
                    ) : (
                      <span className="sat-verdict sat-verdict-off">{t('sem dados')}</span>
                    )}
                    <span className="muted">
                      {c.start ? fmtDate(c.start, { dateStyle: 'short', timeStyle: 'short' }) : c.dir}
                      {' · '}
                      {tn('{n} imagem', '{n} imagens', c.image_count)} · {fmtBytes(c.bytes)}
                      {c.snr_peak != null ? ` · ${t('pico')} ${fmtNum(c.snr_peak, 1)} dB` : ''}
                      {c.snr_mean != null ? ` · ${t('médio')} ${fmtNum(c.snr_mean, 1)} dB` : ''}
                      {c.elapsed != null ? ` · ${t('{n} min', { n: Math.max(1, Math.round(c.elapsed / 60)) })}` : ''}
                      {c.max_el != null ? ` · ${t('Elev. máx')} ${fmtNum(c.max_el, 0)}°` : ''}
                      {c.sync_fraction != null ? ` · ${t('travou em {p}% do trajeto', { p: Math.round(c.sync_fraction * 100) })}` : ''}
                      {c.noise_db != null ? ` · ${t('ruído')} ${fmtNum(c.noise_db, 1)} dB` : ''}
                    </span>
                    <button type="button" className="ghost" onClick={() => setDetailDir(c.dir)}>
                      {t('Detalhes')}
                    </button>
                    {c.image_count ? (
                      <a className="ghost" href={api.satZipUrl(c.dir)} download>
                        {t('Baixar tudo (ZIP)')}
                      </a>
                    ) : null}
                    {canControl ? (
                      <button
                        type="button"
                        className="ghost"
                        disabled={reprocessing !== null}
                        title={t('Refaz as imagens a partir dos dados gravados, com as opções atuais')}
                        onClick={() => reprocess(c.dir)}
                      >
                        {reprocessing === c.dir ? t('Reprocessando…') : t('Reprocessar')}
                      </button>
                    ) : null}
                    <button type="button" className="ghost" onClick={() => removeCap(c.dir)}>
                      {t('Apagar')}
                    </button>
                  </div>
                  {ver && VERDICT_HINT[ver] ? <p className="hint">{t(VERDICT_HINT[ver])}</p> : null}
                  {c.images.length ? (
                    <div className="sat-grid">
                      {c.images.map((img) => (
                        <button key={img} type="button" className="sat-thumb" onClick={() => openViewer(c, img)}>
                          <img loading="lazy" src={api.satThumbUrl(img, 480)} alt={imageLabel(img)} />
                          <span>{imageLabel(img)}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="hint">{t('Nenhuma imagem: o sinal não fechou (comum com antena interna ou passagem baixa).')}</p>
                  )}
                </div>
              )
            })}
          </div>
        ))}
        {!caps.length && <p className="hint">{t('Nenhuma captura ainda.')}</p>}
      </section>

      <CaptureComparison caps={caps} sky={sky} />
      <SatStatsPanel refreshKey={caps.length} openDetail={setDetailDir} />

      {detailDir ? <SatCaptureDetailModal dir={detailDir} onClose={() => setDetailDir(null)} /> : null}

      {viewer ? createPortal(
        <div
          className="sat-viewer"
          role="dialog"
          aria-modal="true"
          aria-label={t('Visualizador')}
          onClick={() => setViewer(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setViewer(null)
            if (e.key === 'ArrowRight') shiftViewer(1)
            if (e.key === 'ArrowLeft') shiftViewer(-1)
          }}
        >
          <div className="sat-viewer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="row sat-viewer-meta">
              <b>{viewer.cap.name || viewer.cap.dir}</b>
              {viewer.cap.verdict ? (
                <span className={`sat-verdict sat-verdict-${VERDICT_TONE[viewer.cap.verdict] || 'off'}`}>
                  {t(VERDICT_LABEL[viewer.cap.verdict] || viewer.cap.verdict)}
                </span>
              ) : null}
              <span className="muted">
                {imageLabel(viewer.img)}
                {viewer.cap.snr_peak != null ? ` · ${t('pico')} ${fmtNum(viewer.cap.snr_peak, 1)} dB` : ''}
                {viewer.cap.snr_mean != null ? ` · ${t('médio')} ${fmtNum(viewer.cap.snr_mean, 1)} dB` : ''}
              </span>
              <span className="spacer" />
              <button type="button" className="ghost" onClick={() => setZoom((z) => Math.max(1, z - 0.25))}>
                −
              </button>
              <button type="button" className="ghost" onClick={() => setZoom(1)}>
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" className="ghost" onClick={() => setZoom((z) => Math.min(4, z + 0.25))}>
                +
              </button>
              <a className="ghost" href={api.satFileUrl(viewer.img)} download target="_blank" rel="noreferrer">
                {t('Baixar')}
              </a>
              {canControl ? (
                <button type="button" className="ghost" onClick={() => removeCap(viewer.cap.dir)}>
                  {t('Apagar')}
                </button>
              ) : null}
              <button type="button" className="ghost" onClick={() => setViewer(null)}>
                {t('Fechar')}
              </button>
            </div>
            <div className="sat-viewer-stage">
              {viewer.cap.images.length > 1 ? (
                <button type="button" className="sat-viewer-nav" onClick={() => shiftViewer(-1)} aria-label={t('Anterior')}>
                  ‹
                </button>
              ) : null}
              <div className="sat-viewer-img-wrap">
                <img
                  src={api.satFileUrl(viewer.img)}
                  alt={imageLabel(viewer.img)}
                  style={{ transform: `scale(${zoom})` }}
                />
              </div>
              {viewer.cap.images.length > 1 ? (
                <button type="button" className="sat-viewer-nav" onClick={() => shiftViewer(1)} aria-label={t('Próxima')}>
                  ›
                </button>
              ) : null}
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  )
}
