'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const autoTdpLib = require('../host/lib/auto-tdp');
const storeDiscoveryLib = require('../host/lib/store-discovery');

test('Auto-TDP : montée rapide en déficit, maintien en zone stable et baisse lissée en surplus', () => {
  // Déficit important (46 i/s pour 60 visés) → +3 W immédiat
  const boostBig = autoTdpLib.computeNextWatts({ fps: 46, gpuUsage: 95, currentWatts: 15, minWatts: 9, maxWatts: 25, targetFps: 60 });
  assert.equal(boostBig.watts, 18);
  assert.equal(boostBig.changed, true);

  // Zone stable (59 i/s, GPU à 82 %) → maintien sans variation
  const steady = autoTdpLib.computeNextWatts({ fps: 59, gpuUsage: 82, currentWatts: 17, minWatts: 9, maxWatts: 25, targetFps: 60 });
  assert.equal(steady.watts, 17);
  assert.equal(steady.changed, false);

  // Surplus (60 i/s avec GPU à 52 %) → 1re mesure attend, 2e mesure descend de 1 W
  const s1 = autoTdpLib.computeNextWatts({ fps: 60, gpuUsage: 52, currentWatts: 17, minWatts: 9, maxWatts: 25, targetFps: 60, surplusStreak: 0 });
  assert.equal(s1.changed, false);
  assert.equal(s1.surplusStreak, 1);
  const s2 = autoTdpLib.computeNextWatts({ fps: 60, gpuUsage: 50, currentWatts: 17, minWatts: 9, maxWatts: 25, targetFps: 60, surplusStreak: s1.surplusStreak });
  assert.equal(s2.watts, 16);
  assert.equal(s2.changed, true);

  // Écran de chargement figé (3 i/s) → ne grimpe pas inutilement à 25 W
  const loading = autoTdpLib.computeNextWatts({ fps: 3, gpuUsage: 12, currentWatts: 15, minWatts: 9, maxWatts: 25, targetFps: 60 });
  assert.equal(loading.watts, 15);
  assert.equal(loading.changed, false);
});

test('Auto-TDP : surcharge par jeu, régulation en arrière-plan et remise à zéro au retour', async () => {
  let cfg = { autoTdp: { enabled: false, targetFps: 60 } };
  let front = false;
  let gameId = 'steam:1145350';
  let applied = [];
  let sample = { gpu: { fps: 48, gpuUsage: 94 } };

  const ctrl = autoTdpLib.create({
    read: () => structuredClone(cfg),
    write: next => { cfg = structuredClone(next); },
    isGameFront: () => !front && !!gameId,
    currentGameId: () => gameId,
    sample: async () => sample,
    limits: async () => ({ min: 10, max: 25, current: 15 }),
    applyTdp: async w => { applied.push(w); },
  });

  // Désactivé globalement, mais activé à 40 i/s spécifiquement pour ce jeu
  ctrl.setGameTarget('steam:1145350', 40);
  assert.equal(ctrl.effectiveTarget(), 40);

  // À 48 i/s pour une cible de 40 i/s : deux cycles réduisent la puissance à 14 W
  await ctrl.tick();
  await ctrl.tick();
  assert.deepEqual(applied, [14]);

  // Chute à 31 i/s → remonte immédiatement
  sample = { gpu: { fps: 31, gpuUsage: 96 } };
  await ctrl.tick();
  assert.equal(applied.at(-1), 17);

  // Retour à KaneMode → reset signale qu'une régulation avait eu lieu
  assert.equal(ctrl.reset(), true);
  assert.equal(ctrl.reset(), false);
});

test('Boutique « Pour vous » : profil d’affinités, exclusion des jeux possédés, comparateur et liste de souhaits', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-foryou-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const library = [
    { id: 'steam:1145350', name: 'Hades II', steamAppId: 1145350, type: 'game', installed: true, playtime: 900, playCount: 18, lastPlayed: Math.floor(Date.now() / 1000) - 3600, meta: { genres: ['Action', 'Roguelike'] } },
    { id: 'gog:1207658924', name: 'The Witcher 3: Wild Hunt - Complete Edition', type: 'game', installed: true, playtime: 2400, playCount: 30, lastPlayed: Math.floor(Date.now() / 1000) - 86400, meta: { genres: ['RPG', 'Aventure'] } },
    { id: 'custom:app1', name: 'Discord', type: 'app', installed: true, playtime: 500, meta: { genres: ['Utilitaire'] } },
  ];

  const profile = storeDiscoveryLib.buildProfile(library);
  assert.equal(profile.ownedCount, 2);
  assert.equal(profile.topGenres[0].label, 'RPG');

  const candidates = [
    // Déjà possédé sur Steam → doit être écarté
    { id: 'steam:1145350', store: 'steam', app: 1145350, kind: 'promo', title: 'Hades II', price: { final: '26,99 €', pct: 10, cents: 2699 }, genres: ['Action'] },
    // Déjà possédé par nom (édition différente) → doit être écarté
    { id: 'steam:292030', store: 'steam', app: 292030, kind: 'promo', title: 'The Witcher 3: Wild Hunt', price: { final: '9,99 €', pct: 75, cents: 999 }, genres: ['RPG'] },
    // Même jeu proposé sur Steam et GOG → regroupé avec la meilleure offre en tête et otherOffers
    { id: 'steam:1091500', store: 'steam', app: 1091500, kind: 'promo', title: 'Cyberpunk 2077', price: { final: '29,99 €', pct: 50, cents: 2999 }, genres: ['RPG', 'Action'], controller: 'full' },
    { id: 'gog:cyber', store: 'gog', kind: 'promo', title: 'Cyberpunk 2077', price: { final: '23,99 €', pct: 60, cents: 2399 }, genres: ['RPG'], url: 'https://www.gog.com/en/game/cyberpunk_2077' },
    // Jeu offert à 100 %
    { id: 'epic:dead-cells', store: 'epic', kind: 'free', title: 'Dead Cells', price: { final: 'Gratuit', pct: 100, cents: 0 }, slug: 'dead-cells' },
  ];

  const ranked = storeDiscoveryLib.rankCandidates(candidates, profile);
  assert.equal(ranked.some(x => x.title.includes('Hades II') || x.title.includes('Witcher 3')), false, 'Aucun jeu possédé dans Pour vous');
  const cyber = ranked.find(x => x.title === 'Cyberpunk 2077');
  assert.ok(cyber, 'Cyberpunk 2077 recommandé');
  assert.equal(cyber.store, 'gog', 'Meilleur prix (GOG 23,99 €) retenu en offre principale');
  assert.equal(cyber.otherOffers.length, 1, 'Offre concurrente Steam attachée pour comparaison');
  assert.equal(cyber.reason.kind, 'becauseGame');
  assert.match(cyber.reason.game, /Witcher 3/);

  // Liste de souhaits persistée dans la configuration
  let cfg = {};
  const svc = storeDiscoveryLib.create(tmp, {
    deals: { get: () => ({ t: Date.now(), stale: false, items: candidates }), find: id => candidates.find(c => c.id === id) },
    readConfig: () => cfg,
    writeConfig: next => { cfg = next; },
    getLibraryGames: () => library,
  });
  const w1 = svc.toggleWishlist(cyber);
  assert.equal(w1.wishlisted, true);
  assert.equal(svc.feed({ allowRefresh: false }).wishlist.length, 1);
  const w2 = svc.toggleWishlist(cyber);
  assert.equal(w2.wishlisted, false);
  assert.equal(svc.feed({ allowRefresh: false }).wishlist.length, 0);
});
