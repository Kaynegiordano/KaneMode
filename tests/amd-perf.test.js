'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const amdPerf = require('../host/lib/amd-perf');
const ryzenadj = require('../host/lib/ryzenadj');
const upscalers = require('../host/lib/upscalers');

test('amd-perf normalise correctement les profils CPU/GPU et résolutions par jeu', () => {
  assert.deepEqual(amdPerf.normalizeGameCpu({ preset: 'gpu' }), { preset: 'gpu', boost: false, epp: 75, gpuClock: null });
  assert.deepEqual(amdPerf.normalizeGameCpu({ preset: 'cpu', gpuClock: 1800 }), { preset: 'cpu', boost: true, epp: 10, gpuClock: 1800 });
  assert.equal(amdPerf.normalizeGameCpu({ preset: 'invalid', gpuClock: 99999 }), null);

  assert.deepEqual(amdPerf.normalizeGameRes('1280x720'), { size: '1280x720', rsr: false });
  assert.deepEqual(amdPerf.normalizeGameRes({ size: '1600x900', rsr: true }), { size: '1600x900', rsr: true });
  assert.equal(amdPerf.normalizeGameRes({ size: 'bad' }), null);
});

test('recommendVram adapte les recommandations entre consoles 16 Go et 24/32 Go', () => {
  assert.deepEqual(amdPerf.recommendVram(16, 512), { ramGb: 16, vramGb: 0.5, status: 'low', recommendedGb: 6 });
  assert.deepEqual(amdPerf.recommendVram(16, 6144), { ramGb: 16, vramGb: 6, status: 'ok', recommendedGb: 6 });
  assert.deepEqual(amdPerf.recommendVram(16, 8192), { ramGb: 16, vramGb: 8, status: 'high', recommendedGb: 6 });
  assert.deepEqual(amdPerf.recommendVram(24, 8192), { ramGb: 24, vramGb: 8, status: 'ok', recommendedGb: 8 });
  assert.deepEqual(amdPerf.recommendVram(24, 2048), { ramGb: 24, vramGb: 2, status: 'low', recommendedGb: 8 });
});

test('shaderCacheInfo et clearShaderCache nettoient DxCache / VkCache sans supprimer les dossiers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-shaders-'));
  try {
    const dx = path.join(tmp, 'AMD', 'DxCache');
    const vk = path.join(tmp, 'AMD', 'VkCache');
    fs.mkdirSync(dx, { recursive: true });
    fs.mkdirSync(vk, { recursive: true });
    fs.writeFileSync(path.join(dx, 'a.bin'), Buffer.alloc(1024 * 256));
    fs.writeFileSync(path.join(vk, 'b.bin'), Buffer.alloc(1024 * 512));

    const before = amdPerf.shaderCacheInfo(tmp);
    assert.equal(before.present, true);
    assert.equal(before.files, 2);
    assert.ok(before.bytes === 1024 * 768);

    const cleared = amdPerf.clearShaderCache(tmp);
    assert.equal(cleared.removed, 2);
    assert.equal(cleared.skipped, 0);
    assert.equal(cleared.after.files, 0);
    assert.equal(fs.existsSync(dx), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ryzenadj sélectionne l’archive win64 et borne les limites TDP / température / iGPU', () => {
  const asset = ryzenadj.pickWindowsAsset([
    { name: 'ryzenadj-linux-x64.tar.gz' },
    { name: 'ryzenadj-win64.zip' },
  ]);
  assert.equal(asset.name, 'ryzenadj-win64.zip');

  const tdp = ryzenadj.buildTdpArgs({ spl: 18, sppt: 22, fppt: 28 });
  assert.deepEqual(tdp.args, ['--stapm-limit=18000', '--slow-limit=22000', '--fast-limit=28000']);

  const clamped = ryzenadj.buildTdpArgs({ spl: 2, sppt: 99, fppt: 99 });
  assert.deepEqual(clamped.watts, { spl: 5, sppt: 45, fppt: 45 });

  assert.deepEqual(ryzenadj.buildTempArgs(82).args, ['--tctl-temp=82']);
  assert.deepEqual(ryzenadj.buildTempArgs(120).args, ['--tctl-temp=95']);

  assert.deepEqual(ryzenadj.buildGpuClockArgs(1600).args, ['--gfx-clk=1600']);
  assert.deepEqual(ryzenadj.buildGpuClockArgs(0).args, ['--min-gfxclk-freq=0', '--max-gfxclk-freq=0']);
});

test('buildGamePreset génère les profils 1 clic adaptés à l’écran (1080p Ally et 800p Deck)', () => {
  const ally = {
    resolutions: ['1920x1080', '1600x900', '1280x720'],
    currentRes: '1920x1080',
    rsrSupported: true,
    limits: [{ fps: 30, hz: 120 }, { fps: 40, hz: 120 }, { fps: 60, hz: 120 }],
  };
  const max = amdPerf.buildGamePreset('fps_max', ally);
  assert.equal(max.preset, 'fps_max');
  assert.equal(max.mode, 'performance');
  assert.deepEqual(max.res, { size: '1600x900', rsr: true });
  assert.equal(max.cpu.preset, 'gpu');
  assert.equal(max.cpu.boost, false);
  assert.equal(max.cpu.epp, 75);

  const b720 = amdPerf.buildGamePreset('boost_720p', ally);
  assert.deepEqual(b720.res, { size: '1280x720', rsr: true });

  const bat = amdPerf.buildGamePreset('battery_45', ally);
  assert.equal(bat.fps, 40);
  assert.equal(bat.autoTdp, 40);
  assert.equal(bat.refresh, 120);

  const deck = amdPerf.buildGamePreset('fps_max', {
    resolutions: ['1280x800', '1280x720'],
    currentRes: '1280x800',
    rsrSupported: false,
  });
  assert.equal(deck.res, null); // déjà en 800p : pas de baisse inutile

  const reset = amdPerf.buildGamePreset(null, ally);
  assert.equal(reset.preset, null);
  assert.equal(reset.mode, null);
  assert.equal(reset.res, null);

  // Nouveaux profils unifiés (Autonomie / Équilibré / Performant)
  const eco = amdPerf.buildGamePreset('eco', ally);
  assert.equal(eco.mode, 'eco');
  assert.equal(eco.fps, 40);
  assert.equal(eco.autoTdp, 40);

  const bal = amdPerf.buildGamePreset('balanced', ally);
  assert.equal(bal.mode, 'balanced');
  assert.equal(bal.res, null);
  assert.equal(bal.fps, 60);
  assert.equal(bal.cpu.boost, 4);

  const perf = amdPerf.buildGamePreset('performance', ally);
  assert.equal(perf.mode, 'performance');
  assert.deepEqual(perf.res, { size: '1600x900', rsr: true });
  assert.equal(perf.fps, 0);
  assert.equal(perf.useOptiXess, false);

  // Mode Performant avec OptiScaler Intel XeSS éligible : conserve le 1080p natif pour un HUD net
  const perfXess = amdPerf.buildGamePreset('performance', { ...ally, optiXess: true });
  assert.equal(perfXess.mode, 'performance');
  assert.equal(perfXess.res, null);
  assert.equal(perfXess.useOptiXess, true);

  // Préréglage 1 clic Apex Neural (ANR) : mode performance, résolution native (zéro RSR/FSR), débloque 120 Hz VRR si écran à 60 Hz
  assert.equal(amdPerf.buildGamePreset('anr', { ...ally, anrEligible: false }), null);
  const anrPreset = amdPerf.buildGamePreset('anr', { ...ally, anrEligible: true, vrr: true, maxScreen: 120, currentHz: 60 });
  assert.equal(anrPreset.preset, 'anr');
  assert.equal(anrPreset.mode, 'performance');
  assert.equal(anrPreset.res, null);
  assert.equal(anrPreset.fps, 0);
  assert.equal(anrPreset.refresh, 120);
  assert.equal(anrPreset.useAnr, true);

  const anrFluid = amdPerf.resolveFluidityPlan({ target: 'auto' }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
    optiFg: true,
    optiFgEngine: 'anrfg',
    optiEngine: 'anr',
  });
  assert.equal(anrFluid.engine, 'anrfg');
  assert.equal(anrFluid.useDriverFg, false);
  assert.equal(anrFluid.enableFfxUpgrade, false);
});

test('power-profiles débloque automatiquement 30 W dès que le chargeur est suffisant (ROG Ally X)', async () => {
  const powerLib = require('../host/lib/power-profiles');
  let cfg = { powerProfiles: { auto: true, plugTurbo: true, saverEco: true, battery: {}, ac: {} } };
  let pol = { ac: true, charger30w: false, chargerMode: 2, saver: false };
  const calls = [];
  const ctrl = powerLib.create({
    read: () => cfg,
    write: next => { cfg = next; },
    policy: async () => pol,
    turbo: async () => true,
    expand: async (prof, src, opts) => ({ ...prof, src, charger30w: opts.charger30w }),
    apply: async (expanded, opts) => { calls.push({ expanded, opts }); return { done: ['vendor', 'tdp'], errors: [] }; },
    applied: () => {},
  });

  // Chargeur faible au branchement (charger30w = false) : reste prudemment en Équilibré (pas de 30 W)
  await ctrl.sync();
  assert.equal(cfg.powerProfiles.ac.mode, 'balanced');
  assert.equal(calls[calls.length - 1].expanded.charger30w, false);

  // Dès que le chargeur 65 W+ est négocié (charger30w passe à true) : débloque Performant 30 W !
  pol = { ac: true, charger30w: true, chargerMode: 1, saver: false };
  await ctrl.sync();
  assert.equal(cfg.powerProfiles.ac.mode, 'performance');
  assert.equal(calls[calls.length - 1].expanded.charger30w, true);
});

test('power-profiles conserve le mode Personnalisé au réveil, au redémarrage et après l’économiseur d’énergie', async () => {
  const powerLib = require('../host/lib/power-profiles');
  let cfg = { powerProfiles: { auto: true, plugTurbo: true, saverEco: true, battery: { mode: 'balanced' }, ac: { mode: 'performance' } } };
  let pol = { ac: true, charger30w: true, chargerMode: 1, saver: false };
  const appliedModes = [];
  const makeCtrl = () => powerLib.create({
    read: () => JSON.parse(JSON.stringify(cfg)),
    write: next => { cfg = JSON.parse(JSON.stringify(next)); },
    policy: async () => pol,
    turbo: async () => true,
    expand: async prof => (['eco', 'balanced', 'performance'].includes(prof.mode) ? { mode: prof.mode } : {}),
    apply: async () => ({ done: ['powermode'], errors: [] }),
    applied: m => appliedModes.push(m),
  });

  const ctrl = makeCtrl();
  // Bascule en Personnalisé (ex. pour Auto-TDP) dès l'ouverture, avant même le premier tick sync()
  await ctrl.select('custom');
  assert.equal(cfg.powerProfiles.ac.mode, 'custom');
  assert.equal(appliedModes.at(-1), 'custom');

  // Tick keepPerf normal, sortie de veille (refresh: true) et redémarrage à froid : Personnalisé est préservé
  await ctrl.sync();
  await ctrl.sync({ refresh: true });
  assert.equal(cfg.powerProfiles.ac.mode, 'custom');
  assert.equal(appliedModes.at(-1), 'custom');

  const restarted = makeCtrl();
  await restarted.sync();
  assert.equal(cfg.powerProfiles.ac.mode, 'custom');
  assert.equal(appliedModes.at(-1), 'custom');

  // Économiseur Windows actif puis coupé : revient bien en Personnalisé
  pol = { ...pol, saver: true };
  await restarted.sync();
  assert.equal(appliedModes.at(-1), 'eco');
  pol = { ...pol, saver: false };
  await restarted.sync();
  assert.equal(cfg.powerProfiles.ac.mode, 'custom');
  assert.equal(appliedModes.at(-1), 'custom');

  // Débranchement physique réel sur ROG Ally (plugTurbo actif) : repasse en Équilibré sur batterie
  pol = { ac: false, charger30w: false, chargerMode: 0, saver: false };
  await restarted.sync();
  assert.equal(cfg.powerProfiles.battery.mode, 'balanced');
});

test('resolveGameExe trouve le vrai .exe d’un jeu Steam/Unreal pour Game Booster', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-exe-'));
  try {
    const bin = path.join(tmp, 'Game', 'Binaries', 'Win64');
    fs.mkdirSync(bin, { recursive: true });
    const exe = path.join(bin, 'MyRpg-Win64-Shipping.exe');
    fs.writeFileSync(exe, 'EXE');
    const found = upscalers.resolveGameExe({
      id: 'steam:123',
      launch: { kind: 'uri', target: 'steam://rungameid/123' },
      installDir: tmp,
    });
    assert.equal(found, exe);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('adaptiveCpuForTdp adapte le boost CPU et l’EPP selon l’enveloppe TDP (≤17W, 18–24W, ≥25W)', () => {
  const low = amdPerf.adaptiveCpuForTdp(15);
  assert.equal(low.boost, 0);
  assert.equal(low.epp, 75);

  const mid = amdPerf.adaptiveCpuForTdp(20);
  assert.equal(mid.boost, 4); // Efficient Enabled
  assert.equal(mid.epp, 55);

  const high = amdPerf.adaptiveCpuForTdp(30);
  assert.equal(high.boost, 2); // Boost activé pour éviter les goulots CPU en Turbo
  assert.equal(high.epp, 35);

  assert.deepEqual(amdPerf.normalizeGameCpu({ boost: 4, epp: 55 }), { preset: null, boost: 4, epp: 55, gpuClock: null });
});

test('ryzenadj ne passe pas --power-saving sur un profil performance/gpu et cache findExe', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-ryzen-'));
  try {
    const rz = ryzenadj.create({ dataDir: tmp, isAmdCpu: async () => true });
    assert.equal(rz.isReady(), false);
    const res = await rz.applyPowerBias('gpu');
    assert.equal(res.ok, true); // sans erreur même sans ryzenadj.exe : pas de --power-saving forcé
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Fluidité ×2 (AFMF 2.1 / Smooth Motion / OptiFG) : cibles VRR, exclusion Chill/Anti-Lag et anti-doublon OptiFG', () => {
  const autoTdp = require('../host/lib/auto-tdp');

  assert.equal(amdPerf.normalizeGameFluidity(null), null);
  assert.equal(amdPerf.normalizeGameFluidity('off'), null);
  assert.equal(amdPerf.normalizeGameFluidity({ target: 'bad' }), null);
  assert.deepEqual(amdPerf.normalizeGameFluidity(true), { target: 'auto', fastMotion: 'repeat', searchMode: 'auto' });
  assert.deepEqual(amdPerf.normalizeGameFluidity({ target: 90, fastMotion: 'blend', searchMode: 'high' }), {
    target: 90,
    fastMotion: 'blend',
    searchMode: 'high',
  });

  // 1. ROG Ally X (120 Hz VRR, console portable AMD) : Adaptatif VRR → 58×2 = 116 i/s, mode Performance iGPU (2), Chill 58 (donc Anti-Lag OFF)
  const allyAuto = amdPerf.resolveFluidityPlan({ target: 'auto' }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
    optiFg: false,
  });
  assert.equal(allyAuto.active, true);
  assert.equal(allyAuto.engine, 'afmf');
  assert.equal(allyAuto.useDriverFg, true);
  assert.equal(allyAuto.baseFps, 58);
  assert.equal(allyAuto.targetFps, 116);
  assert.equal(allyAuto.driverFpsCap, 58);
  assert.equal(allyAuto.useAntiLag, false); // Chill et Anti-Lag sont mutuellement exclusifs dans ADLX
  assert.equal(allyAuto.afmfPerfMode, 2); // AFMF_PERFORMANCE_MODE_PERFORMANCE sur iGPU
  assert.equal(allyAuto.enableFfxUpgrade, true);

  // 2. ROG Ally X : Équilibré 90 i/s → 45×2 = 90 i/s
  const ally90 = amdPerf.resolveFluidityPlan({ target: 90, fastMotion: 'blend' }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
  });
  assert.equal(ally90.baseFps, 45);
  assert.equal(ally90.targetFps, 90);
  assert.equal(ally90.driverFpsCap, 45);
  assert.equal(ally90.afmfFastMotion, 1);

  // 3. Mode sans plafond (target: 0) : Chill coupé (0), Anti-Lag activé !
  const uncapped = amdPerf.resolveFluidityPlan({ target: 0 }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
  });
  assert.equal(uncapped.driverFpsCap, 0);
  assert.equal(uncapped.useAntiLag, true);

  // 4. Anti-doublon OptiScaler FG : AFMF reste coupé (useDriverFg = false) et le plafond vise la sortie doublée (116 i/s)
  const withOptiFg = amdPerf.resolveFluidityPlan({ target: 'auto' }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
    optiFg: true,
  });
  assert.equal(withOptiFg.engine, 'optifg');
  assert.equal(withOptiFg.useDriverFg, false);
  assert.equal(withOptiFg.driverFpsCap, 116);

  const withXefg = amdPerf.resolveFluidityPlan({ target: 'auto' }, {
    screenHz: 120,
    vrr: true,
    vendor: 'amd',
    isHandheld: true,
    optiFg: true,
    optiFgEngine: 'xefg',
  });
  assert.equal(withXefg.engine, 'xefg');
  assert.equal(withXefg.useDriverFg, false);
  assert.equal(withXefg.driverFpsCap, 116);

  // 5. NVIDIA Smooth Motion sur PC fixe : Smooth Motion + Faible latence simultanés
  const nv = amdPerf.resolveFluidityPlan({ target: 'auto' }, {
    screenHz: 144,
    vrr: true,
    vendor: 'nvidia',
    isHandheld: false,
  });
  assert.equal(nv.fgFeature, 'smooth');
  assert.equal(nv.baseFps, 70);
  assert.equal(nv.targetFps, 140);
  assert.equal(nv.useAntiLag, true);

  // 6. Auto-TDP : borne automatiquement sa cible d'images rendues (60 → 45) quand AFMF bride les images rendues à 45
  let cfg = { autoTdp: { enabled: true, targetFps: 60 }, gameFluidity: { 'steam:1': { target: 90 } } };
  const ctrl = autoTdp.create({
    read: () => cfg,
    write: next => { cfg = next; },
    isGameFront: () => true,
    currentGameId: () => 'steam:1',
    sample: async () => null,
    limits: async () => null,
    applyTdp: async () => {},
    capTarget: (c, id) => {
      const p = amdPerf.resolveFluidityPlan((c.gameFluidity || {})[id], { screenHz: 120, vrr: true, vendor: 'amd', isHandheld: true });
      return p.active && p.useDriverFg && p.renderedFpsCap > 0 ? p.renderedFpsCap : 0;
    },
  });
  assert.equal(ctrl.effectiveTarget('steam:1'), 45);
});
