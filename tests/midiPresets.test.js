import { describe, it, expect } from 'vitest'
import { MIDI_PRESETS, midiAliasCC, midiPresetSources, midiPresetList } from '../sketches/_lib/midiPresets.js'
import { inputParams, groupInputSources } from '../src/lib/inputParams.js'

const ID = 'korg-nanokontrol-studio'

describe('midi presets', () => {
  it('maps the nanoKONTROL Studio strips', () => {
    expect(midiAliasCC(ID, 'midi.fader1')).toBe(0)
    expect(midiAliasCC(ID, 'midi.fader8')).toBe(7)
    expect(midiAliasCC(ID, 'midi.knob1')).toBe(16)
    expect(midiAliasCC(ID, 'midi.solo8')).toBe(39)
    expect(midiAliasCC(ID, 'midi.mute1')).toBe(48)
    expect(midiAliasCC(ID, 'midi.rec8')).toBe(71)
    expect(midiAliasCC(ID, 'midi.play')).toBe(41)
  })
  it('has no clashing CC numbers', () => {
    const ccs = Object.values(MIDI_PRESETS[ID].aliases)
    expect(new Set(ccs).size).toBe(ccs.length)
    expect(ccs.every((n) => n >= 0 && n <= 127)).toBe(true)
  })
  it('ignores unknown presets, names and non-midi sources', () => {
    expect(midiAliasCC('', 'midi.fader1')).toBeUndefined()
    expect(midiAliasCC(ID, 'midi.fader9')).toBeUndefined()
    expect(midiAliasCC(ID, 'audio.fader1')).toBeUndefined()
    expect(midiPresetSources('')).toEqual([])
  })
  it('lists sources and picker items', () => {
    expect(midiPresetSources(ID)).toContain('midi.knob5')
    expect(midiPresetList()[0].id).toBe('')
  })
  it('threads into the sketch URL and the input picker', () => {
    expect(inputParams({ midiEnabled: true, midiPreset: ID })).toBe('&midipreset=' + ID)
    expect(inputParams({ midiEnabled: false, midiPreset: ID })).toBe('')
    const g = Object.fromEntries(groupInputSources(['midi.cc1'], { midiEnabled: true, midiPreset: ID }))
    expect(g.midi).toContain('midi.fader1')
  })
})
