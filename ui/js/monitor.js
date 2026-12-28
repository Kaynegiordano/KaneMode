// Moniteur en direct de KaneMode (monitor.html), widget Game Bar à épingler sur le jeu : images par
// seconde (AMD) et GPU (pilote AMD, NVIDIA ou Intel), processeur, consommation, puissance du mode, réglages actifs, et un
// rappel de chaque réglage fait dans le widget KaneMode avec sa vérification.
import { t, locale } from './i18n.js';
import { $, api, esc, applyTheme, WIDGET } from './core.js';
import { PERF_MODES, PROFILE_WATTS } from './qam.js';
import { monitorPrefs, lastChange } from './hud.js';

let live = null, gpu = null, sys = null, gfx = null;
const fmtW = w => (Math.round(w * 10) / 10).toLocaleString(locale) + ' W';
const onBattery = () => live && live.discharging === true;

/** Puissance du mode en cours : réglée à la main, sinon celle du profil de la console. */
function limitWatts() {
  if (!sys) return null;
  if (sys.mode === 'custom' && sys.customTdp) return sys.customTdp;
  const t = PROFILE_WATTS[sys.handheld], v = sys.vendor && sys.vendor.mode;
  return t && t[v] ? t[v][onBattery() ? 0 : 1] : null;
}
const modeName = () => (sys && sys.mode === 'custom' ? t('Personnalisé') : ((PERF_MODES.find(m => sys && m[0] === sys.mode) || [])[1] || t('Mode')));

function paint() {
  const p = monitorPrefs();
  const cells = [];
  const afmf = gfx && gfx.afmf && gfx.afmf.on;
  // Images par seconde : seul le pilote AMD les donne (ADLX), pas NVIDIA ni Intel ; avec AFMF actif, affiche le total ×2
  if (p.fps && gfx && gfx.available && gfx.vendor === 'amd') {
    const raw = gpu && gpu.fps != null ? gpu.fps : null;
    const shown = raw != null ? (afmf && raw >= 12 ? String(raw * 2) : String(raw)) : '—';
    const sub = afmf && raw != null && raw >= 12 ? `${raw}×2 AFMF` : (afmf ? t('i/s AFMF') : 'i/s');
    cells.push(['fps', shown, sub]);
  }
  if (p.gpu && gpu && gpu.gpuUsage != null) cells.push(['gpu', `${gpu.gpuUsage} %`, gpu.gpuTemp != null ? `GPU ${gpu.gpuTemp} °C` : 'GPU']);
  if (p.cpu && live && live.mhz) cells.push(['cpu', (live.mhz / 1000).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + ' GHz', live.load != null ? `CPU ${live.load} %` : 'CPU']);
  if (p.power) {
    if (onBattery() && live.watts != null) cells.push(['power', fmtW(live.watts), t('Batterie')]);
    else if (gpu && gpu.gpuPower != null) cells.push(['power', fmtW(gpu.gpuPower), 'GPU']);
  }
  if (p.limit) { const w = limitWatts(); if (w) cells.push(['limit', `${w} W`, modeName()]); }
  const cellsEl = $('#mon-cells');
  const cellsHtml = cells.map(([k, v, l]) => `<div class="mon-cell ${k}"><b>${esc(v)}</b><small>${esc(l)}</small></div>`).join('')
    || t('<div class="mon-cell"><small>Choisissez les mesures dans le widget KaneMode (Moniteur)</small></div>');
  if (cellsEl._html !== cellsHtml) { cellsEl._html = cellsHtml; cellsEl.innerHTML = cellsHtml; }

  // Réglages actifs : ce que le pilote applique en ce moment
  const badges = [];
  if (p.badges && gfx && gfx.available) {
    if (gfx.fpsLimit) badges.push(`≤ ${gfx.fpsLimit} i/s`);
    if (afmf) badges.push('AFMF');
    if (gfx.rsr && gfx.rsr.on) badges.push('RSR');
    if (gfx.antilag && gfx.antilag.on) badges.push(gfx.vendor === 'amd' ? t('Anti-Lag') : t('Faible latence'));
    if (gfx.vsync && gfx.vsync.value === 1) badges.push('V-Sync');
    if (gfx.ris && gfx.ris.on) badges.push(t('Netteté'));
  }
  const b = $('#mon-badges');
  b.hidden = !badges.length;
  const badgesHtml = badges.map(x => `<span>${esc(x)}</span>`).join('');
  if (b._html !== badgesHtml) { b._html = badgesHtml; b.innerHTML = badgesHtml; }
}

// Dernier réglage fait dans le widget : affiché 6 s, avec sa vérification
let changeTimer = 0;
function showChange() {
  const c = lastChange();
  const box = $('#mon-change');
  if (!c || Date.now() - c.t > 6000) { box.hidden = true; return; }
  box.hidden = false;
  box.className = 'mon-change ' + (c.ok ? 'ok' : 'ko');
  box.textContent = (c.ok ? '✓ ' : '✕ ') + c.text;
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => { box.hidden = true; }, 6000 - (Date.now() - c.t));
}
addEventListener('storage', e => {
  if (e.key === 'km.change') showChange();
  if (e.key === 'km.monitor') paint();
  // Un réglage vient d'être fait : l'état est relu tout de suite
  if (e.key === 'km.change') loadState();
});

// État de la Game Bar : épinglé sur le jeu, transparence choisie par l'utilisateur
if (WIDGET) window.chrome.webview.addEventListener('message', e => {
  const m = e.data || {};
  if (m.type === 'opacity') document.documentElement.style.setProperty('--mon-opacity', String(Math.max(0, Math.min(1, +m.value || 0))));
  if (m.type === 'pinned') document.body.classList.toggle('pinned', !!m.value);
});

async function loadLive() {
  // Processeur, batterie et GPU en une requête, partagée avec le widget KaneMode ouvert
  const r = await api.get('/api/hud/live').catch(() => null);
  live = r && r.live; gpu = r && r.gpu;
  paint();
}
async function loadState() {
  [sys, gfx] = await Promise.all([api.get('/api/sys').catch(() => sys), api.get('/api/graphics').catch(() => gfx)]);
  paint();
}

let timers = [];
function start() {
  stop();
  loadState().then(loadLive);
  showChange();
  timers = [setInterval(loadLive, 1000), setInterval(loadState, 10000)];
}
function stop() { timers.forEach(clearInterval); timers = []; }
document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));

applyTheme();
paint();
start();
