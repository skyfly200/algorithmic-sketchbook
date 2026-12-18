import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { createVuetify } from 'vuetify'
import 'vuetify/styles'
import { h } from 'vue'
import { VSvgIcon } from 'vuetify/components/VIcon'
import mdiPaths from './lib/mdiIcons.js'

import './themes/themes.css'
import { VUETIFY_THEMES, applyUiTheme, normalizeUiTheme, themeFromUrl } from './themes/index.js'
import App from './App.vue'
import router from './router'
import { hydrateMediaLibrary } from './stores/media.js'

// Icons: only the SVG paths in lib/mdiIcons.js ship (regenerate with `npm run icons`),
// not the whole Material Design Icons webfont. Names stay the familiar "mdi-foo".
const mdiSet = { component: (props) => h(VSvgIcon, { ...props, icon: mdiPaths[props.icon] ?? '' }) }

// UI themes (src/themes): one Vuetify theme per UI theme, switched at runtime.
// The first paint uses the saved theme, or a `?theme=` preview from the URL,
// so there is no flash of the wrong theme.
const savedSettings = (() => { try { return JSON.parse(localStorage.getItem('sketchbook-settings')) || {} } catch { return {} } })()
const initialTheme = normalizeUiTheme(themeFromUrl(window.location.href) || savedSettings.uiTheme)
applyUiTheme(initialTheme, null, { glassBlur: savedSettings.glassBlur ?? true })

const vuetify = createVuetify({
  icons: { defaultSet: 'mdi', sets: { mdi: mdiSet } },
  theme: { defaultTheme: initialTheme, themes: VUETIFY_THEMES },
})

createApp(App).use(createPinia()).use(router).use(vuetify).mount('#app')

// Restore any media the user imported in a previous session (blobs live in
// IndexedDB; this mints fresh object URLs for them). Deferred to idle so the
// IndexedDB read never delays first paint — nothing on the gallery needs it.
const hydrate = () => hydrateMediaLibrary()
if ('requestIdleCallback' in window) requestIdleCallback(hydrate, { timeout: 2000 })
else setTimeout(hydrate, 200)

// Register the offline service worker (built only in production). Scope is the
// deployment root so it covers the gallery, viewer and every iframed sketch.
// updateViaCache:'none' forces the browser to revalidate sw.js from the network
// on every check, so a fixed worker is never held back by an HTTP-cached script.
// When a new worker installs it skipWaiting()s and claims clients; we reload once
// on that handover so a returning visitor immediately runs the current build (and
// a clean cache) instead of a stale shell — the self-heal for a bad cached state.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    const base = import.meta.env.BASE_URL || './'
    // Only reload for an *update* (there was already a controller), never for the
    // first install — and only once, so we can't loop.
    const hadController = !!navigator.serviceWorker.controller
    let reloading = false
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading || !hadController) return
      reloading = true
      window.location.reload()
    })
    try {
      const reg = await navigator.serviceWorker.register(base + 'sw.js', { scope: base, updateViaCache: 'none' })
      reg.update().catch(() => {}) // check for a newer worker right away
    } catch { /* SW unsupported or blocked — the app still runs online */ }
  })
}
