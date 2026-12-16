'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const amdPerf = require('../host/lib/amd-perf');
const ryzenadj = require('../host/lib/ryzenadj');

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
