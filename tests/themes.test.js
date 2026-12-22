import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  UI_THEMES, UI_THEME_IDS, VUETIFY_THEMES, DEFAULT_UI_THEME, normalizeUiTheme, themeFromUrl,
} from '../src/themes/index.js'

const root = resolve(__dirname, '..')
const css = readFileSync(join(root, 'src/themes/themes.css'), 'utf8')

const vueFiles = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f)
  return statSync(p).isDirectory() ? vueFiles(p) : f.endsWith('.vue') ? [p] : []
})

// WCAG 2 relative luminance and contrast ratio
const lum = (hex) => {
  const h = hex.replace('#', '')
  const c = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('UI theme registry', () => {
  it('has the default first and unique ids', () => {
    expect(UI_THEMES[0].id).toBe(DEFAULT_UI_THEME)
    expect(new Set(UI_THEME_IDS).size).toBe(UI_THEME_IDS.length)
  })
  it('every theme has a Vuetify theme', () => {
    for (const id of UI_THEME_IDS) expect(VUETIFY_THEMES[id], id).toBeTruthy()
  })
  it('every theme except Classic has its own block in themes.css', () => {
    for (const id of UI_THEME_IDS.filter((t) => t !== DEFAULT_UI_THEME)) {
      expect(css.includes(`html[data-ui-theme='${id}'] {`), id).toBe(true)
    }
  })
  it('Classic keeps the original Vuetify palette', () => {
    expect(VUETIFY_THEMES.classic.colors).toEqual({
      background: '#0d1017', surface: '#161b26', primary: '#7c8cff', secondary: '#4dd0c4',
    })
  })
})

describe('normalizeUiTheme', () => {
  it('keeps known ids and falls back to the default', () => {
    expect(normalizeUiTheme('holo')).toBe('holo')
    expect(normalizeUiTheme('nope')).toBe(DEFAULT_UI_THEME)
    expect(normalizeUiTheme(undefined)).toBe(DEFAULT_UI_THEME)
  })
})

describe('themeFromUrl', () => {
  it('reads ?theme= before or after the hash', () => {
    expect(themeFromUrl('https://x.test/?theme=glass#/')).toBe('glass')
    expect(themeFromUrl('https://x.test/#/patch?theme=holo')).toBe('holo')
  })
  it('ignores unknown or missing values', () => {
    expect(themeFromUrl('https://x.test/#/?theme=neon')).toBe(null)
    expect(themeFromUrl('https://x.test/#/')).toBe(null)
    expect(themeFromUrl('not a url')).toBe(null)
  })
})

describe('Classic look is unchanged', () => {
  it('every --bw-* token used in a component has the original value as its fallback', () => {
    const bare = []
    for (const f of vueFiles(join(root, 'src'))) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/var\(--bw-[a-z0-9-]+\s*\)/g)) bare.push(`${f}: ${m[0]}`)
    }
    expect(bare).toEqual([])
  })
})

describe('theme text contrast (WCAG AA, 4.5:1)', () => {
  // [text, panel] pairs for each theme's tokens and Vuetify colours
  const pairs = {
    holo: [
      ['#b8ffd6', '#03110c'], ['#7fd6a6', '#03110c'], ['#63b88b', '#020e09'],
      ['#001a0c', '#39ff8a'], ['#39ff8a', '#010805'],
    ],
    glass: [
      ['#eef2fb', '#1b2236'], ['#06142e', '#8ab4ff'], ['#8ab4ff', '#0a0f1c'],
      // muted text is 74 % white over the darkest panel
      ['#b6bbc7', '#181f32'],
    ],
  }
  for (const [theme, list] of Object.entries(pairs)) {
    it(theme, () => {
      for (const [fg, bg] of list) expect(contrast(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5)
    })
  }
})
