// Démarrage : logo KaneMode animé, calé sur le pic du son (son KaneMode synthétisé ou son perso), ou vidéo perso.
// Les mêmes sons servent à la mise en veille et au réveil.
import { t } from './i18n.js';
import { $, api, settings, saveSettings } from './core.js';
import { inputLock, padLive } from './nav.js';
import { chimeEnabled } from './sound-settings.js';

// ---------------------------------------------------------------- sons synthétisés
// Les sons sont calculés à l'avance (OfflineAudioContext) puis joués comme un fichier : leur pic est
// connu à l'échantillon près, et le logo peut s'y caler comme pour un son perso.
let ctx = null;
function audio() {
  if (!ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null; ctx = new AC(); }
  return ctx;
}
// Réverbération : bruit qui s'éteint, pour l'impression de grand espace
function reverb(ac, seconds = 3.4, decay = 2.8) {
  const len = Math.floor(ac.sampleRate * seconds), buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  const conv = ac.createConvolver();
  conv.buffer = buf;
  return conv;
}

/** Démarrage : instant de l'éclat (pic du son) et durée de la montée qui le précède. */
const BOOT_HIT = 1.35, BOOT_RISE = 0.5;
const LENGTH = { boot: 7.5, wake: 4, sleep: 3.6 };

/** Construit le son `kind` dans le contexte `ac` (temps réel ou hors ligne). */
function build(ac, kind) {
  const t0 = 0.02;
  const out = ac.createGain();
  const comp = ac.createDynamicsCompressor();
  out.connect(comp).connect(ac.destination);
  const rv = kind === 'boot' ? reverb(ac, 4.6, 3.1) : reverb(ac);
  const wet = ac.createGain(); wet.gain.value = kind === 'boot' ? 0.75 : 0.6; rv.connect(wet).connect(out);
  const dry = ac.createGain(); dry.gain.value = 0.75; dry.connect(out);
  const env = (g, start, attack, dur, peak) => {
    g.gain.setValueAtTime(0.0001, t0 + start);
    g.gain.exponentialRampToValueAtTime(peak, t0 + start + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
  };
  const route = (node, pan = 0) => {
    let n = node;
    if (ac.createStereoPanner) { const p = ac.createStereoPanner(); p.pan.value = pan; node.connect(p); n = p; }
    n.connect(dry); n.connect(rv);
  };
  const tone = (freq, start, dur, { type = 'sine', peak = 0.1, attack = 0.01, detune = 0, pan = 0 } = {}) => {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type; o.frequency.value = freq; o.detune.value = detune;
    env(g, start, attack, dur, peak);
    o.connect(g);
    route(g, pan);
    o.start(t0 + start); o.stop(t0 + start + dur + 0.05);
  };
  // Cloche : fondamentale + partiels inharmoniques qui s'éteignent plus vite
  const bell = (freq, start, dur, peak, pan = 0) => {
    tone(freq, start, dur, { peak, attack: 0.004, pan });
    tone(freq * 2.76, start, dur * 0.45, { peak: peak * 0.35, attack: 0.003, pan });
    tone(freq * 5.4, start, dur * 0.2, { peak: peak * 0.15, attack: 0.002, pan });
  };
  const whoosh = (start, dur, from, to, peak) => {
    const len = Math.floor(ac.sampleRate * dur), buf = ac.createBuffer(1, len, ac.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    const src = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
    src.buffer = buf; f.type = 'bandpass'; f.Q.value = 1.4;
    f.frequency.setValueAtTime(from, t0 + start); f.frequency.exponentialRampToValueAtTime(to, t0 + start + dur);
    env(g, start, dur * 0.7, dur, peak);
    src.connect(f).connect(g);
    route(g);
    src.start(t0 + start);
  };

  if (kind === 'boot') {
    // Façon console de salon des années 2000 : un souffle et une nappe grave, sombres, qui gonflent
    // jusqu'à un éclat grave et profond (le logo apparaît là), qui s'éteint dans une grande réverbération.
    const H = BOOT_HIT;
    whoosh(0, H + 0.08, 120, 2600, 0.26);                              // souffle qui monte
    const lp = ac.createBiquadFilter();                                 // nappe : le filtre s'ouvre jusqu'au pic
    lp.type = 'lowpass'; lp.Q.value = 3;
    lp.frequency.setValueAtTime(140, t0);
    lp.frequency.exponentialRampToValueAtTime(2800, t0 + H);
    lp.frequency.exponentialRampToValueAtTime(500, t0 + H + 3.2);
    const padGain = ac.createGain();
    padGain.gain.setValueAtTime(0.0001, t0);
    padGain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.35);
    padGain.gain.linearRampToValueAtTime(1, t0 + H);
    padGain.gain.exponentialRampToValueAtTime(0.0001, t0 + H + 4);
    lp.connect(padGain);
    route(padGain);
    for (const [f, d] of [[55, 0], [82.41, -6], [110, 6], [164.81, -4], [246.94, 4], [329.63, 0]]) {
      for (const det of [-9, 9]) {
        const o = ac.createOscillator(), g = ac.createGain();
        o.type = 'sawtooth'; o.frequency.value = f; o.detune.value = d + det;
        g.gain.value = f < 100 ? 0.05 : 0.022;
        o.connect(g).connect(lp);
        o.start(t0); o.stop(t0 + H + 4.1);
      }
    }
    // Impact grave et doux, sous l'éclat
    const kick = ac.createOscillator(), kg = ac.createGain();
    kick.frequency.setValueAtTime(92, t0 + H); kick.frequency.exponentialRampToValueAtTime(38, t0 + H + 0.6);
    env(kg, H, 0.012, 1.1, 0.3);
    kick.connect(kg); route(kg);
    kick.start(t0 + H); kick.stop(t0 + H + 1.2);
    // Éclat grave (sans notes aiguës) : un accord sombre qui s'ouvre d'un coup puis se referme,
    // et un souffle étouffé, pour que le pic se sente plus qu'il ne s'entende
    const bloom = ac.createBiquadFilter();
    bloom.type = 'lowpass'; bloom.Q.value = 1.5;
    bloom.frequency.setValueAtTime(260, t0 + H - 0.02);
    bloom.frequency.exponentialRampToValueAtTime(1600, t0 + H + 0.06);
    bloom.frequency.exponentialRampToValueAtTime(220, t0 + H + 2.6);
    const bloomGain = ac.createGain();
    env(bloomGain, H - 0.01, 0.03, 3.2, 0.9);
    bloom.connect(bloomGain);
    route(bloomGain);
    for (const [f, d] of [[55, 0], [110, -7], [110, 7], [164.81, 0], [220, -5]]) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'sawtooth'; o.frequency.value = f; o.detune.value = d;
      g.gain.value = f < 100 ? 0.09 : 0.045;
      o.connect(g).connect(bloom);
      o.start(t0 + H - 0.02); o.stop(t0 + H + 3.3);
    }
    const len = Math.floor(ac.sampleRate * 1.6), nbuf = ac.createBuffer(1, len, ac.sampleRate), nd = nbuf.getChannelData(0);
    for (let i = 0; i < len; i++) nd[i] = Math.random() * 2 - 1;
    const air = ac.createBufferSource(), airF = ac.createBiquadFilter(), airG = ac.createGain();
    air.buffer = nbuf; airF.type = 'lowpass'; airF.frequency.value = 900;
    env(airG, H, 0.01, 1.5, 0.28);
    air.connect(airF).connect(airG);
    route(airG);
    air.start(t0 + H);
  } else if (kind === 'wake') {
    whoosh(0, 0.5, 400, 4000, 0.12);
    tone(110, 0.05, 1.4, { type: 'triangle', peak: 0.04, attack: 0.35 });
    bell(1318.51, 0.3, 1.3, 0.07, -0.3);
    bell(1760, 0.42, 1.5, 0.07, 0.3);
  } else if (kind === 'sleep') {
    bell(1760, 0, 1.0, 0.06, 0.3);
    bell(1318.51, 0.14, 1.2, 0.06, -0.3);
    tone(110, 0.05, 1.2, { type: 'triangle', peak: 0.035, attack: 0.1 });
  }
}

// Garde-fou : aucune étape audio ou réseau du démarrage ne peut bloquer indéfiniment l'intro
const withTimeout = (promise, ms, fallback = null) => Promise.race([
  Promise.resolve(promise).catch(() => fallback),
  new Promise(r => setTimeout(() => r(fallback), ms)),
]);

// Sons calculés à la demande uniquement (évite la réverbération 4,6 s au boot quand inutile)
const rendered = {};
function renderSound(kind) {
  if (!rendered[kind]) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OAC) return Promise.resolve(null);
    try {
      const off = new OAC(2, Math.ceil(44100 * LENGTH[kind]), 44100);
      build(off, kind);
      rendered[kind] = withTimeout(off.startRendering(), 2000, null);
    } catch {
      return Promise.resolve(null);
    }
  }
  return rendered[kind];
}

async function ready(volume) {
  const ac = audio();
  if (!ac || volume <= 0) return null;
  if (ac.state !== 'running') { try { await Promise.race([ac.resume(), new Promise(r => setTimeout(r, 150))]); } catch { /* refusé */ } }
  return ac.state === 'running' ? ac : null;
}

/**
 * Joue un son système : « boot » (≈4 s), « wake » (réveil) ou « sleep » (mise en veille).
 * Renvoie false si le navigateur refuse le son (pas encore d'interaction).
 */
export async function chime(kind = 'boot', volume = settings.bootVolume / 100) {
  if (!chimeEnabled(settings, kind)) return;
  const ac = await ready(volume);
  const buffer = ac && (await renderSound(kind));
  if (!buffer) return false;
  const src = ac.createBufferSource(), g = ac.createGain();
  src.buffer = buffer; g.gain.value = volume;
  src.connect(g).connect(ac.destination);
  src.start();
  return true;
}

// ---------------------------------------------------------------- son perso synchronisé
// Le son choisi est analysé (moment où il éclate) et le logo apparaît pile sur ce pic, calé sur
// l'horloge audio en tenant compte de la latence de sortie.
let custom = null; // { key, buffer, peak, onset }

/** Un son choisi ailleurs (autre profil, installation) est adopté une fois. */
async function adoptSound() {
  try {
    const c = await withTimeout(api.get('/api/config'), 1200, null);
    if (c && c.bootSound && c.bootSoundAt && c.bootSoundAt !== settings.bootSoundAt) {
      settings.bootSoundAt = c.bootSoundAt;
      settings.bootSound = 'custom';
      saveSettings();
    }
    return c;
  } catch { return null; }
}

/** Pic du son : maximum de l'énergie (fenêtres de 20 ms) ; début : quand le son devient audible. */
export function analyseSound(buf) {
  const sr = buf.sampleRate, hop = Math.round(sr * 0.005), win = Math.round(sr * 0.02);
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const limit = Math.min(buf.length, sr * 8); // le pic est cherché dans les 8 premières secondes
  const env = [];
  for (let i = 0; i + win <= limit; i += hop) {
    let e = 0;
    for (const d of chans) for (let j = i; j < i + win; j += 2) e += d[j] * d[j];
    env.push(e);
  }
  if (!env.length) return { peak: 0, onset: 0 };
  let pk = 0;
  for (let i = 1; i < env.length; i++) if (env[i] > env[pk]) pk = i;
  let on = pk;
  while (on > 0 && env[on - 1] > env[pk] * 0.02) on--; // ≈ 14 % de l'amplitude du pic
  const t = i => (i * hop + win / 2) / sr;
  return { peak: t(pk), onset: t(on) };
}

async function loadCustom(ac, cfg) {
  const key = cfg ? `${cfg.bootSound}|${cfg.bootSoundAt}` : '?';
  if (custom && custom.key === key) return custom;
  const r = await withTimeout(fetch('/bootsound?t=' + Date.now()), 1800, null);
  if (!r || !r.ok) return null;
  const arr = await withTimeout(r.arrayBuffer(), 1800, null);
  if (!arr) return null;
  const buffer = await withTimeout(ac.decodeAudioData(arr), 2000, null);
  if (!buffer) return null;
  custom = { key, buffer, ...analyseSound(buffer) };
  return custom;
}

/**
 * Joue un son et fait apparaître le logo sur son pic (snd : { buffer, peak, onset }). Renvoie
 * { total, stop } dès que tout est programmé, ou null si le son est refusé.
 */
async function playSynced(box, snd) {
  const volume = Math.min(1, settings.bootVolume / 100);
  const ac = await ready(volume);
  if (!ac || !snd) return null;
  // Le logo met « appear » secondes à apparaître et atteint son plein éclat sur le pic
  const appear = Math.min(0.5, Math.max(0.12, snd.peak - snd.onset));
  const lead = Math.max(0, appear - snd.peak); // pic trop tôt : le son attend un peu le logo
  const startAt = ac.currentTime + 0.1 + lead;
  const showAt = startAt + snd.peak - appear;
  const src = ac.createBufferSource(), g = ac.createGain();
  src.buffer = snd.buffer;
  g.gain.value = volume;
  src.connect(g).connect(ac.destination);
  src.start(startAt);
  // Instant réellement entendu : horodatage de sortie (latence comprise), sinon estimation
  const heard = () => {
    const ts = ac.getOutputTimestamp && ac.getOutputTimestamp();
    if (ts && ts.contextTime > 0 && ts.performanceTime > 0) return ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    return ac.currentTime - (ac.outputLatency || ac.baseLatency || 0);
  };
  let raf = 0, timer = 0, shown = false;
  const show = force => {
    if (shown) return;
    // Une image dure ~16 ms : on insère le logo à la frame la plus proche de l'instant visé
    if (!force && heard() < showAt - 0.008) { raf = requestAnimationFrame(() => show()); return; }
    shown = true;
    cancelAnimationFrame(raf); clearTimeout(timer);
    box.classList.add('sync');
    box.style.setProperty('--appear', appear.toFixed(3) + 's');
    box.insertAdjacentHTML('beforeend', LOGO_HTML);
  };
  raf = requestAnimationFrame(() => show());
  const untilShow = Math.max(0, showAt - heard());
  // Filet de sécurité si les images ne sont pas dessinées (fenêtre masquée) : le logo apparaît quand même
  timer = setTimeout(() => show(true), untilShow * 1000 + 250);
  const tail = (snd.length || snd.buffer.duration) - snd.peak; // son restant après le pic
  const total = Math.min(5.2, Math.max(1.8, untilShow + appear + Math.min(3.2, Math.max(2.4, tail))));
  return {
    // Le logo reste assez longtemps pour finir toute son animation (le nom se pose ~1,7 s après l'éclat,
    // l'éclat lumineux dure 1,9 s), puis un instant de plus ; la fin du son continue sur l'accueil
    total,
    cancel: () => { cancelAnimationFrame(raf); clearTimeout(timer); }, // fin normale : plus rien à insérer
    stop: () => {
      cancelAnimationFrame(raf); clearTimeout(timer);
      try { g.gain.setTargetAtTime(0, ac.currentTime, 0.08); src.stop(ac.currentTime + 0.4); } catch { /* déjà arrêté */ }
    },
  };
}

/** Son de démarrage choisi : fichier perso analysé, ou son KaneMode (pic connu). */
async function bootSource(cfg) {
  if (settings.bootSound === 'custom') {
    const ac = audio();
    try { const c = ac && (await loadCustom(ac, cfg)); if (c) return c; } catch { /* fichier illisible : son KaneMode */ }
  }
  const buffer = await renderSound('boot');
  // La réverbération prolonge le son : l'écran de logo s'arrête un peu avant la fin du calcul
  return buffer && { buffer, peak: BOOT_HIT + 0.03, onset: BOOT_HIT + 0.03 - BOOT_RISE, length: BOOT_HIT + 2.6 };
}

// ---------------------------------------------------------------- écran de logo
const LOGO_HTML = `<div class="boot-logo">
  <div class="boot-mark"><svg><use href="#i-brand"/></svg><i class="boot-shine"></i></div>
  <div class="boot-word">KaneMode</div>
</div>`;

/** Logo animé seul (démarrage ou réveil). Se termine tout seul, ou au premier bouton. */
function showLogo(box, kind) {
  return new Promise(async resolve => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    box.classList.toggle('wake', kind === 'wake');
    let t = 0, stop = () => {}, skipped = false;
    box._skip = () => { skipped = true; clearTimeout(t); stop(); done(); };
    try {
      if (kind === 'boot' && settings.bootSound !== 'none') {
        const cfg = await adoptSound();
        const synced = await playSynced(box, await bootSource(cfg));
        if (synced) {
          stop = synced.stop;
          if (skipped) { stop(); return done(); }
          t = setTimeout(() => { synced.cancel(); done(); }, synced.total * 1000);
          return;
        }
      }
      if (skipped) return done();
      box.insertAdjacentHTML('beforeend', LOGO_HTML);
      if (settings.bootSound !== 'none') chime(kind).catch(() => {});
      t = setTimeout(done, kind === 'wake' ? 1800 : 3800);
    } catch {
      done();
    }
  });
}

function playVideo(box) {
  return new Promise(resolve => {
    const v = document.createElement('video');
    v.playsInline = true;
    box.prepend(v);
    const done = ok => { v.onended = v.onerror = null; resolve(ok); };
    v.onended = () => done(true);
    v.onerror = () => done(false); // pas de vidéo perso : on passe au logo
    box._skip = () => done(true);
    v.src = '/bootvideo?t=' + Date.now();
    v.muted = false;
    // Sans interaction préalable, le navigateur peut refuser le son : on rejoue alors en muet.
    v.play().catch(() => { v.muted = true; v.play().catch(() => done(false)); });
  });
}

/**
 * Séquence de démarrage (ou de réveil) plein écran. N'importe quel bouton la passe.
 * mode : « logo » (par défaut), « video » (vidéo perso) ou « none ».
 */
export function playBoot({ force = false, kind = 'boot', mode = settings.bootMode } = {}) {
  return new Promise(async resolve => {
    if (!force && mode === 'none') return resolve();
    // Pré-calcul du son de démarrage lancé uniquement lorsque l'intro logo + carillon va jouer
    if (kind === 'boot' && mode !== 'video' && settings.bootSound === 'chime') renderSound('boot');
    const box = $('#boot');
    box.replaceChildren(Object.assign(document.createElement('div'), { className: 'boot-skip', textContent: t('Appuyez sur un bouton pour passer') }));
    box.hidden = false;
    box.classList.remove('fade', 'sleeping', 'sync');
    box._skip = null;
    inputLock.on = true;
    let done = false, raf = 0, padPollTimer = 0;
    const finish = () => {
      if (done) return;
      done = true;
      removeEventListener('keydown', onKey, true);
      box.removeEventListener('click', onSkip);
      cancelAnimationFrame(raf);
      clearInterval(padPollTimer);
      clearTimeout(safety);
      box._skip = null;
      box.classList.add('fade');
      setTimeout(() => { if (box.classList.contains('fade')) { box.hidden = true; box.replaceChildren(); } }, 600);
      // On relâche les entrées un peu après, pour que le bouton qui a passé l'intro n'agisse pas derrière.
      setTimeout(() => { inputLock.on = false; }, 350);
      resolve();
    };
    const onSkip = () => (box._skip ? box._skip() : finish());
    const onKey = e => { e.preventDefault(); e.stopPropagation(); onSkip(); };
    let held = true; // un bouton déjà enfoncé au lancement ne compte pas
    const checkPad = () => {
      const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(p => p && p.connected !== false) : [];
      const down = padLive.buttons.some(Boolean) || pads.some(p => p.buttons.some(b => b.pressed));
      if (down && !held) { held = true; onSkip(); } else if (!down) held = false;
    };
    const pollPad = () => {
      if (done) return;
      checkPad();
      raf = requestAnimationFrame(pollPad);
    };
    addEventListener('keydown', onKey, true);
    box.addEventListener('click', onSkip);
    // Timeout dur maximal : 6 s pour le logo (3 s au réveil), 15 s pour une vidéo perso
    const maxMs = kind === 'boot' && mode === 'video' ? 15000 : kind === 'wake' ? 3000 : 6000;
    const safety = setTimeout(finish, maxMs);
    raf = requestAnimationFrame(pollPad);
    // Filet de secours si rAF est bridé au démarrage (mode Xbox FSE avant focus) : le bouton passe quand même l'intro
    padPollTimer = setInterval(checkPad, 50);

    try {
      if (kind === 'boot' && mode === 'video' && (await playVideo(box))) return finish();
      if (done) return;
      box.querySelector('video')?.remove();
      await showLogo(box, kind);
    } catch { /* ne jamais bloquer #boot */ }
    finally {
      finish();
    }
  });
}

/** Voile de mise en veille : l'écran s'éteint en fondu, avec le son de veille. */
export function sleepCurtain() {
  const box = $('#boot');
  box.replaceChildren();
  box.classList.remove('fade', 'wake');
  box.classList.add('sleeping');
  box.hidden = false;
  if (settings.bootSound !== 'none') chime('sleep');
  return new Promise(r => setTimeout(r, 1000));
}
export function clearCurtain() {
  const box = $('#boot');
  if (!box.classList.contains('sleeping')) return;
  box.classList.remove('sleeping');
  box.hidden = true;
}

// Le premier geste de l'utilisateur débloque le son (utile dans un navigateur ordinaire)
const unlock = () => { const ac = audio(); if (ac && ac.state !== 'running') ac.resume().catch(() => {}); };
addEventListener('pointerdown', unlock, { once: true, capture: true });
addEventListener('keydown', unlock, { once: true, capture: true });
