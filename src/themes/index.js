// UI themes: the look of the app chrome (bars, panels, menus, controls).
// The stage (the sketches themselves) is never themed.
//
// A theme is three things that stay in step:
//   1. a Vuetify theme (`vuetify`), which colours the Vuetify components;
//   2. CSS tokens (`--bw-*`, see themes.css), which colour the app's own panels;
//      every token has the Classic value as its fallback, so Classic sets none;
//   3. a `data-ui-theme` attribute on <html>, which turns on the theme's own
//      component styles in themes.css (fonts, glow, glass, scope traces).
//
// To add a theme: add an entry to UI_THEMES and to VUETIFY_THEMES, then add a
// `html[data-ui-theme="<id>"]` block of tokens and styles to themes.css.

import { ref } from 'vue'

export const DEFAULT_UI_THEME = 'classic'

// A theme shown from a `?theme=` link without saving it. Picking a theme in
// Settings clears it.
export const previewTheme = ref(null)

export const UI_THEMES = [
  {
    id: 'classic',
    label: 'Classic',
    description: 'The original Bright Waves look.',
    swatch: ['#0d1017', '#161b26', '#7c8cff', '#4dd0c4'],
    themeColor: '#0a0b0f',
  },
  {
    id: 'holo',
    label: 'Holographic',
    description: 'Terminal type and oscilloscope traces in phosphor green.',
    swatch: ['#010805', '#03110c', '#39ff8a', '#3de6ff'],
    themeColor: '#010805',
  },
  {
    id: 'glass',
    label: 'Glass',
    description: 'Frosted 3D glass panels and a modern typeface.',
    swatch: ['#0a0f1c', '#26304a', '#8ab4ff', '#6fe7d6'],
    themeColor: '#0a0f1c',
  },
]

export const UI_THEME_IDS = UI_THEMES.map((t) => t.id)

// Vuetify themes, keyed by the UI theme id. Classic keeps the original 'dark'
// palette exactly.
export const VUETIFY_THEMES = {
  classic: {
    dark: true,
    colors: {
      background: '#0d1017',
      surface: '#161b26',
      primary: '#7c8cff',
      secondary: '#4dd0c4',
    },
  },
  holo: {
    dark: true,
    colors: {
      background: '#010805',
      surface: '#03110c',
      'surface-bright': '#062a1b',
      'surface-variant': '#0b3a26',
      'on-surface-variant': '#b8ffd6',
      primary: '#39ff8a',
      'on-primary': '#001a0c',
      secondary: '#3de6ff',
      'on-secondary': '#00161a',
      error: '#ff5f6d',
      warning: '#ffb000',
      info: '#3de6ff',
      success: '#39ff8a',
      'on-background': '#b8ffd6',
      'on-surface': '#b8ffd6',
    },
    variables: {
      'border-color': '#39ff8a',
      'border-opacity': 0.28,
      'high-emphasis-opacity': 0.96,
      'medium-emphasis-opacity': 0.74,
      'disabled-opacity': 0.42,
    },
  },
  glass: {
    dark: true,
    colors: {
      background: '#0a0f1c',
      surface: '#1b2236',
      'surface-bright': '#2a3450',
      'surface-variant': '#34405e',
      'on-surface-variant': '#eef2fb',
      primary: '#8ab4ff',
      'on-primary': '#06142e',
      secondary: '#6fe7d6',
      'on-secondary': '#032621',
      error: '#ff7b8a',
      warning: '#ffc46b',
      info: '#8ab4ff',
      success: '#7ee2a8',
      'on-background': '#f2f5fb',
      'on-surface': '#f2f5fb',
    },
    variables: {
      'border-color': '#ffffff',
      'border-opacity': 0.16,
      'medium-emphasis-opacity': 0.74,
    },
  },
}

/** Return a known theme id, or the default for anything else. */
export function normalizeUiTheme(id) {
  return UI_THEME_IDS.includes(id) ? id : DEFAULT_UI_THEME
}

/**
 * Read a theme override from a URL (`?theme=holo`, also after the hash in
 * hash routing: `#/patch?theme=glass`). Returns a theme id or null.
 */
export function themeFromUrl(href) {
  try {
    const url = new URL(href)
    const hashQuery = url.hash.includes('?') ? url.hash.slice(url.hash.indexOf('?')) : ''
    const id = new URLSearchParams(url.search).get('theme') || new URLSearchParams(hashQuery).get('theme')
    return id && UI_THEME_IDS.includes(id) ? id : null
  } catch {
    return null
  }
}

/**
 * Apply a theme to the document and to Vuetify. `vuetifyTheme` is the object
 * from `useTheme()` (or `vuetify.theme`); pass null to set only the document.
 * `opts.glassBlur` (default true) turns the Glass theme's backdrop blur on/off.
 */
export function applyUiTheme(id, vuetifyTheme, opts = {}) {
  const theme = normalizeUiTheme(id)
  const root = document.documentElement
  root.dataset.uiTheme = theme
  root.dataset.glassBlur = opts.glassBlur === false ? 'off' : 'on'
  if (vuetifyTheme) {
    // `change()` is the Vuetify 3.8+ API; older versions only have the ref.
    if (typeof vuetifyTheme.change === 'function') vuetifyTheme.change(theme)
    else vuetifyTheme.global.name.value = theme
  }
  const meta = document.querySelector('meta[name="theme-color"]')
  const def = UI_THEMES.find((t) => t.id === theme)
  if (meta && def) meta.setAttribute('content', def.themeColor)
  return theme
}
