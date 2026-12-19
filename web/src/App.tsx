// Autor: Matheus C. Pestana
import { Coverage } from './Coverage'
import { useForeground, useTraffic } from './live'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api } from './api'
import type {
  Marker,
  RangeSummary,
  Recording,
  SpectrumPoint,
  StationConfig,
  StationStatus,
  TrackPoint,
} from './api'
import { AdsbPanel } from './AdsbPanel'
import type { AdsbSummary } from './AdsbPanel'
import { NumField } from './NumField'
import { Overview } from './Overview'
import { Health } from './Health'
import { AlertsBell, AlertsConfig } from './AlertsBell'
import type { UpdateInfo } from './api'
import { RdsCard } from './RdsCard'
import { useStored } from './useStored'
import type { SpecRow } from './SpectrumWaterfall'
import { findPeaks } from './dsp'
import { usePcmAudio } from './useAudio'
import './App.css'
import { Icon, type IconName } from './Icon'
import { BandDial } from './BandDial'
import type { StationId } from './BandDial'
import { fmtBytes } from './decoderUtil'
import { fmtDate, fmtNum, LANGS, markApi, t, tApi, tn, useLang } from './i18n'
import type { Lang } from './i18n'
import { Login } from './Login'
import { useAuth } from './useAuth'

const Graphs = lazy(() => import('./Graphs').then(m => ({ default: m.Graphs })))
const FlightLog = lazy(() => import('./FlightLog').then(m => ({ default: m.FlightLog })))
const Datalink = lazy(() => import('./Datalink').then(m => ({ default: m.Datalink })))
const Ships = lazy(() => import('./Ships').then(m => ({ default: m.Ships })))
const Aprs = lazy(() => import('./Aprs').then(m => ({ default: m.Aprs })))
const Sondes = lazy(() => import('./Sondes').then(m => ({ default: m.Sondes })))
const Ism = lazy(() => import('./Ism').then(m => ({ default: m.Ism })))
const Sats = lazy(() => import('./Sats').then(m => ({ default: m.Sats })))
const Sstv = lazy(() => import('./Sstv').then(m => ({ default: m.Sstv })))
const Schedule = lazy(() => import('./Schedule').then(m => ({ default: m.Schedule })))
const DataPanel = lazy(() => import('./DataPanel').then(m => ({ default: m.DataPanel })))
const SpectrumChart = lazy(() => import('./SpectrumChart').then(m => ({ default: m.SpectrumChart })))
const SpectrumWaterfall = lazy(() => import('./SpectrumWaterfall').then(m => ({ default: m.SpectrumWaterfall })))
const AudioScope = lazy(() => import('./AudioScope').then(m => ({ default: m.AudioScope })))
const Experiments = lazy(() => import('./Experiments').then(m => ({ default: m.Experiments })))
const Replay = lazy(() => import('./Replay').then(m => ({ default: m.Replay })))
const Tower = lazy(() => import('./Tower').then(m => ({ default: m.Tower })))

const PRESETS_FM = [90.3, 94.1, 98.1, 99.3, 101.3, 103.3, 105.1]
const PRESETS_AIR = [118.3, 119.0, 119.3, 119.35, 120.1, 120.75, 121.5, 122.8]

const TABS: { id: string; label: string }[] = [
  { id: 'geral', label: markApi('Visão geral') },
  { id: 'adsb', label: 'ADS-B' },
  { id: 'torre', label: markApi('Torre') },
  { id: 'navios', label: markApi('Navios') },
  { id: 'radio', label: markApi('Rádio') },
  { id: 'espectro', label: markApi('Espectro') },
  { id: 'decod', label: markApi('Decodificadores') },
  { id: 'registro', label: markApi('Registro') },
  { id: 'agenda', label: markApi('Agenda') },
  { id: 'alcance', label: markApi('Alcance') },
  { id: 'saude', label: markApi('Saúde') },
  { id: 'graficos', label: markApi('Gráficos') },
  { id: 'experimentos', label: markApi('Experimentos') },
  { id: 'config', label: markApi('Config') },
]
/** subabas de "Decodificadores"; cada uma tem o próprio #hash */
const DECOD: { id: string; label: string; modes: string[] }[] = [
  { id: 'datalink', label: markApi('Datalink ACARS/VDL2'), modes: ['acars', 'vdl2'] },
  { id: 'aprs', label: 'APRS', modes: ['aprs'] },
  { id: 'sondas', label: markApi('Radiossondas'), modes: ['sonde'] },
  { id: 'ism', label: markApi('Sensores 433'), modes: ['ism'] },
  { id: 'satelites', label: markApi('Satélites'), modes: ['sat'] },
  { id: 'sstv', label: markApi('SSTV (ISS)'), modes: ['sstv'] },
]
const DECOD_MODES = DECOD.flatMap((d) => d.modes)
const tabFromHash = () => {
  const h = location.hash.replace('#', '')
  return TABS.some((t) => t.id === h) || DECOD.some((d) => d.id === h) ? h : 'geral'
}

type ThemeMode = 'dark' | 'light'

const MODE_NAME: Record<string, string> = {
  adsb: markApi('ADS-B · aviões'),
  fm: markApi('Rádio FM'),
  airband: markApi('Airband · AM'),
  spectrum: markApi('Espectro'),
  acars: markApi('ACARS'),
  vdl2: markApi('VDL2'),
  ais: markApi('AIS · navios'),
  ism: markApi('Sensores ISM'),
  aprs: markApi('APRS'),
  sonde: markApi('Radiossondas'),
  sat: markApi('Satélite Meteor'),
  sstv: markApi('SSTV da ISS'),
  idle: markApi('Dongle livre'),
}

function readTheme(): ThemeMode {
  const q = new URLSearchParams(location.search).get('theme') // ?theme=dark para capturas e links
  if (q === 'light' || q === 'dark') return q
  try {
    const saved = localStorage.getItem('rtlsdr-theme-v2')
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    /* ignore */
  }
  return 'light' // tema claro é o principal desde a direção Braun
}

export default function App() {
  const { lang, setLang } = useLang()
  const { ready: authReady, authRequired, role, canControl, logout } = useAuth()
  const [theme, setTheme] = useState<ThemeMode>(readTheme)
  const [status, setStatus] = useState<StationStatus | null>(null)
  const [config, setConfig] = useState<StationConfig | null>(null)
  const [markers, setMarkers] = useState<Marker[]>([])
  const [spectrum, setSpectrum] = useState<SpectrumPoint[]>([])
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && !navigator.onLine)
  const [recQuery, setRecQuery] = useState('')
  const [channels, setChannels] = useStored<Record<string,number[]>>('channels', {})
  const [scan, setScan] = useState<number | null>(null)
  const [fmFreq, setFmFreq] = useState(90.3)
  const [fmGain, setFmGain] = useState(40)
  const [airFreq, setAirFreq] = useState(119.3)
  const [airGain, setAirGain] = useState(45)
  const [specStart, setSpecStart] = useState(88)
  const [specEnd, setSpecEnd] = useState(108)
  const [specBin, setSpecBin] = useState(50)
  const [specGain, setSpecGain] = useState(40)
  const [specSeconds, setSpecSeconds] = useState(8)
  const [specRows, setSpecRows] = useState<SpecRow[]>([])
  const [specLoop, setSpecLoop] = useState(false)
  const specLoopRef = useRef(false)
  const [draftMarker, setDraftMarker] = useState({
    title: '',
    note: '',
    freq_mhz: '' as string | number,
    lat: '' as string | number,
    lon: '' as string | number,
  })
  const [range, setRange] = useState<RangeSummary | null>(null)
  const [showRangeOutline, setShowRangeOutline] = useStored('range-outline', true)
  const [showRangeFirst, setShowRangeFirst] = useStored('range-first', true)
  const [showRangeLast, setShowRangeLast] = useStored('range-last', true)
  const [logTrack, setLogTrack] = useState<{ id: number; label: string; points: TrackPoint[] } | null>(null)
  const audio = usePcmAudio()
  const [tab, setTab] = useState(tabFromHash)
  const foreground = useForeground()
  const enabled = authReady && (!authRequired || !!role) && foreground
  const [visited, setVisited] = useState(() => new Set([tab]))
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]))
  const [totals, setTotals] = useState<Pick<RangeSummary, 'max_km' | 'sectors_hit'> | null>(null)
  const [lastDecod, setLastDecod] = useStored('last-decod', 'datalink')
  const inDecod = DECOD.some((d) => d.id === tab)
  const [adsbSummary, setAdsbSummary] = useState<AdsbSummary | null>(null)
  const [healthCritical, setHealthCritical] = useState(false)
  const [recordings, setRecordings] = useState<Recording[]>([])
  const [recMaxGb, setRecMaxGb] = useState(2)
  const [dongleSerials, setDongleSerials] = useState<string[]>([])
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  /** a config só preenche o formulário na 1ª carga (antes sobrescrevia o que o usuário digitava a cada 2,5 s) */
  const cfgLoaded = useRef(false)
  const prevTabRef = useRef('adsb')
  const refresh = useCallback(async () => {
    try {
      const s = await api.status()
      setStatus(s)
      setOffline(false)
      if (s.config && !cfgLoaded.current) {
        cfgLoaded.current = true
        setConfig(s.config)
        setFmFreq(s.config.fm_freq_mhz)
        setFmGain(s.config.fm_gain)
        setAirFreq(s.config.airband_freq_mhz)
        setAirGain(s.config.airband_gain)
        setSpecStart(s.config.spectrum_start_mhz)
        setSpecEnd(s.config.spectrum_end_mhz)
        setSpecBin(s.config.spectrum_bin_khz)
        setSpecGain(s.config.spectrum_gain)
      }
    } catch {
      setOffline(true)
    }
  }, [])

  const refreshMarkers = useCallback(async () => {
    setMarkers(await api.markers())
  }, [])

  const frame = useTraffic(enabled, !!status?.ultrafeeder?.running, refresh)

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('rtlsdr-theme-v2', theme)
    } catch {
      /* ignore */
    }
  }, [theme])

  useEffect(() => {
    if (!enabled) return
    refresh()
    refreshMarkers().catch(() => {})
    const id = setInterval(refresh, 5000)
    return () => clearInterval(id)
  }, [enabled, refresh, refreshMarkers])

  useEffect(() => {
    if (!enabled || !['geral', 'adsb', 'alcance'].includes(tab)) return
    let cancelled = false
    const load = async () => {
      try {
        if (tab === 'geral') {
          const summary = await api.rangeTotals()
          if (!cancelled) setTotals(summary)
        } else {
          const data = await api.range()
          if (!cancelled) setRange(data)
        }
      } catch { /* mantém a última medição */ }
    }
    load()
    const id = setInterval(load, 15000)
    return () => { cancelled = true; clearInterval(id) }
  }, [enabled, tab])

  useEffect(() => {
    let cancelled = false
    if (enabled && tab === 'espectro' && !spectrum.length)
      api.spectrumLatest().then(r => { if (!cancelled) setSpectrum(r.points || []) }).catch(() => {})
    return () => { cancelled = true }
  }, [enabled, tab, spectrum.length])

  useEffect(() => {
    const onHash = () => setTab(tabFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    const goOffline = () => setOffline(true)
    window.addEventListener('offline', goOffline)
    return () => window.removeEventListener('offline', goOffline)
  }, [])

  useEffect(() => {
    if (tab !== 'config') return
    api
      .diagnostics()
      .then((d) => setDongleSerials(d.dongles.map((x) => x.serial).filter(Boolean)))
      .catch(() => {})
  }, [tab])

  const goto = useCallback((target: string) => {
    // "decod" abre a última subaba usada
    const t = target === 'decod' ? lastDecod : target
    if (DECOD.some((d) => d.id === t)) setLastDecod(t)
    setTab((cur) => {
      if (cur && cur !== 'torre') prevTabRef.current = cur
      return t
    })
    if (location.hash !== `#${t}`) location.hash = t
    window.scrollTo({ top: 0 })
  }, [lastDecod, setLastDecod])

  const loadRecordings = useCallback(() => {
    api
      .recList()
      .then((r) => {
        setRecordings(r.recordings)
        setRecMaxGb(r.rec_max_gb ?? 2)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (tab !== 'radio') return
    loadRecordings()
    const id = setInterval(loadRecordings, 30_000)
    return () => clearInterval(id)
  }, [tab, loadRecordings])

  const flash = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(''), 4000)
  }, [])

  useEffect(() => {
    let cancelled = false
    const tick = async () => {
      try {
        const u = await api.updateInfo()
        if (cancelled) return
        setUpdateInfo(u)
        if (u.enabled && u.newer && u.latest) {
          const key = `urutau-update-toast-${u.latest}`
          try {
            if (localStorage.getItem(key)) return
            localStorage.setItem(key, '1')
          } catch {
            /* ignore */
          }
          flash(
            t('Nova versão {v} disponível. Atualize com: git pull && ./install.sh', { v: u.latest }),
          )
        }
      } catch {
        /* ignore */
      }
    }
    tick()
    const id = setInterval(tick, 3600_000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- um toast por versão via localStorage
  }, [])

  const deleteRecording = async (name: string) => {
    if (!canControl) return
    try {
      await api.recDelete(name)
      flash(t('Gravação apagada'))
      loadRecordings()
    } catch (e) {
      flash(String(e))
    }
  }

  const runMode = async (
    mode: string,
    freq?: number,
    gain?: number,
    freqs?: number[],
    extra?: { sat?: string; duration?: number },
  ) => {
    if (!canControl) return
    setBusy(true)
    try {
      specLoopRef.current = false
      setSpecLoop(false)
      if (mode !== 'fm' && mode !== 'airband') audio.stop()
      const r = await api.setMode({ mode, freq_mhz: freq, gain, freqs, ...extra })
      setStatus(r.status)
      if (!r.ok) flash(r.error ? tApi(r.error) : t('falha'))
      else flash(t('Modo: {m}', { m: MODE_NAME[mode] ? t(MODE_NAME[mode]) : mode }))
      // já abre o monitor visual — não depende de saída de som
      if (r.ok && (mode === 'fm' || mode === 'airband')) audio.start()
    } catch (e) {
      flash(String(e))
    } finally {
      setBusy(false)
    }
  }

  const radioMode = status?.mode ?? ''
  const bank = useMemo(() => channels[radioMode] ?? [], [channels, radioMode])
  const startAudio = audio.start
  const tuned = Number(status?.params.freq_mhz)
  const scanNext = useCallback(async (mode: string, freq: number, started: number) => {
    setBusy(true)
    try {
      const r = await api.setMode({mode, freq_mhz:freq, scan_started_at:started,
        gain:mode === 'fm' ? fmGain : airGain})
      setStatus(r.status)
      setScan(r.ok ? r.status.started_at : null)
      if (r.ok) {
        if (mode==='fm') setFmFreq(freq)
        else setAirFreq(freq)
        await startAudio()
      }
    } catch (e) { setScan(null); flash(String(e)) }
    finally { setBusy(false) }
  },[fmGain,airGain,startAudio,flash])
  useEffect(()=>{
    if (scan == null || busy) return
    if (!enabled || tab!=='radio' || audio.recording || !canControl || status?.started_at!==scan || bank.length<2) {
      setScan(null)
      return
    }
    const id = setTimeout(()=>scanNext(radioMode,bank[(bank.indexOf(tuned)+1)%bank.length],scan),10000)
    return ()=>clearTimeout(id)
  },[scan,bank,radioMode,tuned,status?.started_at,tab,enabled,busy,canControl,audio.recording,scanNext])

  const saveCfg = async (e: FormEvent) => {
    e.preventDefault()
    if (!config || !canControl) return
    setBusy(true)
    try {
      const next = await api.saveConfig({
        ...config,
        fm_freq_mhz: fmFreq,
        fm_gain: fmGain,
        airband_freq_mhz: airFreq,
        airband_gain: airGain,
        spectrum_start_mhz: specStart,
        spectrum_end_mhz: specEnd,
        spectrum_bin_khz: specBin,
        spectrum_gain: specGain,
      })
      setConfig(next)
      flash(t('Configuração salva'))
    } finally {
      setBusy(false)
    }
  }

  const scanOnce = async () => {
    const r = await api.spectrumScan({
      start_mhz: specStart,
      end_mhz: specEnd,
      bin_khz: specBin,
      gain: specGain,
      seconds: specSeconds,
    })
    setSpectrum(r.points)
    if (r.points.length) {
      setSpecRows((rows) => {
        const prev = rows[0]?.points
        const same =
          prev &&
          prev.length === r.points.length &&
          prev.every((point,i) => point.hz === r.points[i].hz)
        return [{ ts: Date.now(), points: r.points }, ...(same ? rows : [])].slice(0, 60)
      })
    }
    setStatus(await api.status())
    return r.points.length
  }

  const scanSpectrum = async () => {
    setBusy(true)
    audio.stop()
    try {
      flash(t('Escaneando espectro…'))
      const n = await scanOnce()
      flash(n ? tn('{n} ponto', '{n} pontos', n) : t('Scan sem dados: veja o erro acima'))
    } catch (e) {
      flash(String(e))
    } finally {
      setBusy(false)
    }
  }

  const toggleSpecLoop = async () => {
    if (specLoopRef.current) {
      specLoopRef.current = false
      setSpecLoop(false)
      return
    }
    audio.stop()
    specLoopRef.current = true
    setSpecLoop(true)
    flash(t('Cascata contínua: um scan por linha'))
    while (specLoopRef.current) {
      try {
        if (!(await scanOnce())) break
      } catch (e) {
        flash(String(e))
        break
      }
    }
    specLoopRef.current = false
    setSpecLoop(false)
  }

  const specPeaks = useMemo(() => findPeaks(spectrum), [spectrum])

  const addMarker = async (e: FormEvent) => {
    if (!canControl) return
    e.preventDefault()
    const body = {
      title: draftMarker.title || t('Marcador'),
      note: draftMarker.note,
      kind: draftMarker.freq_mhz ? 'freq' : 'geo',
      freq_mhz: draftMarker.freq_mhz === '' ? null : Number(draftMarker.freq_mhz),
      lat: draftMarker.lat === '' ? null : Number(draftMarker.lat),
      lon: draftMarker.lon === '' ? null : Number(draftMarker.lon),
    }
    await api.addMarker(body)
    setDraftMarker({ title: '', note: '', freq_mhz: '', lat: '', lon: '' })
    refreshMarkers()
  }

  const center = useMemo<[number, number]>(
    // sem localização definida, o mapa abre no centro do Brasil
    () => [config?.lat ?? -15.78, config?.lon ?? -47.93],
    [config?.lat, config?.lon],
  )




  const markerMhz = markers.map((m) => m.freq_mhz).filter((x): x is number => x != null)
  // tar1090 no mesmo endereço por onde o painel foi aberto (rede local, Tailscale), salvo URL explícita
  const tar1090Base = (() => {
    const v = (config?.tar1090_public || '').trim()
    if (v && !/\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(v)) return v
    return `${location.protocol}//${location.hostname}:8089`
  })()
  const freqNow = status?.params?.freq_mhz as number | undefined
  const mode = status?.mode || ''
  const holding = Boolean(mode && mode !== 'idle' && (mode !== 'adsb' || status?.ultrafeeder?.running))
  const nChan = Array.isArray(status?.params?.freqs) ? (status.params.freqs as number[]).length : 0
  const readoutSub =
    mode === 'adsb'
      ? status?.ultrafeeder?.running
        ? `${tn('{n} aeronave', '{n} aeronaves', adsbSummary?.total ?? 0)} · ${t('{n} msg/s', { n: fmtNum(adsbSummary?.msgRate ?? 0, 0) })}`
        : `ultrafeeder ${status?.ultrafeeder?.status || t('parado')}`
      : mode === 'fm' || mode === 'airband'
        ? tn('{n} ouvinte no monitor', '{n} ouvintes no monitor', status?.listeners ?? 0)
        : mode === 'sat'
          ? String(status?.params?.sat || t('capturando'))
          : mode === 'ais'
            ? t('canais 87B e 88B')
            : mode === 'sonde'
              ? t('radiosonde_auto_rx procurando')
              : mode === 'spectrum' || specLoop
                ? t('rtl_power varrendo a faixa')
                : nChan
                  ? tn('{n} canal', '{n} canais', nChan)
                  : mode === 'idle'
                    ? t('nenhum processo no USB')
                    : ' '
  const pickStation = (id: StationId) => {
    const to: Record<StationId, string> = {
      fm: 'radio',
      airband: 'radio',
      acars: 'datalink',
      vdl2: 'datalink',
      sat: 'satelites',
      aprs: 'aprs',
      ais: 'navios',
      sonde: 'sondas',
      ism: 'ism',
      adsb: 'adsb',
    }
    goto(to[id])
  }

  const rangeAction = async (fn: () => Promise<void>) => {
    if (!canControl) return
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      flash(String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveSmoothing = (patch: Parameters<typeof api.saveConfig>[0]) =>
    rangeAction(async () => {
      await api.saveConfig(patch)
      setRange(await api.range())
    })

  const [collapsed, setCollapsed] = useStored('nav-mini', false)
  const [compact, setCompact] = useStored('compact-dial', window.innerWidth < 760)
  const finder = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const openFinder = () => {
    setQuery('')
    finder.current?.showModal()
    finder.current?.querySelector('input')?.focus()
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && finder.current) {
        e.preventDefault()
        openFinder()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  const matches = [...TABS, ...DECOD].filter(item => t(item.label).toLowerCase().includes(query.trim().toLowerCase()))
  const current = [...TABS, ...DECOD].find(item => item.id === tab)

  if (!authReady) {
    return <div className="desk desk-loading" aria-busy="true" />
  }
  if (authRequired && !role) {
    return <Login />
  }

  const noControl = !canControl
  const locked = busy || noControl

  return (
    <div className={`desk${collapsed ? ' mini' : ''}${compact ? ' compact' : ''}`}>
        <nav className="tabs" aria-label={t('Navegação')}>
          {TABS.map((tb) => (
            <a
              key={tb.id}
              href={`#${tb.id}`}
              title={t(tb.label)}
              aria-current={tab === tb.id || (tb.id === 'decod' && inDecod) ? 'page' : undefined}
              className={tab === tb.id || (tb.id === 'decod' && inDecod) ? 'on' : ''}
              onClick={(e) => {
                e.preventDefault()
                goto(tb.id)
              }}
            >
              <Icon name={tb.id as IconName} size={18} />
              <span className="nav-name">{t(tb.label)}</span>
              {tb.id === 'adsb' && adsbSummary ? <span className="tab-badge">{adsbSummary.total}</span> : null}
              {tb.id === 'adsb' && adsbSummary?.emergencies.length ? (
                <span className="tab-badge emerg" title={t('Squawk de emergência')}>
                  <Icon name="alert" size={12} />
                </span>
              ) : null}
              {tb.id === 'radio' && audio.playing ? <span className="tab-badge live" title={t('Monitor de áudio conectado')} /> : null}
              {tb.id === 'decod' && DECOD_MODES.includes(status?.mode || '') ? (
                <span className="tab-badge live" title={t('Decodificador rodando')} />
              ) : null}
              {tb.id === 'navios' && status?.mode === 'ais' ? <span className="tab-badge live" title={t('Recebendo AIS')} /> : null}
              {tb.id === 'saude' && healthCritical ? (
                <span className="tab-badge emerg" title={t('Aviso crítico')}>
                  <Icon name="alert" size={12} />
                </span>
              ) : null}
            </a>
          ))}
          <a href={tar1090Base} target="_blank" rel="noreferrer" className="ext">
            <span className="nav-name">tar1090</span> <Icon name="external" size={14} />
          </a>
        </nav>
      <nav className="mobile-nav" aria-label={t('Navegação')}>
        {TABS.filter(item => ['geral','adsb','radio','agenda'].includes(item.id)).map(item =>
          <button key={item.id} aria-current={tab === item.id ? 'page' : undefined} onClick={() => goto(item.id)}>
            <Icon name={item.id as IconName} size={19} />{t(item.label)}
          </button>)}
        <button onClick={openFinder}><Icon name="menu" size={19} />{t('Mais')}</button>
      </nav>
      <dialog className="finder" ref={finder} aria-label={t('Navegação')}>
        <form method="dialog">
          <div className="row">
            <input type="search" aria-label={t('Buscar módulos')} placeholder={t('Buscar módulos')} value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                if (matches.length) { goto(matches[0].id); finder.current?.close() }
              }} />
            <button aria-label={t('Fechar')}><Icon name="close" /></button>
          </div>
          {matches.map(item => <button className="destination" key={item.id} onClick={() => goto(item.id)}>
            <Icon name={DECOD.some(d => d.id === item.id) ? 'decod' : item.id as IconName} />{t(item.label)}
          </button>)}
          <a href={tar1090Base} target="_blank" rel="noreferrer">tar1090 ↗</a>
        </form>
      </dialog>
      <header className="top">
        <div className="brand">
          <button className="nav-toggle" aria-label={t('Navegação')} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
            <Icon name="menu" size={18} />
          </button>
          <span className="brand-mark" aria-hidden="true" />
          <div>
            <h1>Urutau</h1>
            <p>{t('estação RTL-SDR')}</p>
          </div>
        </div>
        <strong className="page-name">{current && t(current.label)}</strong>
        <div className="header-tools">
          <button className="nav-search" title={t('Buscar módulos') + ' · Ctrl+K'} aria-label={t('Buscar módulos')} onClick={openFinder}>
            <Icon name="search" /><kbd>Ctrl K</kbd>
          </button>
          <button title={t('Escala compacta')} aria-label={t('Escala compacta')} aria-pressed={compact} onClick={() => setCompact(!compact)}>
            <Icon name={compact ? 'down' : 'up'} />
          </button>
          <AlertsBell flash={flash} />
          <div className="status-pill">
            <span className={`dot${holding ? ' on' : ''}`} />
            {MODE_NAME[status?.mode || ''] ? t(MODE_NAME[status?.mode || '']) : status?.mode || '…'}
          </div>
          {authRequired && role ? (
            <>
              <span className="role-badge" title={role === 'admin' ? t('Administrador') : t('Visitante')}>
                {role === 'admin' ? t('Admin') : t('Visitante')}
              </span>
              <button
                type="button"
                className="theme-toggle"
                onClick={() => logout().catch(() => {})}
                aria-label={t('Sair')}
              >
                {t('Sair')}
              </button>
            </>
          ) : null}
          <select
            className="lang-select"
            value={lang}
            onChange={(e) => setLang(e.target.value as Lang)}
            aria-label={t('Idioma')}
          >
            {LANGS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label={t('Alternar tema claro ou escuro')}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
            <span className="theme-text">{theme === 'dark' ? t('Tema claro') : t('Tema escuro')}</span>
          </button>
        </div>
      </header>

      {toast && <div className="toast">{toast}</div>}
      {!offline && status?.usb_recovery && status.usb_recovery.state !== 'ok' && (
        <div className="offline-banner" role="status">
          {status.usb_recovery.state === 'recovering'
            ? t('Recuperando USB · tentativa {n}/3', { n: status.usb_recovery.attempts })
            : t('Receptor desconectado · verifique o cabo e a alimentação')}
        </div>
      )}
      {offline && (
        <div className="offline-banner" role="status">
          {t('sem conexão com a estação')}
        </div>
      )}

      <section className="receiver" aria-label={t('Receptor')}>
        <BandDial
          status={status}
          spectrum={specLoop || status?.mode === 'spectrum' ? [specStart, specEnd] : undefined}
          onPick={pickStation}
          readout={{ mode: MODE_NAME[status?.mode || ''] ? t(MODE_NAME[status?.mode || '']) : t('Conectando…'), sub: readoutSub, on: holding }}
        />
        <div className="modes">
          <button
            disabled={locked}
            className={status?.mode === 'adsb' || (status?.dual && status?.ultrafeeder?.running) ? 'on' : ''}
            onClick={() => runMode('adsb')}
          >
            ADS-B
          </button>
          <button
            disabled={locked}
            className={status?.mode === 'fm' ? 'on' : ''}
            onClick={() => {
              runMode('fm', fmFreq, fmGain)
              goto('radio')
            }}
          >
            FM {fmtNum(fmFreq, 1)}
          </button>
          <button
            disabled={locked}
            className={status?.mode === 'airband' ? 'on' : ''}
            onClick={() => {
              runMode('airband', airFreq, airGain)
              goto('radio')
            }}
          >
            Airband {fmtNum(airFreq, 3)}
          </button>
          <button
            disabled={locked}
            className={status?.mode === 'spectrum' || specLoop ? 'on' : ''}
            onClick={() => {
              goto('espectro')
              scanSpectrum()
            }}
          >
            {t('Espectro')}
          </button>
          <button
            disabled={locked}
            className={status?.mode === 'ais' ? 'on' : ''}
            onClick={() => {
              runMode('ais')
              goto('navios')
            }}
          >
            {t('Navios AIS')}
          </button>
          <button
            disabled={busy}
            className={DECOD_MODES.includes(status?.mode || '') ? 'on' : ''}
            onClick={() => goto('decod')}
          >
            {t('Decodificadores')}
          </button>
          <button disabled={locked} className={status?.mode === 'idle' ? 'on' : ''} onClick={() => runMode('idle')}>
            {t('Liberar dongle')}
          </button>
          <span className="modes-sep" />
          {status?.last_error && tab !== 'geral' && <span className="modes-err" title={status.last_error}>
              <Icon name="alert" size={14} /> {t('O último processo falhou: {e}', { e: tApi(status.last_error.split('\n')[0]).slice(0, 80) })}
            </span>}
        </div>
      </section>

      <div className="tab-body" hidden={tab !== 'geral'}>
        {config && (config.lat == null || config.lon == null) && (
          <section className="panel notice">
            <div>
              <h2>{t('Falta dizer onde está a antena')}</h2>
              <p className="hint">
                {t(
                  'Sem a localização, o estudo de alcance, as distâncias, as passagens de satélite e as radiossondas ficam desligados. Ela fica só nesta máquina.',
                )}
              </p>
            </div>
            <button type="button" className="primary" onClick={() => goto('config')}>
              {t('Definir localização')}
            </button>
          </section>
        )}
        <details className="panel" open={config ? config.lat == null || config.lon == null : false}>
          <summary>{t('Primeiros passos')}</summary>
          <ol>
            <li><a href="#saude">{t('Confira o USB e os avisos de driver em Saúde.')}</a></li>
            <li><a href="#config">{t('Definir localização')}</a></li>
            <li><a href="#radio">{t('Teste uma emissora local em FM. A sintonia ocupa o receptor.')}</a></li>
            <li><a href="#saude">{t('Em Saúde, identifique a antena e meça o ruído antes de comparar instalações.')}</a></li>
          </ol>
          <a href="?demo=1" target="_blank" rel="noreferrer">{t('Estação virtual')}</a>
        </details>
        <Overview status={status} range={totals} adsb={adsbSummary} audio={audio} goto={goto} visible={foreground && tab === 'geral'} />
      </div>

      <div className="tab-body tab-adsb" hidden={tab !== 'adsb'}>
        <AdsbPanel
          frame={frame}
          center={center}
          tar1090Base={tar1090Base}
          address={config?.address}
          markers={markers}
          range={range}
          showRangeOutline={showRangeOutline}
          showRangeFirst={showRangeFirst}
          showRangeLast={showRangeLast}
          onToggleRangeOutline={() => setShowRangeOutline(!showRangeOutline)}
          onToggleRangeFirst={() => setShowRangeFirst(!showRangeFirst)}
          onToggleRangeLast={() => setShowRangeLast(!showRangeLast)}
          logTrack={logTrack}
          active={Boolean(status?.ultrafeeder?.running)}
          visible={foreground && tab === 'adsb'}
          onSummary={setAdsbSummary}
          onMapClick={(lat, lon) =>
            setDraftMarker((d) => ({
              ...d,
              lat: Number(lat.toFixed(5)),
              lon: Number(lon.toFixed(5)),
              title: d.title || t('Ponto no mapa'),
            }))
          }
        />
      </div>

      <div className="tab-body tab-torre" hidden={tab !== 'torre'}>
        {visited.has('torre') && <Suspense fallback={<progress />}>
        <Tower
          aircraft={frame?.aircraft ?? []}
          status={status}
          busy={busy}
          visible={foreground && tab === 'torre'}
          center={center}
          run={(m, o) => runMode(m, undefined, o?.gain, o?.freqs)}
          onExit={() => goto(prevTabRef.current && prevTabRef.current !== 'torre' ? prevTabRef.current : 'adsb')}
        />
        </Suspense>}
      </div>

      <div className="tab-body tab-radio" hidden={tab !== 'radio'}>
        {['fm','airband'].includes(radioMode) && Number.isFinite(tuned) && <div className="row">
          <button disabled={bank.includes(tuned)} onClick={()=>setChannels({...channels,[radioMode]:[...bank,tuned]})}>{t('Salvar canal')} · {fmtNum(tuned)} MHz</button>
          {bank.map(f=><button key={f} onClick={()=>setChannels({...channels,[radioMode]:bank.filter(x=>x!==f)})}>{fmtNum(f)} ×</button>)}
          <button disabled={locked || bank.length<2 || audio.recording} onClick={()=>setScan(scan == null ? status!.started_at : null)}>
            {scan == null ? t('Varrer canais')+' · 10 s' : t('Parar')}
          </button>
        </div>}
        <section id="radio" className="panel radio-controls">
          <div>
            <div className="panel-head">
              <h2>{t('Rádio FM')}</h2>
              <p>WBFM · 87,5–108 MHz</p>
            </div>
            <label>
              {t('Frequência (MHz)')}
              <NumField value={fmFreq} digits={1} onChange={setFmFreq} />
            </label>
            <label>
              {t('Ganho (dB)')}
              <NumField value={fmGain} digits={1} onChange={setFmGain} />
            </label>
            <div className="presets">
              {PRESETS_FM.map((f) => (
                <button key={f} type="button" className={fmFreq === f ? 'on' : ''} onClick={() => setFmFreq(f)}>
                  {fmtNum(f, 1)}
                </button>
              ))}
            </div>
            <div className="row">
              <button className="primary" disabled={locked} onClick={() => runMode('fm', fmFreq, fmGain)}>
                {t('Sintonizar FM {f}', { f: fmtNum(fmFreq, 1) })}
              </button>
            </div>
          </div>
          <div>
            <div className="panel-head">
              <h2>{t('Airband AM')}</h2>
              <p>{t('118–137 MHz · voz do controle de tráfego aéreo · aceita canais de 8,33 kHz (ex. 119,355)')}</p>
            </div>
            <label>
              {t('Frequência (MHz)')}
              <NumField value={airFreq} digits={3} onChange={setAirFreq} />
            </label>
            <label>
              {t('Ganho (dB)')}
              <NumField value={airGain} digits={1} onChange={setAirGain} />
            </label>
            <div className="presets">
              {PRESETS_AIR.map((f) => (
                <button key={f} type="button" className={airFreq === f ? 'on' : ''} onClick={() => setAirFreq(f)}>
                  {fmtNum(f, 3)}
                </button>
              ))}
            </div>
            <div className="row">
              <button className="primary" disabled={locked} onClick={() => runMode('airband', airFreq, airGain)}>
                {t('Sintonizar AM {f}', { f: fmtNum(airFreq, 3) })}
              </button>
            </div>
          </div>
          <p className="hint">
            {t('Para tornar uma frequência padrão, salve em Config.')}
          </p>
        </section>
        {tab === 'radio' && <Suspense fallback={<progress />}>
        <AudioScope audio={audio} mode={status?.mode} freqMhz={freqNow} flash={flash} />
        </Suspense>}
        <RdsCard active={status?.mode === 'fm'} visible={foreground && tab === 'radio'} />
        <section className="panel sched-recs">
          <div className="panel-head">
            <h2>{t('Gravações no servidor')}</h2>
            <input type="search" value={recQuery} onChange={e=>setRecQuery(e.target.value)} placeholder={t('Buscar gravações')} aria-label={t('Buscar gravações')} />
            <p>
              {t(
                'WAV gravados pela agenda (tipo gravação) em /data/rec. Limite {n} GB — as mais antigas saem sozinhas.',
                { n: fmtNum(recMaxGb, 1) },
              )}
            </p>
          </div>
          <div className="table-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  <th>{t('Arquivo')}</th>
                  <th>{t('Duração')}</th>
                  <th>{t('Tamanho')}</th>
                  <th>{t('Quando')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {recordings.filter(r=>(r.name+' '+(r.label??'')).toLowerCase().includes(recQuery.toLowerCase())).map((r) => (
                  <tr key={r.name}>
                    <td>
                      <a href={`/api/rec/${encodeURIComponent(r.name)}`} download={r.name}>
                        {r.name}
                      </a>
                      {!r.recording && <audio controls preload="none" src={`/api/rec/${encodeURIComponent(r.name)}`} />}
                      {r.recording ? <span className="muted"> · {t('gravando')}</span> : null}
                    </td>
                    <td>{r.duration_s != null ? t('{n} s', { n: fmtNum(r.duration_s, 0) }) : '—'}</td>
                    <td>{fmtBytes(r.bytes)}</td>
                    <td>
                      {fmtDate(r.mtime, {
                        day: '2-digit',
                        month: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </td>
                    <td>
                      {canControl && !r.recording ? (
                        <button type="button" onClick={() => deleteRecording(r.name)}>
                          {t('Apagar')}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {!recordings.length && (
                  <tr>
                    <td colSpan={5} className="muted">
                      {t('Nenhuma gravação ainda')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <div className="tab-body tab-espectro" hidden={tab !== 'espectro'}>
        <section id="spectrum" className="panel">
          <div className="panel-head">
            <h2>{t('Espectro')}</h2>
            <p>{t('rtl_power · para o ADS-B durante o scan')}</p>
          </div>
          <div className="spec-controls">
            <label>
              {t('Início (MHz)')}
              <NumField value={specStart} onChange={setSpecStart} />
            </label>
            <label>
              {t('Fim (MHz)')}
              <NumField value={specEnd} onChange={setSpecEnd} />
            </label>
            <label>
              {t('Bin kHz')}
              <NumField value={specBin} onChange={setSpecBin} />
            </label>
            <label>
              {t('Ganho')}
              <NumField value={specGain} onChange={setSpecGain} />
            </label>
            <label>
              {t('Seg/scan')}
              <NumField value={specSeconds} onChange={(v) => setSpecSeconds(Math.max(4, Math.min(60, Math.round(v))))} />
            </label>
            <button className="primary" disabled={locked || specLoop} onClick={scanSpectrum}>
              {t('Escanear')}
            </button>
            <button type="button" disabled={locked} className={specLoop ? 'on' : ''} onClick={toggleSpecLoop}>
              <Icon name={specLoop ? 'stop' : 'play'} />
              {specLoop ? t('Parar cascata') : t('Cascata contínua')}
            </button>
            <button type="button" onClick={() => { setSpecStart(118); setSpecEnd(137); setSpecBin(10) }}>
              Airband
            </button>
            <button type="button" onClick={() => { setSpecStart(137); setSpecEnd(138); setSpecBin(2) }}>
              NOAA
            </button>
            <button type="button" onClick={() => { setSpecStart(88); setSpecEnd(108); setSpecBin(50) }}>
              FM
            </button>
          </div>
          <div className="spec-layout">
            <div>
              {spectrum.length ? (
                tab === 'espectro' && <Suspense fallback={<progress />}>
        <SpectrumChart rows={specRows} points={spectrum} markersMhz={markerMhz} peaks={specPeaks} theme={theme} />
        </Suspense>
              ) : (
                <div className="spec-empty">
                  <p>{t('Nenhum scan ainda.')}</p>
                  <p className="muted">
                    {t('Escanear para o ADS-B por alguns segundos e desenha a potência de {a}–{b} MHz, com a frequência de cada pico escrita no gráfico.', { a: fmtNum(specStart), b: fmtNum(specEnd) })}
                  </p>
                </div>
              )}
              {specRows.length > 0 && (
                <>
                  <div className="scope-label">
                    {t('Cascata')} · {tn('{n} scan', '{n} scans', specRows.length)} · {t('mais novo em cima · cor = dB acima do piso de ruído')}
                  </div>
                  {tab === 'espectro' && <Suspense fallback={<progress />}>
        <SpectrumWaterfall rows={specRows} />
        </Suspense>}
                </>
              )}
            </div>
            {spectrum.length > 0 && (
              <div className="peaks">
                <div className="scope-label">
                  {specPeaks.length ? t('Picos acima do ruído (≥ 8 dB sobre a mediana)') : t('Nenhum pico ≥ 8 dB acima do ruído')}
                </div>
                {specPeaks.map((p) => {
                  const tuneMode = p.mhz >= 87.5 && p.mhz <= 108 ? 'fm' : p.mhz >= 118 && p.mhz <= 137 ? 'airband' : null
                  const f = Number(p.mhz.toFixed(tuneMode === 'airband' ? 3 : 1))
                  return (
                    <div key={p.mhz} className="peak-row">
                      <b>{p.mhz.toLocaleString('pt-BR', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} MHz</b>
                      <span>+{p.above.toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} dB</span>
                      {tuneMode && (
                        <button
                          type="button"
                          disabled={locked || specLoop}
                          onClick={() => {
                            if (tuneMode === 'fm') setFmFreq(f)
                            else setAirFreq(f)
                            runMode(tuneMode, f, tuneMode === 'fm' ? fmGain : airGain)
                            goto('radio')
                          }}
                        >
                          {t('Sintonizar')}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </section>
      </div>

      <div className="tab-body tab-navios" hidden={tab !== 'navios'}>
        {visited.has('navios') && <Suspense fallback={<progress />}>
        <Ships
          status={status}
          busy={busy}
          visible={foreground && tab === 'navios'}
          center={center}
          run={(mode, o) => runMode(mode, o.freq, o.gain, o.freqs)}
        />
        </Suspense>}
      </div>

      {inDecod && (
        <nav className="subtabs" aria-label={t('Decodificadores')}>
          {DECOD.map((d) => (
            <a
              key={d.id}
              href={`#${d.id}`}
              className={tab === d.id ? 'on' : ''}
              aria-current={tab === d.id ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault()
                goto(d.id)
              }}
            >
              {t(d.label)}
              {d.modes.includes(status?.mode || '') ? <span className="tab-badge live" title={t('Rodando')} /> : null}
            </a>
          ))}
        </nav>
      )}
      <div className="tab-body tab-datalink" hidden={tab !== 'datalink'}>
        {visited.has('datalink') && <Suspense fallback={<progress />}>
        <Datalink
          status={status}
          busy={busy}
          visible={foreground && tab === 'datalink'}
          run={(mode, o) => runMode(mode, undefined, o.gain, o.freqs)}
        />
        </Suspense>}
      </div>
      <div className="tab-body tab-dec" hidden={tab !== 'aprs'}>
        {visited.has('aprs') && <Suspense fallback={<progress />}>
        <Aprs status={status} busy={busy} visible={foreground && tab === 'aprs'} center={center} run={(mode, o) => runMode(mode, o.freq, o.gain)} />
        </Suspense>}
      </div>
      <div className="tab-body tab-dec" hidden={tab !== 'sondas'}>
        {visited.has('sondas') && <Suspense fallback={<progress />}>
        <Sondes
          status={status}
          busy={busy}
          visible={foreground && tab === 'sondas'}
          center={center}
          run={(mode, o) => runMode(mode, undefined, o.gain)}
          flash={flash}
          goto={goto}
        />
        </Suspense>}
      </div>
      <div className="tab-body tab-dec" hidden={tab !== 'ism'}>
        {visited.has('ism') && <Suspense fallback={<progress />}>
        <Ism status={status} busy={busy} visible={foreground && tab === 'ism'} run={(mode, o) => runMode(mode, undefined, o.gain, o.freqs)} />
        </Suspense>}
      </div>
      <div className="tab-body tab-dec" hidden={tab !== 'satelites'}>
        {visited.has('satelites') && <Suspense fallback={<progress />}>
        <Sats
          status={status}
          busy={busy}
          visible={foreground && tab === 'satelites'}
          run={(mode, o) => runMode(mode, undefined, o.gain, undefined, { sat: o.sat, duration: o.duration })}
          flash={flash}
          goto={goto}
        />
        </Suspense>}
      </div>

      <div className="tab-body tab-dec" hidden={tab !== 'sstv'}>
        {visited.has('sstv') && <Suspense fallback={<progress />}>
        <Sstv
          status={status}
          busy={busy}
          visible={foreground && tab === 'sstv'}
          run={(mode, o) => runMode(mode, o.freq, o.gain, undefined, { sat: o.sat, duration: o.duration })}
          listen={() => audio.start()}
          listening={audio.playing}
          flash={flash}
        />
        </Suspense>}
      </div>

      <div className="tab-body" hidden={tab !== 'registro'}>
        {visited.has('registro') && <Suspense fallback={<progress />}>
        <Replay center={center} visible={foreground && tab === 'registro'} />
        <FlightLog
          visible={foreground && tab === 'registro'}
          onShowTrack={(t) => {
            setLogTrack(t)
            if (t) goto('adsb')
          }}
          trackId={logTrack?.id ?? null}
          flash={flash}
        />
        </Suspense>}
      </div>

      <div className="tab-body" hidden={tab !== 'agenda'}>
        {visited.has('agenda') && <Suspense fallback={<progress />}>
        <Schedule visible={foreground && tab === 'agenda'} flash={flash} />
        </Suspense>}
      </div>

      <div className="tab-body" hidden={tab !== 'saude'}>
        <Health
          visible={foreground && tab === 'saude'}
          busy={busy}
          flash={flash}
          onCritical={setHealthCritical}
          onStatus={refresh}
          onBusy={setBusy}
        />
      </div>

      <div className="tab-body" hidden={tab !== 'alcance'}>
        <section id="range" className="panel">
          <div className="panel-head">
            <h2>{t('Estudo de alcance')}</h2>
            <p>
              {t(
                'Contínuo enquanto o ADS-B estiver ligado: o contorno cresce com o primeiro e o último contato de cada aeronave, por azimute. Deixe 1–2 h para um raio útil; ao mudar de local, reinicie o estudo. O contorno aparece no mapa da aba ADS-B.',
              )}
            </p>
          </div>
          {range && foreground && tab === 'alcance' && <Coverage range={range} />}
          <div className="range-stats">
            <div className="card">
              {t('Máx')}
              <b>{fmtNum(range?.max_km ?? 0)} km</b>
            </div>
            <div className="card">
              {t('Média')}
              <b>{fmtNum(range?.avg_max_km ?? 0)} km</b>
            </div>
            <div className="card">
              P50
              <b>{fmtNum(range?.p50_km ?? 0)} km</b>
            </div>
            <div className="card">
              {t('Setores')}
              <b>{range?.sectors_hit ?? 0}/360</b>
            </div>
            <div className="card">
              {t('Aeronaves')}
              <b>{range?.stats.aircraft_tracked ?? 0}</b>
            </div>
            <div className="card">
              {t('Posições')}
              <b>{range?.stats.positions ?? 0}</b>
            </div>
          </div>
          <div className="row range-smooth">
            <span className="muted">{t('Contorno')}</span>
            {(['smooth', 'raw', 'both'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={(range?.smoothing?.view ?? 'smooth') === v ? 'on' : ''}
                disabled={locked}
                onClick={() => saveSmoothing({ range_view: v })}
              >
                {v === 'smooth' ? t('Suave') : v === 'raw' ? t('Bruto') : t('Os dois')}
              </button>
            ))}
            <label>
              {t('Mediana ±°')}
              <input
                key={`m${range?.smoothing?.median_deg}`}
                type="number"
                min={0}
                max={20}
                step={1}
                defaultValue={range?.smoothing?.median_deg ?? 4}
                disabled={locked}
                onBlur={(e) => saveSmoothing({ range_median_deg: Number(e.target.value) })}
              />
            </label>
            <label>
              {t('Gaussiana σ°')}
              <input
                key={`s${range?.smoothing?.sigma_deg}`}
                type="number"
                min={0}
                max={10}
                step={0.5}
                defaultValue={range?.smoothing?.sigma_deg ?? 2}
                disabled={locked}
                onBlur={(e) => saveSmoothing({ range_sigma_deg: Number(e.target.value) })}
              />
            </label>
            <label>
              {t('Preencher buracos até °')}
              <input
                key={`g${range?.smoothing?.gap_deg}`}
                type="number"
                min={0}
                max={90}
                step={5}
                defaultValue={range?.smoothing?.gap_deg ?? 45}
                disabled={locked}
                onBlur={(e) => saveSmoothing({ range_gap_deg: Number(e.target.value) })}
              />
            </label>
            <button
              type="button"
              disabled={locked}
              onClick={() => saveSmoothing({ range_median_deg: 4, range_sigma_deg: 2, range_gap_deg: 45, range_view: 'smooth' })}
            >
              {t('Padrão')}
            </button>
          </div>
          <div className="row">
            <button
              disabled={locked}
              onClick={() =>
                rangeAction(async () => {
                  const r = await api.startRange(true)
                  setStatus(r.status)
                  setRange(r.range)
                  flash(t('Estudo reiniciado · ADS-B ligado: deixe rodar 1–2 h'))
                })
              }
            >
              {t('Novo estudo neste local')}
            </button>
            <button
              disabled={locked}
              onClick={() =>
                rangeAction(async () => {
                  const r = await api.startRange(false)
                  setStatus(r.status)
                  setRange(r.range)
                  flash(t('Continuando estudo · ADS-B ligado'))
                })
              }
            >
              {t('Continuar / ligar ADS-B')}
            </button>
            <button
              disabled={locked}
              onClick={() =>
                rangeAction(async () => {
                  const r = await api.resetRange()
                  setRange(r.range)
                  flash(t('Alcance zerado'))
                })
              }
            >
              {t('Zerar contorno')}
            </button>
            <button type="button" className={showRangeOutline ? 'on' : ''} onClick={() => setShowRangeOutline(!showRangeOutline)}>
              {t('Contorno de alcance')}
            </button>
            <button type="button" className={showRangeFirst ? 'on' : ''} onClick={() => setShowRangeFirst(!showRangeFirst)}>
              {t('Pontos verdes (apareceu)')}
            </button>
            <button type="button" className={showRangeLast ? 'on' : ''} onClick={() => setShowRangeLast(!showRangeLast)}>
              {t('Pontos vermelhos (sumiu)')}
            </button>
            <button type="button" onClick={() => goto('adsb')}>
              {t('Ver no mapa')}
            </button>
            <a className="btn-link" href="/api/range/report.html" target="_blank" rel="noreferrer">
              {t('Abrir HTML')}
            </a>
            <a className="btn-link" href="/api/range/report.download">
              {t('Baixar HTML')}
            </a>
          </div>
          <p className="hint">
            {t(
              'Verde = apareceu · vermelho = sumiu · polígono = melhor alcance por direção (suavizado). O HTML baixado é um arquivo autônomo, bom para compartilhar.',
            )}
          </p>
        </section>
      </div>

      <div className="tab-body" hidden={tab !== 'graficos'}>
        {visited.has('graficos') && <Suspense fallback={<progress />}>
        <Graphs tar1090Base={tar1090Base} visible={foreground && tab === 'graficos'} />
        </Suspense>}
      </div>

      {tab === 'experimentos' && <div className="tab-body">
        <Suspense fallback={<progress />}><Experiments canControl={canControl} flash={flash}/></Suspense>
      </div>}
      <div className="tab-body tab-config" hidden={tab !== 'config'}>
        <section id="config" className="panel">
          <div className="panel-head">
            <h2>{t('Configuração')}</h2>
            <p>{t('Guardada no volume Docker /data, só nesta máquina.')}</p>
          </div>
          <form className="config-form" onSubmit={saveCfg}>
            <fieldset disabled={noControl}>
            <label>
              {t('Latitude')}
              <NumField
                value={config?.lat ?? NaN}
                onChange={(v) => setConfig((c) => (c ? { ...c, lat: v } : c))}
              />
            </label>
            <label>
              {t('Longitude')}
              <NumField
                value={config?.lon ?? NaN}
                onChange={(v) => setConfig((c) => (c ? { ...c, lon: v } : c))}
              />
            </label>
            <p className="hint config-wide">
              {t(
                'No OpenStreetMap ou no Google Maps, clique com o botão direito sobre o local da antena e copie as coordenadas. Três casas decimais (~100 m) bastam. O mapa do tar1090 lê a posição do arquivo .env (READSB_LAT/LON).',
              )}
            </p>
            <label>
              {t('URL do tar1090 (link)')}
              <input
                placeholder={t('automático: mesmo endereço do painel, porta 8089')}
                value={config?.tar1090_public ?? ''}
                onChange={(e) => setConfig((c) => (c ? { ...c, tar1090_public: e.target.value } : c))}
              />
            </label>
            {(status?.dual || (config?.adsb_serial && config?.sdr_serial) || dongleSerials.length >= 2) && (
              <>
                <label className="config-wide">
                  {t('Serial do dongle ADS-B')}
                  <select
                    value={config?.adsb_serial || status?.adsb_serial || ''}
                    onChange={(e) => setConfig((c) => (c ? { ...c, adsb_serial: e.target.value } : c))}
                  >
                    <option value="">{t('usar .env / padrão')}</option>
                    {dongleSerials.map((s) => (
                      <option key={`a-${s}`} value={s}>
                        {s}
                      </option>
                    ))}
                    {(config?.adsb_serial || status?.adsb_serial) &&
                    !dongleSerials.includes(config?.adsb_serial || status?.adsb_serial || '') ? (
                      <option value={config?.adsb_serial || status?.adsb_serial || ''}>
                        {config?.adsb_serial || status?.adsb_serial}
                      </option>
                    ) : null}
                  </select>
                </label>
                <label className="config-wide">
                  {t('Serial do dongle de decodificadores')}
                  <select
                    value={config?.sdr_serial || status?.sdr_serial || ''}
                    onChange={(e) => setConfig((c) => (c ? { ...c, sdr_serial: e.target.value } : c))}
                  >
                    <option value="">{t('usar .env / padrão')}</option>
                    {dongleSerials.map((s) => (
                      <option key={`s-${s}`} value={s}>
                        {s}
                      </option>
                    ))}
                    {(config?.sdr_serial || status?.sdr_serial) &&
                    !dongleSerials.includes(config?.sdr_serial || status?.sdr_serial || '') ? (
                      <option value={config?.sdr_serial || status?.sdr_serial || ''}>
                        {config?.sdr_serial || status?.sdr_serial}
                      </option>
                    ) : null}
                  </select>
                </label>
                <p className="hint config-wide">
                  {t(
                    'Dois dongles: o ADS-B fica no ultrafeeder o tempo todo. Mudar o serial do ADS-B também exige o mesmo valor em URUTAU_ADSB_SERIAL no .env e docker compose up -d. Não validado em hardware.',
                  )}
                </p>
              </>
            )}
            <p className="hint">
              {t('Padrões salvos junto: FM {a} MHz / {b} dB · Airband {c} MHz / {d} dB · Espectro {e}–{f} MHz', {
                a: fmtNum(fmFreq, 1),
                b: fmtNum(fmGain),
                c: fmtNum(airFreq, 3),
                d: fmtNum(airGain),
                e: fmtNum(specStart),
                f: fmtNum(specEnd),
              })}
            </p>
            <button disabled={locked} type="submit">
              {t('Salvar configuração')}
            </button>
            </fieldset>
          </form>
          <p className="hint">{status?.dongle_hint ? tApi(status.dongle_hint) : ''}</p>
        </section>

        <AlertsConfig flash={flash} disabled={noControl} />

        {visited.has('config') && <Suspense fallback={<progress />}>
        <DataPanel config={config} setConfig={setConfig} flash={flash} disabled={noControl} />
        </Suspense>}

        <section id="markers" className="panel">
          <div className="panel-head">
            <h2>{t('Marcadores')}</h2>
            <p>{t('Frequências e pontos no mapa (clique no mapa ADS-B para preencher lat/lon)')}</p>
          </div>
          <form className="marker-form" onSubmit={addMarker}>
            <fieldset disabled={noControl}>
            <input
              placeholder={t('Título')}
              value={draftMarker.title}
              onChange={(e) => setDraftMarker({ ...draftMarker, title: e.target.value })}
            />
            <input
              placeholder={t('Nota')}
              value={draftMarker.note}
              onChange={(e) => setDraftMarker({ ...draftMarker, note: e.target.value })}
            />
            <input
              placeholder="MHz"
              value={draftMarker.freq_mhz}
              onChange={(e) => setDraftMarker({ ...draftMarker, freq_mhz: e.target.value })}
            />
            <input
              placeholder="Lat"
              value={draftMarker.lat}
              onChange={(e) => setDraftMarker({ ...draftMarker, lat: e.target.value })}
            />
            <input
              placeholder="Lon"
              value={draftMarker.lon}
              onChange={(e) => setDraftMarker({ ...draftMarker, lon: e.target.value })}
            />
            <button type="submit">{t('Salvar marcador')}</button>
            </fieldset>
          </form>
          <ul className="marker-list">
            {markers.map((m) => (
              <li key={m.id}>
                <span style={{ background: m.color }} className="swatch" />
                <div>
                  <strong>{m.title}</strong>
                  <p>
                    {m.freq_mhz != null && `${m.freq_mhz} MHz · `}
                    {m.lat != null && `${m.lat}, ${m.lon}`}
                    {m.note && ` · ${m.note}`}
                  </p>
                </div>
                <div className="row">
                  {m.freq_mhz != null && (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => {
                        const f = m.freq_mhz!
                        const am = f >= 118 && f <= 137
                        if (am) setAirFreq(f)
                        else setFmFreq(f)
                        runMode(am ? 'airband' : 'fm', f, am ? airGain : fmGain)
                        goto('radio')
                      }}
                    >
                      {t('Sintonizar')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={noControl}
                    aria-label={t('Apagar marcador {x}', { x: m.title })}
                    onClick={async () => {
                      if (!canControl) return
                      await api.deleteMarker(m.id)
                      refreshMarkers()
                    }}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              </li>
            ))}
            {!markers.length && <li className="muted">{t('Nenhum marcador ainda')}</li>}
          </ul>
        </section>
      </div>

      <footer>
        Urutau {__APP_VERSION__}
        {updateInfo?.newer && updateInfo.latest ? (
          <>
            {' · '}
            <a
              className="update-badge"
              href={updateInfo.url || 'https://github.com/mateuspestana/urutau/releases'}
              target="_blank"
              rel="noreferrer"
              title={t('Atualize com: git pull && ./install.sh')}
            >
              {t('nova versão {v}', { v: updateInfo.latest })}
            </a>
          </>
        ) : null}{' '}
        · {t('Desenvolvido por')}{' '}
        <a href="https://macape.dev" target="_blank" rel="noreferrer">
          MACAPE Pesquisas e Consultoria em Tecnologia Ltda
        </a>{' '}
        ·{' '}
        <a href="https://github.com/mateuspestana/urutau" target="_blank" rel="noreferrer">
          {t('código-fonte (GPL-3.0)')}
        </a>
      </footer>
    </div>
  )
}
