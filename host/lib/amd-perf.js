// Optimisation Windows pour consoles portables AMD (et PC Windows) :
//  - Diagnostic & bascule réversible : Mode Jeu Windows, Optimisations fenêtrées (Flip Model),
//    HAGS, MPO, détection VBS / Isolation du noyau (Memory Integrity) ;
//  - Maintenance AMD : taille et nettoyage du cache de shaders (DxCache / VkCache / GLCache),
//    lecture de la VRAM allouée (UMA) avec recommandation selon 16 Go / 24 Go+ ;
//  - Profils CPU/GPU par jeu (CPU Boost + EPP + horloge iGPU optionnelle) pour privilégier l'iGPU
//    sur les APU AMD à enveloppe de watts partagée.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

// Profils CPU/GPU prêts pour les jeux sur APU AMD (EPP : 0 = CPU max, 75 = priorité iGPU)
const CPU_GPU_PRESETS = {
  gpu: { id: 'gpu', boost: false, epp: 75, powerBias: 'gpu' },
  balanced: { id: 'balanced', boost: true, epp: 40, powerBias: 'balanced' },
  cpu: { id: 'cpu', boost: true, epp: 10, powerBias: 'cpu' },
};

const SHADER_DIRS = ['DxCache', 'Dx9Cache', 'VkCache', 'GLCache', 'OglCache', 'DxcCache'];

// Sur les consoles/PC ≥ 16 Go (ROG Ally X 24 Go), le purgeur RAM agressif au lancement nuit plus qu'il n'aide
const DEFAULT_RAM_CLEAN = os.totalmem() < 15 * 1024 ** 3;
const DEFAULT_PREFS = {
  ramCleanOnLaunch: DEFAULT_RAM_CLEAN,
  gameBooster: true,
  gpuHighPerf: true,
  autoGpuPriority: true,
};

function normalizePrefs(raw = {}) {
  return {
    ramCleanOnLaunch: typeof raw.ramCleanOnLaunch === 'boolean' ? raw.ramCleanOnLaunch : DEFAULT_RAM_CLEAN,
    gameBooster: raw.gameBooster !== false,
    gpuHighPerf: raw.gpuHighPerf !== false,
    autoGpuPriority: raw.autoGpuPriority !== false,
  };
}

/**
 * Budget CPU/GPU adaptatif selon le TDP effectif d'un APU AMD (Z1 Extreme / ROG Ally X) :
 *  - ≤ 17 W  : boost CPU coupé (0) + EPP 75 pour laisser l'enveloppe thermique à l'iGPU ;
 *  - 18–24 W : boost CPU Efficient Enabled (4) + EPP 55 (boost ponctuel sans gaspiller) ;
 *  - ≥ 25 W  : boost CPU activé (2) + EPP 35 pour éviter les goulots CPU et préserver les 1 % lows.
 */
function adaptiveCpuForTdp(tdpWatts) {
  const w = Number(tdpWatts);
  if (!Number.isFinite(w) || w <= 17) return { preset: 'gpu', boost: 0, epp: 75, gpuClock: null };
  if (w <= 24) return { preset: 'balanced', boost: 4, epp: 55, gpuClock: null };
  return { preset: 'balanced', boost: 2, epp: 35, gpuClock: null };
}

const GAME_PRESET_IDS = ['eco', 'balanced', 'performance', 'anr', 'fps_max', 'boost_720p', 'battery_45', 'native'];

function parseSize(sz) {
  const m = /^(\d{3,5})x(\d{3,5})$/.exec(String(sz || ''));
  return m ? { w: +m[1], h: +m[2], sz: `${+m[1]}x${+m[2]}` } : null;
}

/** Choisit la meilleure résolution cible disponible sur l'écran (ex. 1600x900 ou 1280x720). */
function pickTargetRes(resolutions, currentRes, targetH) {
  const cur = parseSize(currentRes);
  const list = (Array.isArray(resolutions) ? resolutions : []).map(parseSize).filter(Boolean);
  if (!list.length) return null;
  // Si l'écran est déjà en 720p/800p (<= 1280 px de large) ou sous la cible, inutile de changer
  if (cur && (cur.w <= 1280 || cur.h <= targetH + 40)) return null;
  const exact = list.find(r => r.h === targetH && (!cur || r.w < cur.w));
  if (exact) return exact.sz;
  const near = list
    .filter(r => (!cur || r.h < cur.h) && r.h >= targetH - 120 && r.h <= targetH + 120)
    .sort((a, b) => Math.abs(a.h - targetH) - Math.abs(b.h - targetH))[0];
  return near ? near.sz : null;
}

/** Construit l'ensemble des réglages d'un profil 1 clic adapté à l'écran et au GPU de la console. */
function buildGamePreset(presetId, {
  resolutions = [],
  currentRes = null,
  rsrSupported = false,
  limits = [],
  optiXess = false,
  anrEligible = false,
  vrr = false,
  maxScreen = null,
  currentHz = null,
} = {}) {
  if (presetId === 'default' || presetId == null) {
    return { preset: null, mode: null, res: null, cpu: null, fps: null, refresh: null, autoTdp: null };
  }
  if (presetId === 'anr') {
    if (!anrEligible) return null;
    const wantMaxHz = vrr && Number.isFinite(maxScreen) && maxScreen >= 90 && (!currentHz || currentHz < maxScreen)
      ? Math.round(maxScreen)
      : null;
    return {
      preset: 'anr',
      mode: 'performance',
      res: null, // Résolution native, aucun RSR ni FSR
      cpu: null,
      fps: 0,
      refresh: wantMaxHz,
      autoTdp: 0,
      useAnr: true,
      useOptiXess: false,
    };
  }
  if (presetId === 'eco' || presetId === 'battery_45') {
    const size = pickTargetRes(resolutions, currentRes, 900);
    const list = Array.isArray(limits) ? limits : [];
    const pick = list.find(l => l.fps === 40) || list.find(l => l.fps === 45) || list.find(l => l.fps === 48) || { fps: 40, hz: null };
    const autoTarget = [40, 45].includes(pick.fps) ? pick.fps : 40;
    return {
      preset: presetId,
      mode: presetId === 'eco' ? 'eco' : 'balanced',
      res: size ? { size, rsr: !!rsrSupported } : null,
      cpu: { preset: 'gpu', boost: false, epp: 75, gpuClock: null },
      fps: pick.fps,
      refresh: pick.hz || null,
      autoTdp: autoTarget,
    };
  }
  if (presetId === 'balanced') {
    const list = Array.isArray(limits) ? limits : [];
    const pick60 = list.find(l => l.fps === 60) || null;
    return {
      preset: 'balanced',
      mode: 'balanced',
      res: null,
      cpu: { preset: 'balanced', boost: 4, epp: 55, gpuClock: null },
      fps: pick60 ? 60 : null,
      refresh: pick60 && pick60.hz ? pick60.hz : null,
      autoTdp: 0,
    };
  }
  if (presetId === 'performance' || presetId === 'fps_max') {
    const useOptiXess = presetId === 'performance' && optiXess === true;
    const size = useOptiXess ? null : (pickTargetRes(resolutions, currentRes, 900) || pickTargetRes(resolutions, currentRes, 720));
    return {
      preset: presetId,
      mode: 'performance',
      res: size ? { size, rsr: !!rsrSupported } : null,
      cpu: presetId === 'performance' ? null : { preset: 'gpu', boost: false, epp: 75, gpuClock: null },
      fps: 0,
      refresh: null,
      autoTdp: 0,
      useOptiXess,
    };
  }
  if (presetId === 'boost_720p') {
    const size = pickTargetRes(resolutions, currentRes, 720);
    return {
      preset: 'boost_720p',
      mode: 'performance',
      res: size ? { size, rsr: !!rsrSupported } : null,
      cpu: { preset: 'gpu', boost: false, epp: 75, gpuClock: null },
      fps: 0,
      refresh: null,
      autoTdp: 0,
    };
  }
  if (presetId === 'native') {
    return {
      preset: 'native',
      mode: 'balanced',
      res: null,
      cpu: null,
      fps: null,
      refresh: null,
      autoTdp: null,
    };
  }
  return null;
}

function normalizeGameCpu(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const preset = Object.hasOwn(CPU_GPU_PRESETS, raw.preset) ? raw.preset : null;
  const boost = typeof raw.boost === 'boolean'
    ? raw.boost
    : (Number.isInteger(raw.boost) && raw.boost >= 0 && raw.boost <= 6
      ? raw.boost
      : (preset ? CPU_GPU_PRESETS[preset].boost : null));
  const epp = Number.isInteger(raw.epp) && raw.epp >= 0 && raw.epp <= 100
    ? raw.epp
    : (preset ? CPU_GPU_PRESETS[preset].epp : null);
  const gpuClock = Number.isInteger(raw.gpuClock) && raw.gpuClock >= 600 && raw.gpuClock <= 3200 ? raw.gpuClock : null;
  if (!preset && boost == null && epp == null && gpuClock == null) return null;
  return { preset, boost, epp, gpuClock };
}

function normalizeGameRes(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    if (!/^\d{3,5}x\d{3,5}$/.test(raw)) return null;
    return { size: raw, rsr: false };
  }
  if (typeof raw === 'object' && typeof raw.size === 'string' && /^\d{3,5}x\d{3,5}$/.test(raw.size)) {
    return { size: raw.size, rsr: !!raw.rsr };
  }
  return null;
}

const FLUIDITY_FAST_MODES = ['repeat', 'blend'];
const FLUIDITY_SEARCH_MODES = ['auto', 'standard', 'high'];

/**
 * Normalise le réglage par jeu « Fluidité ×2 » (équivalent Windows/ADLX de MAKO Frame Generation) :
 *  - target : 'auto' (cible VRR optimale, ex. 58×2 → 116 i/s sur 120 Hz), 90 (45×2 → 90 i/s), ou 0 (sans plafond) ;
 *  - fastMotion : 'repeat' (anti-bavure net par défaut) ou 'blend' (fondu fluide) ;
 *  - searchMode : 'auto' | 'standard' | 'high'.
 */
function normalizeGameFluidity(raw) {
  if (raw == null || raw === false || raw === 'off' || raw === 'none') return null;
  if (raw === true || raw === 'auto' || raw === 120 || raw === '120') {
    return { target: 'auto', fastMotion: 'repeat', searchMode: 'auto' };
  }
  if (raw === 90 || raw === '90') {
    return { target: 90, fastMotion: 'repeat', searchMode: 'auto' };
  }
  if (raw === 0 || raw === '0' || raw === 'uncapped') {
    return { target: 0, fastMotion: 'repeat', searchMode: 'auto' };
  }
  if (typeof raw !== 'object') return null;
  if (raw.enabled === false) return null;
  let target = null;
  if (raw.target === 'auto' || raw.target === 120 || raw.target === '120' || (raw.target == null && (raw.enabled === true || raw.fastMotion || raw.searchMode))) {
    target = 'auto';
  } else if (raw.target === 90 || raw.target === '90') {
    target = 90;
  } else if (raw.target === 0 || raw.target === '0' || raw.target === 'uncapped') {
    target = 0;
  } else {
    return null;
  }
  const fastMotion = FLUIDITY_FAST_MODES.includes(raw.fastMotion) ? raw.fastMotion : 'repeat';
  const searchMode = FLUIDITY_SEARCH_MODES.includes(raw.searchMode) ? raw.searchMode : 'auto';
  return { target, fastMotion, searchMode };
}

/**
 * Calcule le plan d'exécution sans conflit de « Fluidité ×2 » pour un jeu :
 *  - Si OptiScaler + OptiFG est déjà actif sur le jeu, préserve OptiFG (vecteurs 3D + HUD Fix) et
 *    garde AFMF / Smooth Motion coupé (zéro double génération), tout en alignant la limite VRR ;
 *  - Sinon, active AFMF 2.1 (profil iGPU Performance sur console portable) ou NVIDIA Smooth Motion
 *    uniquement en jeu, avec le plafond d'images réelles Radeon Chill (ex. 58 → 116 i/s ou 45 → 90 i/s)
 *    ou Anti-Lag lorsque les images réelles sont sans plafond (Chill et Anti-Lag étant mutuellement
 *    exclusifs dans ADLX).
 */
function resolveFluidityPlan(raw, {
  screenHz = 120,
  vrr = true,
  vendor = 'amd',
  isHandheld = true,
  optiFg = false,
  optiFgEngine = null,
  optiEngine = null,
} = {}) {
  const f = normalizeGameFluidity(raw);
  if (!f) return { active: false };
  const hz = Number.isFinite(screenHz) && screenHz >= 48 ? Math.round(screenHz) : 120;
  const maxOut = vrr && hz >= 90 ? hz - 4 : hz;
  let baseFps = 0;
  let targetFps = 0;
  if (f.target === 0) {
    baseFps = 0;
    targetFps = 0;
  } else if (f.target === 90 && hz >= 85) {
    baseFps = 45;
    targetFps = 90;
  } else {
    baseFps = Math.max(30, Math.floor(maxOut / 2));
    targetFps = baseFps * 2;
  }

  if (optiFg) {
    const fgEngine = (optiFgEngine === 'xefg' || optiFgEngine === 'fsrfg' || optiFgEngine === 'anrfg') ? optiFgEngine : 'optifg';
    return {
      active: true,
      target: f.target,
      fastMotion: f.fastMotion,
      searchMode: f.searchMode,
      engine: fgEngine,
      useDriverFg: false,
      fgFeature: null,
      baseFps,
      targetFps,
      driverFpsCap: targetFps,
      renderedFpsCap: baseFps,
      useAntiLag: false,
      afmfPerfMode: 0,
      afmfSearchMode: 0,
      afmfFastMotion: 0,
      enableFfxUpgrade: false,
    };
  }

  const fgFeature = vendor === 'nvidia' ? 'smooth' : (vendor === 'amd' ? 'afmf' : null);
  const useDriverFg = fgFeature !== null;
  const driverFpsCap = f.target === 0 ? 0 : baseFps;
  // Dans ADLX (AMD), Radeon Chill et Radeon Anti-Lag s'excluent mutuellement : Chill assure déjà le
  // cadencement basse latence quand un plafond est actif ; Anti-Lag prend le relais en mode sans plafond.
  const useAntiLag = vendor === 'nvidia' ? true : driverFpsCap === 0;
  return {
    active: true,
    target: f.target,
    fastMotion: f.fastMotion,
    searchMode: f.searchMode,
    engine: fgFeature || 'none',
    useDriverFg,
    fgFeature,
    baseFps,
    targetFps,
    driverFpsCap,
    renderedFpsCap: driverFpsCap,
    useAntiLag,
    afmfPerfMode: isHandheld ? 2 : 0, // 2 = AFMF_PERFORMANCE_MODE_PERFORMANCE (spécial iGPU / ROG Ally X)
    afmfSearchMode: f.searchMode === 'high' ? 2 : (f.searchMode === 'standard' ? 1 : 0),
    afmfFastMotion: f.fastMotion === 'blend' ? 1 : 0,
    enableFfxUpgrade: vendor === 'amd' && optiEngine !== 'anr' && optiEngine !== 'xess',
  };
}

/** Recommandation VRAM (UMA) adaptée aux consoles portables AMD à mémoire unifiée. */
function recommendVram(totalRamGb, vramMb) {
  const ramGb = Math.round(Number(totalRamGb) || 0);
  const vramGb = vramMb != null && vramMb > 0 ? Math.round((vramMb / 1024) * 10) / 10 : null;
  if (!ramGb) return { ramGb: 0, vramGb, status: 'unknown', recommendedGb: null };
  if (ramGb <= 16) {
    // 16 Go partagés (ROG Ally Z1E, Legion Go, Steam Deck, AYANEO 16 Go) : 4 à 6 Go ou Auto
    const recommendedGb = 6;
    let status = 'ok';
    if (vramGb != null && vramGb < 2) status = 'low';
    else if (vramGb != null && vramGb > 6.5) status = 'high';
    return { ramGb, vramGb, status, recommendedGb };
  }
  // 24–32 Go partagés (ROG Ally X 24 Go, consoles 32 Go) : 8 Go idéal
  const recommendedGb = 8;
  let status = 'ok';
  if (vramGb != null && vramGb < 4) status = 'low';
  else if (vramGb != null && vramGb > 12) status = 'high';
  return { ramGb, vramGb, status, recommendedGb };
}

function shaderCacheDirs(localAppData = process.env.LOCALAPPDATA || '') {
  if (!localAppData) return [];
  const base = path.join(localAppData, 'AMD');
  const candidates = SHADER_DIRS.map(d => path.join(base, d));
  // Cache DirectX système (%LOCALAPPDATA%\D3DSCache) et cache AMD LocalLow (pilotes Adrenalin récents)
  candidates.push(path.join(localAppData, 'D3DSCache'));
  const lowAmd = path.join(localAppData + 'Low', 'AMD');
  for (const d of SHADER_DIRS) candidates.push(path.join(lowAmd, d));
  return [...new Set(candidates)].filter(d => fs.existsSync(d));
}

function walkDirStats(dir) {
  let files = 0, bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        files++;
        try { bytes += fs.statSync(full).size; } catch { /* ignoré */ }
      }
    }
  }
  return { files, bytes };
}

async function walkDirStatsAsync(dir) {
  let files = 0, bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        files++;
        try { bytes += (await fs.promises.stat(full)).size; } catch { /* ignoré */ }
      }
    }
  }
  return { files, bytes };
}

function shaderCacheInfo(localAppData = process.env.LOCALAPPDATA || '') {
  const dirs = shaderCacheDirs(localAppData);
  let files = 0, bytes = 0;
  for (const d of dirs) {
    const s = walkDirStats(d);
    files += s.files;
    bytes += s.bytes;
  }
  return { present: dirs.length > 0, dirs, files, bytes, mb: Math.round((bytes / (1024 * 1024)) * 10) / 10 };
}

async function shaderCacheInfoAsync(localAppData = process.env.LOCALAPPDATA || '') {
  const dirs = shaderCacheDirs(localAppData);
  let files = 0, bytes = 0;
  for (const d of dirs) {
    const s = await walkDirStatsAsync(d);
    files += s.files;
    bytes += s.bytes;
  }
  return { present: dirs.length > 0, dirs, files, bytes, mb: Math.round((bytes / (1024 * 1024)) * 10) / 10 };
}

function clearShaderCache(localAppData = process.env.LOCALAPPDATA || '') {
  const dirs = shaderCacheDirs(localAppData);
  let removed = 0, skipped = 0, freedBytes = 0;
  for (const root of dirs) {
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) {
          let sz = 0;
          try { sz = fs.statSync(full).size; } catch { /* ignoré */ }
          try {
            fs.rmSync(full, { force: true });
            removed++;
            freedBytes += sz;
          } catch {
            skipped++;
          }
        }
      }
    }
  }
  return {
    removed,
    skipped,
    freedMb: Math.round((freedBytes / (1024 * 1024)) * 10) / 10,
    after: shaderCacheInfo(localAppData),
  };
}

function runPsInline(script, { elevated = false, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!elevated) {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout }, (err, out, serr) => {
        if (err) return reject(new Error((serr || err.message || '').trim() || 'Échec PowerShell'));
        resolve(String(out || '').trim());
      });
      return;
    }
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    const launcher = `$p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList '-NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}'; exit $p.ExitCode`;
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launcher], { windowsHide: true });
    const t = setTimeout(() => { try { p.kill(); } catch { /* ignoré */ } reject(new Error('Délai dépassé')); }, timeout);
    p.on('close', code => {
      clearTimeout(t);
      if (code === 0) resolve('');
      else reject(new Error('Autorisation administrateur refusée ou échec du réglage'));
    });
    p.on('error', e => { clearTimeout(t); reject(e); });
  });
}

function create({ dataDir, readConfig, writeConfig }) {
  const backupFile = path.join(dataDir, 'console-tweaks-backup.json');
  const readBackup = () => { try { return JSON.parse(fs.readFileSync(backupFile, 'utf8')); } catch { return {}; } };
  const saveBackup = obj => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(backupFile, JSON.stringify(obj, null, 2));
  };

  function prefs() {
    return normalizePrefs((readConfig() || {}).consolePerf);
  }
  function setPrefs(patch = {}) {
    const c = readConfig();
    c.consolePerf = normalizePrefs({ ...(c.consolePerf || {}), ...patch });
    writeConfig(c);
    return c.consolePerf;
  }

  let lastWinState = null;

  async function readWindowsState() {
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$gm = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\GameBar' -Name AutoGameModeEnabled).AutoGameModeEnabled
$dx = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\DirectX\\UserGpuPreferences' -Name DirectXUserGlobalSettings).DirectXUserGlobalSettings
$hags = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers' -Name HwSchMode).HwSchMode
$mpo = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Dwm' -Name OverlayTestMode).OverlayTestMode
$hvci = (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity' -Name Enabled).Enabled
$vbs = $null
try { $dg = Get-CimInstance -Namespace root\\Microsoft\\Windows\\DeviceGuard -ClassName Win32_DeviceGuard; if ($dg) { $vbs = [int]$dg.VirtualizationBasedSecurityStatus } } catch {}
$vramMb = $null
$gpuName = $null
try {
  $amd = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' | Where-Object { $_.DriverDesc -match 'AMD|Radeon' } | Select-Object -First 1
  if ($amd) {
    $gpuName = "$($amd.DriverDesc)"
    $raw = $amd.'HardwareInformation.qwMemorySize'
    if ($raw -is [byte[]]) { $vramMb = [int]([BitConverter]::ToUInt64($raw, 0) / 1MB) }
    elseif ($raw -gt 0) { $vramMb = [int]([uint64]$raw / 1MB) }
  }
} catch {}
[ordered]@{
  gameMode = if ($null -eq $gm) { $true } else { [int]$gm -ne 0 }
  windowedOpt = if ($dx -and "$dx" -match 'SwapEffectUpgradeEnable=0') { $false } elseif ($dx -and "$dx" -match 'SwapEffectUpgradeEnable=1') { $true } else { $true }
  hags = if ($null -eq $hags) { $null } else { [int]$hags -eq 2 }
  mpoDisabled = if ($null -eq $mpo) { $false } else { [int]$mpo -eq 5 }
  hvci = if ($null -eq $hvci) { $null } else { [int]$hvci -ne 0 }
  vbs = if ($null -eq $vbs) { $null } else { $vbs -eq 2 }
  vramMb = $vramMb
  gpuName = $gpuName
} | ConvertTo-Json -Compress
`;
    let win = { gameMode: null, windowedOpt: null, hags: null, mpoDisabled: false, hvci: null, vbs: null, vramMb: null, gpuName: null };
    try {
      const out = await runPsInline(ps);
      if (out) win = { ...win, ...JSON.parse(out) };
    } catch { /* fallback partiel */ }
    lastWinState = win;
    return win;
  }

  async function inspectWindows() {
    const [win, shaderCache] = await Promise.all([readWindowsState(), shaderCacheInfoAsync()]);
    const totalRamGb = Math.round(os.totalmem() / (1024 ** 3));
    return {
      windows: win,
      vram: recommendVram(totalRamGb, win.vramMb),
      shaderCache,
      prefs: prefs(),
      hasBackup: Object.keys(readBackup()).length > 0,
    };
  }

  async function setTweak(name, value, { refresh = true } = {}) {
    // Évite un double inspectWindows() (2 spawns PowerShell + 2 parcours cache shaders) : réutilise le dernier état connu
    const cur = lastWinState || await readWindowsState();
    const backup = readBackup();
    const recordOriginal = (k, orig) => {
      if (!Object.hasOwn(backup, k)) { backup[k] = orig; saveBackup(backup); }
    };
    const on = !!value;
    if (name === 'gameMode') {
      recordOriginal('gameMode', cur.gameMode);
      await runPsInline(`$p='HKCU:\\Software\\Microsoft\\GameBar'; if(!(Test-Path $p)){New-Item $p -Force|Out-Null}; New-ItemProperty -Path $p -Name AutoGameModeEnabled -Value ${on ? 1 : 0} -PropertyType DWord -Force | Out-Null`);
      return { ok: true, reboot: false, state: refresh ? await inspectWindows() : null };
    }
    if (name === 'windowedOpt') {
      recordOriginal('windowedOpt', cur.windowedOpt);
      await runPsInline(`
$p='HKCU:\\Software\\Microsoft\\DirectX\\UserGpuPreferences'
if(!(Test-Path $p)){New-Item $p -Force|Out-Null}
$cur = (Get-ItemProperty $p -Name DirectXUserGlobalSettings -ErrorAction SilentlyContinue).DirectXUserGlobalSettings
$s = if ($cur) { "$cur" } else { '' }
$s = $s -replace 'SwapEffectUpgradeEnable=[01];?', ''
$s = "SwapEffectUpgradeEnable=${on ? 1 : 0};" + $s
New-ItemProperty -Path $p -Name DirectXUserGlobalSettings -Value $s -PropertyType String -Force | Out-Null
`);
      return { ok: true, reboot: false, state: refresh ? await inspectWindows() : null };
    }
    if (name === 'hags') {
      recordOriginal('hags', cur.hags);
      await runPsInline(`New-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers' -Name HwSchMode -Value ${on ? 2 : 1} -PropertyType DWord -Force | Out-Null`, { elevated: true });
      return { ok: true, reboot: true, state: refresh ? await inspectWindows() : null };
    }
    if (name === 'mpoDisabled') {
      recordOriginal('mpoDisabled', cur.mpoDisabled);
      const cmd = on
        ? `New-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Dwm' -Name OverlayTestMode -Value 5 -PropertyType DWord -Force | Out-Null`
        : `Remove-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\Dwm' -Name OverlayTestMode -ErrorAction SilentlyContinue`;
      await runPsInline(cmd, { elevated: true });
      return { ok: true, reboot: true, state: refresh ? await inspectWindows() : null };
    }
    throw new Error(`Réglage inconnu : ${name}`);
  }

  async function restoreTweaks() {
    const backup = readBackup();
    const keys = Object.keys(backup);
    if (!keys.length) return { ok: true, restored: [], reboot: false, state: await inspectWindows() };
    let reboot = false;
    const restored = [];
    for (const k of keys) {
      if (backup[k] == null) continue;
      const r = await setTweak(k, backup[k], { refresh: false });
      restored.push(k);
      if (r.reboot) reboot = true;
    }
    try { fs.rmSync(backupFile, { force: true }); } catch { /* ignoré */ }
    return { ok: true, restored, reboot, state: await inspectWindows() };
  }

  return {
    prefs,
    setPrefs,
    inspectWindows,
    setTweak,
    restoreTweaks,
    shaderCacheInfo,
    clearShaderCache,
  };
}

module.exports = {
  CPU_GPU_PRESETS,
  DEFAULT_PREFS,
  GAME_PRESET_IDS,
  normalizePrefs,
  adaptiveCpuForTdp,
  normalizeGameCpu,
  normalizeGameRes,
  normalizeGameFluidity,
  resolveFluidityPlan,
  buildGamePreset,
  recommendVram,
  shaderCacheInfo,
  shaderCacheInfoAsync,
  clearShaderCache,
  create,
};
