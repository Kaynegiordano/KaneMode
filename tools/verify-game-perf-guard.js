'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const perfGuardLib = require('../host/lib/game-perf-guard');

test('Anti-doublons en jeu : neutralise FrameRateLimit, VSync, DynamicRes, FG et HDR puis restaure fidèlement', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-perf-guard-'));
  try {
    const installDir = path.join(tmp, 'DemoGame');
    const binDir = path.join(installDir, 'MyProj', 'Binaries', 'Win64');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'MyProj-Win64-Shipping.exe'), '');

    const localAppData = path.join(tmp, 'LocalAppData');
    const cfgDir = path.join(localAppData, 'MyProj', 'Saved', 'Config', 'Windows');
    fs.mkdirSync(cfgDir, { recursive: true });
    const ini = path.join(cfgDir, 'GameUserSettings.ini');
    const initial = [
      '[/Script/Engine.GameUserSettings]',
      'bUseVSync=True',
      'bUseDynamicResolution=True',
      'FrameRateLimit=60.000000',
      'bEnableDLSSG=True',
      'bUseHDRDisplayOutput=True',
      '',
    ].join('\r\n');
    fs.writeFileSync(ini, initial, 'utf8');

    const game = { id: 'steam:12345', name: 'DemoGame', installDir };
    const found = perfGuardLib.findGameUserSettingsInis(game, localAppData);
    assert.deepEqual(found, [ini]);

    // 1. Activation du mode performance KaneMode (40 i/s sur 120 Hz + OptiScaler FG + SDR)
    const r1 = perfGuardLib.syncGameConfigs(game, {
      mode: 'performance',
      fps: 40,
      refresh: 120,
      opti: { enabled: true, fg: true },
      hdr: 'off',
    }, localAppData);
    assert.equal(r1.files, 1);
    assert.ok(r1.modified.includes('FrameRateLimit'));
    assert.ok(r1.modified.includes('bUseVSync'));
    assert.ok(r1.modified.includes('bUseDynamicResolution'));
    assert.ok(r1.modified.includes('bEnableDLSSG'));
    assert.ok(r1.modified.includes('bUseHDRDisplayOutput'));

    const patched = fs.readFileSync(ini, 'utf8');
    assert.match(patched, /FrameRateLimit=0\.000000/);
    assert.match(patched, /bUseVSync=False/);
    assert.match(patched, /bUseDynamicResolution=False/);
    assert.match(patched, /bEnableDLSSG=False/);
    assert.match(patched, /bUseHDRDisplayOutput=False/);

    // 2. Retrait du mode par jeu : retour exact à la configuration initiale
    const r2 = perfGuardLib.syncGameConfigs(game, { mode: null, fps: null, opti: { enabled: false } }, localAppData);
    assert.equal(r2.restored.length, 5);
    assert.equal(fs.readFileSync(ini, 'utf8'), initial);
    assert.equal(fs.existsSync(ini + '.kanemode-perf.json'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Anti-doublons pilote : coupe AFMF/Smooth Motion et suspend RSR/NIS pendant OptiScaler puis restaure', async () => {
  const calls = [];
  const driverState = {
    available: true,
    afmf: { supported: true, on: true },
    rsr: { supported: true, on: true },
  };
  const mockGfx = {
    async state() { return driverState; },
    async set(feature, value) {
      calls.push([feature, value]);
      if (driverState[feature]) driverState[feature].on = !!value;
    },
  };
  const guard = perfGuardLib.create({ gfx: mockGfx, localAppData: '' });
  const game = { id: 'steam:999', name: 'TestOpti' };
  const res = await guard.beforeLaunch(game, { mode: 'performance', fps: 60, opti: { enabled: true, fg: true } });
  assert.deepEqual(res.driverCleaned, ['afmf', 'rsr']);
  assert.equal(driverState.afmf.on, false);
  assert.equal(driverState.rsr.on, false);

  // Fermeture du jeu : RSR et AFMF suspendus pendant la partie sont restaurés
  await guard.afterGame('steam:999');
  assert.equal(driverState.rsr.on, true);
  assert.equal(driverState.afmf.on, true);

  // Mode simple sans cap FPS ni OptiScaler : la résolution dynamique (DRS) en jeu est préservée
  const basic = perfGuardLib.buildDesiredOverrides({ mode: 'balanced' });
  assert.equal(basic.desired.bUseDynamicResolution, undefined);

  // Fluidité ×2 (AFMF 2.1 sans OptiScaler) : coupe V-Sync, FrameRateLimit et FG interne en jeu pour éviter les conflits
  const fluid = perfGuardLib.buildDesiredOverrides({ fluidity: { target: 'auto' } });
  assert.equal(fluid.active, true);
  assert.equal(fluid.desired.FrameRateLimit, '0.000000');
  assert.equal(fluid.desired.bUseVSync, 'False');
  assert.equal(fluid.desired.bEnableDLSSG, 'False');

  // Apex Neural Rendering (ANR) : coupe toutes les clés FSR/FFX en jeu + ffxfsr/ffxfg du pilote, et active DLSS/DLSS-G
  const anrOverrides = perfGuardLib.buildDesiredOverrides({
    mode: 'performance',
    opti: { enabled: true, engine: 'anr', fg: true },
  });
  assert.equal(anrOverrides.desired.bEnableFSR, 'False');
  assert.equal(anrOverrides.desired.bEnableFSR3, 'False');
  assert.equal(anrOverrides.desired.FFXFIEnabled, 'False');
  assert.equal(anrOverrides.desired.FSR3Quality, '0');
  assert.equal(anrOverrides.desired.bEnableDLSS, 'True');
  assert.equal(anrOverrides.desired.bEnableDLSSG, 'True');

  driverState.ffxfsr = { supported: true, on: true };
  driverState.ffxfg = { supported: true, on: true };
  const anrLaunch = await guard.beforeLaunch({ id: 'steam:1000', name: 'TestAnr' }, {
    mode: 'performance',
    opti: { enabled: true, engine: 'anr', fg: true },
  });
  assert.deepEqual(anrLaunch.driverCleaned, ['afmf', 'rsr', 'ffxfsr', 'ffxfg']);
  assert.equal(driverState.ffxfsr.on, false);
  assert.equal(driverState.ffxfg.on, false);
  await guard.afterGame('steam:1000');
  assert.equal(driverState.ffxfsr.on, true);
  assert.equal(driverState.ffxfg.on, true);
});
