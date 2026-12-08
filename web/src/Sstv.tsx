// Autor: Matheus C. Pestana
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from './api'
import type { SstvCapture, SstvEvent, SstvEventsResponse, SstvManualEvent, SstvPass, StationStatus } from './api'
import { ago, fmtBytes, useConfigOnce } from './decoderUtil'
import { Icon } from './Icon'
import { NumField } from './NumField'
import { fmtDate, fmtNum, markApi, t, tn } from './i18n'
import { useAuth } from './useAuth'

type Props = {
  status: StationStatus | null
  busy: boolean
  visible: boolean
  run: (mode: string, opts: { freq?: number; gain?: number; sat?: string; duration?: number }) => Promise<void>
  listen: () => void
  listening: boolean
  flash: (msg: string) => void
}

const hhmm = (ts: number) => fmtDate(ts, { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
const COMPASS = [markApi('N'), markApi('NE'), markApi('L'), markApi('SE'), markApi('S'), markApi('SO'), markApi('O'), markApi('NO')]
const dir = (az: number) => t(COMPASS[Math.round(az / 45) % 8])
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`

function until(ts: number, now: number): string {
  const s = ts - now
  if (s <= 0) return t('agora')
  if (s < 3600) return t('em {m} min {s} s', { m: Math.floor(s / 60), s: Math.floor(s % 60) })
  if (s < 86400) return t('em {h} h {m} min', { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) })
  return t('em {d} d', { d: Math.floor(s / 86400) })
}

const MODE_LABEL: Record<string, string> = {
  robot24: 'Robot 24',
  robot36: 'Robot 36',
  robot72: 'Robot 72',
  pd120: 'PD120',
  pd180: 'PD180',
  pd240: 'PD240',
  scottie1: 'Scottie 1',
  scottie2: 'Scottie 2',
  scottiedx: 'Scottie DX',
  martin1: 'Martin 1',
  martin2: 'Martin 2',
}
const modeName = (m?: string | null) => (m ? MODE_LABEL[m] || m : '—')

const VERDICT_LABEL: Record<string, string> = {
  ok: markApi('imagem ok'),
  partial: markApi('imagem incompleta'),
  no_signal: markApi('sem sinal'),
  no_image: markApi('ouviu, sem imagem'),
  interrupted: markApi('interrompida'),
}
const VERDICT_TONE: Record<string, string> = { ok: 'ok', partial: 'warn', no_image: 'warn', no_signal: 'off', interrupted: 'off' }

type EventState = 'live' | 'next' | 'past' | 'tentative'
const STALE_POST_S = 60 * 86400
function eventState(e: SstvEvent, now: number): EventState {
  if (e.status !== 'confirmed' || !e.start || !e.end) {
    // aviso antigo que nunca virou evento (ou cujas datas já passaram) não está mais "a confirmar"
    const last = Math.max(e.start || 0, e.end || 0)
    const posted = e.posted ? new Date(`${e.posted}T00:00:00Z`).getTime() / 1000 : now
    return (last && last < now) || posted < now - STALE_POST_S ? 'past' : 'tentative'
  }
  if (e.end <= now) return 'past'
  return e.start <= now ? 'live' : 'next'
}
const STATE_LABEL: Record<EventState, string> = {
  live: markApi('no ar'),
  next: markApi('próximo'),
  past: markApi('encerrado'),
  tentative: markApi('a confirmar'),
}
const STATE_TONE: Record<EventState, string> = { live: 'ok', next: 'warn', past: 'off', tentative: 'off' }

/** datetime-local (fuso do navegador) ↔ epoch */
const toLocalInput = (ts: number) => {
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}
const fromLocalInput = (v: string) => (v ? new Date(v).getTime() / 1000 : NaN)
const asEpoch = (v: number | string) => (typeof v === 'number' ? v : new Date(v).getTime() / 1000)

export function Sstv({ status, busy, visible, run, listen, listening, flash }: Props) {
  const { canControl } = useAuth()
  const locked = busy || !canControl
  const [data, setData] = useState<SstvEventsResponse | null>(null)
  const [caps, setCaps] = useState<SstvCapture[]>([])
  const [now, setNow] = useState(() => Date.now() / 1000)
  const [auto, setAuto] = useState(true)
  const [gain, setGain] = useState(40)
  const [minEl, setMinEl] = useState(15)
  const [listMinEl, setListMinEl] = useState(5)
  const [saved, setSaved] = useState({ gain: 40, minEl: 15, minClear: 60, listMinEl: 5 })
  const [minClear, setMinClear] = useState(60)
  const [manual, setManual] = useState<SstvManualEvent[]>([])
  const [showPast, setShowPast] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [reprocessing, setReprocessing] = useState<string | null>(null)
  const [form, setForm] = useState(() => ({
    title: '',
    start: toLocalInput(Date.now() / 1000 + 3600),
    end: toLocalInput(Date.now() / 1000 + 3 * 86400),
    freq: 437.55,
    mode: 'robot36',
  }))
  const running = status?.mode === 'sstv'

  useConfigOnce(status, (c) => {
    if (c.sstv_auto != null) setAuto(c.sstv_auto)
    if (c.sstv_gain != null) setGain(c.sstv_gain)
    if (c.sstv_min_el != null) setMinEl(c.sstv_min_el)
    if (c.sstv_min_clear_s != null) setMinClear(c.sstv_min_clear_s)
    if (c.sstv_list_min_el != null) setListMinEl(c.sstv_list_min_el)
    setSaved({
      gain: c.sstv_gain ?? 40,
      minEl: c.sstv_min_el ?? 15,
      minClear: c.sstv_min_clear_s ?? 60,
      listMinEl: c.sstv_list_min_el ?? 5,
    })
    if (c.sstv_manual_events) setManual(c.sstv_manual_events)
  })

  const load = useCallback((refresh = false) => {
    if (refresh) setRefreshing(true)
    api
      .sstvEvents(refresh)
      .then(setData)
      .catch(() => {})
      .finally(() => setRefreshing(false))
    api.sstvCaptures().then(setCaps).catch(() => {})
  }, [])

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

  const events = useMemo(() => {
    const list = (data?.events || []).map((e) => ({ e, st: eventState(e, now) }))
    const order: Record<EventState, number> = { live: 0, next: 1, tentative: 2, past: 3 }
    return list
      .filter((x) => showPast || x.st !== 'past')
      .sort((a, b) => order[a.st] - order[b.st] || (a.e.start || 0) - (b.e.start || 0))
  }, [data, now, showPast])
  const pastCount = (data?.events || []).filter((e) => eventState(e, now) === 'past').length
  const passes = (data?.passes || []).filter((p) => p.max_el >= saved.listMinEl)
  const settingsDirty = gain !== saved.gain || minEl !== saved.minEl || minClear !== saved.minClear
  const listDirty = listMinEl !== saved.listMinEl
  const live = data?.live

  const save = async (patch: Parameters<typeof api.saveConfig>[0], msg: string) => {
    if (!canControl) return
    try {
      await api.saveConfig(patch)
      setSaved((v) => ({
        gain: patch.sstv_gain ?? v.gain,
        minEl: patch.sstv_min_el ?? v.minEl,
        minClear: patch.sstv_min_clear_s ?? v.minClear,
        listMinEl: patch.sstv_list_min_el ?? v.listMinEl,
      }))
      flash(msg)
      load(true)
    } catch (e) {
      flash(String(e))
    }
  }

  const saveSettings = () =>
    save({ sstv_auto: auto, sstv_gain: gain, sstv_min_el: minEl, sstv_min_clear_s: minClear }, t('Configuração do SSTV salva'))

  const saveListMin = () => {
    if (!(listMinEl >= 5 && listMinEl <= 90)) {
      flash(t('A elevação precisa estar entre {a}° e 90°', { a: 5 }))
      return
    }
    void save({ sstv_list_min_el: listMinEl }, t('Lista mostra passagens acima de {e}°', { e: listMinEl }))
  }

  const toggleAuto = (on: boolean) => {
    setAuto(on)
    void save(
      { sstv_auto: on, sstv_gain: gain, sstv_min_el: minEl },
      on ? t('Captura automática de SSTV ligada (≥ {e}°)', { e: minEl }) : t('Captura automática de SSTV desligada'),
    )
  }

  const addManual = () => {
    const start = fromLocalInput(form.start)
    const end = fromLocalInput(form.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      flash(t('O fim precisa ser depois do início'))
      return
    }
    const next = [
      ...manual,
      { title: form.title || t('Evento manual'), start, end, freq_mhz: form.freq, mode: form.mode || null },
    ]
    setManual(next)
    void save({ sstv_manual_events: next }, t('Evento adicionado'))
  }

  const removeManual = (i: number) => {
    const next = manual.filter((_, k) => k !== i)
    setManual(next)
    void save({ sstv_manual_events: next }, t('Evento removido'))
  }

  const capture = (p: SstvPass) =>
    run('sstv', {
      freq: p.freq,
      gain,
      sat: p.name,
      duration: Math.max(60, Math.round(p.los - Date.now() / 1000 + 30)),
    })

  const reprocess = async (d: string) => {
    if (!canControl || reprocessing) return
    setReprocessing(d)
    try {
      const r = await api.sstvReprocess(d)
      flash(tn('Reprocessada: {n} imagem', 'Reprocessada: {n} imagens', r.images))
      load()
    } catch (e) {
      flash(String(e))
    } finally {
      setReprocessing(null)
    }
  }

  const removeCap = async (d: string) => {
    if (!canControl) return
    try {
      await api.sstvDeleteCapture(d)
      flash(t('Captura apagada'))
      load()
    } catch (e) {
      flash(String(e))
    }
  }

  // o decodificador monta a imagem só no fim do áudio dela: o progresso é o tempo desde o cabeçalho VIS
  const progress = live?.receiving && live.vis_at && live.seconds ? Math.min(1, (now - live.vis_at) / live.seconds) : 0

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h2>{t('SSTV da ISS')}</h2>
          <p>
            {t(
              'Nos eventos da ARISS, a ISS transmite imagens SSTV em FM (hoje 437,550 MHz, Robot 36: 36 s no ar, 2 min fora). A programação vem da página da ARISS; a agenda grava sozinha as passagens boas e o decodificador monta as imagens ao vivo.',
            )}
          </p>
        </div>
        <p className="hint">
          {t(
            'Antena: o V-dipolo de 53 cm é para 137 MHz. Para 437 MHz use uma antena de 70 cm (Yagi, QFH ou dipolo de ~16 cm por braço); com a de 137 MHz só passagens altas costumam dar imagem.',
          )}
        </p>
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
            {t('Céu livre mínimo (s)')}
            <NumField value={minClear} digits={0} onChange={setMinClear} />
          </label>
          <button type="button" disabled={!canControl} onClick={saveSettings}>
            {t('Salvar')}
          </button>
          {settingsDirty ? <span className="muted">{t('alterado, não salvo')}</span> : null}
        </div>
        <div className="row">
          <label className="check">
            <input type="checkbox" disabled={!canControl} checked={auto} onChange={(e) => toggleAuto(e.target.checked)} />
            {t('Capturar sozinho as passagens durante os eventos (tem prioridade sobre o Meteor)')}
          </label>
          {running && (
            <button disabled={locked} onClick={() => run('adsb', {})}>
              <Icon name="stop" /> {t('Parar captura')}
            </button>
          )}
        </div>
        <p className="hint">
          {t('Os obstáculos no horizonte cadastrados em Satélites também valem aqui.')}
        </p>
        {running && live && !live.finalized ? (
          <div className="sstv-live">
            <div>
              <p className="dec-live">
                <span className="tab-badge live" /> {t('Recebendo {s} em {f} MHz', { s: live.sat_name, f: fmtNum(live.freq_mhz, 3) })}
                {live.until ? ' · ' + t('termina {w}', { w: until(live.until, now) }) : ''}
              </p>
              <p className="row">
                <span>
                  {t('Modo')}: <b>{live.mode ? modeName(live.mode) : t('esperando o cabeçalho VIS')}</b>
                </span>
                {live.receiving && live.lines ? (
                  <span className="muted">{t('linha {a} de {b}', { a: Math.floor(progress * live.lines), b: live.lines })}</span>
                ) : null}
                <span className="muted">{tn('{n} imagem', '{n} imagens', live.images.length)}</span>
              </p>
              {live.receiving ? (
                <div className="sstv-progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <i style={{ width: `${progress * 100}%` }} />
                </div>
              ) : null}
              <button type="button" disabled={listening} onClick={listen}>
                <Icon name="play" /> {listening ? t('Ouvindo') : t('Ouvir')}
              </button>
            </div>
            {live.images.length ? (
              <img
                className="sstv-preview"
                src={api.sstvThumbUrl(`${live.dir}/${live.images[live.images.length - 1].file}`, 640)}
                alt={t('Última imagem')}
              />
            ) : null}
          </div>
        ) : null}
        {data?.log.length ? (
          <details className="dl-log">
            <summary>{t('Saída do {p}', { p: 'SSTV' })}</summary>
            <pre>{data.log.join('\n')}</pre>
          </details>
        ) : null}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>{t('Eventos SSTV')}</h2>
          <p>
            {data?.fetched ? t('Programação da ARISS lida há {t}.', { t: ago(data.fetched) }) + ' ' : ''}
            <a href={data?.url || 'https://www.ariss.org/upcoming-sstv-events.html'} target="_blank" rel="noreferrer">
              ariss.org
            </a>
          </p>
        </div>
        <div className="row">
          <button type="button" disabled={refreshing} onClick={() => load(true)}>
            {refreshing ? t('Atualizando…') : t('Atualizar agora')}
          </button>
          {pastCount ? (
            <button type="button" className={showPast ? 'on' : ''} onClick={() => setShowPast(!showPast)}>
              {tn('Mostrar {n} encerrado', 'Mostrar {n} encerrados', pastCount)}
            </button>
          ) : null}
          {data?.error ? <span className="muted">{t('A página da ARISS não respondeu; usando a última lida.')}</span> : null}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t('Evento')}</th>
                <th>{t('Satélite')}</th>
                <th>{t('Frequência')}</th>
                <th>{t('Modo')}</th>
                <th>{t('Janela')}</th>
                <th>{t('Situação')}</th>
              </tr>
            </thead>
            <tbody>
              {events.map(({ e, st }) => (
                <tr key={e.id}>
                  <td title={e.text}>
                    {e.series != null ? t('Série {n}', { n: e.series }) + ' · ' : ''}
                    {e.title}
                    {e.source === 'manual' ? <span className="muted"> · {t('manual')}</span> : null}
                  </td>
                  <td>{e.sat_name}</td>
                  <td>{e.freq_mhz ? `${fmtNum(e.freq_mhz, 3)} MHz` : '—'}</td>
                  <td>{modeName(e.mode)}</td>
                  <td>{e.start && e.end ? `${hhmm(e.start)} → ${hhmm(e.end)}` : e.start ? hhmm(e.start) : '—'}</td>
                  <td>
                    <span className={`sat-verdict sat-verdict-${STATE_TONE[st]}`}>{t(STATE_LABEL[st])}</span>
                  </td>
                </tr>
              ))}
              {!events.length && (
                <tr>
                  <td colSpan={6} className="muted">
                    {t('Nenhum evento SSTV anunciado. A ARISS costuma avisar uma ou duas semanas antes.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <details className="sstv-manual">
          <summary>{tn('Eventos manuais ({n})', 'Eventos manuais ({n})', manual.length)}</summary>
          <p className="hint">
            {t('Para quando a ARISS anuncia em outro lugar ou a leitura da página erra. Horários no seu fuso.')}
          </p>
          {manual.map((m, i) => (
            <div key={i} className="row">
              <span>
                {m.title || t('Evento manual')} · {hhmm(asEpoch(m.start))} → {hhmm(asEpoch(m.end))} · {fmtNum(m.freq_mhz, 3)} MHz
              </span>
              {canControl ? (
                <button type="button" className="ghost" onClick={() => removeManual(i)}>
                  {t('Remover')}
                </button>
              ) : null}
            </div>
          ))}
          <div className="dec-form">
            <label>
              {t('Nome')}
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </label>
            <label>
              {t('Início')}
              <input type="datetime-local" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} />
            </label>
            <label>
              {t('Fim')}
              <input type="datetime-local" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} />
            </label>
            <label>
              {t('Frequência (MHz)')}
              <NumField value={form.freq} digits={3} onChange={(v) => setForm({ ...form, freq: v })} />
            </label>
            <button type="button" disabled={!canControl} onClick={addManual}>
              {t('Adicionar')}
            </button>
          </div>
        </details>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>{t('Passagens durante os eventos')}</h2>
          <p>{t('Próximos 10 dias · elevação máxima acima de {e}°', { e: saved.listMinEl })}</p>
        </div>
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
        <div className="table-wrap">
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
              {passes.map((p) => {
                const isLive = p.aos <= now && now < p.los
                const good = p.max_el >= minEl && !p.blocked
                return (
                  <tr key={p.id} className={isLive ? 'sel' : ''}>
                    <td>
                      {p.name} <span className="muted">· {fmtNum(p.freq, 3)} MHz</span>
                    </td>
                    <td>{hhmm(p.aos)}</td>
                    <td>{isLive ? <b className="glow">{t('no céu')}</b> : until(p.aos, now)}</td>
                    <td>{t('{n} min', { n: Math.round((p.los - p.aos) / 60) })}</td>
                    <td className={good ? '' : 'muted'}>{fmtNum(p.max_el, 0)}°</td>
                    <td className={p.blocked ? 'muted' : ''}>
                      {mmss(p.clear_s)}
                      {p.blocked ? <span className="muted"> · {t('atrás de obstáculo')}</span> : null}
                    </td>
                    <td>
                      {dir(p.aos_az)} → {dir(p.los_az)}
                    </td>
                    <td>
                      {(isLive || p.aos - now < 120) && !running ? (
                        <button type="button" disabled={locked} onClick={() => capture(p)}>
                          <Icon name="record" /> {t('Capturar')}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                )
              })}
              {!passes.length && (
                <tr>
                  <td colSpan={8} className="muted">
                    {t('Sem passagens: não há evento confirmado agora, ou falta a localização da estação em Config.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>{t('Galeria')}</h2>
          <p>
            {t('Uma pasta por passagem, com o áudio gravado')} · <code>/data/sstv</code>
          </p>
        </div>
        {caps.map((c) => {
          const tone = c.verdict ? VERDICT_TONE[c.verdict] || 'off' : 'off'
          return (
            <div key={c.dir} className="sat-cap">
              <div className="row">
                <b>{c.sat_name || c.dir}</b>
                {c.running ? (
                  <span className="sat-verdict sat-verdict-ok">{t('gravando')}</span>
                ) : c.verdict ? (
                  <span className={`sat-verdict sat-verdict-${tone}`}>{t(VERDICT_LABEL[c.verdict] || c.verdict)}</span>
                ) : null}
                <span className="muted">
                  {c.start ? fmtDate(c.start, { dateStyle: 'short', timeStyle: 'short' }) : c.dir}
                  {c.event_title ? ` · ${c.event_title}` : ''}
                  {c.max_el != null ? ` · ${fmtNum(c.max_el, 0)}°` : ''}
                  {' · '}
                  {tn('{n} imagem', '{n} imagens', c.image_count)} · {fmtBytes(c.bytes)}
                </span>
                {c.has_audio && !c.running ? (
                  <a className="ghost" href={api.sstvFileUrl(`${c.dir}/audio.wav`)} download>
                    {t('Áudio (WAV)')}
                  </a>
                ) : null}
                {c.image_count ? (
                  <a className="ghost" href={api.sstvZipUrl(c.dir)} download>
                    {t('Baixar tudo (ZIP)')}
                  </a>
                ) : null}
                {canControl && c.has_audio && !c.running ? (
                  <button
                    type="button"
                    className="ghost"
                    disabled={reprocessing !== null}
                    title={t('Decodifica de novo o áudio gravado')}
                    onClick={() => reprocess(c.dir)}
                  >
                    {reprocessing === c.dir ? t('Reprocessando…') : t('Reprocessar')}
                  </button>
                ) : null}
                {canControl && !c.running ? (
                  <button type="button" className="ghost" onClick={() => removeCap(c.dir)}>
                    {t('Apagar')}
                  </button>
                ) : null}
              </div>
              {c.images.length ? (
                <div className="sat-grid">
                  {c.images.map((img) => (
                    <a key={img} className="sat-thumb" href={api.sstvFileUrl(img)} target="_blank" rel="noreferrer">
                      <img loading="lazy" src={api.sstvThumbUrl(img, 480)} alt={img} />
                      <span>
                        {modeName((/img-\d+-([a-z0-9]+)/.exec(img) || [])[1])}
                        {/parcial/.test(img) ? ` · ${t('incompleta')}` : ''}
                      </span>
                    </a>
                  ))}
                </div>
              ) : !c.running ? (
                <p className="hint">{t('Nenhuma imagem nesta passagem.')}</p>
              ) : null}
            </div>
          )
        })}
        {!caps.length && <p className="hint">{t('Nenhuma captura SSTV ainda.')}</p>}
      </section>
    </>
  )
}

