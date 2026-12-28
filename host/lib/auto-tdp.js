// Auto-TDP dynamique : ajuste automatiquement la puissance (watts) pendant un jeu pour maintenir
// une cible d'images par seconde tout en réduisant la consommation et la chauffe dès que la scène
// le permet. Activable globalement (accès rapide, widget Game Bar) ou jeu par jeu (fiche du jeu).
'use strict';

const TARGETS = [30, 40, 45, 60, 90, 120];
const DEFAULT_PREFS = { enabled: false, targetFps: 60, minWatts: null, maxWatts: null };

function normalizePrefs(raw = {}) {
  const targetFps = TARGETS.includes(+raw.targetFps) ? +raw.targetFps : DEFAULT_PREFS.targetFps;
  const minWatts = Number.isInteger(raw.minWatts) && raw.minWatts >= 5 && raw.minWatts <= 40 ? raw.minWatts : null;
  const maxWatts = Number.isInteger(raw.maxWatts) && raw.maxWatts >= 5 && raw.maxWatts <= 45 ? raw.maxWatts : null;
  return {
    enabled: !!raw.enabled,
    targetFps,
    minWatts,
    maxWatts: minWatts != null && maxWatts != null && maxWatts < minWatts ? minWatts : maxWatts,
  };
}

/**
 * Pas de régulation pur et sans effet de bord (testable unitairement).
 * Monte rapidement (+1 à +3 W) en cas de déficit d'images/s, et redescend doucement (−1 W après
 * deux mesures consécutives avec marge GPU et sans goulot CPU) pour éviter le pompage.
 */
function computeNextWatts({ fps, gpuUsage, cpuLoad, currentWatts, minWatts = 9, maxWatts = 25, targetFps = 60, surplusStreak = 0 }) {
  const min = Math.max(5, Math.round(Number(minWatts) || 9));
  const max = Math.max(min, Math.round(Number(maxWatts) || 25));
  const cur = Math.max(min, Math.min(max, Math.round(Number(currentWatts) || Math.round((min + max) / 2))));
  // Écran de chargement figé, menu 2D ou mesure absente : on conserve la puissance actuelle
  if (!Number.isFinite(fps) || fps < 8 || !Number.isFinite(targetFps) || targetFps <= 0) {
    return { watts: cur, changed: false, surplusStreak: 0, phase: 'idle' };
  }
  const deficit = targetFps - fps;
  // Marge de déficit proportionnelle à la cible (évite de laisser 28 i/s sans boost sur une cible 30 i/s)
  const deficitMargin = targetFps <= 45 ? 1.5 : 2;
  if (deficit > deficitMargin) {
    const step = deficit >= 8 ? 3 : (deficit >= 4 || (Number.isFinite(gpuUsage) && gpuUsage >= 92)) ? 2 : 1;
    const next = Math.min(max, cur + step);
    return { watts: next, changed: next !== cur, surplusStreak: 0, phase: 'boost' };
  }
  // En goulot CPU (charge CPU élevée ou FPS sous la cible), ne jamais baisser les watts :
  // sur un APU AMD à enveloppe partagée, cela réduirait encore la fréquence CPU et les 1 % lows.
  const cpuBound = Number.isFinite(cpuLoad) && cpuLoad >= 78;
  const hasHeadroom = !cpuBound && ((fps >= targetFps - 0.5 && Number.isFinite(gpuUsage) && gpuUsage < 68) || fps >= targetFps + 4);
  if (hasHeadroom && cur > min) {
    const streak = (surplusStreak || 0) + 1;
    if (streak >= 2) {
      const next = Math.max(min, cur - 1);
      return { watts: next, changed: next !== cur, surplusStreak: 0, phase: 'save' };
    }
    return { watts: cur, changed: false, surplusStreak: streak, phase: 'hold-surplus' };
  }
  return { watts: cur, changed: false, surplusStreak: 0, phase: 'steady' };
}

function create({ read, write, isGameFront, currentGameId, sample, limits, applyTdp, capTarget }) {
  const live = { active: false, targetFps: 0, currentWatts: null, lastFps: null, lastGpuUsage: null, surplusStreak: 0, hadAdjustment: false };
  let busy = false;

  const prefsFrom = cfg => normalizePrefs((cfg || {}).autoTdp);
  const prefs = () => prefsFrom(read());
  const gameMap = () => ({ ...((read() || {}).gameAutoTdp || {}) });

  function effectiveTargetFrom(cfg, gameId = currentGameId()) {
    let raw = 0;
    const gm = (cfg && cfg.gameAutoTdp) || {};
    if (gameId && Object.hasOwn(gm, gameId)) {
      const v = gm[gameId];
      raw = v === 0 ? 0 : TARGETS.includes(+v) ? +v : 0;
    } else {
      const p = prefsFrom(cfg);
      raw = p.enabled ? p.targetFps : 0;
    }
    if (raw > 0 && typeof capTarget === 'function') {
      const cap = capTarget(cfg, gameId);
      if (Number.isFinite(cap) && cap > 0 && cap < raw) return cap;
    }
    return raw;
  }
  function effectiveTarget(gameId = currentGameId()) {
    return effectiveTargetFrom(read() || {}, gameId);
  }

  function status() {
    const target = effectiveTarget();
    return {
      active: live.active && target > 0,
      effectiveTarget: target,
      currentWatts: live.currentWatts,
      lastFps: live.lastFps,
      lastGpuUsage: live.lastGpuUsage,
    };
  }

  function setPrefs(patch = {}) {
    const c = read();
    const cur = normalizePrefs({ ...(c.autoTdp || {}), ...patch });
    c.autoTdp = cur;
    write(c);
    if (!effectiveTargetFrom(c)) reset();
    return cur;
  }

  function setGameTarget(id, value) {
    if (typeof id !== 'string' || !id) throw new Error('Jeu inconnu');
    const c = read();
    const gm = { ...(c.gameAutoTdp || {}) };
    if (value == null) delete gm[id];
    else if (value === 0 || TARGETS.includes(+value)) gm[id] = +value;
    else throw new Error('Cible Auto-TDP invalide');
    c.gameAutoTdp = gm;
    write(c);
    if (currentGameId() === id && !effectiveTargetFrom(c, id)) reset();
    return gm[id] ?? null;
  }

  function reset() {
    const adjusted = live.hadAdjustment;
    Object.assign(live, { active: false, targetFps: 0, currentWatts: null, lastFps: null, lastGpuUsage: null, surplusStreak: 0, hadAdjustment: false });
    return adjusted;
  }

  async function tick() {
    if (busy) return status();
    if (!isGameFront()) {
      live.active = false;
      live.surplusStreak = 0;
      return status();
    }
    // Lecture unique de la configuration pour ce cycle
    const cfg = read() || {};
    const target = effectiveTargetFrom(cfg);
    if (!target) {
      live.active = false;
      return status();
    }
    busy = true;
    try {
      const lim = await limits();
      if (!lim || !Number.isFinite(lim.min) || !Number.isFinite(lim.max)) {
        live.active = false;
        return status();
      }
      const p = prefsFrom(cfg);
      const minWatts = p.minWatts != null ? Math.max(lim.min, Math.min(lim.max, p.minWatts)) : lim.min;
      const maxWatts = p.maxWatts != null ? Math.max(minWatts, Math.min(lim.max, p.maxWatts)) : lim.max;
      const s = await sample();
      const fps = s && s.gpu && Number.isFinite(s.gpu.fps) ? s.gpu.fps : null;
      const gpuUsage = s && s.gpu && Number.isFinite(s.gpu.gpuUsage) ? s.gpu.gpuUsage : null;
      const cpuLoad = s && s.live && Number.isFinite(s.live.load) ? s.live.load : null;
      live.active = true;
      live.targetFps = target;
      live.lastFps = fps;
      live.lastGpuUsage = gpuUsage;
      const seed = live.currentWatts != null ? live.currentWatts : (Number.isFinite(lim.current) ? lim.current : Math.round((minWatts + maxWatts) / 2));
      const next = computeNextWatts({
        fps,
        gpuUsage,
        cpuLoad,
        currentWatts: seed,
        minWatts,
        maxWatts,
        targetFps: target,
        surplusStreak: live.surplusStreak,
      });
      live.surplusStreak = next.surplusStreak;
      live.currentWatts = next.watts;
      if (next.changed) {
        await applyTdp(next.watts);
        live.hadAdjustment = true;
      }
    } catch { /* mesure ou pilote occupé : prochain cycle */ }
    finally { busy = false; }
    return status();
  }

  return { prefs, gameMap, effectiveTarget, status, isActive: () => live.active && effectiveTarget() > 0, setPrefs, setGameTarget, reset, tick };
}

module.exports = { TARGETS, DEFAULT_PREFS, normalizePrefs, computeNextWatts, create };
