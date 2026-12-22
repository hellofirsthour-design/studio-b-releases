/* ============ audio effects ============ */
// Smoothly move a parameter. At the very start of an offline render it is set outright, so an export does not begin with a glide.
const sm = (param, v, t = 0.015) => (ctx.currentTime === 0 && typeof isOffline === 'function' && isOffline() ? param.setValueAtTime(v, 0) : param.setTargetAtTime(v, ctx.currentTime, t));
// Stop every source a device or instrument started and disconnect every node it owns, so a rebuilt graph leaves nothing running behind.
const RELEASE_SKIP = new Set(['scSrc']);   // nodes a device only borrows (another track's output)
const isNode = n => !!n && typeof n.connect === 'function' && typeof n.disconnect === 'function' && 'numberOfInputs' in n;   // also nodes of a render's iframe context
function releaseNodes(o, top = true) { const pooled = releaseNodes.p = top ? [] : releaseNodes.p; Object.entries(o).forEach(([k, v]) => { if (RELEASE_SKIP.has(k)) return; const list = Array.isArray(v) ? v : [v]; list.forEach(n => { if (isNode(n) && typeof n.stop === 'function' && 'onended' in n) { try { n.stop(); } catch (e) { } } if (isNode(n)) { try { n.disconnect(); } catch (e) { } stopWorklet(n); if (n.__pool) pooled.push(n); } else if (n && typeof n === 'object' && n.constructor === Object && Object.values(n).some(isNode)) releaseNodes(n, false); }); }); if (top) pooled.forEach(freeAnalyser); }
class Base {
  constructor(d) { this.d = d; this.input = ctx.createGain(); this.output = ctx.createGain(); }
  wetDry() { this.dry = ctx.createGain(); this.wet = ctx.createGain(); this.input.connect(this.dry); this.dry.connect(this.output); this.wet.connect(this.output); }
  mix(m) { sm(this.dry.gain, Math.cos(m * Math.PI / 2)); sm(this.wet.gain, Math.sin(m * Math.PI / 2)); }
  onTempo() { } dispose() { releaseNodes(this); }
  // Feed a section only while it is in use. Built-in nodes stop working once their input goes quiet, but a section fed
  // through a gain of zero keeps running. Turning off waits for the section's fade (sm) to finish, so nothing clicks.
  // Offline renders keep every section connected: automation may turn one on mid-song.
  // exact: a switch between two paths that sound the same (a bypass), made at once and obeyed offline too.
  link(key, from, to, on, exact) {
    const L = this._links = this._links || {}, st = L[key] || (L[key] = { on: false, t: 0 });
    clearTimeout(st.t); st.t = 0;
    if (on || (!exact && isOffline())) { if (!st.on) { from.connect(to); st.on = true; } return; }
    if (!st.on) return;
    const cut = () => { if (st.on) { try { from.disconnect(to); } catch (e) { } st.on = false; } };
    if (exact || isOffline()) cut(); else st.t = setTimeout(cut, 250);
  }
}

/* --- Prism EQ: 8-band parametric with analyzer --- */
const EQ_FIR_N = 4096;
function fft(re, im, inverse) { // in place, radix 2
  const n = re.length; for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) { const a = (inverse ? 2 : -2) * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let j = 0; j < len / 2; j++) { const ur = re[i + j], ui = im[i + j], k = i + j + len / 2, vr = re[k] * cr - im[k] * ci, vi = re[k] * ci + im[k] * cr; re[i + j] = ur + vr; im[i + j] = ui + vi; re[k] = ur - vr; im[k] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } }
}
const EQ_TYPES = { bell: 'peaking', 'low shelf': 'lowshelf', 'high shelf': 'highshelf', 'low cut': 'highpass', 'high cut': 'lowpass', notch: 'notch', 'band pass': 'bandpass' };
class EQDev extends Base {
  constructor(d) {
    super(d); this.post = ctx.createGain(); this.post.connect(this.output);
    this.an = poolAnalyser(4096); this.post.connect(this.an);
    this.bandF = []; this.sig = ''; this.rebuild();
  }
  sigOf() { return (this.d.p.linear ? 'L|' : '') + this.d.p.bands.map(b => [b.on, b.type, b.slope].join()).join('|'); }
  rebuild() {
    try { this.input.disconnect(); } catch (e) { }
    this.bandF.flat().forEach(f => f.disconnect()); this.bandF = [];
    let prev = this.input;
    for (const b of this.d.p.bands) {
      const arr = [];
      if (b.on) {
        const cut = b.type === 'low cut' || b.type === 'high cut', n = cut ? b.slope / 12 : 1;
        for (let i = 0; i < n; i++) { const f = ctx.createBiquadFilter(); f.type = EQ_TYPES[b.type]; if (!this.d.p.linear) { prev.connect(f); prev = f; } arr.push(f); }
      }
      this.bandF.push(arr);
    }
    if (this.conv) { try { this.conv.disconnect(); } catch (e) { } this.conv = null; }
    if (this.d.p.linear) { this.conv = ctx.createConvolver(); this.conv.normalize = false; this.input.connect(this.conv); this.conv.connect(this.post); }
    else prev.connect(this.post);
    const was = this.sig; this.sig = this.sigOf(); this.apply(true); if (this.d.p.linear) this.makeFIR(); if (was && (was[0] === 'L') !== !!this.d.p.linear && !isOffline()) schedulePDC();
  }
  apply(now) {
    this.d.p.bands.forEach((b, i) => (this.bandF[i] || []).forEach(f => {
      const cut = b.type === 'low cut' || b.type === 'high cut';
      const q = cut ? 20 * Math.log10(b.q) : b.q; // cut filters take Q in dB
      if (now) { f.frequency.value = b.f; f.gain.value = b.g; f.Q.value = q; } else { sm(f.frequency, b.f, 0.008); sm(f.gain, b.g, 0.008); sm(f.Q, q, 0.008); }
    }));
    sm(this.post.gain, dbToGain(this.d.p.out));
  }
  set() { if (this.sigOf() !== this.sig) this.rebuild(); else if (this.d.p.linear) { this.apply(true); clearTimeout(this._firT); this._firT = setTimeout(() => this.makeFIR(), 60); } else this.apply(); }
  // Linear phase: one symmetric filter with the same curve and no phase shift. It delays the signal by half its length; delay compensation lines everything else up.
  makeFIR() {
    if (!this.conv) return; const c = this.conv.context, N = EQ_FIR_N, half = N / 2, sr = c.sampleRate, fr = new Float32Array(half + 1); for (let k = 0; k <= half; k++) fr[k] = Math.max(1, k * sr / N);
    const mag = this.response(fr), re = new Float64Array(N), im = new Float64Array(N); for (let k = 0; k <= half; k++) { re[k] = mag[k]; if (k && k < half) re[N - k] = mag[k]; }
    fft(re, im, true); const ir = c.createBuffer(2, N, sr), h = new Float32Array(N);
    for (let i = 0; i < N; i++) { const j = (i + half) % N, w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (N - 1)); h[i] = re[j] / N * w; }
    ir.copyToChannel(h, 0); ir.copyToChannel(h, 1); this.conv.buffer = ir;
  }
  response(freqs) {
    const mag = new Float32Array(freqs.length).fill(1), tmp = new Float32Array(freqs.length), ph = new Float32Array(freqs.length);
    this.bandF.flat().forEach(f => { f.getFrequencyResponse(freqs, tmp, ph); for (let i = 0; i < mag.length; i++) mag[i] *= tmp[i]; });
    return mag;
  }
  bandResponse(i, freqs) {
    const mag = new Float32Array(freqs.length).fill(1), tmp = new Float32Array(freqs.length), ph = new Float32Array(freqs.length);
    (this.bandF[i] || []).forEach(f => { f.getFrequencyResponse(freqs, tmp, ph); for (let k = 0; k < mag.length; k++) mag[k] *= tmp[k]; });
    return mag;
  }
}

/* --- Glue Comp --- */
class CompDev extends Base {
  constructor(d) {
    super(d); this.wetDry(); this.c = ctx.createDynamicsCompressor(); this.mk = ctx.createGain(); this.c.connect(this.mk); this.mk.connect(this.wet);
    this.sc = null;   // the sidechain processor is built when sidechain is first turned on (it would run on every track otherwise)
    this.path = null; this.set();
  }
  get reductionDb() { return this.path === 'sc' ? this.scGr || 0 : -this.c.reduction; }
  set() {
    const p = this.d.p, c = this.c;
    if (p.sc && PITCH_OK && !this.sc) { this.sc = new AudioWorkletNode(ctx, 'gw-dyn', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2] }); this.sc.port.onmessage = e => (this.scGr = e.data.gr); this.sc.connect(this.wet); if (!isOffline()) setTimeout(() => wireSidechains(), 0); }
    const path = p.sc && this.sc ? 'sc' : 'std';
    if (path !== this.path) { try { this.input.disconnect(this.c); } catch (e) { } if (this.sc) try { this.input.disconnect(this.sc); } catch (e) { } this.input.connect(path === 'sc' ? this.sc : this.c, 0, 0); this.path = path; }
    sm(c.threshold, p.thresh); sm(c.ratio, p.ratio); sm(c.attack, p.attack / 1000); sm(c.release, p.release / 1000); sm(c.knee, p.knee); sm(this.mk.gain, dbToGain(p.makeup)); this.mix(p.mix);
    if (this.sc) this.sc.port.postMessage({ mode: 'comp', sc: !!p.sc, thr: p.thresh, ratio: p.ratio, att: p.attack, rel: p.release, knee: p.knee, makeup: p.makeup });
  }
  dispose() { super.dispose(); if (this.sc) this.sc.disconnect(); }
}

/* --- Scorch: multi-style saturation --- */
function satCurve(style, drive) {
  const n = 4096, c = new Float32Array(n), k = dbToGain(drive);
  const bits = Math.round(clamp(16 - drive / 2.6, 2, 16)), q = Math.pow(2, bits - 1);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1; let y;
    switch (style) {
      case 'Tube': y = Math.tanh(k * x + 0.2 * k * x * x) ; break;
      case 'Tape': y = Math.atan(k * x * 1.4) / Math.atan(Math.max(1.4, k * 1.4)); break;
      case 'Transistor': { const z = k * x; y = clamp(z / Math.pow(1 + Math.pow(Math.abs(z), 6), 1 / 6), -1, 1); break; }
      case 'Fold': y = Math.sin(k * x * Math.PI / 2); break;
      case 'Crush': y = Math.round(clamp(x * Math.min(k, 4), -1, 1) * q) / q; break;
      default: y = Math.tanh(k * x);
    }
    c[i] = y;
  }
  return c;
}
class SatDev extends Base {
  constructor(d) {
    super(d); this.wetDry();
    this.lc = ctx.createBiquadFilter(); this.lc.type = 'highpass';
    this.sh = ctx.createWaveShaper(); this.sh.oversample = '4x';
    this.dc = ctx.createBiquadFilter(); this.dc.type = 'highpass'; this.dc.frequency.value = 12;
    this.lo = ctx.createBiquadFilter(); this.lo.type = 'lowshelf'; this.lo.frequency.value = 300;
    this.hi = ctx.createBiquadFilter(); this.hi.type = 'highshelf'; this.hi.frequency.value = 3000;
    this.og = ctx.createGain();
    this.input.connect(this.lc); this.lc.connect(this.sh); this.sh.connect(this.dc); this.dc.connect(this.lo); this.lo.connect(this.hi); this.hi.connect(this.og); this.og.connect(this.wet);
    this.set();
  }
  set() {
    const p = this.d.p, drive = p.drive + (p.punish ? 20 : 0);
    const key = p.style + drive; if (key !== this._k) { this.sh.curve = satCurve(p.style, drive); this._k = key; }
    sm(this.lc.frequency, p.lowcut); sm(this.lo.gain, -p.tone * 9); sm(this.hi.gain, p.tone * 9);
    sm(this.og.gain, dbToGain(p.out - (p.style === 'Crush' ? 0 : Math.min(drive, 30) * 0.42))); this.mix(p.mix);
  }
}

/* --- Driftline: tape echo with wow, flutter and saturating feedback --- */
class TapeDev extends Base {
  constructor(d) {
    super(d); this.wetDry();
    this.dl = ctx.createDelay(4); this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass'; this.lp = ctx.createBiquadFilter(); this.lp.type = 'lowpass';
    this.hp.Q.value = this.lp.Q.value = -3.01;   // flat (Butterworth) filters in the loop: no resonant bump feeding back
    this.sat = ctx.createWaveShaper(); this.sat.curve = satCurve('Tape', 6); this.fb = ctx.createGain(); this.pre = ctx.createGain();
    this.pan = ctx.createStereoPanner();
    this.input.connect(this.pre); this.pre.connect(this.dl); this.dl.connect(this.hp); this.hp.connect(this.lp); this.lp.connect(this.sat);
    this.sat.connect(this.fb); this.fb.connect(this.dl); this.sat.connect(this.pan); this.pan.connect(this.wet);
    this.wow = ctx.createOscillator(); this.wow.frequency.value = 0.6; this.wowG = ctx.createGain(); this.wow.connect(this.wowG); this.wowG.connect(this.dl.delayTime); this.wow.start();
    this.flt = ctx.createOscillator(); this.flt.frequency.value = 7.3; this.fltG = ctx.createGain(); this.flt.connect(this.fltG); this.fltG.connect(this.dl.delayTime); this.flt.start();
    this.sp = ctx.createOscillator(); this.sp.frequency.value = 0.21; this.spG = ctx.createGain(); this.sp.connect(this.spG); this.spG.connect(this.pan.pan); this.sp.start();
    this.set();
  }
  time() { const p = this.d.p; return clamp(p.sync ? divSec(p.div) : p.ms / 1000, 0.01, 3.9); }
  set() {
    const p = this.d.p; sm(this.dl.delayTime, this.time(), 0.05); sm(this.hp.frequency, p.lowcut); sm(this.lp.frequency, p.highcut);
    const k = 'T' + p.sat; if (k !== this._k) { this.sat.curve = satCurve('Tape', p.sat); this._k = k; const c = this.sat.curve, m = c.length >> 1; this._slope = Math.max(1, (c[m] - c[m - 1]) * (c.length - 1) / 2); }
    // the saturation amplifies quiet signals (its slope at zero is above 1); take that out of the loop, so Feedback means what it says:
    // below 100% the echoes always die away (the saturation still colours them), above 100% it runs away on purpose
    sm(this.fb.gain, p.fb / (this._slope || 1));
    sm(this.pre.gain, dbToGain(-p.sat * 0.4)); sm(this.wowG.gain, p.wow * 0.004); sm(this.fltG.gain, p.flutter * 0.0006); sm(this.spG.gain, p.spread);
    this.mix(p.mix);
  }
  onTempo() { if (this.d.p.sync) this.set(); }
}

/* --- Echo Pair: stereo / ping-pong delay --- */
class DelayDev extends Base {
  constructor(d) {
    super(d); this.wetDry();
    this.sp = ctx.createChannelSplitter(2); this.mono = ctx.createGain(); this.mono.channelCount = 1; this.mono.channelCountMode = 'explicit';
    this.mg = ctx.createChannelMerger(2);
    this.L = ctx.createDelay(4); this.R = ctx.createDelay(4);
    this.fL = ctx.createBiquadFilter(); this.fR = ctx.createBiquadFilter(); this.fL.type = this.fR.type = 'bandpass';
    this.gL = ctx.createGain(); this.gR = ctx.createGain();
    this.L.connect(this.fL); this.R.connect(this.fR); this.fL.connect(this.gL); this.fR.connect(this.gR);
    this.fL.connect(this.mg, 0, 0); this.fR.connect(this.mg, 0, 1); this.mg.connect(this.wet);
    this.input.connect(this.sp); this.input.connect(this.mono);
    this.mode = null; this.set();
  }
  route(ping) {
    if (this.mode === ping) return; this.mode = ping;
    [this.sp, this.mono, this.gL, this.gR].forEach(n => { try { n.disconnect(); } catch (e) { } });
    if (ping) { this.mono.connect(this.L); this.gL.connect(this.R); this.gR.connect(this.L); }
    else { this.sp.connect(this.L, 0); this.sp.connect(this.R, 1); this.gL.connect(this.L); this.gR.connect(this.R); }
  }
  set() {
    const p = this.d.p; this.route(!!p.ping);
    const tL = p.sync ? divSec(p.divL) : p.msL / 1000, tR = p.sync ? divSec(p.divR) : p.msR / 1000;
    sm(this.L.delayTime, clamp(tL, 0.005, 3.9), 0.04); sm(this.R.delayTime, clamp(tR, 0.005, 3.9), 0.04);
    sm(this.gL.gain, p.fb); sm(this.gR.gain, p.fb);
    [this.fL, this.fR].forEach(f => { sm(f.frequency, p.freq); sm(f.Q, 0.25 + (1 - p.width) * 4); });
    this.mix(p.mix);
  }
  onTempo() { if (this.d.p.sync) this.set(); }
}

/* --- Space: algorithmic-IR convolution reverb --- */
class VerbDev extends Base {
  constructor(d) {
    super(d); this.c = ctx; this.wetDry();
    this.pd = ctx.createDelay(1); this.lc = ctx.createBiquadFilter(); this.lc.type = 'highpass'; this.cv = ctx.createConvolver();
    this.input.connect(this.pd); this.pd.connect(this.lc); this.lc.connect(this.cv); this.cv.connect(this.wet);
    this.set();
  }
  makeIR() {
    const c = this.c || ctx, p = this.d.p, sr = c.sampleRate, len = Math.floor(sr * clamp(p.decay * 1.3, 0.2, 14));
    const ir = c.createBuffer(2, len, sr), L = new Float32Array(len), R = new Float32Array(len);
    for (const arr of [L, R]) {
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / sr, env = Math.exp(-6.9 * t / p.decay);
        const fc = p.damp + (18000 - p.damp) * Math.exp(-t * 3 / p.decay);
        const a = Math.exp(-2 * Math.PI * fc / sr);
        lp = (1 - a) * (Math.random() * 2 - 1) + a * lp;
        arr[i] = lp * env * (t < 0.002 ? t / 0.002 : 1);
      }
      const er = Math.round(4 + p.size * 14);
      for (let e = 0; e < er; e++) { const at = Math.floor(sr * (0.004 + Math.random() * 0.07 * (0.3 + p.size))); if (at < len) arr[at] += (Math.random() - 0.5) * 0.9 * (1 - e / er); }
    }
    const w = p.width, ch0 = ir.getChannelData(0), ch1 = ir.getChannelData(1);
    for (let i = 0; i < len; i++) { const m = (L[i] + R[i]) / 2, s = (L[i] - R[i]) / 2 * w; ch0[i] = m + s; ch1[i] = m - s; }
    this.cv.buffer = ir;
  }
  set() {
    const p = this.d.p; sm(this.pd.delayTime, p.predelay / 1000); sm(this.lc.frequency, p.lowcut); this.mix(p.mix);
    const k = [p.decay, p.size, p.damp, p.width].join(); if (k !== this._k) { this._k = k; clearTimeout(this._t); if (isOffline() || !this.cv.buffer) this.makeIR(); else this._t = setTimeout(() => this.makeIR(), 120); }
  }
}

/* --- Sweep: auto filter with tempo-synced LFO --- */
class FilterDev extends Base {
  constructor(d) {
    super(d); this.f = ctx.createBiquadFilter(); this.f2 = ctx.createBiquadFilter(); this.input.connect(this.f); this.f.connect(this.f2); this.f2.connect(this.output);
    this.lfo = ctx.createOscillator(); this.lg = ctx.createGain(); this.lfo.connect(this.lg); this.lg.connect(this.f.detune); this.lg.connect(this.f2.detune); this.lfo.start(); this.set();
  }
  set() {
    const p = this.d.p; this.f.type = this.f2.type = p.type; sm(this.f.frequency, p.cutoff); sm(this.f2.frequency, p.cutoff); sm(this.f.Q, p.res); this.f2.Q.value = p.steep ? p.res * 0.5 : 0.0001;
    if (!p.steep) { this.f2.type = 'allpass'; }
    this.lfo.type = p.shape; sm(this.lfo.frequency, p.sync ? 1 / divSec(p.div) : p.rate); sm(this.lg.gain, p.depth * 1200);
  }
  onTempo() { if (this.d.p.sync) this.set(); }
}

/* --- Ceiling: brickwall-style limiter --- */

/* --- Utility: gain, stereo width, mono, phase, pan --- */
class UtilDev extends Base {
  constructor(d) {
    super(d);
    this.sp = ctx.createChannelSplitter(2); this.mg = ctx.createChannelMerger(2);
    this.pl = ctx.createGain(); this.pr = ctx.createGain();                 // phase invert per side
    this.mL = ctx.createGain(); this.mR = ctx.createGain(); this.sL = ctx.createGain(); this.sR = ctx.createGain();
    this.mid = ctx.createGain(); this.side = ctx.createGain(); this.sideN = ctx.createGain(); this.sideN.gain.value = -1;
    this.pan = ctx.createStereoPanner(); this.g = ctx.createGain();
    this.input.connect(this.sp); this.sp.connect(this.pl, 0); this.sp.connect(this.pr, 1);
    this.pl.connect(this.mL); this.pr.connect(this.mR); this.mL.connect(this.mid); this.mR.connect(this.mid);
    this.pl.connect(this.sL); this.pr.connect(this.sR); this.sL.connect(this.side); this.sR.connect(this.side);
    this.mid.connect(this.mg, 0, 0); this.mid.connect(this.mg, 0, 1); this.side.connect(this.mg, 0, 0); this.side.connect(this.sideN); this.sideN.connect(this.mg, 0, 1);
    this.mg.connect(this.pan); this.pan.connect(this.g); this.g.connect(this.output); this.set();
  }
  set() {
    const p = this.d.p, w = p.mono ? 0 : p.width;
    sm(this.pl.gain, p.invL ? -1 : 1); sm(this.pr.gain, p.invR ? -1 : 1);
    sm(this.mL.gain, 0.5); sm(this.mR.gain, 0.5); sm(this.sL.gain, 0.5 * w); sm(this.sR.gain, -0.5 * w);
    sm(this.pan.pan, p.pan); sm(this.g.gain, p.mute ? 0 : dbToGain(p.gain));
  }
}
/* --- Gate (and the sidechain-capable compressor) run in the dynamics worklet --- */
class GateDev extends Base {
  constructor(d) {
    super(d); this.gr = 0;
    if (PITCH_OK) { this.node = new AudioWorkletNode(ctx, 'gw-dyn', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2] }); this.node.port.onmessage = e => (this.gr = e.data.gr); this.input.connect(this.node, 0, 0); this.node.connect(this.output); }
    else this.input.connect(this.output);
    this.set();
  }
  set() { const p = this.d.p; if (this.node) this.node.port.postMessage({ mode: 'gate', thr: p.thresh, att: p.attack, rel: p.release, hold: p.hold, floor: p.range, flip: !!p.flip }); }
  dispose() { super.dispose(); if (this.node) this.node.disconnect(); }
}
/* --- Ensemble: three modulated voices for chorus and doubling --- */
class ChorusDev extends Base {
  constructor(d) {
    super(d); this.wetDry(); this.voices = [];
    this.fb = ctx.createGain(); this.sum = ctx.createGain(); this.sum.connect(this.wet);
    for (let i = 0; i < 3; i++) {
      const dl = ctx.createDelay(0.1), lfo = ctx.createOscillator(), lg = ctx.createGain(), pan = ctx.createStereoPanner();
      lfo.frequency.value = 1; lfo.connect(lg); lg.connect(dl.delayTime); lfo.start(ctx.currentTime + i * 0.13);
      this.input.connect(dl); dl.connect(pan); pan.connect(this.sum); dl.connect(this.fb); this.voices.push({ dl, lfo, lg, pan, i });
    }
    this.fb.connect(this.voices[0].dl); this.set();
  }
  set() {
    const p = this.d.p;
    this.voices.forEach(v => { sm(v.dl.delayTime, p.delay / 1000 * (1 + v.i * 0.35)); sm(v.lfo.frequency, p.rate * (1 + v.i * 0.21)); sm(v.lg.gain, p.depth * 0.004); sm(v.pan.pan, (v.i - 1) * p.width); });
    sm(this.fb.gain, p.fb * 0.8); sm(this.sum.gain, 0.7); this.mix(p.mix);
  }
}
/* --- Phaser / Flanger --- */
class PhaserDev extends Base {
  constructor(d) {
    super(d); this.wetDry();
    this.aps = Array.from({ length: 6 }, () => { const f = ctx.createBiquadFilter(); f.type = 'allpass'; return f; });
    this.fl = ctx.createDelay(0.05); this.fb = ctx.createGain(); this.post = ctx.createGain();
    this.lfo = ctx.createOscillator(); this.lfoA = ctx.createGain(); this.lfoD = ctx.createGain(); this.lfo.connect(this.lfoA); this.lfo.connect(this.lfoD);
    this.aps.forEach(f => this.lfoA.connect(f.detune)); this.lfoD.connect(this.fl.delayTime); this.lfo.start();
    this.post.connect(this.wet); this.post.connect(this.fb); this.mode = null; this.set();
  }
  route(mode) {
    if (mode === this.mode) return; this.mode = mode;
    [this.input, this.fb, this.fl, ...this.aps].forEach(n => { try { n.disconnect(); } catch (e) { } });
    this.input.connect(this.dry);
    if (mode === 'flanger') { this.input.connect(this.fl); this.fb.connect(this.fl); this.fl.connect(this.post); }
    else { let prev = this.input; this.fb.connect(this.aps[0]); this.aps.forEach(f => { prev.connect(f); prev = f; }); prev.connect(this.post); }
  }
  set() {
    const p = this.d.p; this.route(p.mode);
    this.aps.forEach((f, i) => { sm(f.frequency, p.freq * (1 + i * 0.6)); sm(f.Q, 0.7); });
    sm(this.fl.delayTime, p.delay / 1000); sm(this.lfo.frequency, p.sync ? 1 / divSec(p.div) : p.rate);
    sm(this.lfoA.gain, p.depth * 1800); sm(this.lfoD.gain, p.depth * p.delay / 1000 * 0.9);
    sm(this.fb.gain, clamp(p.fb, -0.95, 0.95)); this.mix(p.mix);
  }
  onTempo() { if (this.d.p.sync) this.set(); }
}
/* --- Auto Pan / Tremolo --- */
class PanDev extends Base {
  constructor(d) {
    super(d); this.pan = ctx.createStereoPanner(); this.amp = ctx.createGain();
    this.input.connect(this.pan); this.pan.connect(this.amp); this.amp.connect(this.output);
    this.lfo = ctx.createOscillator(); this.lp = ctx.createGain(); this.la = ctx.createGain(); this.lfo.connect(this.lp); this.lfo.connect(this.la);
    this.lp.connect(this.pan.pan); this.la.connect(this.amp.gain); this.lfo.start(); this.set();
  }
  set() {
    const p = this.d.p; this.lfo.type = p.shape; sm(this.lfo.frequency, p.sync ? 1 / divSec(p.div) : p.rate);
    const pan = p.mode === 'pan', a = p.amount;
    sm(this.lp.gain, pan ? a : 0); sm(this.la.gain, pan ? 0 : a / 2); sm(this.amp.gain, pan ? 1 : 1 - a / 2);
  }
  onTempo() { if (this.d.p.sync) this.set(); }
}

/* --- Plug-in placeholder: keeps an imported VST/AU in the chain by name; passes audio through. --- */
class PlugDev extends Base { constructor(d) { super(d); this.input.connect(this.output); } set() { } }
class LimitDev extends Base {
  // Compressor does the musical gain reduction; a final soft-knee clipper guarantees nothing passes the ceiling.
  constructor(d) { super(d); this.g = ctx.createGain(); this.c = ctx.createDynamicsCompressor(); this.clip = ctx.createWaveShaper(); this.clip.oversample = 'none'; this.input.connect(this.g); this.g.connect(this.c); this.c.connect(this.clip); this.clip.connect(this.output); this.c.knee.value = 0; this.c.ratio.value = 20; this.c.attack.value = 0.001; this.set(); }
  set() {
    const p = this.d.p; sm(this.g.gain, dbToGain(p.gain)); sm(this.c.threshold, p.ceiling - 1); sm(this.c.release, p.release / 1000);
    if (this._ceil !== p.ceiling) { this._ceil = p.ceiling; const C = dbToGain(p.ceiling) * 0.985, k = C * 0.8, n = 8192, cv = new Float32Array(n); for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x); cv[i] = Math.sign(x) * (a <= k ? a : k + (C - k) * Math.tanh((a - k) / (C - k))); } this.clip.curve = cv; }
  }
}

/* --- Truepitch: real-time pitch correction & shifting --- */
class TuneDev extends Base {
  constructor(d) {
    super(d); this.wetDry(); this.info = { f: 0 };
    if (PITCH_OK) {
      this.node = new AudioWorkletNode(ctx, 'gw-pitch', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      this.node.port.onmessage = e => (this.info = e.data);
      this.input.connect(this.node); this.node.connect(this.wet);
    } else this.input.connect(this.wet);
    this.set();
  }
  set() {
    const p = this.d.p; this.mix(p.mix);
    const root = p.follow ? S.root : p.root, scale = p.follow ? S.scale : p.scale;
    if (this.node) this.node.port.postMessage({ mode: p.mode, root, scale: SCALES[scale], speed: p.speed, semis: p.semis, fine: p.fine });
  }
  dispose() { super.dispose(); if (this.node) this.node.disconnect(); }
}

/* Device catalogue: names, defaults and editable parameters. */
const K = (k, label, min, max, o = {}) => ({ k, label, min, max, ...o });
const SEL = (k, label, options) => ({ k, label, options });
const TOG = (k, label) => ({ k, label, toggle: true });
const fHz = v => (v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 1 : 2) + 'k' : Math.round(v)) + 'Hz';
const fDb = v => (v > 0 ? '+' : '') + v.toFixed(1) + 'dB';
const fPct = v => Math.round(v * 100) + '%';
const fMs = v => (v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms');
const fS = v => v.toFixed(v < 10 ? 2 : 1) + 's';
const DIV_OPTS = ['1/32', '1/16T', '1/16', '1/16D', '1/8T', '1/8', '1/8D', '1/4T', '1/4', '1/4D', '1/2', '1/1'];
const DEVICES = {
  eq: { name: 'Prism EQ', blurb: 'Parametric EQ', cls: EQDev, wide: true,
    def: () => ({ out: 0, bands: [{ on: true, type: 'low cut', f: 30, g: 0, q: 0.71, slope: 24 }, { on: true, type: 'bell', f: 250, g: 0, q: 1, slope: 12 }, { on: true, type: 'bell', f: 2500, g: 0, q: 1, slope: 12 }, { on: true, type: 'high shelf', f: 9000, g: 0, q: 0.71, slope: 12 }] }) },
  comp: { name: 'Glue Comp', blurb: 'Compressor', cls: CompDev,
    def: () => ({ thresh: -18, ratio: 4, attack: 10, release: 120, knee: 6, makeup: 3, mix: 1 }),
    params: [K('thresh', 'Thresh', -60, 0, { fmt: fDb }), K('ratio', 'Ratio', 1, 20, { fmt: v => v.toFixed(1) + ':1' }), K('attack', 'Attack', 0.1, 100, { scale: 'log', fmt: fMs }), K('release', 'Release', 10, 1000, { scale: 'log', fmt: fMs }), K('knee', 'Knee', 0, 30, { fmt: fDb }), K('makeup', 'Makeup', 0, 24, { fmt: fDb }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  sat: { name: 'Scorch', blurb: 'Saturation', cls: SatDev,
    def: () => ({ style: 'Tube', drive: 8, tone: 0, lowcut: 20, punish: false, mix: 1, out: 0 }),
    params: [SEL('style', 'Style', ['Tube', 'Tape', 'Transistor', 'Fold', 'Crush']), K('drive', 'Drive', 0, 36, { fmt: fDb }), K('tone', 'Tone', -1, 1, { fmt: v => v < -0.02 ? 'Dark ' + Math.round(-v * 100) : v > 0.02 ? 'Bright ' + Math.round(v * 100) : 'Flat' }), K('lowcut', 'Low cut', 20, 800, { scale: 'log', fmt: fHz }), TOG('punish', 'Punish +20'), K('mix', 'Mix', 0, 1, { fmt: fPct }), K('out', 'Output', -24, 12, { fmt: fDb })] },
  tape: { name: 'Driftline', blurb: 'Tape echo', cls: TapeDev,
    def: () => ({ sync: true, div: '1/8D', ms: 350, fb: 0.45, sat: 8, wow: 0.3, flutter: 0.3, lowcut: 150, highcut: 4500, spread: 0.4, mix: 0.3 }),
    params: [TOG('sync', 'Sync'), SEL('div', 'Time', DIV_OPTS), K('ms', 'Time ms', 10, 2000, { scale: 'log', fmt: fMs }), K('fb', 'Feedback', 0, 1.05, { fmt: fPct }), K('sat', 'Saturate', 0, 24, { fmt: fDb }), K('wow', 'Wow', 0, 1, { fmt: fPct }), K('flutter', 'Flutter', 0, 1, { fmt: fPct }), K('lowcut', 'Low cut', 20, 2000, { scale: 'log', fmt: fHz }), K('highcut', 'High cut', 800, 18000, { scale: 'log', fmt: fHz }), K('spread', 'Spread', 0, 1, { fmt: fPct }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  delay: { name: 'Echo Pair', blurb: 'Stereo delay', cls: DelayDev,
    def: () => ({ sync: true, divL: '1/8', divR: '1/4', msL: 250, msR: 375, ping: true, fb: 0.4, freq: 1500, width: 0.6, mix: 0.3 }),
    params: [TOG('sync', 'Sync'), SEL('divL', 'Left', DIV_OPTS), SEL('divR', 'Right', DIV_OPTS), K('msL', 'Left ms', 5, 2000, { scale: 'log', fmt: fMs }), K('msR', 'Right ms', 5, 2000, { scale: 'log', fmt: fMs }), TOG('ping', 'Ping-pong'), K('fb', 'Feedback', 0, 1, { fmt: fPct }), K('freq', 'Filter', 100, 12000, { scale: 'log', fmt: fHz }), K('width', 'Width', 0, 1, { fmt: fPct }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  verb: { name: 'Space', blurb: 'Reverb', cls: VerbDev,
    def: () => ({ decay: 2.4, predelay: 18, size: 0.6, damp: 5000, lowcut: 180, width: 1, mix: 0.3 }),
    params: [K('decay', 'Decay', 0.2, 12, { scale: 'log', fmt: fS }), K('predelay', 'Pre-delay', 0, 250, { fmt: fMs }), K('size', 'Size', 0, 1, { fmt: fPct }), K('damp', 'Damping', 800, 18000, { scale: 'log', fmt: fHz }), K('lowcut', 'Low cut', 20, 1500, { scale: 'log', fmt: fHz }), K('width', 'Width', 0, 1, { fmt: fPct }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  filter: { name: 'Sweep', blurb: 'Auto filter', cls: FilterDev,
    def: () => ({ type: 'lowpass', cutoff: 2000, res: 2, steep: false, shape: 'sine', sync: true, div: '1/2', rate: 1, depth: 0 }),
    params: [SEL('type', 'Type', ['lowpass', 'highpass', 'bandpass', 'notch']), K('cutoff', 'Cutoff', 30, 18000, { scale: 'log', fmt: fHz }), K('res', 'Reso', 0.3, 18, { fmt: v => v.toFixed(1) }), TOG('steep', '24 dB'), SEL('shape', 'LFO', ['sine', 'triangle', 'square', 'sawtooth']), TOG('sync', 'Sync'), SEL('div', 'Rate', DIV_OPTS), K('rate', 'Rate Hz', 0.05, 20, { scale: 'log', fmt: v => v.toFixed(2) + 'Hz' }), K('depth', 'Depth', 0, 4, { fmt: v => v.toFixed(1) + ' oct' })] },
  tune: { name: 'Truepitch', blurb: 'Pitch correction', cls: TuneDev, wide: true,
    def: () => ({ mode: 'correct', follow: true, root: 9, scale: 'minor', speed: 20, semis: 0, fine: 0, mix: 1 }),
    params: [SEL('mode', 'Mode', ['correct', 'robot', 'shift']), TOG('follow', 'Use song key'), SEL('root', 'Key', PC.map((n, i) => [i, n])), SEL('scale', 'Scale', Object.keys(SCALES)), K('speed', 'Retune', 0, 400, { fmt: v => Math.round(v) + 'ms' }), K('semis', 'Shift', -12, 12, { step: 1, fmt: v => (v > 0 ? '+' : '') + Math.round(v) + ' st' }), K('fine', 'Fine', -100, 100, { fmt: v => Math.round(v) + 'c' }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  utility: { name: 'Utility', blurb: 'Gain, width, mono', cls: UtilDev,
    def: () => ({ gain: 0, width: 1, mono: false, invL: false, invR: false, pan: 0, mute: false }),
    params: [K('gain', 'Gain', -36, 24, { fmt: fDb }), K('width', 'Width', 0, 2, { fmt: fPct }), TOG('mono', 'Mono'), K('pan', 'Pan', -1, 1, { fmt: v => Math.abs(v) < 0.01 ? 'C' : Math.round(Math.abs(v) * 50) + (v < 0 ? 'L' : 'R') }), TOG('invL', 'Phase L'), TOG('invR', 'Phase R'), TOG('mute', 'Mute')] },
  gate: { name: 'Gate', blurb: 'Noise gate', cls: GateDev,
    def: () => ({ thresh: -40, attack: 0.5, hold: 30, release: 120, range: -60, flip: false }),
    params: [K('thresh', 'Thresh', -80, 0, { fmt: fDb }), K('attack', 'Attack', 0.05, 50, { scale: 'log', fmt: fMs }), K('hold', 'Hold', 0, 500, { fmt: fMs }), K('release', 'Release', 5, 2000, { scale: 'log', fmt: fMs }), K('range', 'Floor', -80, 0, { fmt: fDb }), TOG('flip', 'Flip')] },
  chorus: { name: 'Ensemble', blurb: 'Chorus', cls: ChorusDev,
    def: () => ({ rate: 0.8, depth: 0.5, delay: 12, fb: 0, width: 0.8, mix: 0.5 }),
    params: [K('rate', 'Rate', 0.05, 8, { scale: 'log', fmt: v => v.toFixed(2) + 'Hz' }), K('depth', 'Depth', 0, 1, { fmt: fPct }), K('delay', 'Delay', 2, 40, { fmt: fMs }), K('fb', 'Feedback', 0, 0.9, { fmt: fPct }), K('width', 'Width', 0, 1, { fmt: fPct }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  phaser: { name: 'Phase Flange', blurb: 'Phaser / flanger', cls: PhaserDev,
    def: () => ({ mode: 'phaser', freq: 600, delay: 3, rate: 0.4, sync: false, div: '1/1', depth: 0.6, fb: 0.4, mix: 0.5 }),
    params: [SEL('mode', 'Mode', ['phaser', 'flanger']), K('freq', 'Center', 100, 6000, { scale: 'log', fmt: fHz }), K('delay', 'Delay', 0.5, 15, { fmt: fMs }), TOG('sync', 'Sync'), SEL('div', 'Rate', DIV_OPTS), K('rate', 'Rate Hz', 0.02, 10, { scale: 'log', fmt: v => v.toFixed(2) + 'Hz' }), K('depth', 'Depth', 0, 1, { fmt: fPct }), K('fb', 'Feedback', -0.95, 0.95, { fmt: fPct }), K('mix', 'Mix', 0, 1, { fmt: fPct })] },
  autopan: { name: 'Auto Pan', blurb: 'Pan / tremolo', cls: PanDev,
    def: () => ({ mode: 'pan', shape: 'sine', sync: true, div: '1/4', rate: 2, amount: 0.6 }),
    params: [SEL('mode', 'Mode', ['pan', 'tremolo']), SEL('shape', 'Shape', ['sine', 'triangle', 'square', 'sawtooth']), TOG('sync', 'Sync'), SEL('div', 'Rate', DIV_OPTS), K('rate', 'Rate Hz', 0.05, 20, { scale: 'log', fmt: v => v.toFixed(2) + 'Hz' }), K('amount', 'Amount', 0, 1, { fmt: fPct })] },
  plugin: { name: 'Plug-in', blurb: 'Not loaded', cls: PlugDev, hidden: true, def: () => ({ name: 'Plug-in', format: 'VST', role: 'effect' }), params: [] },
  limit: { name: 'Ceiling', blurb: 'Limiter', cls: LimitDev,
    def: () => ({ gain: 0, ceiling: -0.5, release: 80 }),
    params: [K('gain', 'Gain', 0, 18, { fmt: fDb }), K('ceiling', 'Ceiling', -12, 0, { fmt: fDb }), K('release', 'Release', 10, 600, { scale: 'log', fmt: fMs })] },
};
const DEV_RT = new Map();
function newDevice(type, p) { return { id: uid(), type, on: true, p: p || DEVICES[type].def() }; }
function devRT(d) { let r = DEV_RT.get(d.id); if (!r) { r = new DEVICES[d.type].cls(d); DEV_RT.set(d.id, r); } return r; }
