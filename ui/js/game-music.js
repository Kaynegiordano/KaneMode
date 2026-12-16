// Musique d'ambiance sur la fiche de jeu : fondu d'entrée/sortie fluide, volume indépendant des jeux,
// arrêt automatique hors fiche, au lancement d'un jeu ou lorsque KaneMode passe en arrière-plan.
import { api, settings } from './core.js';

let audio = null;
let currentId = null;
let currentMeta = null;
let muted = false;
let fadeTimer = 0;

function targetVolume() {
  if (muted || settings.gameMusic === false) return 0;
  const pct = Number.isFinite(+settings.gameMusicVolume) ? +settings.gameMusicVolume : 35;
  return Math.max(0, Math.min(1, pct / 100));
}

function fadeTo(target, ms, done) {
  clearInterval(fadeTimer);
  if (!audio) { if (done) done(); return; }
  const start = audio.volume;
  const diff = target - start;
  if (Math.abs(diff) < 0.005 || ms <= 0) {
    audio.volume = Math.max(0, Math.min(1, target));
    if (done) done();
    return;
  }
  const t0 = performance.now();
  fadeTimer = setInterval(() => {
    if (!audio) { clearInterval(fadeTimer); if (done) done(); return; }
    const p = Math.min(1, (performance.now() - t0) / ms);
    audio.volume = Math.max(0, Math.min(1, start + diff * p));
    if (p >= 1) {
      clearInterval(fadeTimer);
      if (done) done();
    }
  }, 25);
}

export function stopGameMusic({ immediate = false } = {}) {
  currentId = null;
  currentMeta = null;
  if (!audio) return;
  const el = audio;
  if (immediate) {
    clearInterval(fadeTimer);
    try { el.pause(); el.src = ''; } catch { /* ignoré */ }
    audio = null;
    return;
  }
  fadeTo(0, 320, () => {
    try { el.pause(); el.src = ''; } catch { /* ignoré */ }
    if (audio === el) audio = null;
  });
}

export async function playGameMusic(gameId) {
  if (!gameId) { stopGameMusic(); return null; }
  currentId = gameId;
  let info = null;
  try {
    info = await api.get(`/api/game-music?id=${encodeURIComponent(gameId)}`);
  } catch { return null; }
  if (currentId !== gameId) return info;
  currentMeta = info;
  if (!info || !info.available || !info.url || settings.gameMusic === false || document.hidden) {
    if (audio) stopGameMusic({ immediate: true });
    return info;
  }
  if (audio && audio.dataset.url === info.url && !audio.paused) {
    fadeTo(targetVolume(), 300);
    return info;
  }
  if (audio) {
    clearInterval(fadeTimer);
    try { audio.pause(); audio.src = ''; } catch { /* ignoré */ }
  }
  const el = new Audio(info.url);
  el.dataset.url = info.url;
  el.loop = true;
  el.volume = 0;
  audio = el;
  try {
    await el.play();
    if (audio === el && currentId === gameId) fadeTo(targetVolume(), 600);
  } catch { /* autoplay bloqué avant interaction : ignoré silencieusement */ }
  return info;
}

export function toggleMuteGameMusic() {
  muted = !muted;
  if (audio) fadeTo(targetVolume(), 220);
  return muted;
}

export const isGameMusicMuted = () => muted;
export const currentGameMusic = () => currentMeta;

export function syncGameMusicSettings() {
  if (!audio) return;
  if (settings.gameMusic === false) stopGameMusic();
  else fadeTo(targetVolume(), 250);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && audio) fadeTo(0, 200, () => { try { audio && audio.pause(); } catch { /* ignoré */ } });
  else if (!document.hidden && audio && currentId && settings.gameMusic !== false) {
    audio.play().then(() => fadeTo(targetVolume(), 400)).catch(() => {});
  }
});
