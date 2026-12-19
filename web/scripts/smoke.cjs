const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
;(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    headless: true,
    args: ['--disable-dev-shm-usage'],
  })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const count = {}
    const now = Date.now() / 1000
    const a = {
      now,
      messages: 1,
      aircraft: [{ hex: 'abcdef', flight: 'URT001', lat: -15.82, lon: -47.95, alt_baro: 3000, seen: 1 }],
    }
    const mocks = {
      '/auth/me': { auth_required: false },
      '/adsb/aircraft': a,
      '/status': {
        mode: 'adsb',
        params: {},
        ultrafeeder: { running: true },
        config: {
          lat: -15.78,
          lon: -47.93,
          fm_freq_mhz: 90.3,
          fm_gain: 40,
          airband_freq_mhz: 119.3,
          airband_gain: 40,
          spectrum_start_mhz: 88,
          spectrum_end_mhz: 108,
          spectrum_bin_khz: 50,
          spectrum_gain: 40,
        },
      },
      '/markers': [],
      '/telemetry': Array.from({ length: 24 }, (_, i) => ({
        hour: now - i * 3600,
        aircraft: Math.round(15 + 10 * Math.cos(i / 2)),
        km: 50,
        rssi: -25,
      })).reverse(),
      '/overview': {
        log: { sightings: 216, last24h_unique: 97 },
        recent: [],
        events: [],
        dec: {},
        dl: { last24h: 23 },
      },
      '/range/summary': { max_km: 211.24, sectors_hit: 314 },
      '/range': {
        stats: {},
        outline: [],
        raw_outline: [],
        polar_max_km: Array.from({ length: 360 }, (_, i) => 30 + 15 * Math.cos(i / 15)),
        smoothing: {},
        first_contacts: [],
        last_contacts: [],
      },
      '/alerts': { items: [], unseen: 0 },
      '/sat/passes': { passes: [] },
      '/sstv/events': { passes: [] },
      '/adsb/stats': {},
      '/maps': [],
    }
    await page.route('**/api/**', (route) => {
      const key = new URL(route.request().url()).pathname.slice(4)
      count[key] = (count[key] || 0) + 1
      if (key === '/events/stream') return route.fulfill({ status: 503 })
      return key in mocks ? route.fulfill({ json: mocks[key] }) : route.fulfill({ status: 404 })
    })
    const base = process.env.TEST_URL || 'http://127.0.0.1:47173/'
    await page.goto(base + '?demo=1')
    await page.waitForSelector('.spectrum-canvas')
    await page.click('.spectrum-canvas')
    await page.selectOption('select', 'occ')
    assert.deepEqual(count, {})
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(base)
    await page.waitForSelector('.desk.compact')
    await page.waitForSelector('.hour-bars i')
    for (const w of [1366, 1920, 768, 390, 360]) {
      await page.setViewportSize({ width: w, height: 900 })
      await page.waitForTimeout(100)
      assert.equal(w, await page.evaluate(() => document.documentElement.scrollWidth))
    }
    await page.click('.mobile-nav button:last-child')
    await page.fill('dialog input', 'ads-b')
    await page.press('dialog input', 'Enter')
    await page.waitForSelector('.leaflet-container')
    await page.click('.expand-map')
    await page.waitForSelector('.expanded')
    await page.keyboard.press('Escape')
    await page.click('.mobile-nav button:first-child')
    await page.selectOption('.lang-select', 'en')
    await page.waitForSelector('html[lang=en-US] .hour-bars')
    await page.click('.header-tools > .theme-toggle:last-child')
    for (const lang of ['fr', 'es', 'ru', 'pt']) {
      await page.selectOption('.lang-select', lang)
      await page.waitForSelector('html[lang^="' + lang + '"] .hour-bars')
    }
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.click('.tabs a[href="#alcance"]')
    await page.waitForSelector('.coverage svg')
    await page.click('.tabs a[href="#registro"]')
    await page.waitForSelector('input[type="datetime-local"]:visible')
    await page.waitForFunction(() => performance.getEntriesByType("resource").some(r=>r.name.includes("/api/log/stats")))
    assert.equal(count['/log/stats'] ?? 0, 1)
    console.log('smoke:', errors)
    assert.equal(errors.length, 0)
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
