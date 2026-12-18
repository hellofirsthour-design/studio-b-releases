/* ============ Chord Reader: reads the key, the chords and the melody notes in a sample or audio clip ============
   How it listens: for every beat it measures how much of each of the 12 notes is sounding (a chroma, from a log-frequency
   spectrum), and a separate one for the bass. Each beat is scored against chord shapes (major, minor, 7ths, sus, dim, add9),
   a key is found from the whole sample, and the chords are smoothed with a Viterbi pass so they change on beats and bar lines
   rather than flickering. The lowest strong note gives slash chords (C/E). Each chord gets a confidence, so the ones worth
   checking by ear stand out. The melody comes from the pitch tracker the "convert melody" tool uses. */

const CR_Q = [
  ['', [0, 4, 7]], ['m', [0, 3, 7]], ['7', [0, 4, 7, 10]], ['maj7', [0, 4, 7, 11]], ['m7', [0, 3, 7, 10]],
  ['sus2', [0, 2, 7]], ['sus4', [0, 5, 7]], ['dim', [0, 3, 6]], ['m7b5', [0, 3, 6, 10]], ['add9', [0, 2, 4, 7]],
];
const CR_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], CR_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
// flat keys are spelled with flats (Bb, Eb...), the rest with sharps
const crNames = (root, mode) => ((mode === 'minor' ? [2, 7, 0, 5, 10, 3, 8] : [5, 10, 3, 8, 1, 6]).includes(root) ? CR_FLAT : CR_SHARP);
const CR_MAJ = [0, 2, 4, 5, 7, 9, 11], CR_MIN = [0, 2, 3, 5, 7, 8, 10];

// chroma of one stretch of audio: treble (110 Hz - 5 kHz) and bass (40 - 260 Hz)
function crChroma(x, sr, a, b) {
  // the same stretch of time (~0.19 s) at any sample rate: 4096 at 22.05 kHz, 8192 at 44.1/48 kHz, 16384 at 96 kHz
  const N = 2 ** Math.round(Math.log2(sr * 0.186)), hop = N / 4, w = hann(N), re = new Float32Array(N), im = new Float32Array(N), tr = new Float64Array(12), bs = new Float64Array(12), lo = new Float64Array(12);
  const i0 = Math.max(0, Math.floor(a * sr)), i1 = Math.min(x.length, Math.floor(b * sr)); let frames = 0, energy = 0;
  for (let s = i0; s < Math.max(i0 + 1, i1 - N / 2); s += hop) {
    for (let i = 0; i < N; i++) { const v = x[s + i] || 0; re[i] = v * w[i]; im[i] = 0; energy += v * v; } fft(re, im); frames++;
    for (let k = 4; k < N / 2; k++) {
      const f = k * sr / N; if (f < 40 || f > 5000) continue;
      const m = Math.log1p(60 * Math.hypot(re[k], im[k]) / N), midi = 69 + 12 * Math.log2(f / 440), near = Math.round(midi), d = midi - near;
      if (Math.abs(d) > 0.35) continue; const wt = Math.cos(Math.PI * d) ** 2, pc = ((near % 12) + 12) % 12;
      if (f >= 110) tr[pc] += m * wt; if (f < 260) bs[pc] += m * wt;
    }
    // the bass note: the lowest strong peak under 260 Hz (its overtones are higher, so they do not count)
    { const k0 = Math.ceil(40 * N / sr), k1 = Math.floor(260 * N / sr); let mx = 0; for (let k = k0; k <= k1; k++) mx = Math.max(mx, Math.hypot(re[k], im[k]));
      if (mx > 0) for (let k = k0 + 1; k < k1; k++) { const a0 = Math.hypot(re[k - 1], im[k - 1]), a1 = Math.hypot(re[k], im[k]), a2 = Math.hypot(re[k + 1], im[k + 1]);
        if (a1 > mx * 0.35 && a1 >= a0 && a1 >= a2) { const pc = ((Math.round(69 + 12 * Math.log2(k * sr / N / 440)) % 12) + 12) % 12; lo[pc] += a1 / N; break; } } }
  }
  return { tr, bs, lo, rms: frames ? Math.sqrt(energy / (frames * N)) : 0 };
}
const crNorm = v => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map(x => x / s); };
// A chord shape includes what its notes' overtones add (a played A also sounds an E): without this, plain triads read as 7th chords.
const CR_HARM = [[0, 1], [0, 0.6], [7, 0.45], [0, 0.32], [4, 0.24], [7, 0.18], [10, 0.1]];
function crTemplate(tones) { const t = new Float64Array(12); tones.forEach((p, i) => { const w = i === 0 ? 1.1 : i === 1 ? 1 : i === 2 ? 0.85 : 0.8; CR_HARM.forEach(([iv, h]) => (t[(p + iv) % 12] += w * h)); }); return crNorm(t); }
const CR_T = CR_Q.map(([q, tones]) => crTemplate(tones));
function crKey(total) {
  const corr = (prof, r) => { let ma = 0, mb = 0; for (let i = 0; i < 12; i++) { ma += total[(i + r) % 12]; mb += prof[i]; } ma /= 12; mb /= 12; let n = 0, da = 0, db = 0; for (let i = 0; i < 12; i++) { const a = total[(i + r) % 12] - ma, b = prof[i] - mb; n += a * b; da += a * a; db += b * b; } return n / Math.sqrt(da * db || 1); };
  let best = { root: 0, mode: 'major', score: -2 }; for (let r = 0; r < 12; r++) { const a = corr(KS_MAJ, r), b = corr(KS_MIN, r); if (a > best.score) best = { root: r, mode: 'major', score: a }; if (b > best.score) best = { root: r, mode: 'minor', score: b }; }
  return best;
}
// scores of every chord (12 roots x qualities) for one beat
function crScores(ch, key, bass) {
  const bmax = bass ? Math.max(1e-9, ...bass) : 0, v = crNorm(ch), sc = key ? (key.mode === 'minor' ? CR_MIN : CR_MAJ).map(s => (s + key.root) % 12) : null, out = new Float64Array(12 * CR_Q.length);
  for (let r = 0; r < 12; r++) for (let q = 0; q < CR_Q.length; q++) {
    const t = CR_T[q]; let d = 0; for (let i = 0; i < 12; i++) d += v[(i + r) % 12] * t[i];
    const tones = CR_Q[q][1], extra = tones.length > 3 ? 0.012 : 0, inKey = sc && tones.every(p => sc.includes((p + r) % 12)) ? 0.02 : 0;
    const inBass = bass ? 0.06 * bass[r] / bmax + 0.02 * Math.max(...tones.slice(1).map(p => bass[(p + r) % 12])) / bmax : 0;   // the bass note says a lot about the root
    out[r * CR_Q.length + q] = d - extra + inKey + inBass - (q >= 5 ? 0.01 : 0);   // plain triads and 7ths before sus/dim/add9 when it is close
  }
  return out;
}
// Viterbi over beats: changing chord costs a little, less on a bar line; "no chord" for silent beats
function crSmooth(scores, quiet, beatsPerBar) {
  const S = 12 * CR_Q.length + 1, NC = S - 1, n = scores.length; if (!n) return [];
  const em = (k, s) => (quiet[k] ? (s === NC ? 1 : 0.2) : s === NC ? 0.25 : scores[k][s]);
  let prev = new Float64Array(S), back = []; for (let s = 0; s < S; s++) prev[s] = em(0, s);
  for (let k = 1; k < n; k++) {
    const pen = k % beatsPerBar === 0 ? 0.05 : k % 2 === 0 ? 0.09 : 0.13, cur = new Float64Array(S), bk = new Int16Array(S);
    let bi = 0; for (let s = 1; s < S; s++) if (prev[s] > prev[bi]) bi = s;
    for (let s = 0; s < S; s++) { const stay = prev[s], jump = prev[bi] - pen; if (stay >= jump) { cur[s] = stay + em(k, s); bk[s] = s; } else { cur[s] = jump + em(k, s); bk[s] = bi; } }
    back.push(bk); prev = cur;
  }
  let s = 0; for (let i = 1; i < S; i++) if (prev[i] > prev[s]) s = i;
  const path = new Array(n); path[n - 1] = s; for (let k = n - 2; k >= 0; k--) { s = back[k][s]; path[k] = s; }
  return path;
}

/* analyse: { buf, beats: [seconds of each beat start] , end, beatsPerBar } -> { key, chords: [{ beat, beats, root, q, sym, tones, bass, conf }], melody } */
function chordRead(o) {
  const x = monoOf(o.buf), sr = o.buf.sampleRate, B = o.beats, bpb = o.beatsPerBar || 4, per = [];
  for (let k = 0; k < B.length; k++) per.push(crChroma(x, sr, B[k], k + 1 < B.length ? B[k + 1] : o.end));
  const loud = Math.max(1e-6, ...per.map(p => p.rms)), quiet = per.map(p => p.rms < loud * 0.04 || p.tr.every(v => v < 1e-6));
  const total = new Float64Array(12); per.forEach((p, k) => { if (!quiet[k]) p.tr.forEach((v, i) => (total[i] += v)); });
  const key = crKey(total);
  const scores = per.map(p => crScores(p.tr, key, p.bs)), path = crSmooth(scores, quiet, bpb), NC = 12 * CR_Q.length;
  const chords = []; let k = 0;
  while (k < path.length) {
    let e = k; while (e + 1 < path.length && path[e + 1] === path[k]) e++;
    const s = path[k];
    if (s !== NC) {
      // within one chord, a change of bass note that lasts 2+ beats starts a new (slash) chord
      const bq = i => { const b = per[i].lo; let m = 0; for (let j = 1; j < 12; j++) if (b[j] > b[m]) m = j; return b[m] > 1e-6 ? m : -1; };
      let cut = -1; for (let i = k + 2; i <= e - 1; i++) if (bq(i) !== bq(k) && bq(i) === bq(i + 1) && bq(i - 1) === bq(k) && bq(i) >= 0) { cut = i; break; }
      if (cut > 0) { e = cut - 1; }
      const r = Math.floor(s / CR_Q.length), q = s % CR_Q.length, names = crNames(key.root, key.mode), tones = CR_Q[q][1].map(t => (t + r) % 12);
      const bass = new Float64Array(12); let mean = 0, margin = 0;
      for (let i = k; i <= e; i++) { per[i].lo.forEach((v, j) => (bass[j] += v)); const sc = scores[i], best = sc[s]; mean += best; let second = -9; for (let j = 0; j < sc.length; j++) if (j !== s && Math.floor(j / CR_Q.length) !== r && sc[j] > second) second = sc[j]; margin += best - second; }
      mean /= e - k + 1; margin /= e - k + 1;
      let bp = 0; for (let j = 1; j < 12; j++) if (bass[j] > bass[bp]) bp = j;
      const slash = bp !== r && tones.includes(bp) && bass[bp] > bass[r] * 1.5 && bass[bp] > 0 ? bp : null;   // a chord tone that is clearly the lowest note
      const sym = names[r] + CR_Q[q][0] + (slash != null ? '/' + names[slash] : '');
      chords.push({ beat: k, beats: e - k + 1, root: r, q: CR_Q[q][0], tones, bass: slash != null ? slash : r, sym, conf: +clamp((mean - 0.62) / 0.3 * 0.6 + margin / 0.12 * 0.4, 0, 1).toFixed(2) });
    }
    k = e + 1;
  }
  // relative major / minor share every note: decide by which tonic chord the music sits on more (first and last chord count extra)
  { const maj = key.mode === 'major' ? key.root : (key.root + 3) % 12, min = (maj + 9) % 12; let a = 0, b2 = 0;
    chords.forEach((c, i) => { const w = c.beats * (i === 0 || i === chords.length - 1 ? 1.5 : 1); if (c.root === maj && !c.q.startsWith('m')) a += w; if (c.root === min && c.q.startsWith('m') && !c.q.startsWith('maj')) b2 += w; });
    if (b2 > a && key.mode === 'major') { key.root = min; key.mode = 'minor'; } else if (a > b2 && key.mode === 'minor') { key.root = maj; key.mode = 'major'; } }
  return { key: { root: key.root, mode: key.mode, name: crNames(key.root, key.mode)[key.root] + (key.mode === 'minor' ? ' minor' : ' major'), score: +key.score.toFixed(2) }, chords };
}
// The top line: in each short frame, the highest strong note that is not an overtone of a lower one (its half, third or
// quarter is not also a strong peak). Notes held for a moment become the melody. Works on chords, where a single-note pitch
// tracker would follow the bass.
function chordReadMelody(buf, a, b, beatAt) {
  const x = monoOf(buf), sr = buf.sampleRate, N = 4096, hop = 1024, w = hann(N), re = new Float32Array(N), im = new Float32Array(N), fr = [];
  const k0 = Math.ceil(180 * N / sr), k1 = Math.floor(1600 * N / sr), kh = Math.floor(5000 * N / sr);
  for (let s0 = Math.floor(a * sr); s0 + N < Math.min(x.length, b * sr); s0 += hop) {
    let e = 0; for (let i = 0; i < N; i++) { const v = x[s0 + i]; re[i] = v * w[i]; im[i] = 0; e += v * v; } fft(re, im);
    const mag = k => Math.hypot(re[k], im[k]); let mx = 0; for (let k = k0; k <= k1; k++) mx = Math.max(mx, mag(k));
    const peaks = []; for (let k = k0 + 1; k < k1; k++) { const m = mag(k); if (m > mx * 0.12 && m >= mag(k - 1) && m >= mag(k + 1)) peaks.push({ k, m }); }
    // an overtone is much quieter than the note that makes it: a peak only counts as one if a note below is clearly stronger
    const louder = (f, m) => peaks.some(p => Math.abs(p.k * sr / N - f) < Math.max(6, f * 0.03) && p.m > m * 2.2);
    // salience: a real note carries its own overtones (2f, 3f); an overtone of a lower note mostly does not
    const at = f => { const k = Math.round(f * N / sr); return k > 0 && k < kh ? Math.max(mag(k - 1), mag(k), mag(k + 1)) : 0; };
    const sal = f => at(f) + 0.5 * at(2 * f) + 0.33 * at(3 * f), sals = peaks.map(p => sal(p.k * sr / N)), smax = Math.max(1e-9, ...sals);
    let top = null; for (let i = peaks.length - 1; i >= 0; i--) { const f = peaks[i].k * sr / N, m = peaks[i].m; if (m < mx * 0.15 || sals[i] < smax * 0.4) continue; if (louder(f / 2, m) || louder(f / 3, m) || louder(f / 4, m)) continue; top = f; break; }
    fr.push({ t: (s0 + N / 2) / sr, midi: top ? Math.round(69 + 12 * Math.log2(top / 440)) : null, rms: Math.sqrt(e / N) });
  }
  // smooth over ~0.1 s (median of 5 frames): the bright click at a note's start is not a melody note
  const med = fr.map((f, i) => { const w = fr.slice(Math.max(0, i - 2), i + 3).map(q => q.midi).filter(v => v != null).sort((p, q) => p - q); return w.length >= 3 ? w[w.length >> 1] : null; });
  fr.forEach((f, i) => (f.midi = med[i]));
  const loud = Math.max(1e-6, ...fr.map(f => f.rms)), out = []; let cur = null;
  const close = i => { if (cur && fr[i - 1].t - cur.t0 >= 0.1) out.push({ p: cur.p, s: beatAt(cur.t0), e: beatAt(fr[i - 1].t + hop / sr) }); cur = null; };
  fr.forEach((f, i) => { const m = f.rms < loud * 0.05 ? null : f.midi; if (m == null) return close(i); if (cur && Math.abs(cur.p - m) === 0) return; if (cur && i - cur.i < 2) { cur.p = m; return; } close(i); cur = { p: m, t0: f.t, i }; }); close(fr.length);
  // a short note an octave above the next one is the bright attack of that note, not a melody note
  return out.filter((n, i) => { const nx = out[i + 1]; return !(nx && n.p - nx.p === 12 && n.e - n.s < 0.75 && nx.s - n.e < 0.3); });
}

/* ---------- the window ---------- */
const CR = { src: null, res: null, melody: null };
// a source: an audio clip on the timeline (beats follow the song) or a sample (beats from its own tempo)
function crSourceFromClip(c) {
  const s = SAMPLES.get(c.sampleId); if (!s) return null; const beats = [], [a, b] = clipSecRange(c);
  for (let p = c.offset; p < c.offset + c.len - 1e-6; p += BEAT()) beats.push(srcSecAt(c, p));
  return { name: c.name, buf: s.buf, beats, end: b, start: a, bpm: bpmAt(c.start), clip: c, beatsPerBar: SIG()[0], beatAt: sec => (clipPosOfSec(c, sec) - c.start) / BEAT() };
}
function crSourceFromSample(sid, bpmOverride) {
  const s = SAMPLES.get(sid); if (!s) return null;
  // sample packs usually put the tempo in the name ("Keys 92 BPM", "loop_140bpm"): trust that over detection
  const nm = String(s.name || ''), ok = v => v >= 60 && v <= 200, tag = nm.match(/(\d{2,3}(?:\.\d)?)\s*bpm/i), named = tag && ok(+tag[1]) ? +tag[1] : ([...nm.matchAll(/(?:^|[\s_\-])(\d{2,3})(?=$|[\s_\-])/g)].map(x => +x[1]).find(ok) || null);
  const bpm = bpmOverride || named || s.bpm || S.bpm, x = monoOf(s.buf), sr = s.buf.sampleRate;
  let on = 0, pk = 0; for (let i = 0, n = Math.min(x.length, sr * 30); i < n; i++) { const v = x[i] < 0 ? -x[i] : x[i]; if (v > pk) pk = v; } const thr = pk * 0.05; while (on < x.length && Math.abs(x[on]) < thr) on++;
  const t0 = on / sr, sec = 60 / bpm, beats = []; for (let t = t0; t < s.buf.duration - sec * 0.25; t += sec) beats.push(t);
  return { name: s.name, buf: s.buf, beats, end: s.buf.duration, start: t0, bpm, sid, beatsPerBar: SIG()[0], beatAt: t => (t - t0) / sec };
}
function chordReaderOpen(src) {
  if (src) CR.tracks = {};   // a new source makes new tracks
  let m = $('#chordReader'); if (!m) { m = document.createElement('div'); m.id = 'chordReader'; m.className = 'modal'; document.body.appendChild(m); }
  m.hidden = false; if (src) { CR.src = src; CR.res = null; CR.melody = null; }
  if (CR.src && !CR.res) {
    m.innerHTML = '<div class="sheet creader"><h2>Chord Reader</h2><p class="muted">Listening…</p></div>';
    setTimeout(() => { try { CR.res = chordRead(CR.src); CR.melody = chordReadMelody(CR.src.buf, CR.src.start, CR.src.end, CR.src.beatAt); } catch (e) { CR.res = { error: e.message }; } crRender(m); }, 30);
  } else crRender(m);
}
function crRender(m) {
  const r = CR.res, src = CR.src;
  const drop = `<div class="crdrop" id="crDrop">Drop a sample or audio file here, or right-click a clip and choose <b>Read chords and notes</b>.</div>`;
  if (!src || !r) { m.innerHTML = `<div class="sheet creader"><h2>Chord Reader</h2>${drop}<div class="btns"><button class="btn big" id="crClose">Close</button></div></div>`; crBind(m); return; }
  if (r.error) { m.innerHTML = `<div class="sheet creader"><h2>Chord Reader</h2><p>That could not be read: ${esc(r.error)}</p>${drop}<div class="btns"><button class="btn big" id="crClose">Close</button></div></div>`; crBind(m); return; }
  const names = crNames(r.key.root, r.key.mode), total = src.beats.length || 1, span = r.chords.reduce((m, c) => Math.max(m, c.beat + c.beats), 0) || total, bars = Math.max(1, Math.ceil(span / (src.beatsPerBar || 4) - 0.01));
  const mel = (CR.melody || []).map(n => names[n.p % 12] + (Math.floor(n.p / 12) - 1)).slice(0, 48);
  const confWord = c => (c >= 0.66 ? 'sure' : c >= 0.33 ? 'likely' : 'check by ear');
  m.innerHTML = `<div class="sheet creader"><h2>Chord Reader</h2>
    <div class="crhead"><div><span class="lab">Source</span><b>${esc(src.name)}</b></div><div><span class="lab">Key</span><b>${esc(r.key.name)}</b></div><div><span class="lab">Tempo</span><b>${src.sid ? `<input id="crBpm" class="crbpm" type="number" min="40" max="240" step="0.1" value="${+src.bpm.toFixed(1)}" title="The sample's tempo. If it was read wrong, type the right one and the chords are read again.">` : Math.round(src.bpm)} BPM ${src.sid ? '<button class="btn ghostb tiny" id="crHalf" title="The tempo was read double: halve it">½×</button><button class="btn ghostb tiny" id="crDouble" title="The tempo was read half: double it">2×</button>' : ''}</b></div><div><span class="lab">Length</span><b>${bars} bar${bars === 1 ? '' : 's'}</b></div></div>
    <canvas class="crwave" id="crWave"></canvas>
    <div class="crline">${r.chords.map((c, i) => `<button class="crch" data-ci="${i}" style="left:${(c.beat / total * 100).toFixed(3)}%;width:${(c.beats / total * 100).toFixed(3)}%" title="${esc(c.sym)}: ${c.tones.map(t => names[t]).join(' ')} · ${confWord(c.conf)}. Click to hear this part; Alt-click to hear the chord."><b>${esc(c.sym)}</b><i style="width:${Math.round(c.conf * 100)}%"></i></button>`).join('')}</div>
    <div class="crlist">${r.chords.length ? r.chords.map((c, i) => `<div class="crrow" data-ci="${i}"><span class="crbar">Bar ${Math.floor(c.beat / src.beatsPerBar) + 1}.${(c.beat % src.beatsPerBar) + 1}</span><b>${esc(c.sym)}</b><span class="crnotes">${c.tones.map(t => names[t]).join(' · ')}</span><span class="crconf c${c.conf >= 0.66 ? 3 : c.conf >= 0.33 ? 2 : 1}">${confWord(c.conf)}</span><button class="btn ghostb tiny" data-hear="${i}" title="Hear the chord">♪</button></div>`).join('') : '<p class="muted">No chords found: it may be drums, a single note line, or very quiet.</p>'}</div>
    <p class="small"><span class="lab">Top notes (approximate)</span> ${mel.length ? esc(mel.join('  ')) + (CR.melody.length > 48 ? '  …' : '') : '<span class="muted">no single melody line stands out</span>'}</p>
    ${drop}
    <div class="btns"><button class="btn prim" id="crChords" ${r.chords.length ? '' : 'disabled'}>Make chord clip</button><button class="btn" id="crBass" ${r.chords.length ? '' : 'disabled'}>Make bass line</button><button class="btn" id="crMel" ${(CR.melody || []).length ? '' : 'disabled'}>Make melody clip</button><button class="btn" id="crWriter" ${r.chords.length ? '' : 'disabled'} title="Open the Writer on these chords: write a new melody or bass over them">Send to Writer</button><span class="spacer"></span><button class="btn big" id="crClose">Close</button></div></div>`;
  crBind(m); crDrawWave();
}
function crDrawWave() {
  const cv = $('#crWave'); if (!cv || !CR.src) return; const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr); const x = CR.src.buf.getChannelData(0), sr = CR.src.buf.sampleRate, a = CR.src.start, b = CR.src.end;
  g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#f2b544';
  for (let px = 0; px < W; px++) { const i0 = Math.floor((a + (b - a) * px / W) * sr), i1 = Math.floor((a + (b - a) * (px + 1) / W) * sr); let m = 0; for (let i = i0; i < i1; i += 8) m = Math.max(m, Math.abs(x[i] || 0)); const h = Math.max(1, m * (H - 4)); g.fillRect(px, (H - h) / 2, 1, h); }
  const total = CR.src.beats.length, bpb = CR.src.beatsPerBar || 4; g.fillStyle = 'rgba(255,255,255,.18)'; for (let k = 0; k <= total; k += bpb) g.fillRect(Math.round(k / total * W), 0, 1, H);
}
let crPlaying = null;
function crHear(i, chordOnly) {
  const c = CR.res.chords[i], src = CR.src; if (!c) return; if (LIVE_CTX.state !== 'running') LIVE_CTX.resume();
  if (crPlaying) { try { crPlaying.stop(); } catch (e) { } crPlaying = null; }
  const now = LIVE_CTX.currentTime + 0.03, g = LIVE_CTX.createGain(); g.connect(M.cue);
  if (chordOnly) { // a soft electric-piano voicing of the chord, bass note under it
    const notes = [36 + c.bass, ...c.tones.map(t => 60 + ((t - 0 + 12) % 12) - (t > 7 ? 12 : 0))];
    g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.18, now + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, now + 1.6);
    notes.forEach(p => { const o = LIVE_CTX.createOscillator(); o.type = 'triangle'; o.frequency.value = 440 * Math.pow(2, (p - 69) / 12); o.connect(g); o.start(now); o.stop(now + 1.7); crPlaying = o; });
    return;
  }
  const t0 = src.beats[c.beat], t1 = c.beat + c.beats < src.beats.length ? src.beats[c.beat + c.beats] : src.end, s = LIVE_CTX.createBufferSource(); s.buffer = src.buf; s.connect(g); g.gain.value = 0.9; s.start(now, t0, Math.max(0.05, t1 - t0)); crPlaying = s;
}
// MIDI from the reading: voice-led chords, a bass line on the roots (or slash notes), the melody
function crChordNotes(withBass) {
  const notes = []; let prev = null;
  CR.res.chords.forEach(c => { const v = voiceLead(c.tones, prev, 60); prev = v; const s = c.beat * BEAT(), l = c.beats * BEAT(); v.forEach(p => notes.push({ p, s, l, v: 0.78, c: 1 })); if (withBass) notes.push({ p: 36 + c.bass, s, l, v: 0.8, c: 1 }); });
  return notes;
}
// each part gets its own track with a fitting sound (keys, bass, lead); making it again replaces that clip
const CR_SOUND = { chords: ['Suitcase EP', 'Keys & Piano'], bass: ['Sub Bass', 'Bass & 808'], melody: ['Soft Lead', 'Leads'] };
async function crTrack(kind) {
  const keep = CR.tracks && CR.tracks[kind] && S.tracks.find(t => t.id === CR.tracks[kind]); if (keep) return keep;
  const [want, cat] = CR_SOUND[kind], name = soundByName(want) ? want : (SOUNDS.find(x => x.cat === cat && !x.pack) || {}).name;
  const before = new Set(S.tracks.map(t => t.id)); await addSound(name, null); const t = S.tracks.find(x => !before.has(x.id));
  CR.tracks = CR.tracks || {}; if (t) CR.tracks[kind] = t.id; return t;
}
async function crMake(kind) {
  const r = CR.res, src = CR.src, bpb = src.beatsPerBar || 4, last = r.chords.reduce((m, c) => Math.max(m, c.beat + c.beats), 0) || src.beats.length, bars = Math.max(1, Math.ceil(last / bpb - 0.01));
  let notes;
  if (kind === 'chords') notes = crChordNotes(false);
  else if (kind === 'bass') notes = r.chords.map(c => ({ p: 36 + c.bass, s: c.beat * BEAT(), l: c.beats * BEAT(), v: 0.85, c: 1 }));
  else notes = (CR.melody || []).map(n => ({ p: n.p, s: Math.max(0, Math.round(n.s * BEAT() * 4) / 4), l: Math.max(0.25, Math.round((n.e - n.s) * BEAT() * 4) / 4), v: 0.8, c: 1 }));
  const t = await crTrack(kind); if (!t) return;
  pushUndo('Chord Reader');
  // on the timeline the new clip lines up with the audio clip it came from; otherwise it goes at the insert marker
  const keepIns = V.insert; if (src.clip) V.insert = src.clip.start;
  const c = placeClip(t, notes, bars, src.name + (kind === 'chords' ? ' chords' : kind === 'bass' ? ' bass' : ' melody'), 'reader-' + kind);
  V.insert = keepIns; toast(`Made a ${kind === 'chords' ? 'chord' : kind} clip on ${t.name}`);
  return c;
}
function crToWriter() {
  const r = CR.res; WR.prog = r.chords.map(c => ({ start: c.beat * BEAT(), len: c.beats * BEAT(), root: c.root, tones: c.tones, sym: c.sym }));
  S.root = r.key.root; S.scale = r.key.mode === 'minor' ? 'minor' : 'major'; $('#chordReader').hidden = true; writerOpen('melody');
}
function crBind(m) {
  const on = (id, fn) => { const e = $('#' + id, m); if (e) e.onclick = fn; };
  on('crClose', () => { m.hidden = true; if (crPlaying) { try { crPlaying.stop(); } catch (e) { } } });
  { const bi = $('#crBpm', m); if (bi) { bi.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') bi.blur(); }; bi.onchange = () => { const v = clamp(+bi.value || 0, 40, 240); if (v && CR.src) chordReaderOpen(crSourceFromSample(CR.src.sid, v)); }; } }
  on('crHalf', () => { const s0 = CR.src; chordReaderOpen(crSourceFromSample(s0.sid, s0.bpm / 2)); }); on('crDouble', () => { const s0 = CR.src; chordReaderOpen(crSourceFromSample(s0.sid, s0.bpm * 2)); });
  on('crChords', () => crMake('chords')); on('crBass', () => crMake('bass')); on('crMel', () => crMake('melody')); on('crWriter', crToWriter);
  m.querySelectorAll('.crch[data-ci]').forEach(b => (b.onclick = e => crHear(+b.dataset.ci, e.altKey)));
  m.querySelectorAll('[data-hear]').forEach(b => (b.onclick = e => { e.stopPropagation(); crHear(+b.dataset.hear, true); }));
  m.querySelectorAll('.crrow[data-ci]').forEach(r => (r.onclick = () => crHear(+r.dataset.ci, false)));
  m.onclick = e => { if (e.target === m) m.hidden = true; };
  const d = $('#crDrop', m); if (!d) return;
  d.ondragover = e => { e.preventDefault(); d.classList.add('over'); }; d.ondragleave = () => d.classList.remove('over');
  d.ondrop = async e => {
    e.preventDefault(); e.stopPropagation(); d.classList.remove('over'); const sid = e.dataTransfer.getData('sb/sample'), f = e.dataTransfer.files[0];
    let id = sid || null; if (!id && f) id = await loadAudioFile({ name: f.name, path: IS_DESKTOP && f.path ? f.path : null, data: await f.arrayBuffer() });
    if (id) chordReaderOpen(crSourceFromSample(id));
  };
}
