import { useEffect, useState } from 'react'
import { api, type Study } from './api'
import { t, fmtNum, fmtDate } from './i18n'

export function Experiments({ canControl, flash }: { canControl: boolean; flash: (s: string) => void }) {
  const [rows, setRows] = useState<Study[]>([])
  const [selected, select] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api
      .studies()
      .then(setRows)
      .catch(() => flash(t('sem conexão com a estação')))
  }, [flash])
  const shown = selected.length > 0 ? rows.filter((r) => selected.includes(r.id)) : rows
  function download() {
    const link = document.createElement('a')
    const csv = [Object.keys(shown[0]), ...shown.map((s) => Object.values(s))]
      .map((row) =>
        row
          .map((v) => {
            const safe = String(v ?? '').replace(/"/g, '""')
            return '"' + (typeof v === 'string' && /^\s*[=+@-]/.test(safe) ? "'" : '') + safe + '"'
          })
          .join(','),
      )
      .join('\n')
    link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    link.download = 'urutau.csv'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  const num = (v: number | null) => (v == null ? '—' : fmtNum(v, 1))
  return (
    <section className="panel study">
      <h2>{t('Experimentos')}</h2>
      {canControl && (
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault()
            const form = e.currentTarget
            const data = new FormData(form)
            setBusy(true)
            try {
              const item = await api.newStudy({
                title: String(data.get('title')),
                antenna: String(data.get('antenna')),
                notes: String(data.get('notes')),
                hours: Number(data.get('hours')),
              })
              setRows((prev) => [item, ...prev])
              select([])
              form.reset()
            } catch (e) {
              flash(String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          <label>
            {t('Título')}
            <input required maxLength={100} name="title" />
          </label>
          <label>
            {t('Antena')}
            <input required maxLength={120} name="antenna" />
          </label>
          <label>
            {t('Notas')}
            <input maxLength={2000} name="notes" />
          </label>
          <label>
            ← h<input name="hours" min="1" max="168" type="number" defaultValue={24} required />
          </label>
          <button disabled={busy}>{t('Salvar estudo')}</button>
        </form>
      )}
      <div className="row">
        {rows.map((r) => (
          <label key={r.id}>
            <input
              type="checkbox"
              checked={selected.includes(r.id)}
              onChange={(e) => select(e.target.checked ? [...selected, r.id] : selected.filter((i) => i !== r.id))}
            />
            {r.title}
          </label>
        ))}
        <button onClick={download} disabled={!shown.length}>
          CSV
        </button>
        <button onClick={() => window.print()}>{t('Imprimir')}</button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {[
                t('Título'),
                t('Antena'),
                t('Quando'),
                'h',
                t('Posições'),
                'km',
                'RSSI · dBFS',
                'USB',
                t('Imagens') + ' / Meteor',
                t('Ruído') + ' · dB',
                t('Notas'),
              ].map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td>{r.title}</td>
                <td>{r.antenna}</td>
                <td>{fmtDate(r.end, { dateStyle: 'short', timeStyle: 'short' })}</td>
                <td>{r.hours}</td>
                <td>{r.positions}</td>
                <td>{num(r.max_km)}</td>
                <td>{num(r.rssi)}</td>
                <td>{r.usb}</td>
                <td>
                  {r.images}/{r.captures}
                </td>
                <td>{num(r.noise)}</td>
                <td>{r.notes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
