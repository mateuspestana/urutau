// Autor: Matheus C. Pestana
// Rótulos compartilhados entre Sats.tsx e SatData.tsx.
import { markApi, t } from './i18n'

export const VERDICT_LABEL: Record<string, string> = {
  ok: markApi('imagem ok'),
  weak: markApi('sinal fraco'),
  no_signal: markApi('sem sinal'),
  interrupted: markApi('interrompida'),
  locked_no_image: markApi('travou sem imagem'),
}

export const VERDICT_TONE: Record<string, string> = {
  ok: 'ok',
  weak: 'warn',
  no_signal: 'off',
  interrupted: 'off',
  locked_no_image: 'warn',
}

const COMPASS = [markApi('N'), markApi('NE'), markApi('L'), markApi('SE'), markApi('S'), markApi('SO'), markApi('O'), markApi('NO')]
export const compass = (az: number) => t(COMPASS[Math.round((((az % 360) + 360) % 360) / 45) % 8])
