'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const upscalers = require('../host/lib/upscalers');

test('parseSha256Sums lit les empreintes officielles SHA256SUMS.txt', () => {
  const hash = 'a'.repeat(64);
  const map = upscalers.parseSha256Sums(`${hash}  Veyra-2.2.5-AMD-win64-portable.zip\n${'b'.repeat(64)} *Veyra-2.2.5-NVIDIA-win64-portable.zip\n`);
  assert.equal(map.get('veyra-2.2.5-amd-win64-portable.zip'), hash);
  assert.equal(map.get('veyra-2.2.5-nvidia-win64-portable.zip'), 'b'.repeat(64));
});

test('pickReleaseAsset sélectionne le bon paquet AMD ou NVIDIA pour Veyra, Magpie et OptiScaler', () => {
  const veyraAssets = [
    { name: 'Veyra-2.2.5-AMD-win64-portable-RadioSub.zip.001' },
    { name: 'Veyra-2.2.5-AMD-win64-portable.zip' },
    { name: 'Veyra-2.2.5-NVIDIA-win64-portable.zip' },
  ];
  assert.equal(upscalers.pickReleaseAsset('veyra', veyraAssets, 'amd').name, 'Veyra-2.2.5-AMD-win64-portable.zip');
  assert.equal(upscalers.pickReleaseAsset('veyra', veyraAssets, 'nvidia').name, 'Veyra-2.2.5-NVIDIA-win64-portable.zip');
  assert.equal(upscalers.pickReleaseAsset('magpie', [{ name: 'Magpie-v0.13.0-ARM64.zip' }, { name: 'Magpie-v0.13.0-x64.zip' }], 'amd').name, 'Magpie-v0.13.0-x64.zip');
  assert.equal(upscalers.pickReleaseAsset('optiscaler', [{ name: 'Optiscaler_0.9.5-final.20261116.7z' }], 'amd').name, 'Optiscaler_0.9.5-final.20261116.7z');
});

test('OptiScaler par jeu : activation sûre sans écraser dxgi.dll existante et désactivation propre', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-opti-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const optiDir = path.join(dataDir, 'tools', 'optiscaler');
    fs.mkdirSync(optiDir, { recursive: true });
    fs.writeFileSync(path.join(optiDir, 'OptiScaler.dll'), 'OPTI_BIN');
    fs.writeFileSync(path.join(optiDir, 'amd_fidelityfx_dx12.dll'), 'FFX_BIN');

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
    assert.equal(st0.dir, binDir);

    const st1 = await mgr.enableForGame(game, { preset: 'ultra', fg: true });
    assert.equal(st1.enabled, true);
    assert.equal(st1.proxy, 'winmm.dll'); // dxgi.dll préservée !
    assert.equal(fs.readFileSync(path.join(binDir, 'dxgi.dll'), 'utf8'), 'EXISTING_DXGI');
    assert.equal(fs.readFileSync(path.join(binDir, 'winmm.dll'), 'utf8'), 'OPTI_BIN');
    assert.match(fs.readFileSync(path.join(binDir, 'OptiScaler.ini'), 'utf8'), /Dx12Upscaler=fsr31/);
    assert.match(fs.readFileSync(path.join(binDir, 'OptiScaler.ini'), 'utf8'), /QualityRatioPerformance=3\.0/);

    const st2 = mgr.disableForGame(game);
    assert.equal(st2.enabled, false);
    assert.equal(fs.existsSync(path.join(binDir, 'winmm.dll')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'OptiScaler.ini')), false);
    assert.equal(fs.readFileSync(path.join(binDir, 'dxgi.dll'), 'utf8'), 'EXISTING_DXGI');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
