'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const autoTdpLib = require('../host/lib/auto-tdp');
const dealsLib = require('../host/lib/deals');
const storeDiscoveryLib = require('../host/lib/store-discovery');
const cloudConsoleLib = require('../host/lib/cloud-console');
const gameMusicLib = require('../host/lib/game-music');
const storageMoveLib = require('../host/lib/storage-move');
const recompLib = require('../host/lib/recomp');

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

  // Goulot CPU (39 i/s pour cible 40 i/s avec GPU à 55 %, ou 40 i/s avec CPU à 88 %) → ne baisse jamais les watts
  const cpuBoundLowFps = autoTdpLib.computeNextWatts({ fps: 39, gpuUsage: 55, currentWatts: 17, minWatts: 9, maxWatts: 25, targetFps: 40, surplusStreak: 1 });
  assert.equal(cpuBoundLowFps.watts, 17);
  assert.equal(cpuBoundLowFps.changed, false);
  const cpuBoundHighLoad = autoTdpLib.computeNextWatts({ fps: 40, gpuUsage: 55, cpuLoad: 88, currentWatts: 17, minWatts: 9, maxWatts: 25, targetFps: 40, surplusStreak: 1 });
  assert.equal(cpuBoundHighLoad.watts, 17);
  assert.equal(cpuBoundHighLoad.changed, false);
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

test('Cloud & Consoles : détection Chiaki-ng, PXPlay, Better xCloud et GeForce NOW', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-cloud-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pf = path.join(tmp, 'ProgramFiles');
  const local = path.join(tmp, 'LocalAppData');
  const chiaki = path.join(pf, 'chiaki-ng', 'chiaki-ng.exe');
  const pxplay = path.join(local, 'Programs', 'PXPlay', 'PXPlay.exe');
  const edge = path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  for (const f of [chiaki, pxplay, edge]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'bin');
  }
  const res = cloudConsoleLib.detectServices({
    env: { ProgramFiles: pf, 'ProgramFiles(x86)': pf, LOCALAPPDATA: local, APPDATA: local, USERPROFILE: tmp },
    libraryGames: [{ name: 'Chiaki-ng (PS5 / PS4)', launch: { target: chiaki } }],
  });
  const ch = res.items.find(x => x.id === 'chiaki');
  const px = res.items.find(x => x.id === 'pxplay');
  const bx = res.items.find(x => x.id === 'better-xcloud');
  assert.equal(ch.installed, true);
  assert.equal(ch.inLibrary, true);
  assert.equal(ch.args, '--fullscreen');
  assert.equal(px.installed, true);
  assert.equal(px.inLibrary, false);
  assert.equal(bx.exe, edge);
  assert.match(bx.args, /--app=https:\/\/www\.xbox\.com\/play/);
});

test('Musique sur la fiche de jeu : priorité piste perso > DATA/music > OST locale', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-music-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installDir = path.join(tmp, 'GameA');
  const ostDir = path.join(installDir, 'Soundtrack');
  const musicDir = path.join(tmp, 'data-music');
  fs.mkdirSync(ostDir, { recursive: true });
  fs.mkdirSync(musicDir, { recursive: true });
  const ostFile = path.join(ostDir, '01_main_theme.mp3');
  const dataFile = path.join(musicDir, 'steam_123.ogg');
  const customFile = path.join(tmp, 'custom.wav');
  for (const f of [ostFile, dataFile, customFile]) fs.writeFileSync(f, 'audio');

  const g = { id: 'steam:123', installDir };
  assert.equal(gameMusicLib.resolveGameMusic(g, { overridePath: customFile, musicDir }).source, 'custom');
  assert.equal(gameMusicLib.resolveGameMusic(g, { musicDir }).source, 'data');
  assert.equal(gameMusicLib.resolveGameMusic({ id: 'steam:999', installDir }, { musicDir }).file, ostFile);
  assert.equal(gameMusicLib.isAudioFile(path.join(tmp, 'notaudio.txt')), false);
});

test('Gestion du stockage : déplacement Steam natif (copie vérifiée + acf + libraryfolders.vdf)', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-move-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const steamRoot = path.join(tmp, 'Steam');
  const srcLib = path.join(steamRoot, 'steamapps');
  const srcGame = path.join(srcLib, 'common', 'HadesTest');
  const dstLib = path.join(tmp, 'DriveD', 'SteamLibrary');
  fs.mkdirSync(srcGame, { recursive: true });
  fs.mkdirSync(path.join(dstLib, 'steamapps', 'common'), { recursive: true });
  fs.writeFileSync(path.join(srcGame, 'game.bin'), 'hello-world-data');
  const acfPath = path.join(srcLib, 'appmanifest_9999.acf');
  fs.writeFileSync(acfPath, '"AppState"\n{\n\t"appid"\t\t"9999"\n}\n');
  const vdfPath = path.join(srcLib, 'libraryfolders.vdf');
  const escSrc = steamRoot.replace(/\\/g, '\\\\');
  fs.writeFileSync(vdfPath, `"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"${escSrc}"\n\t\t"apps"\n\t\t{\n\t\t\t"9999"\t\t"16"\n\t\t}\n\t}\n}\n`);

  assert.equal(storageMoveLib.updateSteamLibraryVdf(vdfPath, dstLib, 9999, 16), true);
  const updated = fs.readFileSync(vdfPath, 'utf8');
  assert.match(updated, /"1"/);
  assert.match(updated, /"9999"\s+"16"/);

  const mv = storageMoveLib.inspectMovable(
    { id: 'steam:9999', source: 'steam', installed: true, sizeOnDisk: 1024, installDir: srcGame },
    [{ letter: 'C:', free: 50e9, total: 100e9 }, { letter: 'D:', free: 80e9, total: 100e9 }],
  );
  assert.equal(mv.movable, true);
  assert.equal(mv.targets.length, 1);
  assert.equal(mv.targets[0].enoughSpace, true);
});

test('RecompLauncher : détection locale et sélection de l’installateur Windows GitHub', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-recomp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const exe = path.join(tmp, 'RecompLauncher', 'RecompLauncher.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'bin');

  assert.equal(recompLib.detectExe({ env: { LOCALAPPDATA: tmp } }), exe);
  const picked = recompLib.pickWindowsAsset([{
    tag_name: 'v0.95.0-beta.2',
    assets: [
      { name: 'RecompLauncher_0.95.0-beta.2_amd64.deb', browser_download_url: 'https://github.com/elripalda/RecompLauncher/releases/download/v0.95.0-beta.2/RecompLauncher_0.95.0-beta.2_amd64.deb', size: 1234 },
      { name: 'RecompLauncher_0.95.0-beta.2_x64-setup.exe', browser_download_url: 'https://github.com/elripalda/RecompLauncher/releases/download/v0.95.0-beta.2/RecompLauncher_0.95.0-beta.2_x64-setup.exe', size: 999999 },
    ],
  }]);
  assert.equal(picked.tag, 'v0.95.0-beta.2');
  assert.equal(picked.name, 'RecompLauncher_0.95.0-beta.2_x64-setup.exe');
});

test('Boutique multi-boutiques : CheapShark, ITAD v2, conversion EUR, sécurité URL et raccourcis externes', () => {
  // Mapping des boutiques CheapShark & ITAD
  assert.deepEqual(dealsLib.mapCheapSharkStore('25'), { store: 'epic', shop: 'Epic' });
  assert.deepEqual(dealsLib.mapCheapSharkStore('13'), { store: 'ubisoft', shop: 'Ubisoft' });
  assert.deepEqual(dealsLib.mapCheapSharkStore('15'), { store: 'fanatical', shop: 'Fanatical' });
  assert.deepEqual(dealsLib.mapCheapSharkStore('27'), { store: 'gamesplanet', shop: 'Gamesplanet' });
  assert.deepEqual(dealsLib.mapItadShop({ name: 'EA App' }), { store: 'ea', shop: 'EA App' });
  assert.deepEqual(dealsLib.mapItadShop({ name: 'Humble Store' }), { store: 'humble', shop: 'Humble Store' });
  assert.deepEqual(dealsLib.mapItadShop({ name: 'Microsoft Store' }), { store: 'xbox', shop: 'Xbox / Microsoft' });

  // Conversion USD → EUR et prix exact ITAD EUR + plus bas historique
  const approx = dealsLib.usdPriceToEur('10.00', '50.00', '80', 0.92);
  assert.equal(approx.cents, 920);
  assert.equal(approx.final, '≈ 9,20 €');
  assert.equal(approx.base, '≈ 46,00 €');
  assert.equal(approx.pct, 80);
  assert.equal(approx.approx, true);

  const exact = dealsLib.formatItadPrice({ amountInt: 1499, currency: 'EUR' }, { amountInt: 5999, currency: 'EUR' }, 75);
  assert.equal(exact.final, '14,99 €');
  assert.equal(exact.base, '59,99 €');
  assert.equal(exact.approx, false);

  const low = dealsLib.formatHistoryLow({ amountInt: 1499, currency: 'EUR' }, 1499);
  assert.equal(low.isHistoricLow, true);
  assert.equal(low.final, '14,99 €');

  // Sécurité des cibles d'ouverture : autorise uniquement les domaines vérifiés
  assert.equal(
    dealsLib.target({ store: 'fanatical', url: 'https://www.cheapshark.com/redirect?dealID=abc%3D' }),
    'https://www.cheapshark.com/redirect?dealID=abc%3D',
  );
  assert.equal(
    dealsLib.target({ store: 'ea', url: 'https://itad.link/o/12345/' }),
    'https://itad.link/o/12345/',
  );
  assert.equal(dealsLib.target({ store: 'reseller', url: 'https://evil.example/phish' }), null);

  // Raccourcis externes Instant Gaming / GG.deals / ITAD / EA / Xbox
  assert.equal(dealsLib.externalCompareUrl('instantgaming', 'Elden Ring', 'fr'), 'https://www.instant-gaming.com/fr/rechercher/?query=Elden%20Ring');
  assert.equal(dealsLib.externalCompareUrl('ggdeals', 'Elden Ring', 'fr'), 'https://gg.deals/fr/games/?title=Elden%20Ring');
  assert.equal(dealsLib.externalCompareUrl('ea', 'FC 26', 'fr'), 'https://www.ea.com/fr-fr/search?q=FC%2026');
  assert.equal(dealsLib.externalCompareUrl('xbox', 'Halo', 'fr'), 'https://www.xbox.com/fr-FR/search/results/games?q=Halo');
  assert.equal(dealsLib.externalCompareUrl('unknown', 'Halo', 'fr'), null);

  // Classement multi-boutiques : conserve Fanatical + Gamesplanet + Ubisoft + priorité EUR exact > USD estimé
  const emptyProfile = storeDiscoveryLib.buildProfile([]);
  const ranked = storeDiscoveryLib.rankCandidates([
    { id: 'cs:1', store: 'ubisoft', shop: 'Ubisoft', kind: 'promo', title: 'Assassin Creed Mirage', price: { final: '≈ 18,80 €', pct: 60, cents: 1880, approx: true }, url: 'https://www.cheapshark.com/redirect?dealID=1' },
    { id: 'itad:1', store: 'ubisoft', shop: 'Ubisoft', kind: 'promo', title: 'Assassin Creed Mirage', price: { final: '19,99 €', pct: 60, cents: 1999, approx: false }, historyLow: { final: '19,99 €', cents: 1999, isHistoricLow: true }, url: 'https://itad.link/o/1/' },
    { id: 'cs:2', store: 'fanatical', shop: 'Fanatical', kind: 'promo', title: 'Assassin Creed Mirage', price: { final: '≈ 16,50 €', pct: 67, cents: 1650, approx: true }, url: 'https://www.cheapshark.com/redirect?dealID=2' },
    { id: 'cs:3', store: 'gamesplanet', shop: 'Gamesplanet', kind: 'promo', title: 'Assassin Creed Mirage', price: { final: '≈ 17,90 €', pct: 64, cents: 1790, approx: true }, url: 'https://www.cheapshark.com/redirect?dealID=3' },
  ], emptyProfile);

  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].store, 'fanatical');
  assert.equal(ranked[0].otherOffers.length, 2);
  assert.equal(ranked[0].otherOffers[1].price.final, '19,99 €', 'EUR exact ITAD prioritaire sur USD estimé pour la même boutique');
  assert.equal(ranked[0].otherOffers[0].url, 'https://www.cheapshark.com/redirect?dealID=3');
  assert.equal(ranked[0].reason.kind, 'historicLow');
});
