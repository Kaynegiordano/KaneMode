'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const KP = path.join(ROOT, 'engine', 'KanePlay');
const read = (...p) => fs.readFileSync(path.join(KP, ...p), 'utf8');

test('KanePlay Veyra VFG (FGX_Medium DirectML + HLSL SM 6.6) engine and D3D11->D3D12 contracts', () => {
  // Legacy FSR 3.1 artifacts must be completely gone
  assert.ok(!fs.existsSync(path.join(KP, 'app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11fsrfg.cpp')),
    'Legacy d3d11fsrfg.cpp must be removed');
  assert.ok(!fs.existsSync(path.join(KP, 'third_party', 'FidelityFX')),
    'Legacy FidelityFX headers must be removed');

  // DirectML + DirectMLX headers present
  assert.ok(fs.existsSync(path.join(KP, 'third_party', 'DirectML', 'DirectML.h')));
  assert.ok(fs.existsSync(path.join(KP, 'third_party', 'DirectML', 'DirectMLX.h')));

  // Read-only weight loader verifies SHA-256 of untouched nvVFXVideoFrameGeneration.dll
  const weightsCpp = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'vfgweights.cpp');
  assert.match(weightsCpp, /PAGE_READONLY/);
  assert.match(weightsCpp, /BCRYPT_SHA256_ALGORITHM/);
  assert.match(weightsCpp, /kExpectedMediumBlobSha256/);
  assert.match(weightsCpp, /nvVFXVideoFrameGeneration\.dll/);

  // D3D11Vfg interop, ModuleGuard destruction order, and SM 6.6 selection
  const vfgCpp = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11vfg.cpp');
  assert.match(vfgCpp, /struct ModuleGuard/);
  assert.match(vfgCpp, /D3D11_RESOURCE_MISC_SHARED_NTHANDLE/);
  assert.match(vfgCpp, /OpenSharedFence/);
  assert.match(vfgCpp, /DML_FEATURE_LEVEL_6_3/);
  assert.match(vfgCpp, /D3D_SHADER_MODEL_6_6/);
  assert.match(vfgCpp, /vfg_med_window_attn_sm66\.dxil/);
  assert.match(vfgCpp, /vfg_shot_change\.dxil/);

  // All 7 compiled DXIL shaders exist and are registered in resources.qrc
  const dxils = [
    ['VfgAmdMedPreprocess.dxil', 'vfg_med_preprocess.dxil'],
    ['VfgAmdMedWindowAttn.dxil', 'vfg_med_window_attn.dxil'],
    ['VfgAmdMedWindowAttnSm66.dxil', 'vfg_med_window_attn_sm66.dxil'],
    ['VfgAmdMedExactGelu.dxil', 'vfg_med_exact_gelu.dxil'],
    ['VfgAmdMedMidWarp.dxil', 'vfg_med_mid_warp.dxil'],
    ['VfgAmdMedFinalWarp.dxil', 'vfg_med_final_warp.dxil'],
    ['VfgAmdShotChange.dxil', 'vfg_shot_change.dxil'],
  ];
  const qrc = read('app', 'resources.qrc');
  for (const [fileName, alias] of dxils) {
    const p = path.join(KP, 'app', 'shaders', 'vfg', fileName);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 1024, `${fileName} must exist and be non-empty`);
    assert.ok(qrc.includes(alias), `${alias} must be registered in resources.qrc`);
  }
  assert.ok(qrc.includes('install-vfg-weights.ps1'), 'install-vfg-weights.ps1 must be embedded in resources.qrc');

  // D3D11VARenderer wires VFG with fallback to AMF FRC and HUD label
  const d3d11va = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11va.cpp');
  assert.match(d3d11va, /submitFrameToVfg/);
  assert.match(d3d11va, /dispatchVfgPhase/);
  assert.match(d3d11va, /"VFG %dp, %s"/);
  assert.doesNotMatch(d3d11va, /interpolateWithFsrFg|FSR 3\.1/);
});

test('KanePlay Veyra VFG UI, 1-click installer, mutual exclusion with Lossless Scaling, FR translations, and deps', () => {
  const prefs = read('app', 'settings', 'streamingpreferences.cpp');
  assert.match(prefs, /frameInterpolation\s*=\s*settings\.value\(SER_FRAMEINTERPOLATION,\s*false\)\.toBool\(\)/);
  assert.match(prefs, /vfgFlowResolution\s*=\s*settings\.value\(SER_VFGFLOWRESOLUTION,\s*0\)\.toInt\(\)/);

  const session = read('app', 'streaming', 'session.cpp');
  assert.match(session, /m_UseLosslessScaling\s*=\s*!m_Preferences->frameInterpolation\s*&&\s*m_Preferences->losslessScaling/);
  assert.match(session, /params\.vfgFlowResolution\s*=\s*StreamingPreferences::get\(\)->vfgFlowResolution/);

  const catalog = read('app', 'gui', 'SettingsCatalog.qml');
  assert.match(catalog, /key:\s*"frameInterpolation"/);
  assert.match(catalog, /key:\s*"vfgFlowResolution"/);
  assert.match(catalog, /key:\s*"installVfgWeights"/);
  assert.match(catalog, /SystemProperties\.vfgWeightsInstalled/);
  assert.match(catalog, /SystemProperties\.installVfgWeights\(\)/);
  assert.match(catalog, /StreamingPreferences\.losslessScaling\s*=\s*false/);
  assert.match(catalog, /StreamingPreferences\.frameInterpolation\s*=\s*false/);

  const fr = read('app', 'languages', 'qml_fr.ts');
  assert.match(fr, /Génération d’images intégrée/);
  assert.match(fr, /Moteur de génération d’images/);
  assert.match(fr, /Échelle d’analyse de mouvement/);
  assert.match(fr, /Installer VFG/);
  assert.match(fr, /Intel XeSS-FG 2×/);

  const deps = read('setup-deps.ps1');
  assert.match(deps, /Microsoft\.AI\.DirectML/);
  assert.match(deps, /DirectML\.dll/);
  assert.match(deps, /XeSS_SDK_3\.0\.2|XeSS_SDK_\$XessVersion/);
  assert.match(deps, /libxess_fg\.dll/);
  assert.match(deps, /libxell\.dll/);
  assert.match(deps, /Get-FileHash -Algorithm SHA256/);
  assert.doesNotMatch(deps, /amd_fidelityfx/);

  const installer = read('app', 'res', 'install-vfg-weights.ps1');
  assert.match(installer, /pypi\.nvidia\.com\/nvidia-vfx/);
  assert.match(installer, /270CF4FFF9329908F9770D306CB51B910EE04323AF5520CD02A98A2E22ABA795/);
});

test('KanePlay Intel XeSS-FG 2x + XeLL engine, optical flow DXIL shaders, and UI selector', () => {
  const xessCpp = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11xessfg.cpp');
  assert.match(xessCpp, /struct ModuleGuard/);
  assert.match(xessCpp, /D3D11_RESOURCE_MISC_SHARED_NTHANDLE/);
  assert.match(xessCpp, /D3D_SHADER_MODEL_6_4/);
  assert.match(xessCpp, /sleepParams\.bLowLatencyMode\s*=\s*1/);
  assert.match(xessCpp, /xefgSwapChainD3D12InitFromSwapChainDesc/);
  assert.match(xessCpp, /proxySwapChain\.Reset\(\)/);
  assert.match(xessCpp, /xefgSwapChainDestroyFn/);
  assert.match(xessCpp, /xellDestroyContextFn/);
  assert.ok(xessCpp.indexOf('proxySwapChain.Reset()') < xessCpp.indexOf('xefgSwapChainDestroyFn(xefgCtx)'),
    'proxySwapChain must be released before xefgSwapChainDestroy');
  assert.ok(xessCpp.indexOf('xefgSwapChainDestroyFn(xefgCtx)') < xessCpp.indexOf('xellDestroyContextFn(xellCtx)'),
    'XeSS-FG context must be destroyed before XeLL context');

  const xessDxils = [
    ['XessFlowLuma.dxil', 'xess_flow_luma.dxil'],
    ['XessFlowSearch.dxil', 'xess_flow_search.dxil'],
    ['XessFlowSmooth.dxil', 'xess_flow_smooth.dxil'],
    ['XessFlowValidate.dxil', 'xess_flow_validate.dxil'],
  ];
  const qrc = read('app', 'resources.qrc');
  for (const [fileName, alias] of xessDxils) {
    const p = path.join(KP, 'app', 'shaders', 'xess', fileName);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 1024, `${fileName} must exist and be non-empty`);
    assert.ok(qrc.includes(alias), `${alias} must be registered in resources.qrc`);
  }
  assert.ok(fs.existsSync(path.join(KP, 'app', 'res', 'licenses', 'Intel-XeSS-SDK-License.txt')));
  assert.ok(qrc.includes('Intel-XeSS-SDK-License.txt'));

  const d3d11va = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11va.cpp');
  assert.match(d3d11va, /renderXessFgFrame/);
  assert.match(d3d11va, /"XeSS-FG 2x, %dp"/);
  assert.match(d3d11va, /m_XessFg->resize/);

  const prefs = read('app', 'settings', 'streamingpreferences.cpp');
  assert.match(prefs, /SER_FRAMEINTERPOLATIONENGINE/);
  assert.match(prefs, /frameInterpolationEngine\s*=/);

  const session = read('app', 'streaming', 'session.cpp');
  assert.match(session, /params\.frameInterpolationEngine\s*=\s*StreamingPreferences::get\(\)->frameInterpolationEngine/);

  const catalog = read('app', 'gui', 'SettingsCatalog.qml');
  assert.match(catalog, /key:\s*"frameInterpolationEngine"/);
  assert.match(catalog, /SystemProperties\.xessFgAvailable/);
  assert.match(catalog, /StreamingPreferences\.FIE_XESS/);
  assert.match(catalog, /StreamingPreferences\.FIE_VFG/);
});

test('KanePlay Hybrid VFG + Apex Neural ANR D3D12 engine, Agility SDK 1.621, VRR pacing handoff, and IPC handshake', () => {
  for (const h of ['anr.h', 'anr_d3d12.h', 'anr_loader.h']) {
    assert.ok(fs.existsSync(path.join(KP, 'third_party', 'anr', 'include', 'anr', h)),
      `third_party/anr/include/anr/${h} must exist`);
  }

  const mainCpp = read('app', 'main.cpp');
  assert.match(mainCpp, /ANR_D3D12_EXPORT_AGILITY_SDK/);

  const anrDxils = [
    ['VfgAnrSplat.dxil', 'vfg_anr_splat.dxil'],
    ['VfgAnrUnpack.dxil', 'vfg_anr_unpack.dxil'],
  ];
  const qrc = read('app', 'resources.qrc');
  for (const [fileName, alias] of anrDxils) {
    const p = path.join(KP, 'app', 'shaders', 'vfg', fileName);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 512, `${fileName} must exist and be non-empty`);
    assert.ok(qrc.includes(alias), `${alias} must be registered in resources.qrc`);
  }
  assert.ok(qrc.includes('install-anr-runtime.ps1'), 'install-anr-runtime.ps1 must be embedded in resources.qrc');

  const vfgCpp = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11vfg.cpp');
  assert.match(vfgCpp, /ModuleGuard anrModule/);
  assert.match(vfgCpp, /initializeAnrBridge/);
  assert.match(vfgCpp, /recordVfgToAnrFlow/);
  assert.match(vfgCpp, /recordPyramidalToAnrFlow/);
  assert.match(vfgCpp, /recordAnrEvaluate/);
  assert.match(vfgCpp, /ANR_FEATURE_FG/);

  const d3d11va = read('app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11va.cpp');
  assert.match(d3d11va, /"VFG\+ANR %dp, %s"/);
  assert.match(d3d11va, /"ANR %dp, %s"/);
  assert.match(d3d11va, /if \(m_XessFg \|\| m_FrameInterpolator\)\s*\{\s*return nullptr;\s*\}/);

  const prefsH = read('app', 'settings', 'streamingpreferences.h');
  assert.match(prefsH, /FIE_VFG_ANR\s*=\s*2/);

  const catalog = read('app', 'gui', 'SettingsCatalog.qml');
  assert.match(catalog, /StreamingPreferences\.FIE_VFG_ANR/);
  assert.match(catalog, /key:\s*"installAnrRuntime"/);
  assert.match(catalog, /SystemProperties\.anrRuntimeInstalled/);
  assert.match(catalog, /SystemProperties\.installAnrRuntime\(\)/);

  const fr = read('app', 'languages', 'qml_fr.ts');
  assert.match(fr, /Veyra VFG \+ Apex Neural ANR/);
  assert.match(fr, /Installer ANR/);

  const deps = read('setup-deps.ps1');
  assert.match(deps, /Microsoft\.Direct3D\.D3D12/);
  assert.match(deps, /156098A8827828F378FC62D1A148B44CD062429E7DEC14F109540F7B5B2048DF/);

  const bridge = read('app', 'backend', 'kanemodebridge.cpp');
  assert.match(bridge, /waitForReadyRead/);
  assert.match(bridge, /socket->write\("ok\\n"\)/);
});
