// Écran de veille façon Steam (« Big Art ») : après quelques minutes sans activité dans KaneMode, les
// grandes illustrations des jeux défilent lentement en fondu, avec leur logo et l'heure. Le premier
// bouton ferme l'écran de veille sans rien déclencher d'autre. Délai : Paramètres → Veille.
import { locale } from './i18n.js';
import { $, el, esc, lib, settings, isUiPaused } from './core.js';
import { inputLock } from './nav.js';

const SLIDE_MS = 9000;
const DVD_COLORS = ['#1a9fff', '#6a5cff', '#22c55e', '#f59e0b', '#ec4899', '#38bdf8'];
let layer = null, timer = 0, clockTimer = 0, dvdRaf = 0, queue = [], shown = false, front = 0;
// Vitesse exprimée en px/s (identique à 60 Hz et 120 Hz sur ROG Ally X) + dimensions mises en cache
let dvd = { x: 80, y: 80, vx: 132, vy: 102, color: 0, w: 200, h: 72, maxX: 800, maxY: 500, lastT: 0 };
let dvdBox = null;

function measureDvd() {
  if (!dvdBox) return;
  dvd.w = dvdBox.offsetWidth || 200;
  dvd.h = dvdBox.offsetHeight || 72;
  dvd.maxX = Math.max(0, window.innerWidth - dvd.w);
  dvd.maxY = Math.max(0, window.innerHeight - dvd.h);
}
window.addEventListener('resize', () => { if (shown && layer && layer.classList.contains('dvd-mode')) measureDvd(); });

/** Jeux avec une grande illustration : les derniers joués d'abord, puis le reste au hasard. */
function pickGames() {
  const withArt = lib.games.filter(g => !g.hidden && !g.removed && g.type !== 'app' && g.art && (g.art.hero || g.art.header));
  const when = g => +new Date(g.lastPlayed || 0) || 0;
  const recent = withArt.filter(when).sort((a, b) => when(b) - when(a)).slice(0, 8);
  const rest = withArt.filter(g => !recent.includes(g));
  for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
  return [...recent, ...rest].slice(0, 40);
}

function build() {
  layer = el('div', '', `<div class="ss-slide"></div><div class="ss-slide"></div>
    <div class="ss-dvd" aria-hidden="true"><svg viewBox="0 0 48 48"><use href="#i-brand"/></svg><span>KaneMode</span></div>
    <div class="ss-info"><div class="ss-title"></div><div class="ss-clock"><b></b><small></small></div></div>`);
  layer.id = 'screensaver';
  layer.setAttribute('aria-hidden', 'true');
  document.body.append(layer);
}

function tick() {
  const now = new Date();
  $('.ss-clock b', layer).textContent = now.toLocaleTimeString(locale, { hour: settings.clock24 ? '2-digit' : 'numeric', minute: '2-digit', hour12: !settings.clock24 });
  $('.ss-clock small', layer).textContent = now.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
}

function stepDvd(now) {
  if (!shown || !layer.classList.contains('dvd-mode') || isUiPaused()) { dvdRaf = 0; return; }
  const dt = dvd.lastT ? Math.min(0.05, Math.max(0, (now - dvd.lastT) / 1000)) : 1 / 60;
  dvd.lastT = now;
  dvd.x += dvd.vx * dt; dvd.y += dvd.vy * dt;
  let hit = false;
  if (dvd.x <= 0) { dvd.x = 0; dvd.vx = Math.abs(dvd.vx); hit = true; }
  else if (dvd.x >= dvd.maxX) { dvd.x = dvd.maxX; dvd.vx = -Math.abs(dvd.vx); hit = true; }
  if (dvd.y <= 0) { dvd.y = 0; dvd.vy = Math.abs(dvd.vy); hit = true; }
  else if (dvd.y >= dvd.maxY) { dvd.y = dvd.maxY; dvd.vy = -Math.abs(dvd.vy); hit = true; }
  if (hit) {
    dvd.color = (dvd.color + 1) % DVD_COLORS.length;
    dvdBox.style.setProperty('--dvd-accent', DVD_COLORS[dvd.color]);
  }
  dvdBox.style.transform = `translate3d(${dvd.x.toFixed(1)}px, ${dvd.y.toFixed(1)}px, 0)`;
  dvdRaf = requestAnimationFrame(stepDvd);
}

function next() {
  if (!shown) return;
  if (!queue.length) queue = pickGames();
  const g = queue.shift();
  const slides = layer.querySelectorAll('.ss-slide');
  const incoming = slides[front], outgoing = slides[1 - front];
  front = 1 - front;
  const title = $('.ss-title', layer);
  if (g) {
    const url = g.art.hero || g.art.header;
    incoming.style.backgroundImage = `url("${String(url).replace(/"/g, '%22')}")`;
    title.innerHTML = g.art.logo ? `<img src="${esc(g.art.logo)}" alt="">` : `<span>${esc(g.name)}</span>`;
  } else {
    incoming.style.backgroundImage = '';
    title.innerHTML = '<span>KaneMode</span>';
  }
  // Relance du zoom lent à chaque image
  incoming.classList.remove('on');
  void incoming.offsetWidth;
  incoming.classList.add('on');
  outgoing.classList.remove('on');
  title.classList.remove('in');
  void title.offsetWidth;
  title.classList.add('in');
}

/** Affiche l'écran de veille (inactivité de KaneMode ou aperçu, style SteamOS 3.9). */
export function showScreensaver() {
  if (shown) return;
  if (!layer) build();
  shown = true;
  const isDvd = settings.screensaverStyle === 'dvd';
  layer.classList.toggle('dvd-mode', isDvd);
  inputLock.on = true;
  layer.classList.add('open');
  tick();
  clockTimer = setInterval(tick, 10000);
  if (isDvd) {
    dvdBox = $('.ss-dvd', layer);
    dvd = { x: Math.max(24, window.innerWidth * 0.25), y: Math.max(24, window.innerHeight * 0.28), vx: 132, vy: 102, color: 0, w: 200, h: 72, maxX: 800, maxY: 500, lastT: 0 };
    dvdBox.style.setProperty('--dvd-accent', DVD_COLORS[0]);
    measureDvd();
    dvdRaf = requestAnimationFrame(stepDvd);
  } else {
    queue = pickGames();
    next();
    timer = setInterval(next, SLIDE_MS);
  }
}

/**
 * Ferme l'écran de veille ; l'appui qui l'a fermé ne déclenche rien d'autre. keepLock : la veille du
 * PC prend la suite et garde les entrées bloquées.
 */
export function hideScreensaver({ keepLock = false } = {}) {
  if (!shown) return false;
  shown = false;
  clearInterval(timer);
  clearInterval(clockTimer);
  cancelAnimationFrame(dvdRaf);
  layer.classList.remove('open', 'dvd-mode');
  layer.querySelectorAll('.ss-slide').forEach(s => s.classList.remove('on'));
  if (!keepLock) setTimeout(() => { if (!shown) inputLock.on = false; }, 400);
  return true;
}

export const screensaverShown = () => shown;
