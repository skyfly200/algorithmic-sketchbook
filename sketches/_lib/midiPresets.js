/**
 * MIDI controller presets: friendly source names for a controller's CC layout,
 * so a mapping can say `midi.fader3` instead of `midi.cc2`. A preset is only an
 * alias table; `midi.ccN` keeps working next to it, and MIDI learn still reports
 * raw `midi.ccN` names.
 *
 * Pure (no DOM), shared by the sketch runtime and the app UI.
 */

const range = (n) => Array.from({ length: n }, (_, i) => i)

// Korg nanoKONTROL Studio. Assumed layout: the Korg "Kontrol Editor" default CC
// mode, 8 strips (fader, knob, S / M / R buttons) plus transport. NOT yet
// checked against hardware: if the unit sends other CC numbers, re-send the
// default scene from the Korg Kontrol Editor or edit CC below.
const KORG_STUDIO_CC = {
  fader: 0, // 0..7
  knob: 16, // 16..23
  solo: 32, // 32..39
  mute: 48, // 48..55
  rec: 64, // 64..71
}
const KORG_STUDIO_TRANSPORT = {
  play: 41,
  stop: 42,
  rewind: 43,
  forward: 44,
  record: 45,
  cycle: 46,
  trackprev: 58,
  tracknext: 59,
  markerset: 60,
  markerprev: 61,
  markernext: 62,
}

function korgStudioAliases() {
  const a = {}
  for (const [kind, base] of Object.entries(KORG_STUDIO_CC)) {
    for (const i of range(8)) a[`${kind}${i + 1}`] = base + i
  }
  Object.assign(a, KORG_STUDIO_TRANSPORT)
  return a
}

export const MIDI_PRESETS = {
  'korg-nanokontrol-studio': {
    id: 'korg-nanokontrol-studio',
    label: 'Korg nanoKONTROL Studio',
    aliases: korgStudioAliases(), // name -> CC number
  },
}

/** Items for a preset picker: [{ id, label }], "none" first. */
export function midiPresetList() {
  return [{ id: '', label: 'None (raw CC numbers)' }, ...Object.values(MIDI_PRESETS).map(({ id, label }) => ({ id, label }))]
}

/** CC number for `midi.<name>` under a preset, or undefined. */
export function midiAliasCC(presetId, source) {
  const p = MIDI_PRESETS[presetId]
  if (!p || !source.startsWith('midi.')) return undefined
  return p.aliases[source.slice(5)]
}

/** Source names a preset adds (`midi.fader1`, ...), for the mapping picker. */
export function midiPresetSources(presetId) {
  const p = MIDI_PRESETS[presetId]
  return p ? Object.keys(p.aliases).map((n) => 'midi.' + n) : []
}
