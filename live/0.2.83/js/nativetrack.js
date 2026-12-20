/* ============ Native tracks (beta): Synth tracks that run inside the native engine ============
   The track's instrument runs in C++ (native/src/nativetrack.cpp) on the engine's worker threads, one core per busy
   track, through the same slot pipe as VST3 plug-ins: notes go in with their exact sample position, audio comes back
   a few blocks later. The unbroken run of devices right after the Synth that the native engine has (Prism EQ, Glue Comp,
   Scorch, and from layout 4 Ensemble, Echo Pair, Driftline, Sweep, Phase Flange and Auto Pan) runs there too; the
   browser copies of those devices stay in the project and forward their settings. The rest of the chain, the fader and
   the sends stay here. */

// Parameter table: the order must match SynthParam in native/src/nativetrack.cpp.
const NT_SYNTH = ['wave1', 'wave2', 'oct2', 'detune', 'mix2', 'sub', 'noise', 'ftype', 'cutoff', 'res', 'fenv', 'fA', 'fD', 'A', 'D', 'Sus', 'R', 'glide', 'mono', 'lfoRate', 'lfoAmt', 'gain'];
const NT_WAVE = { sine: 0, sawtooth: 1, square: 2, triangle: 3 }, NT_FTYPE = { lowpass: 0, highpass: 1, bandpass: 2 };
// The other built-in instruments (layout 6): their settings in nativetrack.cpp / poly.h order at 4000 + i; menus as indexes.
const NT_POLY_CODE = { fm: 2, wave: 3, epiano: 4, pluck: 5, organ: 6, analog: 7, vast: 8 };
const NT_POLY = {
  fm: ['ratio', 'index', 'modDecay', 'modSustain', 'ratio2', 'index2', 'fine', 'A', 'D', 'S', 'R', 'cutoff', 'gain'],
  wave: ['table', 'pos', 'posEnv', 'posDecay', 'voices', 'spread', 'cutoff', 'res', 'A', 'D', 'S', 'R', 'gain'],
  epiano: ['tone', 'tine', 'decay', 'release', 'trem', 'tremRate', 'drive', 'gain'],
  pluck: ['decay', 'bright', 'damp', 'body', 'pick', 'gain'],
  organ: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'perc', 'percDecay', 'percLevel', 'click', 'drive', 'rotary', 'rotaryDepth', 'tone', 'gain'],
  analog: ['wave1', 'pw1', 'wave2', 'pw2', 'semis2', 'detune2', 'level2', 'sub', 'noise', 'unison', 'spread', 'polymod', 'cutoff', 'res', 'keytrack', 'fenv', 'fA', 'fD', 'fS', 'A', 'D', 'S', 'R', 'lfoRate', 'lfoAmt', 'lfoDest', 'glide', 'drive', 'gain'],
  vast: ['table1', 'pos1', 'env1', 'lfo1', 'semis1', 'level1', 'table2', 'pos2', 'env2', 'lfo2', 'semis2', 'fine2', 'level2', 'unison', 'spread', 'ftype', 'cutoff', 'res', 'drive', 'envCut', 'lfoCut', 'mA', 'mD', 'mS', 'lfoRate', 'A', 'D', 'S', 'R', 'gain'],
};
const NT_MENUS = { table: ['basic', 'vocal', 'digital'], perc: ['off', '2nd', '3rd'], rotary: ['off', 'slow', 'fast'], wave1: ['saw', 'pulse', 'tri'], wave2: ['saw', 'pulse', 'tri'], lfoDest: ['pitch', 'cutoff', 'amp'], ftype: ['lowpass', 'bandpass', 'highpass'],
  table1: ['basic', 'vocal', 'digital', 'harmonic', 'pwm', 'growl', 'metal', 'glass', 'formant'], table2: ['basic', 'vocal', 'digital', 'harmonic', 'pwm', 'growl', 'metal', 'glass', 'formant'] };
const ntPolyValue = (type, k, v) => { const m = NT_MENUS[k]; return m && typeof v === 'string' ? Math.max(0, m.indexOf(v)) : +v || 0; };
const ntValue = (k, v) => (k === 'wave1' || k === 'wave2' ? NT_WAVE[v] ?? 1 : k === 'ftype' ? NT_FTYPE[v] ?? 0 : k === 'mono' ? (v ? 1 : 0) : +v || 0);

// Devices the native track can run, and their parameter blocks (device k at 2000 + k*100; see nativetrack.cpp).
const NT_MAX_DEV = 8, NT_DEV = { eq: 1, comp: 2, sat: 3, chorus: 4, delay: 5, tape: 6, filter: 7, phaser: 8, autopan: 9 };
const NT_EQ_TYPES = ['bell', 'low shelf', 'high shelf', 'low cut', 'high cut', 'notch', 'band pass'], NT_SAT_STYLES = ['Tube', 'Tape', 'Transistor', 'Fold', 'Crush'];
const NT_SHAPES = ['sine', 'triangle', 'square', 'sawtooth'], NT_FILTERS = ['lowpass', 'highpass', 'bandpass', 'notch'];
// Devices whose browser version always gives two channels: after one of them the track is stereo (its pan law changes).
const NT_WIDE = new Set(['comp', 'chorus', 'delay', 'tape', 'autopan']);
// Engines from before effects ran natively (layout nativeTracks 1) keep every device in the browser; the time-based
// devices need layout 4. Linear-phase EQ and a sidechained comp need the browser (a long FIR, another track's signal),
// so they end the run.
function ntDevOk(d) {
  const p = d.p, v = (NE.L && NE.L.nativeTracks) || 0;
  if (d.type === 'eq') return !p.linear && p.bands.length <= 8 && p.bands.every(b => NT_EQ_TYPES.includes(b.type));
  if (d.type === 'comp') return !p.sc;
  if (d.type === 'sat') return NT_SAT_STYLES.includes(p.style);
  if (v < 4) return false;
  if (d.type === 'chorus' || d.type === 'delay' || d.type === 'tape') return true;
  if (d.type === 'filter') return NT_FILTERS.includes(p.type) && NT_SHAPES.includes(p.shape);
  if (d.type === 'phaser') return p.mode === 'phaser' || p.mode === 'flanger';
  if (d.type === 'autopan') return (p.mode === 'pan' || p.mode === 'tremolo') && NT_SHAPES.includes(p.shape);
  return false;
}
// [offset, value] pairs inside the device's block. Tempo-synced times and rates go over already worked out (the device
// sends them again when the tempo changes), with the same clamps the browser version applies.
function ntDevParams(d) {
  const p = d.p, out = [[0, NT_DEV[d.type]]], put = a => a.forEach((v, i) => out.push([10 + i, +v || 0]));
  if (d.type === 'eq') { out.push([1, p.bands.length], [2, +p.out || 0]); p.bands.forEach((b, i) => { const o = 10 + i * 6; out.push([o, b.on ? 1 : 0], [o + 1, NT_EQ_TYPES.indexOf(b.type)], [o + 2, +b.f], [o + 3, +b.g || 0], [o + 4, +b.q || 1], [o + 5, +b.slope || 12]); }); }
  else if (d.type === 'comp') ['thresh', 'ratio', 'attack', 'release', 'knee', 'makeup', 'mix'].forEach((k, i) => out.push([10 + i, +p[k]]));
  else if (d.type === 'sat') put([NT_SAT_STYLES.indexOf(p.style), p.drive, p.tone, p.lowcut, p.punish ? 1 : 0, p.mix, p.out]);
  else if (d.type === 'chorus') put([p.rate, p.depth, p.delay, p.fb, p.width, p.mix]);
  else if (d.type === 'delay') put([p.sync ? divSec(p.divL) : p.msL / 1000, p.sync ? divSec(p.divR) : p.msR / 1000, p.ping ? 1 : 0, p.fb, p.freq, p.width, p.mix]);
  else if (d.type === 'tape') put([p.sync ? divSec(p.div) : p.ms / 1000, p.fb, p.sat, p.wow, p.flutter, p.lowcut, p.highcut, p.spread, p.mix]);
  else if (d.type === 'filter') put([NT_FILTERS.indexOf(p.type), p.cutoff, p.res, p.steep ? 1 : 0, NT_SHAPES.indexOf(p.shape), p.sync ? 1 / divSec(p.div) : p.rate, p.depth]);
  else if (d.type === 'phaser') put([p.mode === 'flanger' ? 1 : 0, p.freq, p.delay, p.sync ? 1 / divSec(p.div) : p.rate, p.depth, p.fb, p.mix]);
  else if (d.type === 'autopan') put([p.mode === 'tremolo' ? 1 : 0, NT_SHAPES.indexOf(p.shape), p.sync ? 1 / divSec(p.div) : p.rate, p.amount]);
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
// The instruments that run natively: the Synth, (layout 6) the other synthesized instruments, and (layout 5) Drums whose pads are all synthesized (a pad with a
// sample of its own keeps the kit in the browser until samples can go to the engine).
const ntInstOk = t => !!t.inst && (t.inst.type === 'synth' || (NT_POLY[t.inst.type] && NE.L.nativeTracks >= 6) || (t.inst.type === 'drums' && NE.L.nativeTracks >= 5 && (t.inst.pads || []).every(p => !p.sampleId)));
const ntWanted = t => GP.nativeTracks === true && ntAvailable() && ntInstOk(t) && S.tracks.includes(t) && !!(neSlotOf(ntId(t)) || NE.free.length);
// A change that decides where the instrument runs (a sample put on a drum pad): rebuild the track when it moved.
function ntInstRefresh(t) { const r = RT.get(t.id); if (!r || !r.inst || !!(r.inst instanceof NativeSynth) === ntWanted(t)) return; removeBus(t); buildBus(t, 'track'); routeOut(t); rewire(t); applyMix(t); connectInputs(); }
const ntId = t => 'nt:' + t.id;

// What a native slot with a device chain shares, whether it's a Synth track or an insert: it takes over the leading
// run of devices it can run, forwards their settings, and reports the Glue Comp's gain reduction.
class NTDevHost {
  constructor(t) { this.t = t; this.sr = ctx.sampleRate; this.out = ctx.createGain(); this.slot = null; this.devs = []; this._dl = {}; this.ans = []; this.stereo = false; }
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
    const stereo = !!this.kit || run.some(d => NT_WIDE.has(d.type)); if (stereo !== this.stereo) { this.stereo = stereo; this.wireOut(); }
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
  rate() { if (this.slot == null) return; const P = (i, v) => NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); P(1000, this.sr); P(1001, NE.lag * 128); P(1002, this.insert ? 1 : 0); }
  stopNode() { this.dead = true; this.devs.forEach(d => { const r = DEV_RT.get(d.id); if (r && r._ntOwner === this) r._ntOwner = null; }); this.devs = []; if (this.node) { this.node.port.postMessage('stop'); try { this.node.disconnect(); } catch (e) { } } }
}

class NativeSynth extends NTDevHost {
  constructor(t) {
    super(t); this.held = new Map(); this._last = {}; this.kit = t.inst.type === 'drums'; this.poly = NT_POLY[t.inst.type] ? t.inst.type : null; this.stereo = this.kit;   // a kit is stereo (each pad has a pan)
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
  get native() { return true; }
  // The pipe hands audio back exactly lag blocks late (live and in exports), so scheduled notes go in that much early
  // and line up with every other track without delaying them. Notes played live can't go early: they sound lag blocks late.
  fr(time) { return Math.max(Math.round(time * ctx.sampleRate) - NE.lag * 128, Math.round(ctx.currentTime * ctx.sampleRate)); }
  update() {   // settings go over in raw units, only the ones that changed
    if (this.slot == null || this.dead) return; const p = this.t.inst, send = (k, i, v) => { if (this._last[k] !== v) { this._last[k] = v; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); } };
    send('inst', 1003, this.kit ? 1 : this.poly ? NT_POLY_CODE[this.poly] : 0);
    if (this.kit) {   // pad k at 3000 + k*8: kind, tune, decay, level, pan
      const pads = p.pads || []; send('npads', 1004, pads.length);
      pads.forEach((d, k) => [Math.max(0, DRUM_KINDS.indexOf(d.kind)), +d.tune || 0, d.decay == null ? 1 : +d.decay, d.level == null ? 0.85 : +d.level, +d.pan || 0].forEach((v, f) => send('p' + k + ':' + f, 3000 + k * 8 + f, v)));
      return;
    }
    if (this.poly) { const def = INST2_DEF[this.poly](); NT_POLY[this.poly].forEach((k, i) => send('q' + k, 4000 + i, ntPolyValue(this.poly, k, p[k] ?? def[k]))); return; }
    NT_SYNTH.forEach((k, i) => { const v = ntValue(k, p[k] ?? SYNTH_DEFAULT[k]); if (this._last[k] !== v) { this._last[k] = v; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); } });
  }
  noteOn(note, time, vel, dur, rv) {
    if (this.slot == null) return null; if (this.kit || this.poly) this.update(); const f = this.fr(time);   // pads and settings are edited in place: send what changed
    neEvent(this.slot, f, 0x90, note, clamp(Math.round(vel * 127), 1, 127));
    if (dur != null) neEvent(this.slot, f + Math.max(1, Math.round(dur * ctx.sampleRate)), 0x80, note, rv == null ? 64 : clamp(Math.round(rv * 127), 0, 127));
    else this.held.set(note, (this.held.get(note) || 0) + 1);
    if (!isOffline()) flashPadAt(this.t.id, this.kit ? note : -1, time);
    return { note };
  }
  noteOff(v, time, rv) { if (this.slot == null || !v) return; neEvent(this.slot, this.fr(time), 0x80, v.note, rv == null ? 64 : clamp(Math.round(rv * 127), 0, 127)); const n = (this.held.get(v.note) || 1) - 1; if (n > 0) this.held.set(v.note, n); else this.held.delete(v.note); }
  modulate(k, val) { if (k === 'cutoff' && this.slot != null && !this.kit && !this.poly) { this._last.cutoff = undefined; NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: NT_SYNTH.indexOf('cutoff'), value: +val || 0 }); } }
  allOff(time) { if (this.slot == null) return; const f = this.fr(time); this.held.clear(); neEvent(this.slot, f, 0xb0, 123, 0); }
  dispose() { this.stopNode(); }
}

/* Native inserts (Phase 2): an audio track, or a MIDI track whose instrument plays in the browser (drums, sampler and the
   other Web Audio instruments), runs the leading run of devices the native engine has in a native slot in effect
   mode. The clips and the instrument stay here (warp, fades, comping all keep working); the insert hands their audio
   back exactly lag blocks late, so the track's audio clips start that much early and its notes go in that much early. */
const NT_INSERT_INST = new Set(['drums', 'synth', 'sampler', 'fm', 'wave', 'epiano', 'pluck', 'multi']);
const nxId = t => 'nx:' + t.id;
function ntInsertWanted(t, r) {
  if (GP.nativeTracks !== true || !ntAvailable() || !(NE.L.nativeTracks >= 3) || !S.tracks.includes(t) || t.frozen) return false;
  if (t.kind === 'midi' ? !(r.inst && !r.inst.native && t.inst && NT_INSERT_INST.has(t.inst.type)) : t.kind !== 'audio') return false;
  return ntAbsorbable(t.devices).length > 0 && !!(neSlotOf(nxId(t)) || NE.free.length);
}
class NativeInsert extends NTDevHost {
  constructor(t) {
    super(t); this.insert = true; this.active = false; this.input = ctx.createGain();
    const ready = () => { const cur = (RT.get(t.id) || {}).nx, o = cur && cur.t === t && !cur.dead ? cur : this; if (o.dead) return; o._dl = {}; o._dk = []; o.rate(); o.sendDevs(); };
    const id = nxId(t), s = neSlotOf(id) || neLoad(id, { format: 'native', uid: 'synth', name: 'Insert' }, null, ready);
    if (!s) return; this.slot = s.slot;
    this.makeNode(); this.rate();
  }
  // One input. While no device that always gives two channels is taken over, the output has as many channels as the
  // input, so a mono clip keeps the strip's mono pan law exactly as the browser chain would. Once one is, the output is
  // fixed at two channels. A node's output width is set when it's made, so a change of width makes a new node on the
  // same slot (the old one stops first; the slot's state, delay lines and all, carries on).
  makeNode() {
    if (this.slot == null || this.dead) return;
    if (this.node) { this.node.port.postMessage('stop'); try { this.node.disconnect(); } catch (e) { } try { this.input.disconnect(this.node); } catch (e) { } }
    this.wide = this.stereo;
    this.node = new AudioWorkletNode(ctx, 'gw-plug', { numberOfInputs: 1, numberOfOutputs: 1, ...(this.wide ? { outputChannelCount: [2] } : {}), processorOptions: { ...NE.L, sab: NE.sab, slotBase: neSlotBase(this.slot), lag: NE.lag, offline: isOffline() } });
    this.input.connect(this.node); this.node.connect(this.out);
  }
  wireOut() { if (this.node && this.wide !== this.stereo) this.makeNode(); }
  lead() { return this.active ? NE.lag * 128 / ctx.sampleRate : 0; }
  // a time moved early by the lead, worked out in frames so it lands on the same sample grid as the unmoved time
  early(time) { const sr = ctx.sampleRate; return this.active ? (time * sr - NE.lag * 128) / sr : time; }
  absorb(devices) {
    const ids = super.absorb(devices), was = this.active; this.active = !!(this.node && ids.size);
    if (was !== this.active) ntRetime();
    return ids;
  }
  get native() { return false; }
  dispose() { if (this.active) ntRetime(); this.active = false; this.stopNode(); try { this.input.disconnect(); } catch (e) { } }
}
// The insert's lead changed (it took over devices, or let them go) while playing: restart playback so the clips that are
// already sounding line up again.
function ntRetime() { if (isOffline() || !T.playing || ntRetime.p) return; ntRetime.p = true; setTimeout(() => { ntRetime.p = false; if (T.playing) play(nowPos()); }, 0); }
// rewire() asks for the track's insert: made when wanted, dropped when not. A browser instrument's notes go in early by
// the insert's lead (live notes can't go early: they sound lag blocks late, as on a native Synth track).
function ntInsertFor(t, r) {
  if (!ntInsertWanted(t, r)) { if (r.nx) { r.nx.dispose(); r.nx = null; } return null; }
  if (!r.nx || r.nx.dead) { r.nx = new NativeInsert(t); if (r.nx.slot == null) { r.nx.dispose(); r.nx = null; return null; } }
  const inst = r.inst;
  if (inst && !inst._ntLead) {
    inst._ntLead = true;
    ['noteOn', 'noteOff', 'allOff'].forEach(k => { const f = inst[k], at = k === 'allOff' ? 0 : 1; if (typeof f !== 'function') return;
      inst[k] = function (...a) { const nx = r.nx; if (nx && nx.active && typeof a[at] === 'number') a[at] = Math.max(ctx.currentTime, nx.early(a[at])); return f.apply(this, a); }; });
  }
  return r.nx;
}

// Slots of tracks that were deleted, or no longer run natively, are given back.
function ntSyncSlots() {
  if (!NE.on) return; const keep = new Set([...S.tracks.filter(ntWanted).map(ntId), ...S.tracks.filter(t => (RT.get(t.id) || {}).nx).map(nxId)]);
  [...NE.slots.keys()].forEach(id => { if ((id.startsWith('nt:') || id.startsWith('nx:')) && !keep.has(id)) neFree(id); });
}

// Health: a "gap" is a block the pipe had to play as silence because a native track wasn't ready in time (each slot
// counts its own). While playing, gaps that keep coming get one clear message with the fix, instead of quiet crackle.
const NT_HEALTH = { gaps: 0, seen: new Map(), bad: 0, told: false };
function ntHealth() {
  let tracks = 0, gaps = 0;
  if (NE.on && NE.I) NE.slots.forEach((s, id) => {
    if (!id.startsWith('nt:') && !id.startsWith('nx:')) return; tracks++;
    const v = Atomics.load(NE.I, neSlotBase(s.slot) + 7) >>> 0, was = NT_HEALTH.seen.get(id); NT_HEALTH.seen.set(id, v);
    if (was != null && v >= was && !T.busy) gaps += v - was;   // an export resets and refills the pipes: not a dropout
  });
  NT_HEALTH.gaps += gaps; return { tracks, gaps, total: NT_HEALTH.gaps };
}
const ntStatusText = () => { if (GP.nativeTracks !== true || !NE.on) return ''; const n = [...NE.slots.keys()].filter(id => id.startsWith('nt:') || id.startsWith('nx:')).length; return ` · native tracks ${n} · gaps ${NT_HEALTH.gaps}`; };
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
