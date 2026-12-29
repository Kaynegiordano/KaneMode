'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const KP = path.join(ROOT, 'engine', 'KanePlay');
const read = (...p) => fs.readFileSync(path.join(KP, ...p), 'utf8');

test('KanePlay FSR 3.1 Frame Generation engine and D3D11->D3D12 interop contracts', () => {
  const fsrCpp = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11fsrfg.cpp');
  // _WINDOWS must be defined before ffx_api_loader.h so ffxLoadFunctions() does not compile to a no-op under qmake/MSVC
  const winIdx = fsrCpp.indexOf('#define _WINDOWS');
  const ldrIdx = fsrCpp.indexOf('#include <ffx_api_loader.h>');
  assert.ok(winIdx >= 0 && ldrIdx > winIdx, '#define _WINDOWS must precede #include <ffx_api_loader.h>');
  assert.match(fsrCpp, /FFX_FRAMEGENERATION_FLAG_NO_SWAPCHAIN_CONTEXT_NOTIFY/);
  assert.match(fsrCpp, /amd_fidelityfx_loader_dx12\.dll/);
  assert.match(fsrCpp, /amd_fidelityfx_framegeneration_dx12\.dll/);
  assert.match(fsrCpp, /D3D11_RESOURCE_MISC_SHARED_NTHANDLE/);
  assert.match(fsrCpp, /OpenSharedFence/);

  // Compiled HLSL 3x3 FlowRefine motion export shader embedded in Qt resources
  const fxcPath = path.join(KP, 'app', 'shaders', 'd3d11_fi_motion_export_cs.fxc');
  assert.ok(fs.existsSync(fxcPath) && fs.statSync(fxcPath).size > 1024, 'd3d11_fi_motion_export_cs.fxc must exist');
  const qrc = read('app', 'resources.qrc');
  assert.match(qrc, /d3d11_fi_motion_export_cs\.fxc/);

  // D3D11VARenderer wires FSR 3.1 with fallback and HUD engine label
  const d3d11va = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11va.cpp');
  assert.match(d3d11va, /interpolateWithFsrFg/);
  assert.match(d3d11va, /"FSR 3\.1, TIMED"/);
  assert.match(d3d11va, /"FSR 3\.1, V-SYNC"/);
});

test('KanePlay FSR 3.1 UI, mutual exclusion with Lossless Scaling, translations, and deps', () => {
  const prefs = read('app', 'settings', 'streamingpreferences.cpp');
  assert.match(prefs, /frameInterpolation\s*=\s*settings\.value\(SER_FRAMEINTERPOLATION,\s*false\)\.toBool\(\)/);

  const session = read('app', 'streaming', 'session.cpp');
  assert.match(session, /m_UseLosslessScaling\s*=\s*!m_Preferences->frameInterpolation\s*&&\s*m_Preferences->losslessScaling/);

  const catalog = read('app', 'gui', 'SettingsCatalog.qml');
  assert.match(catalog, /key:\s*"frameInterpolation"/);
  assert.match(catalog, /SystemProperties\.isFsrFrameGenAvailable\(\)/);
  assert.match(catalog, /StreamingPreferences\.losslessScaling\s*=\s*false/);
  assert.match(catalog, /StreamingPreferences\.frameInterpolation\s*=\s*false/);

  const fr = read('app', 'languages', 'qml_fr.ts');
  assert.match(fr, /Génération d’images intégrée \(FSR 3\.1\)/);

  const deps = read('setup-deps.ps1');
  assert.match(deps, /amd_fidelityfx_loader_dx12\.dll/);
  assert.match(deps, /amd_fidelityfx_framegeneration_dx12\.dll/);
  assert.match(deps, /Get-FileHash -Algorithm SHA256/);
});
