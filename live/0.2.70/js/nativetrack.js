/* ============ Native tracks (beta): Synth tracks that run inside the native engine ============
   The track's instrument runs in C++ (native/src/nativetrack.cpp) on the engine's worker threads, one core per busy
   track, through the same slot pipe as VST3 plug-ins: notes go in with their exact sample position, audio comes back
   a few blocks later. The unbroken run of Prism EQ, Glue Comp and Scorch right after the Synth runs there too; the
   browser copies of those devices stay in the project and forward their settings. The rest of the chain, the fader and
   the sends stay here. */

// Parameter table: the order must match SynthParam in native/src/nativetrack.cpp.
const NT_SYNTH = ['wave1', 'wave2', 'oct2', 'detune', 'mix2', 'sub', 'noise', 'ftype', 'cutoff', 'res', 'fenv', 'fA', 'fD', 'A', 'D', 'Sus', 'R', 'glide', 'mono', 'lfoRate', 'lfoAmt', 'gain'];
const NT_WAVE = { sine: 0, sawtooth: 1, square: 2, triangle: 3 }, NT_FTYPE = { lowpass: 0, highpass: 1, bandpass: 2 };
const ntValue = (k, v) => (k === 'wave1' || k === 'wave2' ? NT_WAVE[v] ?? 1 : k === 'ftype' ? NT_FTYPE[v] ?? 0 : k === 'mono' ? (v ? 1 : 0) : +v || 0);

// Devices the native track can run, and their parameter blocks (device k at 2000 + k*100; see nativetrack.cpp).
const NT_MAX_DEV = 8, NT_DEV = { eq: 1, comp: 2, sat: 3 };
const NT_EQ_TYPES = ['bell', 'low shelf', 'high shelf', 'low cut', 'high cut', 'notch', 'band pass'], NT_SAT_STYLES = ['Tube', 'Tape', 'Transistor', 'Fold', 'Crush'];
// Engines from before effects ran natively (layout nativeTracks 1) keep every device in the browser.
// Linear-phase EQ and a sidechained comp need the browser (a long FIR, another track's signal), so they end the run.
function ntDevOk(d) {
  if (d.type === 'eq') return !d.p.linear && d.p.bands.length <= 8 && d.p.bands.every(b => NT_EQ_TYPES.includes(b.type));
  if (d.type === 'comp') return !d.p.sc;
  if (d.type === 'sat') return NT_SAT_STYLES.includes(d.p.style);
  return false;
}
function ntDevParams(d) {   // [offset, value] pairs inside the device's block
  const p = d.p, out = [[0, NT_DEV[d.type]]];
  if (d.type === 'eq') { out.push([1, p.bands.length], [2, +p.out || 0]); p.bands.forEach((b, i) => { const o = 10 + i * 6; out.push([o, b.on ? 1 : 0], [o + 1, NT_EQ_TYPES.indexOf(b.type)], [o + 2, +b.f], [o + 3, +b.g || 0], [o + 4, +b.q || 1], [o + 5, +b.slope || 12]); }); }
  else if (d.type === 'comp') ['thresh', 'ratio', 'attack', 'release', 'knee', 'makeup', 'mix'].forEach((k, i) => out.push([10 + i, +p[k]]));
  else if (d.type === 'sat') [NT_SAT_STYLES.indexOf(p.style), +p.drive, +p.tone, +p.lowcut, p.punish ? 1 : 0, +p.mix, +p.out].forEach((v, i) => out.push([10 + i, v]));
  return out;
}
// The devices a native track takes over: every switched-on device up to the first one it can't run (switched-off ones
// are out of the signal path anyway).
function ntAbsorbable(devices) {
  const run = []; if (!(NE.L && NE.L.nativeTracks >= 2)) return run;
  for (const d of devices) { if (!d.on) continue; if (!ntDevOk(d) || run.length >= NT_MAX_DEV) break; run.push(d); }
  return run;
}

// Native tracks need the setting, a running native engine whose addon knows the track type, and the worklets.
const ntAvailable = () => !!(NE.on && NE.L && NE.L.nativeTracks && PITCH_OK);
// Only the project's own tracks (not the sound browser's preview), and only while a slot is free: a track that can't
// get one plays in the browser instead of going silent.
const ntWanted = t => GP.nativeTracks === true && t.inst && t.inst.type === 'synth' && ntAvailable() && S.tracks.includes(t) && !!(neSlotOf(ntId(t)) || NE.free.length);
const ntId = t => 'nt:' + t.id;

class NativeSynth {
  constructor(t) {
    this.t = t; this.sr = ctx.sampleRate; this.out = ctx.createGain(); this.slot = null; this.held = new Map(); this._last = {};
    this.devs = []; this._dl = {}; this.ans = []; this.stereo = false;
    // once the slot is up, the track's current instrument sends everything (the track may have been rebuilt meanwhile)
    const ready = () => { const cur = (RT.get(t.id) || {}).inst, o = cur instanceof NativeSynth && cur.t === t && !cur.dead ? cur : this; if (o.dead) return; o._last = {}; o._dl = {}; o._dk = []; o.rate(); o.update(); o.sendDevs(); };
    const id = ntId(t), s = neSlotOf(id) || neLoad(id, { format: 'native', uid: 'synth', name: 'Synth' }, null, ready);
    if (!s) return; this.slot = s.slot;
    this.node = new AudioWorkletNode(ctx, 'gw-plug', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { ...NE.L, sab: NE.sab, slotBase: neSlotBase(s.slot), lag: NE.lag, offline: isOffline() } });
    // the C++ synth is mono and writes both channels; one channel keeps the strip's mono pan law, as with the Web Audio Synth
    this.mono = ctx.createGain(); this.mono.channelCount = 1; this.mono.channelCountMode = 'explicit'; this.mono.channelInterpretation = 'discrete';
    this.mono.connect(this.out); this.wireOut();
    this.rate(); this.update();
  }
  // A Glue Comp always gives two channels in the browser, which changes the strip's pan law; the native output follows.
  wireOut() { if (!this.node) return; try { this.node.disconnect(); } catch (e) { } this.node.connect(this.stereo ? this.out : this.mono); }
  // Called by chain() each time the track is wired: takes over the leading devices it can run, and returns them so the
  // browser chain skips them.
  absorb(devices) {
    if (this.slot == null || this.dead) return new Set();
    const run = ntAbsorbable(devices), ids = new Set(run.map(d => d.id));
    this.devs.forEach(d => { const r = DEV_RT.get(d.id); if (r && r._ntOwner === this && !ids.has(d.id)) r._ntOwner = null; });
    this.devs = run; this.sig = this.sigOf();
    run.forEach(d => {
      const r = devRT(d); r._ntOwner = this;
      if (!r._ntWrapped) {
        const set = r.set; r._ntWrapped = true; r.set = function (...a) { const res = set.apply(this, a); if (this._ntOwner) this._ntOwner.devChanged(); return res; };
        // a Glue Comp's meter reads the gain reduction the native track reports for it
        const gr = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(r), 'reductionDb');
        if (gr && gr.get) Object.defineProperty(r, 'reductionDb', { configurable: true, get() { const o = this._ntOwner; return o ? o.gr(this.d) : gr.get.call(this); } });
      }
    });
    const stereo = run.some(d => d.type === 'comp'); if (stereo !== this.stereo) { this.stereo = stereo; this.wireOut(); }
    // a Prism EQ's spectrum display listens to the track's native output instead of its own (now silent) nodes
    this.ans.forEach(a => { try { this.out.disconnect(a); } catch (e) { } }); this.ans = run.filter(d => d.type === 'eq').map(d => devRT(d).an).filter(Boolean); this.ans.forEach(a => this.out.connect(a));
    this.sendDevs(); return ids;
  }
  gr(d) {   // gain reduction in dB from the slot's meter words (float bits, one per device, the first six devices)
    const k = this.devs.indexOf(d); if (k < 0 || k > 5 || this.slot == null || !NE.sab) return 0;
    return NE.F[neSlotBase(this.slot) + 10 + k] || 0;
  }
  sigOf() { return this.devs.map(d => d.id + d.type).join('|'); }
  // A device's settings changed: send what changed, or re-wire the track when the device can no longer run here
  // (linear phase switched on, a sidechain picked).
  devChanged() {
    const run = this.dead ? [] : ntAbsorbable(this.t.devices);
    if (run.map(d => d.id + d.type).join('|') !== this.sig) { if (!isOffline()) rewire(this.t); return; }
    this.sendDevs();
  }
  sendDevs() {
    if (this.slot == null || this.dead) return; const send = (i, v) => { if (this._dl[i] !== v) { this._dl[i] = v; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); } };
    // a device that moved into another position sends all of its settings (the native side keeps each position's own)
    this._dk = this._dk || []; this.devs.forEach((d, k) => { if (this._dk[k] !== d.id) { this._dk[k] = d.id; for (let i = 2000 + k * 100; i < 2100 + k * 100; i++) delete this._dl[i]; } });
    this.devs.forEach((d, k) => ntDevParams(d).forEach(([o, v]) => send(2000 + k * 100 + o, v)));
    if (this.devs.length < NT_MAX_DEV) send(2000 + this.devs.length * 100, 0);
  }
  rate() { if (this.slot == null) return; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: 1000, value: this.sr }); NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: 1001, value: NE.lag * 128 }); }
  get native() { return true; }
  // The pipe hands audio back exactly lag blocks late (live and in exports), so scheduled notes go in that much early
  // and line up with every other track without delaying them. Notes played live can't go early: they sound lag blocks late.
  fr(time) { return Math.max(Math.round(time * ctx.sampleRate) - NE.lag * 128, Math.round(ctx.currentTime * ctx.sampleRate)); }
  update() {   // settings go over in raw units, only the ones that changed
    if (this.slot == null || this.dead) return; const p = this.t.inst;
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
  dispose() {
    this.dead = true; this.devs.forEach(d => { const r = DEV_RT.get(d.id); if (r && r._ntOwner === this) r._ntOwner = null; }); this.devs = [];
    if (this.node) { this.node.port.postMessage('stop'); try { this.node.disconnect(); } catch (e) { } }
  }
}

// Slots of tracks that were deleted, or no longer run natively, are given back.
function ntSyncSlots() {
  if (!NE.on) return; const keep = new Set(S.tracks.filter(ntWanted).map(ntId));
  [...NE.slots.keys()].forEach(id => { if (id.startsWith('nt:') && !keep.has(id)) neFree(id); });
}

// Health: a "gap" is a block the pipe had to play as silence because a native track wasn't ready in time (each slot
// counts its own). While playing, gaps that keep coming get one clear message with the fix, instead of quiet crackle.
const NT_HEALTH = { gaps: 0, seen: new Map(), bad: 0, told: false };
function ntHealth() {
  let tracks = 0, gaps = 0;
  if (NE.on && NE.I) NE.slots.forEach((s, id) => {
    if (!id.startsWith('nt:')) return; tracks++;
    const v = Atomics.load(NE.I, neSlotBase(s.slot) + 7) >>> 0, was = NT_HEALTH.seen.get(id); NT_HEALTH.seen.set(id, v);
    if (was != null && v >= was && !T.busy) gaps += v - was;   // an export resets and refills the pipes: not a dropout
  });
  NT_HEALTH.gaps += gaps; return { tracks, gaps, total: NT_HEALTH.gaps };
}
const ntStatusText = () => { if (GP.nativeTracks !== true || !NE.on) return ''; const n = [...NE.slots.keys()].filter(id => id.startsWith('nt:')).length; return ` · native tracks ${n} · gaps ${NT_HEALTH.gaps}`; };
setInterval(() => {
  if (!NE.on || GP.nativeTracks !== true) return; const h = ntHealth();
  if (!T.playing || isOffline()) { NT_HEALTH.bad = 0; return; }
  // more than 1 block in 200 per track, two windows in a row: sustained, not a hiccup (each window is ~750 blocks a track)
  NT_HEALTH.bad = h.tracks && h.gaps > h.tracks * 750 * 0.005 ? NT_HEALTH.bad + 1 : 0;
  if (NT_HEALTH.bad >= 2 && !NT_HEALTH.told) {
    NT_HEALTH.told = true; const lag = GP.plugLag || 3;
    toast(lag < 4 ? `Native tracks are falling behind (${h.gaps} gaps in 2 s). Set Settings → Audio → Plug-in buffer to ${lag + 1} blocks.` : `Native tracks are falling behind (${h.gaps} gaps in 2 s) at the safest buffer. Freeze a few tracks, or turn off Native tracks (beta) for this session.`, 9000);
  }
}, 2000);
