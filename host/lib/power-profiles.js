// Choix persistants par alimentation, appliqués par l'hôte même pendant un jeu.
'use strict';
const MODES = ['eco', 'balanced', 'performance'];
const ALL_MODES = [...MODES, 'custom'];
const PERF_FIELDS = ['mode', 'powerMode', 'vendor', 'tdp', 'cpuMax', 'boost'];
function profiles(config) {
  const p = config.powerProfiles || {};
  return { auto: p.auto !== false, plugTurbo: p.plugTurbo !== false, saverEco: p.saverEco !== false, battery: { ...p.battery }, ac: { ...p.ac } };
}
function source(ac) {
  if (typeof ac !== 'boolean') throw new Error('Source d’alimentation indisponible');
  return ac ? 'ac' : 'battery';
}
function effectiveMode(profile) {
  if (PERF_FIELDS.some(k => k !== 'mode' && profile[k] != null)) return 'custom';
  if (profile.mode === 'custom') return 'custom';
  return MODES.includes(profile.mode) ? profile.mode : null;
}
function create({ read, write, policy, expand, apply, applied, turbo = async () => false }) {
  let pending = Promise.resolve(), last = '', prevSrc = null, prev30w = null, ecoOn = false;
  const serial = work => { const next = pending.catch(() => {}).then(work); pending = next; return next; };
  const key = (src, p, c30) => JSON.stringify([src, p.auto, p[src], c30 ?? null]);
  async function perform(src, p, opts = {}) {
    const prof = p[src], expanded = await expand(prof, src, opts);
    const result = Object.keys(expanded || {}).length ? await apply(expanded, opts) : { done: [], errors: [] };
    if (!result.errors.length) {
      last = key(src, p, opts.charger30w);
      if (effectiveMode(prof)) applied(effectiveMode(prof), prof, src, opts);
    }
    return { ...result, source: src, applied: expanded };
  }
  return {
    sync: ({ force = false, requested, refresh = false } = {}) => serial(async () => {
      const p = profiles(read());
      // La puissance au branchement et l'économiseur d'énergie valent même sans les profils
      // automatiques (ROG Ally seulement : ailleurs, la source n'est pas lue quand ils sont coupés).
      if (!p.auto && !force && !((p.plugTurbo || p.saverEco) && await turbo())) return { skipped: true };
      const pol = force && ['battery', 'ac'].includes(requested) ? null : await policy();
      const src = pol ? source(pol.ac) : requested;
      const charger30w = pol && typeof pol.charger30w === 'boolean' ? pol.charger30w : (src === 'ac');
      const chargerMode = pol ? pol.chargerMode ?? null : null;
      const opts = { charger30w, chargerMode };
      let plugged = false;
      if (!force) {
        // Économiseur d'énergie de Windows : mode Autonomie (13 W sur Ally X, 10 W sur Ally) tant qu'il est
        // actif, sans toucher aux profils mémorisés. À sa sortie, la puissance de la source revient.
        if (p.saverEco && pol.saver) {
          if (ecoOn) return { skipped: true, source: src, saver: true };
          const r = await perform(src, { ...p, [src]: { mode: 'eco' } }, opts);
          ecoOn = !r.errors.length;
          return { ...r, saver: true };
        }
        if (ecoOn) { ecoOn = false; refresh = true; }
        // Chargeur suffisant (65 W+ / PD non déchargeant) branché : Performant 30 W débloqué automatiquement.
        // Débranché : Équilibré (17 W sur Ally X, 15 W sur Ally). Si un chargeur PD finit sa négociation 65 W+
        // après le branchement (prev30w passe de false à true), on débloque aussitôt le 30 W.
        // Au premier démarrage (prevSrc === null), un profil déjà enregistré (ex. Autonomie ou Personnalisé) est respecté.
        const firstBootConfigured = prevSrc === null && Object.keys(p[src]).length > 0;
        const switched = src !== prevSrc;
        const upgraded30w = src === 'ac' && charger30w === true && prev30w === false;
        prevSrc = src;
        prev30w = charger30w;
        const canTurbo = ((switched && !firstBootConfigured) || upgraded30w) && p.plugTurbo && await turbo();
        if (canTurbo) {
          const c = read();
          if (src === 'ac' && charger30w !== false) {
            plugged = true;
            for (const field of PERF_FIELDS) delete p[src][field];
            p[src].mode = 'performance'; c.powerProfiles = p; write(c);
          } else if (switched) {
            plugged = true;
            for (const field of PERF_FIELDS) delete p[src][field];
            p[src].mode = 'balanced'; c.powerProfiles = p; write(c);
          }
        }
      }
      if (!p.auto && !force && !plugged) return { skipped: true, source: src };
      if (!force && !refresh && !plugged && key(src, p, charger30w) === last) return { skipped: true, source: src };
      if (!Object.keys(p[src]).length) { last = key(src, p, charger30w); return { skipped: true, source: src }; }
      return perform(src, p, opts);
    }),
    select: mode => serial(async () => {
      if (!ALL_MODES.includes(mode)) throw new Error('Mode inconnu');
      const pol = await policy();
      const src = source(pol.ac), c = read(), p = profiles(c);
      const charger30w = typeof pol.charger30w === 'boolean' ? pol.charger30w : (src === 'ac');
      const opts = { charger30w, chargerMode: pol.chargerMode ?? null };
      prevSrc = src;
      prev30w = charger30w;
      if (mode !== 'custom') {
        for (const field of PERF_FIELDS) delete p[src][field];
      }
      p[src].mode = mode; c.powerProfiles = p; write(c);
      return perform(src, p, opts);
    }),
    adjust: (field, value, execute) => serial(async () => {
      const pol = await policy();
      const src = source(pol.ac);
      const charger30w = typeof pol.charger30w === 'boolean' ? pol.charger30w : (src === 'ac');
      const result = await execute();
      const c = read(), p = profiles(c);
      if (field === 'vendor') delete p[src].tdp;
      p[src][field] = field === 'vendor' ? result.mode || value : result[field] ?? value;
      c.powerProfiles = p; write(c);
      prevSrc = src;
      prev30w = charger30w;
      // Les réglages viennent d'être appliqués à la main : pas de deuxième application au prochain tick.
      last = key(src, p, charger30w);
      applied('custom', p[src], src, { charger30w: pol.charger30w, chargerMode: pol.chargerMode });
      return result;
    }),
  };
}
module.exports = { create, profiles, source, effectiveMode };
