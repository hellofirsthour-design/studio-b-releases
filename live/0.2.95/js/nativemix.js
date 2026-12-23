/* Native mixer (Phase 6). A native track whose instrument and devices all run in the engine can have its mixer strip
   run there too: fader, pan, track delay, mute and sends (native/src/strip.h). The engine's mixer (native/src/mixer.cpp)
   sums those tracks into stems, one per place they feed (the master, a group, a return), and one worklet here plays the
   stems into those buses. That replaces a worklet and a dozen Web Audio nodes per track with one worklet in all.

   The page's mix code doesn't change: a mixed track's strip is made of stand-ins with the same shape as the Web Audio
   nodes (r.fader.gain, r.pan.pan, r.mute.gain, r.dly.delayTime, r.sends[i].gain ...), whose AudioParam calls go to the
   engine as a timeline. Connecting r.mute or a send to a bus picks the stem it goes to. Groups, returns and the master
   stay in the browser.

   A track drops back to its own worklet and Web Audio strip when it stops qualifying: a browser device after its
   native ones, an external output, a sidechain fed from it, freezing. */
const NM_MAX_STEMS = 32;
const nmId = 'nm:mix', nmStemId = k => 'nm:stem:' + k;
const nmOn = () => GP.nativeTracks === true && GP.nativeMix !== false && typeof ntAvailable === 'function' && ntAvailable() && !!NE.L && NE.L.nativeTracks >= 8;
const nmScSource = t => allBuses().some(b => b.devices.some(d => (d.type === 'comp' || d.type === 'iron') && d.p && d.p.sc === t.id));
// Asked by NativeSynth before it makes a worklet: may the engine's mixer run this track?
function nmWanted(t) {
  if (!nmOn() || !S.tracks.includes(t) || t.kind !== 'midi' || t.frozen || extParse(t.out)) return false;
  if (ntAbsorbable(t.devices).length !== t.devices.filter(d => d.on).length || nmScSource(t)) return false;
  if (S.tracks.filter(x => x.kind === 'group').length + S.returns.length + 2 > NM_MAX_STEMS) return false;
  return !!neSlotOf(nmId) || NE.free.length >= 2;
}

/* ---------- a mixed track's strip: stand-ins for its Web Audio nodes ---------- */
// The strip's controls (strip.h): 0 fader, 1 pan, 2 mute, 3 pre-fader mute, 4 delay, 5 + i send i.
// Control c's event goes to 6000 + 4c + op (0 set, 1 linear ramp, 2 target, 3 cancel) after its time in frames
// (6981 high, 6982 low) and, for a target, its time constant in frames (6983). 6980 clears every control, 6984 says the
// track is stereo, 6985 + i that send i is pre-fader.
class NMParam {
  constructor(st, c, v) { this.st = st; this.c = c; this.v = v; this.defaultValue = v; }
  get value() { return this.v; }
  set value(x) { this.setValueAtTime(x, ctx.currentTime); }
  setValueAtTime(v, t) { this.v = +v; this.st.ev(this.c, 0, t, +v); return this; }
  linearRampToValueAtTime(v, t) { this.v = +v; this.st.ev(this.c, 1, t, +v); return this; }
  setTargetAtTime(v, t, tau) { this.v = +v; this.st.ev(this.c, 2, t, +v, tau); return this; }
  cancelScheduledValues(t) { this.st.ev(this.c, 3, t, 0); return this; }
  cancelAndHoldAtTime(t) { return this.cancelScheduledValues(t); }
}
class NMStrip {
  constructor(t, slot) {
    this.t = t; this.slot = slot; this.dest = null; this.P(6980, 0); this.peakBase = neSlotBase(slot) + 16;
    const node = extra => Object.assign({ connect() { }, disconnect() { } }, extra), st = this;
    this.fader = node({ gain: new NMParam(this, 0, 1) });
    this.pan = node({ pan: new NMParam(this, 1, 0) });
    this.dly = node({ delayTime: new NMParam(this, 4, 0) });
    // the strip's output: what it's connected to is where its stem goes. A connection to a node input other than the
    // first (a sidechain) means the track no longer qualifies.
    this.mute = node({ gain: new NMParam(this, 2, 1),
      connect(d, o, i) { if (d instanceof NMSend) { d.pre = false; return d; } if (i) { nmRefreshSoon(st.t); return d; } st.dest = d; nmDirty(); return d; },
      disconnect(d) { if (d instanceof NMSend) return; if (d == null || d === st.dest) { st.dest = null; nmDirty(); } } });
    this.preMute = node({ gain: new NMParam(this, 3, 1), connect(d) { if (d instanceof NMSend) d.pre = true; return d; } });
    // meters: the engine's peaks over the last 85 ms (summed, L, R), read where the page reads an analyser
    this.an = new NMMeter(this.peakBase); this.anL = new NMMeter(this.peakBase + 1); this.anR = new NMMeter(this.peakBase + 2);
    this.split = node({});
  }
  P(i, v) { if (NE.worker) NE.worker.postMessage({ type: 'par', slot: this.slot, frame: 0, index: i, value: v }); }
  // times go over in the frames the track's blocks are asked for: lag blocks ahead, as its notes are
  ev(c, op, t, v, tau) {
    const sr = ctx.sampleRate; if (op !== 3) t = Math.max(+t || 0, ctx.currentTime);
    const f = Math.round(t * sr) - NE.lag * 128; if (f !== this.lastF) { const [hi, lo] = ntSplit(f); this.P(6981, hi); this.P(6982, lo); this.lastF = f; }
    if (op === 2) { const k = Math.max(1, (+tau || 0.01) * sr); if (k !== this.lastTau) { this.P(6983, k); this.lastTau = k; } }
    this.P(6000 + c * 4 + op, v);
  }
  sendFlags(stereo) {
    if (stereo !== this.stereo) { this.stereo = stereo; this.P(6984, stereo ? 1 : 0); }
    (this.sends || []).forEach((g, i) => { if (g.pre !== g.sentPre) { g.sentPre = g.pre; this.P(6985 + i, g.pre ? 1 : 0); } });
  }
}
// A meter reading the engine's peak, shaped like the AnalyserNode it stands in for (a time-domain read gives the peak
// as a flat line; there's no spectrum).
class NMMeter {
  constructor(w) { this.w = w; this.fftSize = 4096; this.frequencyBinCount = 2048; this.smoothingTimeConstant = 0.8; }
  peak() { return NE.F[this.w] || 0; }
  getFloatTimeDomainData(b) { b.fill(this.peak()); }
  getFloatFrequencyData(b) { b.fill(-Infinity); }
  getByteTimeDomainData(b) { b.fill(Math.min(255, Math.round(128 + 127 * this.peak()))); }
  getByteFrequencyData(b) { b.fill(0); }
  connect() { } disconnect() { }
}
class NMSend {
  constructor(st, i) { this.gain = new NMParam(st, 5 + i, 0); this.pre = false; this.dest = null; }
  connect(d) { this.dest = d; return d; }
  disconnect() { this.dest = null; }
}
// buildBus() for a track whose instrument the mixer runs: the strip's nodes are stand-ins. r.in and r.pre stay real
// (chain() wires the instrument's silent output into r.pre); nothing downstream pulls them, so they cost nothing.
function nmBuildStrip(b, r) {
  const st = new NMStrip(b, r.inst.slot); r.nm = st;
  ['fader', 'pan', 'dly', 'mute', 'preMute', 'an', 'anL', 'anR', 'split'].forEach(k => (r[k] = st[k]));
  r.pre = ctx.createGain(); r.in = r.inst.out;
  st.sends = r.sends = S.returns.map((ret, i) => { const g = new NMSend(st, i); (sendPre(b, i) ? r.preMute : r.mute).connect(g); const rr = RT.get(ret.id); if (rr) g.connect(rr.in); return g; });
  r.sA = r.sends[0]; r.sB = r.sends[1]; st.sendFlags(!!r.inst.stereo);
  return r;
}

/* ---------- the stems and the mixer's layout ---------- */
const NM_CTX = new WeakMap();   // per audio context (the live one, an export's): its mix worklet and the buses it feeds
let _nmT = 0, NM_SENT = '';   // the layout the engine's mixer has (one mixer, whichever context drives it)
function nmDirty() { if (isOffline()) return; clearTimeout(_nmT); _nmT = setTimeout(nmSync, 0); }
const NM_REFRESH = new Set();
function nmRefreshSoon(t) { if (isOffline()) return; NM_REFRESH.add(t); setTimeout(() => { const ts = [...NM_REFRESH]; NM_REFRESH.clear(); ts.forEach(nmRefresh); }, 0); }
// A change that decides whether the mixer runs a track (a device added, a sidechain picked): rebuild the track.
function nmRefresh(t) {
  const r = RT.get(t.id); if (!r || !S.tracks.includes(t) || t.kind !== 'midi') return;
  const isNative = r.inst instanceof NativeSynth, mixed = !!r.nm;
  if (!isNative || mixed === nmWanted(t)) return;
  removeBus(t); buildBus(t, 'track'); routeOut(t); rewire(t); applyMix(t); connectInputs(); wireSidechains(); nmSync();
}
const nmMembers = () => S.tracks.map(t => [t, RT.get(t.id)]).filter(([, r]) => r && r.nm && r.inst && !r.inst.dead && r.inst.slot != null);
// Works out the stems from where the mixed tracks go, sends the engine the layout and wires the worklet's outputs.
function nmSync() {
  clearTimeout(_nmT); if (!NE.on || !NE.I) return;
  const mem = nmMembers(), I = NE.I;
  // the slots' "the mixer runs this track" words: the bridge hands a flagged track's notes to the engine
  const flag = new Set(mem.map(([, r]) => r.inst.slot));
  NE.slots.forEach((s, id) => { if (id.startsWith('nt:')) Atomics.store(I, neSlotBase(s.slot) + 19, flag.has(s.slot) ? 1 : 0); });
  const cs = NM_CTX.get(ctx) || {};
  if (!mem.length) {
    if (cs.node) { stopWorklet(cs.node); try { cs.node.disconnect(); } catch (e) { } NM_CTX.delete(ctx); }
    if (!isOffline()) { [...NE.slots.keys()].filter(id => id.startsWith('nm:')).forEach(neFree); NM_SENT = ''; }
    return;
  }
  // stem 0 is the master's input; then every group and return in use
  const nodes = [M.direct || M.in], stemOf = n => { if (!n) return -1; let k = nodes.indexOf(n); if (k < 0 && nodes.length < NM_MAX_STEMS) { nodes.push(n); k = nodes.length - 1; } return k; };
  const dests = mem.map(([, r]) => stemOf(r.nm.dest));
  const rets = S.returns.map(ret => { const rr = RT.get(ret.id); return rr && mem.some(([, r]) => r.sends && r.sends.some(g => g.dest === rr.in)) ? stemOf(rr.in) : -1; });
  mem.forEach(([, r]) => r.nm.sendFlags(!!r.inst.stereo));
  // the mixer's slot and one slot per extra stem; a slot still loading syncs again once it's up
  const mix = neSlotOf(nmId) || neLoad(nmId, { format: 'native', uid: 'mix', name: 'Mixer' }, null, () => nmSync());
  if (!mix) return;
  const stems = [mix]; let ready = mix.ready;
  for (let k = 1; k < nodes.length; k++) { const s = neSlotOf(nmStemId(k)) || neLoad(nmStemId(k), { format: 'native', uid: 'stem', name: 'Mixer stem' }, null, () => nmSync()); if (!s) return; stems.push(s); ready = ready && s.ready; }
  if (!isOffline()) for (let k = nodes.length; neSlotOf(nmStemId(k)); k++) neFree(nmStemId(k));   // stems no longer used
  if (!ready) return;
  const P = (i, v) => NE.worker.postMessage({ type: 'par', slot: mix.slot, frame: 0, index: i, value: v });
  const sig = JSON.stringify([mem.map(([, r]) => r.inst.slot), dests, stems.map(s => s.slot), rets]);
  if (sig !== NM_SENT) {
    P(999, mem.length); mem.forEach(([, r], i) => { P(1000 + 2 * i, r.inst.slot); P(1001 + 2 * i, dests[i]); });
    P(2999, stems.length); stems.forEach((s, k) => { if (k) P(3000 + k, s.slot); });
    P(3999, rets.length); rets.forEach((k, j) => P(4000 + j, k)); P(5000, 1); NM_SENT = sig;
  }
  // the worklet: one output per stem. A new one when the stems change; a change of bus only rewires it.
  const key = stems.map(s => s.slot).join(',');
  if (!cs.node || cs.key !== key) {
    if (cs.node) { stopWorklet(cs.node); try { cs.node.disconnect(); } catch (e) { } }
    cs.node = new AudioWorkletNode(ctx, 'gw-mix', { numberOfInputs: 0, numberOfOutputs: stems.length, outputChannelCount: stems.map(() => 2), processorOptions: { ...NE.L, sab: NE.sab, stems: stems.map(s => neSlotBase(s.slot)), lag: NE.lag, offline: isOffline() } });
    cs.key = key; cs.nodes = null;
  }
  if (!cs.nodes || cs.nodes.some((n, k) => n !== nodes[k]) || cs.nodes.length !== nodes.length) { try { cs.node.disconnect(); } catch (e) { } nodes.forEach((n, k) => cs.node.connect(n, k)); cs.nodes = nodes; }
  NM_CTX.set(ctx, cs);
}
// A slot reset (one just loaded, an export starting or ending) drops the controls queued for it: send every mixed
// track's strip and the mixer's layout again.
function nmResend() {
  if (!M.in || M.in.context !== ctx) { NM_SENT = ''; return; }   // an export just ended: the live graph is rebuilt next, which sends it all
  nmMembers().forEach(([t, r]) => { const st = r.nm; st.lastF = st.lastTau = st.stereo = undefined; (st.sends || []).forEach(g => (g.sentPre = undefined)); st.P(6980, 0); st.sendFlags(!!r.inst.stereo); applyMix(t); });
  NM_SENT = ''; nmSync();
}
