'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const upscalers = require('../host/lib/upscalers');

test('parseSha256Sums lit les empreintes officielles SHA256SUMS.txt', () => {
  const hash = 'a'.repeat(64);
  const map = upscalers.parseSha256Sums(`${hash}  Magpie-v0.13.0-x64.zip\n${'b'.repeat(64)} *OptiScaler_0.9.5.7z\n`);
  assert.equal(map.get('magpie-v0.13.0-x64.zip'), hash);
  assert.equal(map.get('optiscaler_0.9.5.7z'), 'b'.repeat(64));
});

test('pickReleaseAsset sélectionne le bon paquet Windows pour Magpie, OptiScaler et ANR', () => {
  assert.equal(upscalers.pickReleaseAsset('magpie', [{ name: 'Magpie-v0.13.0-ARM64.zip' }, { name: 'Magpie-v0.13.0-x64.zip' }]).name, 'Magpie-v0.13.0-x64.zip');
  assert.equal(upscalers.pickReleaseAsset('optiscaler', [{ name: 'Optiscaler_0.9.5-final.20261116.7z' }]).name, 'Optiscaler_0.9.5-final.20261116.7z');
  assert.equal(upscalers.pickReleaseAsset('anr', [
    { name: 'anr-0.2.0-standalone.zip' },
    { name: 'anr-0.2.0-optiscaler-addon.zip' },
    { name: 'anr-0.2.0-optiscaler-full.zip' },
    { name: 'anr-sdk-windows-x64-0.2.0.zip' },
  ]).name, 'anr-0.2.0-optiscaler-full.zip');
  assert.equal(upscalers.pickReleaseAsset('anr-sdk', [
    { name: 'anr-0.2.0-optiscaler-full.zip' },
    { name: 'anr-sdk-windows-x64-0.2.0.zip' },
  ]).name, 'anr-sdk-windows-x64-0.2.0.zip');
});

test('Apex Neural Rendering (ANR) par jeu : injection SR + RR + FG, coupure complète de FSR, assainissement des INI et nettoyage réversible', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-anr-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const anrGame = path.join(dataDir, 'tools', 'anr', 'game');
    const dlssDir = path.join(anrGame, 'OptiScaler', 'custom', 'Apex Neural Rendering', 'dlss');
    const dlssgDir = path.join(anrGame, 'OptiScaler', 'custom', 'Apex Neural Rendering', 'dlssg');
    fs.mkdirSync(dlssDir, { recursive: true });
    fs.mkdirSync(dlssgDir, { recursive: true });
    fs.writeFileSync(path.join(anrGame, 'dxgi.dll'), 'APEX_OPTI_BIN');
    fs.writeFileSync(path.join(dlssDir, 'nvngx.dll'), 'ANR_SR_RR_BIN');
    fs.writeFileSync(path.join(dlssDir, 'anr_sr.ini'), 'sr = 1\r\nrr = 1\r\nfg = 1\r\nauto_dumps = 1\r\noverlay = 1\r\noverlay_key = F11\r\nrecord_key = F6\r\ncapture_key = F7\r\n');
    fs.writeFileSync(path.join(dlssgDir, 'nvngx_dlssg.dll'), 'ANR_FG_BIN');
    fs.writeFileSync(path.join(dlssgDir, 'nr_fg.ini'), 'auto_dumps = 1\r\nrecord = 1\r\nrecord_key = F6\r\ncapture_key = F7\r\noverlay = 1\r\noverlay_key = F11\r\n');

    const gameRoot = path.join(tmp, 'CyberGame');
    fs.mkdirSync(gameRoot, { recursive: true });
    fs.writeFileSync(path.join(gameRoot, 'CyberGame.exe'), 'EXE');

    const mgr = upscalers.create({ dataDir, getVendor: async () => 'amd' });
    const game = { id: 'g-anr', name: 'CyberGame', installDir: gameRoot };

    const st0 = mgr.gameStatus(game);
    assert.equal(st0.anrReady, true);
    assert.equal(st0.optiReady, false);

    const st1 = await mgr.enableForGame(game, { engine: 'anr', preset: 'performance', fg: true, managedByPreset: true });
    assert.equal(st1.enabled, true);
    assert.equal(st1.engine, 'anr');
    assert.equal(st1.fg, true);
    assert.equal(st1.fgOutput, 'anrfg');
    assert.equal(st1.managedByPreset, true);
    assert.equal(st1.proxy, 'dxgi.dll');
    assert.equal(fs.readFileSync(path.join(gameRoot, 'dxgi.dll'), 'utf8'), 'APEX_OPTI_BIN');

    const optiIni = fs.readFileSync(path.join(gameRoot, 'OptiScaler.ini'), 'utf8');
    assert.match(optiIni, /Dx12Upscaler=Apex Neural Rendering/);
    assert.match(optiIni, /Dx11Upscaler=Apex Neural Rendering/);
    assert.match(optiIni, /VulkanUpscaler=Apex Neural Rendering/);
    assert.match(optiIni, /RRAllowRegularUpscalers=false/);
    assert.match(optiIni, /FGInput=nvngxfg/);
    assert.match(optiIni, /FGNvngxReplacement=Apex Neural Rendering/);
    assert.match(optiIni, /Fsr4Update=false/);
    assert.match(optiIni, /FsrAgilitySDKUpgrade=false/);

    // Vérifie que le HUD F11, la capture F6/F7 et les minidumps auto sont coupés dans le dossier du jeu
    const srIni = fs.readFileSync(path.join(gameRoot, 'OptiScaler', 'custom', 'Apex Neural Rendering', 'dlss', 'anr_sr.ini'), 'utf8');
    assert.match(srIni, /overlay = 0/);
    assert.match(srIni, /record_key =\s*$/m);
    assert.match(srIni, /auto_dumps = 0/);
    const fgIni = fs.readFileSync(path.join(gameRoot, 'OptiScaler', 'custom', 'Apex Neural Rendering', 'dlssg', 'nr_fg.ini'), 'utf8');
    assert.match(fgIni, /record = 0/);
    assert.match(fgIni, /overlay = 0/);

    // Nettoyage complet en un clic
    fs.writeFileSync(path.join(gameRoot, 'OptiScaler.log'), 'LOG');
    const stOff = mgr.disableForGame(game);
    assert.equal(stOff.enabled, false);
    assert.equal(fs.existsSync(path.join(gameRoot, 'dxgi.dll')), false);
    assert.equal(fs.existsSync(path.join(gameRoot, 'OptiScaler')), false);
    assert.equal(fs.existsSync(path.join(gameRoot, 'OptiScaler.ini')), false);
    assert.equal(fs.existsSync(path.join(gameRoot, 'OptiScaler.log')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OptiScaler par jeu : Intel XeSS + XeFG/XeLL par défaut sur AMD, copies compagnons v0.9.5, dxgi préservée et nettoyage complet', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-opti-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const optiDir = path.join(dataDir, 'tools', 'optiscaler');
    fs.mkdirSync(optiDir, { recursive: true });
    fs.writeFileSync(path.join(optiDir, 'OptiScaler.dll'), 'OPTI_BIN');
    fs.writeFileSync(path.join(optiDir, 'amd_fidelityfx_dx12.dll'), 'FFX_BIN');
    fs.writeFileSync(path.join(optiDir, 'libxess.dll'), 'XESS_BIN');
    fs.writeFileSync(path.join(optiDir, 'libxess_fg.dll'), 'XEFG_BIN');
    fs.writeFileSync(path.join(optiDir, 'libxell.dll'), 'XELL_BIN');
    fs.writeFileSync(path.join(optiDir, 'fakenvapi.dll'), 'FNA_BIN');
    fs.writeFileSync(path.join(optiDir, 'fakenvapi.ini'), '[fakenvapi]\r\n');
    fs.writeFileSync(path.join(optiDir, 'dlssg_to_fsr3_amd_is_better.dll'), 'NUKEM_BIN');

    // Jeu Unreal avec Binaries\Win64 et une dxgi.dll déjà présente (ex: ReShade)
    const gameRoot = path.join(tmp, 'MyGame');
    const binDir = path.join(gameRoot, 'Game', 'Binaries', 'Win64');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'MyGame-Win64-Shipping.exe'), 'EXE');
    fs.writeFileSync(path.join(binDir, 'dxgi.dll'), 'EXISTING_DXGI');

    const mgr = upscalers.create({ dataDir, getVendor: async () => 'amd' });
    const game = { id: 'g1', name: 'MyGame', installDir: gameRoot };

    const st0 = mgr.gameStatus(game);
    assert.equal(st0.supported, true);
    assert.equal(st0.enabled, false);
    assert.equal(st0.xessReady, true);
    assert.equal(st0.xefgReady, true);
    assert.equal(st0.dir, binDir);

    const st1 = await mgr.enableForGame(game, { preset: 'ultra', fg: true });
    assert.equal(st1.enabled, true);
    assert.equal(st1.engine, 'xess');
    assert.equal(st1.fg, true);
    assert.equal(st1.fgOutput, 'xefg');
    assert.equal(st1.proxy, 'winmm.dll'); // dxgi.dll préservée !
    assert.equal(fs.readFileSync(path.join(binDir, 'dxgi.dll'), 'utf8'), 'EXISTING_DXGI');
    assert.equal(fs.readFileSync(path.join(binDir, 'winmm.dll'), 'utf8'), 'OPTI_BIN');
    for (const f of ['libxess.dll', 'libxess_fg.dll', 'libxell.dll', 'fakenvapi.dll', 'fakenvapi.ini', 'dlssg_to_fsr3_amd_is_better.dll']) {
      assert.equal(fs.existsSync(path.join(binDir, f)), true, `${f} doit être copié`);
    }
    const ini = fs.readFileSync(path.join(binDir, 'OptiScaler.ini'), 'utf8');
    assert.match(ini, /Dx12Upscaler=xess/);
    assert.match(ini, /Dx11Upscaler=xess_12/);
    assert.match(ini, /VulkanUpscaler=xess/);
    assert.match(ini, /\[FrameGen\][\s\S]*Enabled=true[\s\S]*FGInput=upscaler[\s\S]*FGOutput=xefg/);
    assert.match(ini, /\[XeFG\][\s\S]*InterpolationCount=1[\s\S]*UIComposition=true[\s\S]*ForceBorderless=true/);
    assert.match(ini, /\[OptiFG\][\s\S]*HUDFix=true/);
    assert.match(ini, /QualityRatioUltraQuality=1\.3/);
    assert.match(ini, /QualityRatioQuality=1\.5/);
    assert.match(ini, /QualityRatioBalanced=1\.7/);
    assert.match(ini, /QualityRatioPerformance=2\.0/);
    assert.match(ini, /QualityRatioUltraPerformance=3\.0/);

    // Bascule sur AMD FSR 4 Lite (secours APU) + FSR-FG
    const stFsr = await mgr.enableForGame(game, { preset: 'performance', engine: 'fsr4', fg: true });
    assert.equal(stFsr.engine, 'fsr4');
    assert.equal(stFsr.fgOutput, 'fsrfg');
    const iniFsr = fs.readFileSync(path.join(binDir, 'OptiScaler.ini'), 'utf8');
    assert.match(iniFsr, /Dx12Upscaler=fsr31/);
    assert.match(iniFsr, /FGOutput=fsrfg/);
    assert.match(iniFsr, /\[FSR\][\s\S]*Fsr4Update=true[\s\S]*Fsr4ForceEnableInt8=auto/);

    const st2 = mgr.disableForGame(game);
    assert.equal(st2.enabled, false);
    assert.equal(fs.existsSync(path.join(binDir, 'winmm.dll')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'OptiScaler.ini')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'libxell.dll')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'fakenvapi.dll')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'fakenvapi.ini')), false);
    assert.equal(fs.readFileSync(path.join(binDir, 'dxgi.dll'), 'utf8'), 'EXISTING_DXGI');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OptiScaler : Frame Gen désactivé par défaut, repli si ancienne copie sans XeFG, et blocage anti-triche noyau', async () => {
  const defaultIni = upscalers.buildOptiScalerIni({ preset: 'performance', vendor: 'amd' });
  assert.match(defaultIni, /Dx12Upscaler=xess/);
  assert.match(defaultIni, /\[FrameGen\][\s\S]*Enabled=false[\s\S]*FGInput=nofg[\s\S]*FGOutput=nofg/);
  assert.match(defaultIni, /\[OptiFG\][\s\S]*HUDFix=false/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-opti-ac-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const optiDir = path.join(dataDir, 'tools', 'optiscaler');
    fs.mkdirSync(optiDir, { recursive: true });
    fs.writeFileSync(path.join(optiDir, 'OptiScaler.dll'), 'OPTI_BIN');
    fs.writeFileSync(path.join(optiDir, 'amd_fidelityfx_dx12.dll'), 'FFX_BIN');

    const gameRoot = path.join(tmp, 'ProtectedGame');
    fs.mkdirSync(path.join(gameRoot, 'EasyAntiCheat'), { recursive: true });
    fs.writeFileSync(path.join(gameRoot, 'Game.exe'), 'EXE');

    const mgr = upscalers.create({ dataDir, getVendor: async () => 'amd' });
    const game = { id: 'g-ac', name: 'ProtectedGame', installDir: gameRoot };
    assert.equal(mgr.gameStatus(game).antiCheat, true);
    assert.equal(mgr.gameStatus(game).xefgReady, false);
    await assert.rejects(() => mgr.enableForGame(game, { preset: 'balanced' }), err => err.code === 'ANTICHEAT');
    // Forçage explicite sur vieille copie sans libxess : repli propre sur fsr4 / fsrfg
    const forced = await mgr.enableForGame(game, { preset: 'balanced', fg: true, force: true });
    assert.equal(forced.enabled, true);
    assert.equal(forced.engine, 'fsr4');
    assert.equal(forced.fgOutput, 'fsrfg');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Magpie auto par jeu : génère un config.json v0.13+ valide (_defaultProfile en [0], classNameRule non vide, NIS, synchronisation de fenêtre)', async () => {
  assert.equal(upscalers.normalizeMagpieClassName('HwndWrapper[MyApp;;01234567-89ab-cdef-0123-456789abcdef]'), 'MyApp');
  assert.equal(upscalers.normalizeMagpieClassName('Chrome_WidgetWin_4'), 'Chrome_WidgetWin_1');
  assert.equal(upscalers.normalizeMagpieClassName('XWindow_12'), 'XWindow_0');
  assert.equal(upscalers.normalizeMagpieClassName('UnrealWindow'), 'UnrealWindow');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-magpie-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const magDir = path.join(dataDir, 'tools', 'magpie');
    const cfgDir = path.join(magDir, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(magDir, 'Magpie.exe'), 'MAGPIE_BIN');
    // Config utilisateur existante avec un profil tiers placé en [0] et scalingModes sans NIS
    const cfgPath = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      scalingModes: [{ name: 'Lanczos' }, { name: 'AMD FSR 1.0' }, { name: 'Anime4K' }],
      profiles: [{ name: 'Mon Profil Perso', packaged: false, pathRule: 'C:\\Other\\App.exe', classNameRule: 'OtherWnd', autoScale: 0 }],
    }), 'utf8');

    const gameRoot = path.join(tmp, 'IndieGame');
    fs.mkdirSync(gameRoot, { recursive: true });
    const exe = path.join(gameRoot, 'Indie.exe');
    fs.writeFileSync(exe, 'EXE');

    const mgr = upscalers.create({ dataDir });
    const game = { id: 'g-indie', name: 'Indie', installDir: gameRoot };

    const st1 = await mgr.configureMagpieForGame(game, { enabled: true, mode: 'anime4k' });
    assert.equal(st1.installed, true);
    assert.equal(st1.enabled, true);
    assert.equal(st1.mode, 'anime4k');

    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.showNotifyIcon, true);
    assert.equal(saved.showTrayIcon, true);
    // profiles[0] DOIT être _defaultProfile (sans name ni pathRule ni classNameRule)
    assert.equal(saved.profiles[0].name, undefined);
    assert.equal(saved.profiles[0].pathRule, undefined);
    assert.equal(saved.profiles[0]['3DGameMode'], true);
    // Le profil tiers existant est préservé à l'index 1
    assert.equal(saved.profiles[1].name, 'Mon Profil Perso');
    // Toutes les règles générées pour le jeu sont à index >= 2, avec classNameRule non vide et autoScale = 1
    const gameRules = saved.profiles.slice(1).filter(p => p.pathRule === exe);
    assert.ok(gameRules.length >= 4, 'pré-initialise les classes Win32 des moteurs courants');
    for (const r of gameRules) {
      assert.ok(typeof r.classNameRule === 'string' && r.classNameRule.length > 0, 'classNameRule ne doit jamais être vide');
      assert.equal(r.autoScale, 1);
      assert.equal(r.scalingMode, 2); // Anime4K trouvé par nom !
      assert.equal(r['3DGameMode'], true);
    }

    // Mode NIS absent de scalingModes : ajouté automatiquement au tableau scalingModes
    await mgr.configureMagpieForGame(game, { enabled: true, mode: 'nis', classNames: ['CustomEngineWnd'] });
    const withNis = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const nisIdx = withNis.scalingModes.findIndex(m => m.name === 'NIS');
    assert.ok(nisIdx >= 0, 'le shader NIS doit être ajouté s’il manquait');
    const customRule = withNis.profiles.slice(1).find(p => p.pathRule === exe && p.classNameRule === 'CustomEngineWnd');
    assert.ok(customRule, 'la classe Win32 détectée sur la fenêtre du jeu doit être enregistrée');
    assert.equal(customRule.scalingMode, nisIdx);
    assert.equal(customRule.autoScale, 1);

    // Désactivation : supprime uniquement les règles gérées par KaneMode, conserve _defaultProfile et le profil tiers
    const st2 = await mgr.configureMagpieForGame(game, { enabled: false });
    assert.equal(st2.enabled, false);
    const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(after.profiles.length, 2);
    assert.equal(after.profiles[0].pathRule, undefined);
    assert.equal(after.profiles[1].name, 'Mon Profil Perso');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
