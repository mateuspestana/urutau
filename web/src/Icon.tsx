// Autor: Matheus C. Pestana
// Ícones de traço único (24×24, traço 1.75, pontas redondas) — desenho no estilo Lucide.

const PATHS = {
  expand: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  geral: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  adsb: 'M12 2q2 0 2 6l8 6v2l-8-3v5l2 2v2l-4-1-4 1v-2l2-2v-5l-8 3v-2l8-6q0-6 2-6z',
  torre: 'M7 21l5-13 5 13M9 16h6M4 3q-5 5 0 10M20 3q5 5 0 10M8 5q-3 3 0 6M16 5q3 3 0 6',
  navios: 'M5 17l-3-6 10-3 10 3-3 6M6 9V5h12v4M12 5V2M2 20q2-2 5 0t5 0 5 0 5 0',
  espectro: 'M2 12h4l3-9 5 18 3-9h5',
  decod: 'M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16',
  registro: 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h4',
  agenda: 'M3 5h18v16H3zM7 3v4M17 3v4M3 10h18M7 14h2M12 14h2M7 17h2',
  alcance: 'M12 2a10 10 0 1 0 10 10M12 7a5 5 0 1 0 5 5M12 12l8-8',
  saude: 'M9 4h6v5h5v6h-5v5H9v-5H4V9h5z',
  graficos: 'M4 3v17h17M8 16v-5M13 16V5M18 16V8',
  experimentos: 'M8 3h8M10 3v7l-7 11h18l-7-11V3M8 14h8',
  config: 'M3 7h5m4 0h9M3 17h10m4 0h4M8 5h4v4H8zM13 15h4v4h-4z',
  search: 'M10 3a7 7 0 1 0 .01 0M15 15l6 6',
  play: 'M7 4.5v15l12-7.5z',
  stop: 'M6.5 6.5h11v11h-11z',
  record: 'M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10z',
  volume: 'M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13',
  mute: 'M11 5 6 9H3v6h3l5 4zM22 9l-6 6M16 9l6 6',
  close: 'M6 6l12 12M18 6 6 18',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  alert: 'M12 3 2 20h20zM12 10v4M12 17h.01',
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  radio: 'M12 11a1 1 0 1 0 0 2a1 1 0 1 0 0-2zM8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8',
  bell: 'M6 9a6 6 0 1 1 12 0c0 3.5 1.5 5.5 2 6.5H4c.5-1 2-3 2-6.5zM10 19a2 2 0 0 0 4 0',
} as const

export type IconName = keyof typeof PATHS
const FILLED: IconName[] = ['play', 'stop', 'record']

export function Icon({ name, size = 16, label }: { name: IconName; size?: number; label?: string }) {
  const filled = FILLED.includes(name)
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={filled ? 0 : 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  )
}
