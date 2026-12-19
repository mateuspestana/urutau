import { useState } from 'react'
import { t } from './i18n'
import { SpectrumChart } from './SpectrumChart'
import { SkyPlot } from './SkyPlot'
import { findPeaks } from './dsp'

const sweeps = Array.from({ length: 20 }, (_, k) => ({
  ts: k,
  points: Array.from({ length: 801 }, (_, i) => {
    const mhz = 88 + i / 40
    const db =
      -44 +
      Math.sin(i * 7 + k) * 2 +
      Math.cos(i * 1.8) +
      [90.3, 94.1, 98.1, 99.3, 101.3, 103.3, 105.1].reduce(
        (sum, f, j) => sum + (18 + 9 * Math.sin(j + k / 7)) * Math.exp(-1 * ((mhz - f) / 0.1) ** 2),
        0,
      )
    return { hz: Math.round(mhz * 1e6), mhz, db }
  }),
}))
const points = Array.from({ length: 101 }, (_, i) => ({
  t: i,
  az: 40 + i * 1.8,
  el: 72 * Math.sin((i * Math.PI) / 100),
}))

/** Apenas componentes de leitura, sem autenticação, API, mapas ou acesso ao hardware. */
export default function Demo() {
  const [step, setStep] = useState(40)
  const rows = sweeps.slice(Math.floor(step / 6))
  return (
    <main className="desk" style={{ padding: '4vw' }}>
      <header className="panel-head">
        <h1>Urutau · {t('Estação virtual')}</h1>
        <a href="/">{t('Sair')}</a>
      </header>
      <p>{t('Dados simulados. O receptor real permanece livre.')}</p>
      <input
        style={{ width: '100%' }}
        type="range"
        min={0}
        max={100}
        value={step}
        onChange={(e) => setStep(+e.target.value)}
        aria-label={t('Reprodução histórica')}
      />
      <section className="panel">
        <h2>{t('Espectro')} · FM</h2>
        <SpectrumChart points={rows[0].points} peaks={findPeaks(rows[0].points)} rows={rows} />
      </section>
      <section className="panel">
        <h2>Meteor · {t('Céu da passagem')}</h2>
        <div style={{ maxWidth: 320, margin: 'auto' }}>
          <SkyPlot points={points} live={points[step]} label="Meteor" maxEl={72} />
        </div>
      </section>
    </main>
  )
}
