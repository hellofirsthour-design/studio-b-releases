/* ============ Native tracks (beta): Synth tracks that run inside the native engine ============
   The track's instrument runs in C++ (native/src/nativetrack.cpp) on the engine's worker threads, one core per busy
   track, through the same slot pipe as VST3 plug-ins: notes go in with their exact sample position, audio comes back
   a few blocks later. The track's devices, fader and sends stay here for now. */

// Parameter table: the order must match SynthParam in native/src/nativetrack.cpp.
const NT_SYNTH = ['wave1', 'wave2', 'oct2', 'detune', 'mix2', 'sub', 'noise', 'ftype', 'cutoff', 'res', 'fenv', 'fA', 'fD', 'A', 'D', 'Sus', 'R', 'glide', 'mono', 'lfoRate', 'lfoAmt', 'gain'];
const NT_WAVE = { sine: 0, sawtooth: 1, square: 2, triangle: 3 }, NT_FTYPE = { lowpass: 0, highpass: 1, bandpass: 2 };
const ntValue = (k, v) => (k === 'wave1' || k === 'wave2' ? NT_WAVE[v] ?? 1 : k === 'ftype' ? NT_FTYPE[v] ?? 0 : k === 'mono' ? (v ? 1 : 0) : +v || 0);

// Native tracks need the setting, a running native engine whose addon knows the track type, and the worklets.
const ntAvailable = () => !!(NE.on && NE.L && NE.L.nativeTracks && PITCH_OK);
const ntWanted = t => GP.nativeTracks === true && t.inst && t.inst.type === 'synth' && ntAvailable();
const ntId = t => 'nt:' + t.id;

class NativeSynth {
  constructor(t) {
    this.t = t; this.sr = ctx.sampleRate; this.out = ctx.createGain(); this.slot = null; this.held = new Map(); this._last = {};
    const id = ntId(t), s = neSlotOf(id) || neLoad(id, { format: 'native', uid: 'synth', name: 'Synth' }, null, () => { this._last = {}; this.update(); });
    if (!s) return; this.slot = s.slot;
    this.node = new AudioWorkletNode(ctx, 'gw-plug', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { ...NE.L, sab: NE.sab, slotBase: neSlotBase(s.slot), lag: NE.lag, offline: isOffline() } });
    // the C++ synth is mono and writes both channels; one channel keeps the strip's mono pan law, as with the Web Audio Synth
    this.mono = ctx.createGain(); this.mono.channelCount = 1; this.mono.channelCountMode = 'explicit'; this.mono.channelInterpretation = 'discrete';
    this.node.connect(this.mono); this.mono.connect(this.out);
    this.rate(); this.update();
  }
  rate() { if (this.slot != null) NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: 1000, value: this.sr }); NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: 1001, value: NE.lag * 128 }); }
  get native() { return true; }
  // The pipe hands audio back exactly lag blocks late (live and in exports), so scheduled notes go in that much early
  // and line up with every other track without delaying them. Notes played live can't go early: they sound lag blocks late.
  fr(time) { return Math.max(Math.round(time * ctx.sampleRate) - NE.lag * 128, Math.round(ctx.currentTime * ctx.sampleRate)); }
  update() {   // settings go over in raw units, only the ones that changed
    if (this.slot == null) return; const p = this.t.inst;
    NT_SYNTH.forEach((k, i) => { const v = ntValue(k, p[k] ?? SYNTH_DEFAULT[k]); if (this._last[k] !== v) { this._last[k] = v; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); } });
  }
  noteOn(note, time, vel, dur, rv) {
    if (this.slot == null) return null; const f = this.fr(time);
    neEvent(this.slot, f, 0x90, note, clamp(Math.round(vel * 127), 1, 127));
    if (dur != null) neEvent(this.slot, f + Math.max(1, Math.round(dur * ctx.sampleRate)), 0x80, note, rv == null ? 64 : clamp(Math.round(rv * 127), 0, 127));
    else this.held.set(note, (this.held.get(note) || 0) + 1);
    if (!isOffline()) flashPadAt(this.t.id, -1, time);
    return { note };
  }
  noteOff(v, time, rv) { if (this.slot == null || !v) return; neEvent(this.slot, this.fr(time), 0x80, v.note, rv == null ? 64 : clamp(Math.round(rv * 127), 0, 127)); const n = (this.held.get(v.note) || 1) - 1; if (n > 0) this.held.set(v.note, n); else this.held.delete(v.note); }
  modulate(k, val) { if (k === 'cutoff' && this.slot != null) { this._last.cutoff = undefined; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: NT_SYNTH.indexOf('cutoff'), value: +val || 0 }); } }
  allOff(time) { if (this.slot == null) return; const f = this.fr(time); this.held.clear(); neEvent(this.slot, f, 0xb0, 123, 0); }
  dispose() { if (this.node) { this.node.port.postMessage('stop'); try { this.node.disconnect(); } catch (e) { } } }
}

// Slots of tracks that were deleted, or no longer run natively, are given back.
function ntSyncSlots() {
  if (!NE.on) return; const keep = new Set(S.tracks.filter(ntWanted).map(ntId));
  [...NE.slots.keys()].forEach(id => { if (id.startsWith('nt:') && !keep.has(id)) neFree(id); });
}
