import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { onlyLookChanged, wrap } from '../sketches/_lib/sky.js'

const SKIES = ['lensed-stars', 'hyperbolic-sky', 'ruffles', 'linked-loops', 'nested-skies', 'twin-spiral']

describe('sky sketches: the Look select', () => {
  const show = { look: 'Show', zoom: 1.5, lines: 0.6 }

  it('loads its values when only the look was changed', () => {
    expect(onlyLookChanged(show, { ...show, look: 'Hyphi' })).toBe(true)
  })

  it('leaves the sliders of a scene that sets the look too', () => {
    expect(onlyLookChanged(show, { look: 'Hyphi', zoom: 2, lines: 0 })).toBe(false)
  })

  it('does nothing while a slider moves', () => {
    expect(onlyLookChanged(show, { ...show, zoom: 1 })).toBe(false)
  })

  it.each(SKIES)('%s: the Hyphi values name real params', (slug) => {
    const src = readFileSync(`sketches/${slug}/sketch.js`, 'utf8')
    const names = [...src.match(/hyphi: \{([^}]*)\}/)[1].matchAll(/(\w+):/g)].map((m) => m[1])
    expect(names.length).toBeGreaterThanOrEqual(4)
    for (const n of names) expect(src).toMatch(new RegExp(`\\n  ${n}: \\{ value:`))
  })
})

describe('sky sketches: phases wrap', () => {
  it('wrap stays in 0..period for motion both ways', () => {
    expect(wrap(7.5, 2)).toBeCloseTo(1.5)
    expect(wrap(-0.5, 2)).toBeCloseTo(1.5)
  })
})
