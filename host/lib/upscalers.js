// Mise à l'échelle et génération d'images (AMD + NVIDIA + Intel) :
//   - OptiScaler (optiscaler/OptiScaler v0.9.5+) : injection Intel XeSS / XeFG + XeLL & AMD FSR 4 Lite par jeu, réversible
//   - ANR (apex-compute/ANR v0.2.0+)             : Apex Neural Rendering (SR + Ray Reconstruction + FG neuronal, sans FSR)
//   - Magpie (Blinue/Magpie)                     : remplaçant open-source de Lossless Scaling (fenêtre plein écran)
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const REPOS = {
  optiscaler: 'optiscaler/OptiScaler',
  anr: 'apex-compute/ANR',
  magpie: 'Blinue/Magpie',
};
const MANIFEST_NAME = '.kanemode-optiscaler.json';
const PROXY_CANDIDATES = ['dxgi.dll', 'winmm.dll', 'version.dll', 'dbghelp.dll'];
const COMPANION_DLLS = /^((amd_fidelityfx|libxess|libxell|fakenvapi|dlssg_to_fsr3|nvngx_dlss|ffx_fsr|sl\.)[^/\\]*\.dll|fakenvapi\.ini)$/i;
const OPTISCALER_ENGINES = ['xess', 'anr', 'fsr4', 'auto'];
const QUALITY_RATIOS = {
  ultraQuality: '1.3',
  quality: '1.5',
  balanced: '1.7',
  performance: '2.0',
  ultraPerformance: '3.0',
};
const MAGPIE_MODES = {
  fsr: { id: 'fsr', label: 'AMD FSR 1', match: ['fsr', 'amd fsr'], fallbackIdx: 1 },
  nis: { id: 'nis', label: 'NVIDIA NIS', match: ['nis', 'nvidia'], fallbackIdx: 2 },
  lanczos: { id: 'lanczos', label: 'Lanczos', match: ['lanczos'], fallbackIdx: 0 },
  anime4k: { id: 'anime4k', label: 'Anime4K', match: ['anime4k'], fallbackIdx: 4 },
};
const MAGPIE_MODE_IDS = Object.keys(MAGPIE_MODES);
const MAGPIE_CONFIG_VERSION = 5;
const COMMON_GAME_WINDOW_CLASSES = ['UnrealWindow', 'UnityWndClass', 'SDL_app', 'GLFW30', 'Chrome_WidgetWin_1'];
const DEFAULT_MAGPIE_SCALING_MODES = [
  { name: 'Lanczos', effects: [{ name: 'Lanczos', scalingType: 1, scale: { x: 1, y: 1 } }] },
  {
    name: 'FSR',
    effects: [
      { name: 'FSR\\FSR_EASU', scalingType: 1, scale: { x: 1, y: 1 } },
      { name: 'FSR\\FSR_RCAS', parameters: { sharpness: 0.87 } },
    ],
  },
  { name: 'NIS', effects: [{ name: 'NIS\\NIS', scalingType: 1, scale: { x: 1, y: 1 }, parameters: { sharpness: 0.5 } }] },
  { name: 'FSRCNNX', effects: [{ name: 'FSRCNNX\\FSRCNNX' }] },
  { name: 'Anime4K', effects: [{ name: 'Anime4K\\Anime4K_Upscale_Denoise_L' }] },
  { name: 'Integer Scale 2x', effects: [{ name: 'Nearest', scalingType: 0, scale: { x: 2, y: 2 } }] },
];
const ANTICHEAT_MARKERS = [
  'AntiCheatExpert',
  'EasyAntiCheat',
  'EasyAntiCheat_EOS',
  'BattlEye',
  'Vanguard',
  'vgk.sys',
  'Ricochet',
  'GameGuard',
  'InfinityNikki.exe',
  path.join('X6Game', 'Binaries', 'Win64', 'AntiCheatExpert'),
  path.join('Client', 'Binaries', 'Win64', 'AntiCheatExpert'),
  path.join('Engine', 'Extras', 'AntiCheatExpert'),
];
const ANTICHEAT_BLOCK_MSG = 'OptiScaler bloqué : anti-triche noyau détecté dans ce jeu.';

/** Détecte les marqueurs d'anti-triche noyau dans le dossier du jeu (protège contre blocage/crash DLL). */
function hasKernelAntiCheat(dir, rootDir = null) {
  const dirs = [...new Set([dir, rootDir].filter(d => typeof d === 'string' && d.length > 3))];
  for (const base of dirs) {
    for (const rel of ANTICHEAT_MARKERS) {
      try { if (fs.existsSync(path.join(base, rel))) return true; } catch { /* ignoré */ }
    }
  }
  return false;
}

function httpGet(url, { maxRedirects = 6, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'KaneMode-Upscalers/1.0', Accept: 'application/vnd.github+json' },
      timeout,
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).href;
        return httpGet(next, { maxRedirects: maxRedirects - 1, timeout }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Téléchargement refusé (HTTP ${res.statusCode})`));
      }
      resolve(res);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Délai réseau dépassé')); });
  });
}

async function fetchJson(url) {
  const res = await httpGet(url);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function fetchText(url) {
  const res = await httpGet(url);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = destPath + '.part';
  const res = await httpGet(url, { timeout: 120000 });
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    res.on('data', chunk => hash.update(chunk));
    res.pipe(out);
    out.on('finish', () => out.close(resolve));
    out.on('error', reject);
    res.on('error', reject);
  });
  fs.renameSync(tmp, destPath);
  return hash.digest('hex').toLowerCase();
}

/** Parse SHA256SUMS.txt : retourne Map<nomFichierLower, hashHexLower>. */
function parseSha256Sums(text) {
  const map = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m) map.set(path.basename(m[2].trim()).toLowerCase(), m[1].toLowerCase());
  }
  return map;
}

function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve, reject) => {
    // Windows 11 bsdtar prend en charge .zip et .7z nativement
    execFile('tar.exe', ['-xf', archivePath, '-C', destDir], { windowsHide: true, timeout: 180000 }, err => {
      if (!err) return resolve();
      // Secours : 7-Zip si installé (notamment pour certains .7z)
      const z7 = ['C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe'].find(p => fs.existsSync(p));
      if (!z7) return reject(new Error(`Extraction impossible (${err.message}). Installez 7-Zip ou utilisez Windows 11.`));
      execFile(z7, ['x', '-y', `-o${destDir}`, archivePath], { windowsHide: true, timeout: 180000 }, err2 => {
        if (err2) return reject(new Error(`Extraction 7-Zip échouée : ${err2.message}`));
        resolve();
      });
    });
  });
}

function findFileRecursive(dir, matcher, depth = 4) {
  if (!dir || depth < 0 || !fs.existsSync(dir)) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && matcher(e.name, full)) return full;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = findFileRecursive(path.join(dir, e.name), matcher, depth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

function isProcessRunning(exeName) {
  return new Promise(resolve => {
    execFile('tasklist.exe', ['/FI', `IMAGENAME eq ${exeName}`, '/NH'], { windowsHide: true, timeout: 4000 },
      (err, out) => resolve(!err && new RegExp(exeName.replace('.', '\\.'), 'i').test(String(out || ''))));
  });
}

/** Trouve l'exécutable principal d'un jeu PC (gère aussi Steam/Epic et Unreal Binaries/Win64). */
function resolveGameExe(game) {
  if (!game) return null;
  const launchTarget = game.launch && game.launch.kind === 'exe' ? game.launch.target : null;
  for (const cand of [game.exe, launchTarget, game.target, game.launch]) {
    if (typeof cand === 'string' && /\.exe$/i.test(cand) && fs.existsSync(cand)) {
      return cand;
    }
  }
  const root = [game.installDir, game.dir, game.folder].find(d => typeof d === 'string' && fs.existsSync(d));
  if (!root) return null;
  // Jeux Unreal Engine : le véritable .exe est souvent dans <Jeu>\Binaries\Win64\*-Win64-Shipping.exe
  const shipping = findFileRecursive(root, name => /-Win64-Shipping\.exe$/i.test(name), 3);
  if (shipping) return shipping;
  // Sinon, plus gros .exe à la racine (hors uninstall/crash/redist/anticheat)
  try {
    const exes = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => e.isFile() && /\.exe$/i.test(e.name) && !/(unins|crash|redist|setup|helper|updater|eos|easyanticheat|battleye|vc_redist)/i.test(e.name))
      .map(e => ({ full: path.join(root, e.name), size: fs.statSync(path.join(root, e.name)).size }))
      .sort((a, b) => b.size - a.size);
    if (exes.length) return exes[0].full;
  } catch { /* dossier illisible */ }
  return null;
}

/** Trouve le dossier contenant l'exécutable principal d'un jeu PC (gère aussi Unreal Binaries/Win64). */
function resolveGameDir(game) {
  const exe = resolveGameExe(game);
  if (exe) return path.dirname(exe);
  if (!game) return null;
  return [game.installDir, game.dir, game.folder].find(d => typeof d === 'string' && fs.existsSync(d)) || null;
}

/** Normalise le moteur OptiScaler demandé ('xess' par défaut sur AMD/Intel, 'auto' sur NVIDIA, 'anr' pour Apex Neural). */
function normalizeOptiEngine(engine, vendor = 'amd') {
  const raw = typeof engine === 'string' ? engine.trim().toLowerCase() : '';
  if (raw === 'xess' || raw === 'xefg') return 'xess';
  if (raw === 'anr' || raw === 'apex') return 'anr';
  if (raw === 'fsr4' || raw === 'fsr31' || raw === 'fsr') return 'fsr4';
  if (raw === 'auto' || raw === 'dlss') return 'auto';
  return vendor === 'nvidia' ? 'auto' : 'xess';
}

/**
 * Nettoie les fichiers anr_sr.ini et nr_fg.ini d'un plugin ANR installé dans un jeu pour un usage console :
 * coupe le HUD autonome (F11), les raccourcis d'enregistrement lossless (F6/F7) et les minidumps automatiques.
 */
function sanitizeAnrPluginInis(customAnrDir, { fg = true } = {}) {
  if (!customAnrDir || !fs.existsSync(customAnrDir)) return;
  const patchIni = (filePath, replacements) => {
    if (!fs.existsSync(filePath)) return;
    let text = fs.readFileSync(filePath, 'utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const seen = new Set();
    const lines = text.split(/\r?\n/).map(line => {
      for (const [k, v] of Object.entries(replacements)) {
        if (new RegExp(`^\\s*${k}\\s*=`).test(line)) {
          seen.add(k);
          return `${k} = ${v}`;
        }
      }
      return line;
    });
    for (const [k, v] of Object.entries(replacements)) {
      if (!seen.has(k)) lines.push(`${k} = ${v}`);
    }
    fs.writeFileSync(filePath, lines.join(eol), 'utf8');
  };
  patchIni(path.join(customAnrDir, 'dlss', 'anr_sr.ini'), {
    sr: '1',
    rr: '1',
    fg: fg ? '1' : '0',
    auto_dumps: '0',
    overlay: '0',
    overlay_key: '',
    record_key: '',
    capture_key: '',
  });
  patchIni(path.join(customAnrDir, 'dlssg', 'nr_fg.ini'), {
    auto_dumps: '0',
    record: '0',
    record_key: '',
    capture_key: '',
    overlay: '0',
    overlay_key: '',
  });
}

/**
 * Génère un OptiScaler.ini au schéma OptiScaler v0.9.5+ / Apex OptiScaler calibré pour AMD (ROG Ally X) et NVIDIA.
 * - 'xess' : Intel XeSS (DX12/Vulkan natif, DX11on12) + Intel XeFG 2× & XeLL ;
 * - 'anr'  : Apex Neural Rendering (ANR SR + Ray Reconstruction + ANR-FG neuronal, FSR totalement désactivé) ;
 * - 'fsr4' : secours AMD FSR 4.1.2 Lite INT8 (APU Ryzen) + FSR-FG.
 */
function buildOptiScalerIni({ preset = 'performance', fg = false, vendor = 'amd', engine = null, fgOutput = null } = {}) {
  const resolvedEngine = normalizeOptiEngine(engine, vendor);
  const fgOn = fg === true;
  const resolvedFgOutput = !fgOn
    ? 'nofg'
    : (fgOutput === 'fsrfg' || fgOutput === 'xefg' || fgOutput === 'anrfg'
      ? fgOutput
      : (resolvedEngine === 'anr' ? 'anrfg' : resolvedEngine === 'fsr4' ? 'fsrfg' : 'xefg'));

  if (resolvedEngine === 'anr') {
    const anrLines = [
      `; Généré par KaneMode — Apex Neural Rendering (ANR · SR + RR + FG · profil ${preset} · sans FSR)`,
      '[Upscalers]',
      'Dx12Upscaler=Apex Neural Rendering',
      'Dx11Upscaler=Apex Neural Rendering',
      'VulkanUpscaler=Apex Neural Rendering',
      'RRUpscaler=auto',
      'RRAllowRegularUpscalers=false',
      '',
      '[FrameGen]',
      `Enabled=${fgOn ? 'true' : 'false'}`,
      `FGInput=${fgOn ? 'nvngxfg' : 'nofg'}`,
      `FGOutput=${fgOn ? 'auto' : 'nofg'}`,
      `FGNvngxReplacement=${fgOn ? 'Apex Neural Rendering' : 'None'}`,
      'DisableHudless=false',
      '',
      '[FSR]',
      'Fsr4Update=false',
      'FsrAgilitySDKUpgrade=false',
      '',
      '[DRS]',
      'DrsMinOverrideEnabled=true',
      'DrsMaxOverrideEnabled=auto',
      '',
      '[QualityOverrides]',
      'QualityRatioOverrideEnabled=true',
      `QualityRatioUltraQuality=${QUALITY_RATIOS.ultraQuality}`,
      `QualityRatioQuality=${QUALITY_RATIOS.quality}`,
      `QualityRatioBalanced=${QUALITY_RATIOS.balanced}`,
      `QualityRatioPerformance=${QUALITY_RATIOS.performance}`,
      `QualityRatioUltraPerformance=${QUALITY_RATIOS.ultraPerformance}`,
      '',
      '[Menu]',
      'OverlayMenu=true',
      'ShortcutKey=0x2D',
      '',
      '[Hotfix]',
      'CheckForUpdate=false',
      '',
    ];
    return anrLines.join('\r\n');
  }

  let dx12Up = 'xess', dx11Up = 'xess_12', vkUp = 'xess';
  if (resolvedEngine === 'fsr4') {
    dx12Up = 'fsr31';
    dx11Up = 'fsr31';
    vkUp = 'fsr31';
  } else if (resolvedEngine === 'auto') {
    dx12Up = 'auto';
    dx11Up = 'auto';
    vkUp = 'auto';
  }

  const lines = [
    `; Généré par KaneMode — OptiScaler v0.9.5+ (${resolvedEngine.toUpperCase()} · profil ${preset})`,
    '[Upscalers]',
    `Dx12Upscaler=${dx12Up}`,
    `Dx11Upscaler=${dx11Up}`,
    `VulkanUpscaler=${vkUp}`,
    '',
    '[FrameGen]',
    `Enabled=${fgOn ? 'true' : 'false'}`,
    `FGInput=${fgOn ? 'upscaler' : 'nofg'}`,
    `FGOutput=${resolvedFgOutput}`,
    '',
  ];

  if (resolvedFgOutput === 'xefg') {
    lines.push(
      '[XeFG]',
      'InterpolationCount=1',
      'UIComposition=true',
      'ForceBorderless=true',
      '',
    );
  } else if (resolvedFgOutput === 'fsrfg') {
    lines.push(
      '[FSRFG]',
      'AllowAsync=true',
      '',
    );
  }

  lines.push(
    '[OptiFG]',
    `HUDFix=${fgOn ? 'true' : 'false'}`,
    '',
  );

  if (resolvedEngine === 'fsr4') {
    lines.push(
      '[FSR]',
      'Fsr4Update=true',
      'Fsr4ForceEnableInt8=auto',
      '',
    );
  }

  lines.push(
    '[NvApi]',
    'OverrideNvapiDll=auto',
    '',
    '[QualityOverrides]',
    'QualityRatioOverrideEnabled=true',
    `QualityRatioUltraQuality=${QUALITY_RATIOS.ultraQuality}`,
    `QualityRatioQuality=${QUALITY_RATIOS.quality}`,
    `QualityRatioBalanced=${QUALITY_RATIOS.balanced}`,
    `QualityRatioPerformance=${QUALITY_RATIOS.performance}`,
    `QualityRatioUltraPerformance=${QUALITY_RATIOS.ultraPerformance}`,
    '',
    '[Sharpness]',
    'OverrideSharpness=true',
    'Sharpness=0.45',
    '',
    '[Menu]',
    'OverlayMenu=true',
    'ShortcutKey=0x2D',
    '',
  );
  return lines.join('\r\n');
}

/** Sélectionne l'archive officielle sur GitHub Releases. */
function pickReleaseAsset(tool, assets) {
  const list = Array.isArray(assets) ? assets : [];
  if (tool === 'optiscaler') {
    return list.find(a => /^optiscaler.*\.(7z|zip)$/i.test(a.name)) || list.find(a => /\.(7z|zip)$/i.test(a.name));
  }
  if (tool === 'anr') {
    return list.find(a => /^anr-.*-optiscaler-full\.zip$/i.test(a.name))
      || list.find(a => /optiscaler-full\.zip$/i.test(a.name));
  }
  if (tool === 'anr-sdk') {
    return list.find(a => /^anr-sdk-windows-x64-.*\.zip$/i.test(a.name));
  }
  if (tool === 'magpie') {
    return list.find(a => /magpie.*x64\.zip$/i.test(a.name)) || list.find(a => /x64\.zip$/i.test(a.name));
  }
  return null;
}

/** Normalise le nom de classe Win32 exactement comme ProfileService.cpp (ParseClassName) dans Magpie v0.13+. */
function normalizeMagpieClassName(className) {
  const raw = String(className || '').trim();
  if (!raw) return '';
  const wpf = /^HwndWrapper\[(.*);;[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]$/i.exec(raw);
  if (wpf) return wpf[1];
  if (/^Chrome_WidgetWin_\d+$/.test(raw)) return 'Chrome_WidgetWin_1';
  if (/^XWindow_\d+$/.test(raw)) return 'XWindow_0';
  return raw;
}

/** Garantit la présence du tableau scalingModes (et du shader demandé, dont NIS\NIS) dans config.json de Magpie. */
function ensureMagpieScalingModes(cfg, modeId = 'fsr') {
  if (!Array.isArray(cfg.scalingModes) || !cfg.scalingModes.length) {
    cfg.scalingModes = DEFAULT_MAGPIE_SCALING_MODES.map(m => JSON.parse(JSON.stringify(m)));
    return cfg.scalingModes;
  }
  const def = MAGPIE_MODES[modeId] || MAGPIE_MODES.fsr;
  const found = cfg.scalingModes.some(item => {
    const n = String((item && item.name) || '').toLowerCase();
    return def.match.some(m => n.includes(m));
  });
  if (!found) {
    const template = DEFAULT_MAGPIE_SCALING_MODES.find(item => def.match.some(m => item.name.toLowerCase().includes(m)));
    if (template) cfg.scalingModes.push(JSON.parse(JSON.stringify(template)));
  }
  return cfg.scalingModes;
}

/** Résout l'index de mode de mise à l'échelle dans config.json de Magpie. */
function resolveMagpieModeIndex(cfg, modeId) {
  const def = MAGPIE_MODES[modeId] || MAGPIE_MODES.fsr;
  const list = ensureMagpieScalingModes(cfg, modeId);
  for (let i = 0; i < list.length; i++) {
    const n = String((list[i] && list[i].name) || '').toLowerCase();
    if (def.match.some(m => n.includes(m))) return i;
  }
  return Math.min(def.fallbackIdx, Math.max(0, list.length - 1));
}

/**
 * Dans Magpie v0.12+/v0.13+, profiles[0] est toujours _defaultProfile (sans name / pathRule / classNameRule)
 * et les profils d'applications commencent à profiles[1]. Préserve toute règle existante placée en [0].
 */
function ensureMagpieDefaultProfile(profiles, scalingMode = 1) {
  const isRule = p => !!(p && typeof p === 'object' && (p.pathRule || p.name || p.classNameRule));
  if (!profiles.length || isRule(profiles[0])) {
    profiles.unshift({
      scalingMode,
      captureMethod: 0,
      fullscreenInitialToolbarState: 0,
      '3DGameMode': true,
      adjustCursorSpeed: true,
    });
  }
  return profiles;
}

function isKaneModeMagpieRule(p) {
  return !!(p && (p.kanemodeManaged || String(p.name || '').startsWith('KaneMode · ')));
}

/**
 * Met à jour les règles d'un jeu dans config.json de Magpie v0.13+ :
 *  - showNotifyIcon / showTrayIcon : exécution silencieuse en zone de notification ;
 *  - profiles[0] : _defaultProfile valide ;
 *  - profiles[1..N] : règles avec classNameRule non vide et autoScale = 1 (AutoScale::Fullscreen).
 */
function syncMagpieConfigFile(configPath, exePath, { name = 'Jeu', mode = 'fsr', enabled = true, classNames = null } = {}) {
  const normExe = path.normalize(String(exePath || '').trim());
  if (!normExe) return null;
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { cfg = {}; }
  if (!cfg || typeof cfg !== 'object') cfg = {};
  // Garde Magpie silencieux en arrière-plan (zone de notification, aucune fenêtre pop-up)
  cfg.showNotifyIcon = true;
  cfg.showTrayIcon = true;
  cfg.isShowNotifyIcon = true;
  if (typeof cfg.autoRestore !== 'boolean') cfg.autoRestore = true;

  const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
  const scalingMode = resolveMagpieModeIndex(cfg, cleanMode);
  const profiles = ensureMagpieDefaultProfile(Array.isArray(cfg.profiles) ? [...cfg.profiles] : [], scalingMode);
  const lower = normExe.toLowerCase();

  // Conserve les classes Win32 déjà apprises pour cet exécutable en plus de celles fournies
  const learned = [];
  for (let i = 1; i < profiles.length; i++) {
    const p = profiles[i];
    if (p && typeof p.pathRule === 'string' && path.normalize(p.pathRule).toLowerCase() === lower) {
      const c = normalizeMagpieClassName(p.classNameRule);
      if (c) learned.push(c);
    }
  }
  const explicit = Array.isArray(classNames) ? classNames.map(normalizeMagpieClassName).filter(Boolean) : [];
  const targetClasses = [...new Set([...explicit, ...learned, ...COMMON_GAME_WINDOW_CLASSES])];

  if (enabled) {
    profiles[0] = {
      ...profiles[0],
      scalingMode,
      fullscreenInitialToolbarState: profiles[0].fullscreenInitialToolbarState ?? 0,
      '3DGameMode': true,
      adjustCursorSpeed: profiles[0].adjustCursorSpeed !== false,
    };
    // Supprime les anciennes règles gérées par KaneMode pour cet exécutable avant réécriture propre
    for (let i = profiles.length - 1; i >= 1; i--) {
      const p = profiles[i];
      if (p && isKaneModeMagpieRule(p) && typeof p.pathRule === 'string' && path.normalize(p.pathRule).toLowerCase() === lower) {
        profiles.splice(i, 1);
      }
    }
    for (const cls of targetClasses) {
      const userIdx = profiles.findIndex((p, idx) => idx >= 1 && p && typeof p.pathRule === 'string'
        && path.normalize(p.pathRule).toLowerCase() === lower
        && normalizeMagpieClassName(p.classNameRule) === cls);
      if (userIdx >= 1) {
        profiles[userIdx] = { ...profiles[userIdx], classNameRule: cls, autoScale: 1, scalingMode, '3DGameMode': true };
      } else {
        profiles.push({
          name: targetClasses.length === 1 || cls === explicit[0] ? `KaneMode · ${name}` : `KaneMode · ${name} (${cls})`,
          packaged: false,
          pathRule: normExe,
          classNameRule: cls,
          launcherPath: '',
          autoScale: 1,
          launchParameters: '',
          scalingMode,
          captureMethod: 0,
          fullscreenInitialToolbarState: 0,
          '3DGameMode': true,
          adjustCursorSpeed: true,
          kanemodeManaged: true,
        });
      }
    }
  } else {
    for (let i = profiles.length - 1; i >= 1; i--) {
      const p = profiles[i];
      if (!p || typeof p.pathRule !== 'string' || path.normalize(p.pathRule).toLowerCase() !== lower) continue;
      if (isKaneModeMagpieRule(p)) profiles.splice(i, 1);
      else profiles[i] = { ...p, autoScale: 0 };
    }
  }

  cfg.profiles = profiles;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, configPath);
  return { configPath, pathRule: normExe, enabled, mode: enabled ? cleanMode : null, classes: enabled ? targetClasses : [] };
}

function create({ dataDir, getVendor = async () => 'amd', isAntiCheat = null }) {
  const toolsRoot = path.join(dataDir, 'tools');
  const dirOf = tool => path.join(toolsRoot, tool);
  const metaPath = tool => path.join(dirOf(tool), 'kanemode-tool.json');
  const readMeta = tool => { try { return JSON.parse(fs.readFileSync(metaPath(tool), 'utf8')); } catch { return null; } };
  const installing = new Map();
  let cachedOptiDll = undefined, cachedAnrBundle = undefined, cachedMagpieExe = undefined, statusCache = null;
  let managedMagpiePid = null;

  function invalidateCache() {
    cachedOptiDll = undefined;
    cachedAnrBundle = undefined;
    cachedMagpieExe = undefined;
    statusCache = null;
  }

  function findOptiDll() {
    if (cachedOptiDll !== undefined) return cachedOptiDll;
    cachedOptiDll = findFileRecursive(dirOf('optiscaler'), name => /^optiscaler\.dll$/i.test(name) || /^nvngx\.dll$/i.test(name), 3);
    return cachedOptiDll;
  }
  function findAnrBundle() {
    if (cachedAnrBundle !== undefined) return cachedAnrBundle;
    const root = dirOf('anr');
    if (!fs.existsSync(root)) { cachedAnrBundle = null; return null; }
    const proxyDll = findFileRecursive(root, (name, full) => /^dxgi\.dll$/i.test(name) && fs.existsSync(path.join(path.dirname(full), 'OptiScaler', 'custom', 'Apex Neural Rendering')), 3);
    if (!proxyDll) { cachedAnrBundle = null; return null; }
    const gameDir = path.dirname(proxyDll);
    const customAnrDir = path.join(gameDir, 'OptiScaler', 'custom', 'Apex Neural Rendering');
    const srDll = path.join(customAnrDir, 'dlss', 'nvngx.dll');
    const fgDll = path.join(customAnrDir, 'dlssg', 'nvngx_dlssg.dll');
    if (!fs.existsSync(srDll)) { cachedAnrBundle = null; return null; }
    cachedAnrBundle = {
      proxyDll,
      optiSubdir: path.join(gameDir, 'OptiScaler'),
      customAnrDir,
      srReady: true,
      fgReady: fs.existsSync(fgDll),
    };
    return cachedAnrBundle;
  }
  function optiCapabilities() {
    const srcDll = findOptiDll();
    const anr = findAnrBundle();
    const anrReady = !!(anr && anr.srReady);
    const anrFgReady = !!(anr && anr.fgReady);
    if (!srcDll) return { installed: false, xessReady: false, xefgReady: false, fsrReady: false, anrReady, anrFgReady };
    const srcDir = path.dirname(srcDll);
    const has = name => fs.existsSync(path.join(srcDir, name));
    const xessReady = has('libxess.dll');
    const xefgReady = has('libxess_fg.dll') && has('libxell.dll') && has('fakenvapi.dll');
    const fsrReady = has('amd_fidelityfx_dx12.dll') || has('amd_fidelityfx_upscaler_dx12.dll');
    return { installed: true, xessReady, xefgReady, fsrReady, anrReady, anrFgReady };
  }
  function findMagpieExe() {
    if (cachedMagpieExe !== undefined) return cachedMagpieExe;
    const local = findFileRecursive(dirOf('magpie'), name => /^magpie\.exe$/i.test(name), 2);
    if (local) { cachedMagpieExe = local; return cachedMagpieExe; }
    const base = process.env.LOCALAPPDATA || '';
    cachedMagpieExe = [
      path.join(base, 'Magpie', 'Magpie.exe'),
      'C:\\Program Files\\Magpie\\Magpie.exe',
    ].find(p => fs.existsSync(p)) || null;
    return cachedMagpieExe;
  }
  function checkAntiCheat(game, dir) {
    if (isAntiCheat && isAntiCheat(game)) return true;
    const root = game && (game.installDir || game.dir || game.folder) || null;
    return hasKernelAntiCheat(dir, root);
  }
  async function status(force = false) {
    // Cache court (15 s) pour éviter de lancer tasklist.exe et des parcours disque à chaque /api/widget
    if (!force && !installing.size && statusCache && Date.now() - statusCache.t < 15000) return statusCache.v;
    const vendor = await getVendor().catch(() => 'amd');
    const magExe = findMagpieExe();
    const magpieRunning = magExe ? await isProcessRunning('Magpie.exe') : false;
    const optiMeta = readMeta('optiscaler');
    const optiCap = optiCapabilities();
    const anrMeta = readMeta('anr');
    const magMeta = readMeta('magpie');
    const v = {
      vendor,
      optiscaler: {
        installed: optiCap.installed,
        xessReady: optiCap.xessReady,
        xefgReady: optiCap.xefgReady,
        fsrReady: optiCap.fsrReady,
        anrReady: optiCap.anrReady,
        version: optiMeta?.version || null,
        installing: installing.has('optiscaler'),
        repo: REPOS.optiscaler,
      },
      anr: {
        installed: optiCap.anrReady,
        fgReady: optiCap.anrFgReady,
        version: anrMeta?.version || null,
        installing: installing.has('anr'),
        repo: REPOS.anr,
      },
      magpie: {
        installed: !!magExe,
        running: magpieRunning,
        exe: magExe,
        version: magMeta?.version || null,
        installing: installing.has('magpie'),
        repo: REPOS.magpie,
      },
    };
    statusCache = { t: Date.now(), v };
    return v;
  }

  async function install(tool) {
    if (!REPOS[tool]) throw new Error(`Outil inconnu : ${tool}`);
    if (installing.has(tool)) return installing.get(tool);
    const task = (async () => {
      const rel = await fetchJson(`https://api.github.com/repos/${REPOS[tool]}/releases/latest`);
      const asset = rel && !rel.draft ? pickReleaseAsset(tool, rel.assets) : null;
      if (!rel || !asset) throw new Error(`Aucun paquet Windows compatible trouvé pour ${tool}`);

      const targetDir = dirOf(tool);
      const staging = path.join(toolsRoot, `.staging-${tool}-${Date.now()}`);
      const archive = path.join(staging, asset.name);
      fs.mkdirSync(staging, { recursive: true });
      try {
        const actualHash = await downloadFile(asset.browser_download_url, archive);
        // Vérification SHA-256 stricte dès que SHA256SUMS.txt est présent
        const sumsAsset = (rel.assets || []).find(a => /^sha256sums\.txt$/i.test(a.name));
        let sums = null;
        if (sumsAsset) {
          sums = parseSha256Sums(await fetchText(sumsAsset.browser_download_url));
          const expected = sums.get(asset.name.toLowerCase());
          if (!expected || expected !== actualHash) {
            throw new Error(`Empreinte SHA-256 invalide pour ${asset.name} : archive rejetée.`);
          }
        }
        const extracted = path.join(staging, 'out');
        await extractArchive(archive, extracted);
        fs.rmSync(archive, { force: true });
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        fs.renameSync(extracted, targetDir);

        // Pour ANR, déploie aussi le runtime SDK partagé (%LOCALAPPDATA%\KaneMode\anr\anr.dll)
        // afin que le moteur hybride VFG + ANR de KanePlay fonctionne immédiatement en streaming.
        if (tool === 'anr') {
          const sharedAnrDir = path.join(dataDir, 'anr');
          const sharedReady = fs.existsSync(path.join(sharedAnrDir, 'anr.dll'))
            && fs.existsSync(path.join(sharedAnrDir, 'path_table.json'))
            && fs.existsSync(path.join(sharedAnrDir, 'programs'));
          const sdkAsset = !sharedReady ? pickReleaseAsset('anr-sdk', rel.assets) : null;
          if (sdkAsset && sdkAsset.browser_download_url) {
            const sdkArchive = path.join(staging, sdkAsset.name);
            const sdkHash = await downloadFile(sdkAsset.browser_download_url, sdkArchive);
            if (sums) {
              const expectedSdk = sums.get(sdkAsset.name.toLowerCase());
              if (!expectedSdk || expectedSdk !== sdkHash) {
                throw new Error(`Empreinte SHA-256 invalide pour ${sdkAsset.name} : archive rejetée.`);
              }
            }
            const sdkOut = path.join(staging, 'sdk-out');
            await extractArchive(sdkArchive, sdkOut);
            fs.rmSync(sdkArchive, { force: true });
            const foundDll = findFileRecursive(sdkOut, name => /^anr\.dll$/i.test(name), 4);
            if (foundDll) {
              const binRoot = path.dirname(foundDll);
              fs.mkdirSync(sharedAnrDir, { recursive: true });
              fs.cpSync(binRoot, sharedAnrDir, { recursive: true, force: true });
            }
          }
        }
        // Active le mode portable de Magpie v0.13+ (déclenché par la présence de config\config.json à côté de Magpie.exe)
        if (tool === 'magpie') {
          try {
            const magExeInstalled = findFileRecursive(targetDir, name => /^magpie\.exe$/i.test(name), 2);
            const magRoot = magExeInstalled ? path.dirname(magExeInstalled) : targetDir;
            const initCfgPath = path.join(magRoot, 'config', 'config.json');
            if (!fs.existsSync(initCfgPath)) {
              fs.mkdirSync(path.dirname(initCfgPath), { recursive: true });
              const initCfg = { showNotifyIcon: true, showTrayIcon: true, isShowNotifyIcon: true };
              ensureMagpieScalingModes(initCfg, 'fsr');
              initCfg.profiles = ensureMagpieDefaultProfile([], 1);
              fs.writeFileSync(initCfgPath, JSON.stringify(initCfg, null, 2), 'utf8');
            }
          } catch { /* ignoré */ }
        }
        fs.writeFileSync(metaPath(tool), JSON.stringify({
          tool,
          version: rel.tag_name || rel.name,
          asset: asset.name,
          sha256: actualHash,
          installedAt: new Date().toISOString(),
        }, null, 2));
      } finally {
        invalidateCache();
        fs.rmSync(staging, { recursive: true, force: true });
      }
      return status(true);
    })().finally(() => installing.delete(tool));
    installing.set(tool, task);
    return task;
  }

  function gameStatus(game) {
    const dir = resolveGameDir(game);
    const cap = optiCapabilities();
    const optiReady = cap.installed;
    if (!dir) {
      return {
        supported: false,
        optiReady,
        xessReady: cap.xessReady,
        xefgReady: cap.xefgReady,
        anrReady: cap.anrReady,
        enabled: false,
        antiCheat: false,
        dir: null,
      };
    }
    const antiCheat = checkAntiCheat(game, dir);
    const mfPath = path.join(dir, MANIFEST_NAME);
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { /* non activé */ }
    const enabled = !!(mf && mf.proxy && fs.existsSync(path.join(dir, mf.proxy)));
    const fg = enabled && mf.fg === true;
    const engine = enabled ? normalizeOptiEngine(mf.engine, mf.vendor || 'amd') : null;
    const fgOutput = fg ? (mf.fgOutput || (engine === 'anr' ? 'anrfg' : engine === 'fsr4' ? 'fsrfg' : 'xefg')) : 'nofg';
    return {
      supported: true,
      optiReady,
      xessReady: cap.xessReady,
      xefgReady: cap.xefgReady,
      anrReady: cap.anrReady,
      enabled,
      antiCheat,
      preset: mf?.preset || 'performance',
      engine,
      fg,
      fgOutput,
      managedByPreset: !!(enabled && mf.managedByPreset),
      proxy: mf?.proxy || null,
      version: mf?.version || null,
      dir,
    };
  }

  async function enableForGame(game, { preset = 'performance', fg = false, engine = null, force = false, managedByPreset = false } = {}) {
    const dir = resolveGameDir(game);
    if (!dir) throw new Error('Dossier du jeu introuvable (jeu non installé ou jeu streamé).');
    if (checkAntiCheat(game, dir) && !force) {
      const err = new Error(ANTICHEAT_BLOCK_MSG);
      err.code = 'ANTICHEAT';
      throw err;
    }
    const vendor = await getVendor().catch(() => 'amd');
    const cap = optiCapabilities();
    let resolvedEngine = normalizeOptiEngine(engine, vendor);
    const anrBundle = resolvedEngine === 'anr' ? findAnrBundle() : null;
    if (resolvedEngine === 'anr' && !anrBundle) {
      throw new Error('Apex Neural Rendering (ANR) n’est pas encore installé. Installez-le depuis la fiche du jeu ou Paramètres → Son et image.');
    }
    const srcDll = resolvedEngine === 'anr' ? anrBundle.proxyDll : findOptiDll();
    if (!srcDll) throw new Error('OptiScaler n’est pas encore installé. Installez-le dans Paramètres → Son et image.');

    // Nettoie une ancienne configuration KaneMode avant de réappliquer le préréglage
    const existing = gameStatus(game);
    if (existing.enabled) disableForGame(game);

    const proxy = PROXY_CANDIDATES.find(name => !fs.existsSync(path.join(dir, name)));
    if (!proxy) throw new Error('Toutes les DLL proxy habituelles existent déjà dans ce jeu.');

    // Si une vieille copie d'OptiScaler ne contient pas libxess.dll, replie proprement sur FSR4/3.1
    if (resolvedEngine === 'xess' && !cap.xessReady && cap.fsrReady) resolvedEngine = 'fsr4';

    const created = [];
    const createdDirs = [];
    fs.copyFileSync(srcDll, path.join(dir, proxy));
    created.push(proxy);

    const fgOn = fg === true;
    let fgOutput = 'nofg';

    if (resolvedEngine === 'anr') {
      const optiSub = path.join(dir, 'OptiScaler');
      const customAnrDst = path.join(optiSub, 'custom', 'Apex Neural Rendering');
      const hadOptiSub = fs.existsSync(optiSub);
      if (fs.existsSync(customAnrDst)) fs.rmSync(customAnrDst, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(customAnrDst), { recursive: true });
      fs.cpSync(anrBundle.customAnrDir, customAnrDst, { recursive: true });
      createdDirs.push(hadOptiSub ? path.join('OptiScaler', 'custom', 'Apex Neural Rendering') : 'OptiScaler');
      sanitizeAnrPluginInis(customAnrDst, { fg: fgOn && anrBundle.fgReady });
      if (fgOn && anrBundle.fgReady) fgOutput = 'anrfg';
    } else {
      // Copie des DLL et fichiers compagnons (XeSS, XeFG, XeLL, fakenvapi, FidelityFX) sans jamais écraser ceux du jeu
      const srcDir = path.dirname(srcDll);
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (!entry.isFile() || !COMPANION_DLLS.test(entry.name)) continue;
        const dst = path.join(dir, entry.name);
        if (!fs.existsSync(dst)) {
          fs.copyFileSync(path.join(srcDir, entry.name), dst);
          created.push(entry.name);
        }
      }
      if (fgOn) {
        if (resolvedEngine === 'fsr4') fgOutput = 'fsrfg';
        else fgOutput = cap.xefgReady ? 'xefg' : (cap.fsrReady ? 'fsrfg' : 'xefg');
      }
    }

    // Sauvegarde éventuelle d'un OptiScaler.ini existant
    const iniPath = path.join(dir, 'OptiScaler.ini');
    const iniBackup = path.join(dir, 'OptiScaler.ini.kanemode-bak');
    let hadIni = false;
    if (fs.existsSync(iniPath) && !fs.existsSync(iniBackup)) {
      fs.copyFileSync(iniPath, iniBackup);
      hadIni = true;
    }
    const effectiveFg = fgOutput !== 'nofg';
    fs.writeFileSync(iniPath, buildOptiScalerIni({ preset, fg: effectiveFg, vendor, engine: resolvedEngine, fgOutput }), 'utf8');
    if (!hadIni) created.push('OptiScaler.ini');

    const meta = readMeta(resolvedEngine === 'anr' ? 'anr' : 'optiscaler');
    fs.writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify({
      version: meta?.version || 'local',
      tool: resolvedEngine === 'anr' ? 'anr' : 'optiscaler',
      preset,
      engine: resolvedEngine,
      fg: effectiveFg,
      fgOutput,
      managedByPreset: managedByPreset === true,
      vendor,
      proxy,
      created,
      createdDirs,
      hadIni,
      appliedAt: new Date().toISOString(),
    }, null, 2));
    return gameStatus(game);
  }

  function disableForGame(game) {
    const dir = resolveGameDir(game);
    if (!dir) return { supported: false, enabled: false, dir: null };
    const mfPath = path.join(dir, MANIFEST_NAME);
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { return gameStatus(game); }
    for (const f of (mf.created || [])) {
      try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* ignoré */ }
    }
    for (const d of (mf.createdDirs || [])) {
      try { fs.rmSync(path.join(dir, d), { recursive: true, force: true }); } catch { /* ignoré */ }
    }
    try { fs.rmSync(path.join(dir, 'OptiScaler.log'), { force: true }); } catch { /* ignoré */ }
    const iniBackup = path.join(dir, 'OptiScaler.ini.kanemode-bak');
    if (mf.hadIni && fs.existsSync(iniBackup)) {
      try { fs.renameSync(iniBackup, path.join(dir, 'OptiScaler.ini')); } catch { /* ignoré */ }
    }
    try { fs.rmSync(mfPath, { force: true }); } catch { /* ignoré */ }
    return gameStatus(game);
  }

  function findMagpieConfigPath(magExe = findMagpieExe()) {
    if (!magExe) return null;
    const dir = path.dirname(magExe);
    const localRoot = path.normalize(dirOf('magpie')).toLowerCase();
    const isManaged = path.normalize(dir).toLowerCase().startsWith(localRoot);
    const portableCfg = path.join(dir, 'config', 'config.json');
    // Magpie v0.13+ active le mode portable si et seulement si <dossier Magpie>\config\config.json existe
    if (isManaged || fs.existsSync(portableCfg) || fs.existsSync(path.join(dir, 'portable'))) {
      return portableCfg;
    }
    const base = process.env.LOCALAPPDATA || '';
    if (!base) return portableCfg;
    const appDataCfgRoot = path.join(base, 'Magpie', 'config');
    for (let v = MAGPIE_CONFIG_VERSION; v >= 2; v--) {
      const candidate = path.join(appDataCfgRoot, `v${v}`, 'config.json');
      if (fs.existsSync(candidate)) return candidate;
    }
    if (fs.existsSync(path.join(appDataCfgRoot, 'config.json'))) {
      return path.join(appDataCfgRoot, 'config.json');
    }
    return path.join(appDataCfgRoot, `v${MAGPIE_CONFIG_VERSION}`, 'config.json');
  }

  function killProcessByName(exeName) {
    return new Promise(resolve => {
      execFile('taskkill.exe', ['/IM', exeName, '/F'], { windowsHide: true, timeout: 4000 }, () => resolve());
    });
  }

  async function stopAllMagpieIfRunning() {
    stopManagedMagpie();
    if (await isProcessRunning('Magpie.exe')) {
      await killProcessByName('Magpie.exe');
      statusCache = null;
      return true;
    }
    return false;
  }

  function spawnSilentMagpie(magExe) {
    const child = spawn(magExe, ['-t'], { cwd: path.dirname(magExe), detached: true, windowsHide: true, stdio: 'ignore' });
    managedMagpiePid = child.pid || null;
    child.unref();
    statusCache = null;
    return managedMagpiePid;
  }

  function magpieGameStatus(game, saved = null) {
    const exe = (saved && saved.exe && fs.existsSync(saved.exe)) ? saved.exe : resolveGameExe(game);
    const magExe = findMagpieExe();
    const mode = saved && MAGPIE_MODES[saved.mode] ? saved.mode : null;
    return {
      supported: !!(exe || (game && (game.installDir || game.dir || game.folder))),
      installed: !!magExe,
      enabled: !!(mode && (exe || (game && (game.installDir || game.dir || game.folder)))),
      mode: mode || 'fsr',
      exe: exe || null,
    };
  }

  async function configureMagpieForGame(game, { enabled = true, mode = 'fsr', exeOverride = null, classNames = null } = {}) {
    const exe = (exeOverride && fs.existsSync(exeOverride)) ? exeOverride : resolveGameExe(game);
    if (!exe) throw new Error('Exécutable introuvable pour ce jeu.');
    const magExe = findMagpieExe();
    if (!magExe) throw new Error('Magpie n’est pas encore installé.');
    const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
    const wasRunning = await stopAllMagpieIfRunning();
    const cfgPath = findMagpieConfigPath(magExe);
    syncMagpieConfigFile(cfgPath, exe, {
      name: game && game.name ? game.name : path.basename(exe, '.exe'),
      mode: cleanMode,
      enabled: !!enabled,
      classNames,
    });
    if (wasRunning && enabled) spawnSilentMagpie(magExe);
    return magpieGameStatus(game, enabled ? { mode: cleanMode, exe } : null);
  }

  function stopManagedMagpie() {
    if (!managedMagpiePid) return false;
    const pid = managedMagpiePid;
    managedMagpiePid = null;
    try { process.kill(pid); } catch { /* déjà fermé */ }
    statusCache = null;
    return true;
  }

  async function prepareMagpieForGame(game, { mode = 'fsr', exe: savedExe = null, classes = null } = {}) {
    const magExe = findMagpieExe();
    const exe = (savedExe && fs.existsSync(savedExe)) ? savedExe : resolveGameExe(game);
    if (!magExe) return { ok: false };
    // Ferme toute instance existante AVANT d'écrire config.json : Magpie ne lit config.json qu'au
    // démarrage et écraserait nos modifications en se fermant.
    await stopAllMagpieIfRunning();
    const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
    if (exe) {
      const cfgPath = findMagpieConfigPath(magExe);
      syncMagpieConfigFile(cfgPath, exe, {
        name: game && game.name ? game.name : path.basename(exe, '.exe'),
        mode: cleanMode,
        enabled: true,
        classNames: Array.isArray(classes) ? classes : null,
      });
    }
    spawnSilentMagpie(magExe);
    return { ok: true, mode: cleanMode, exe: exe || null, started: true };
  }

  /**
   * Appelé dès que KaneMode détecte la véritable fenêtre Win32 du jeu (HWND -> exécutable réel + className).
   * Si la paire (pathRule, classNameRule) est déjà présente dans config.json et que Magpie tourne, ne touche
   * à rien (autoScale agit instantanément) ; sinon, enregistre la vraie classe Win32 et relance Magpie -t.
   */
  async function notifyGameWindow(game, { exePath = null, className = null, mode = 'fsr', classes = null } = {}) {
    const magExe = findMagpieExe();
    const realExe = (exePath && fs.existsSync(exePath)) ? path.normalize(exePath) : resolveGameExe(game);
    const normClass = normalizeMagpieClassName(className);
    if (!magExe || !realExe || !normClass) return { ok: false };
    const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
    const cfgPath = findMagpieConfigPath(magExe);
    let cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { cfg = null; }
    const lower = realExe.toLowerCase();
    let alreadyMatched = false;
    if (cfg && Array.isArray(cfg.profiles) && cfg.profiles.length > 1) {
      const expectedIdx = resolveMagpieModeIndex(cfg, cleanMode);
      alreadyMatched = cfg.profiles.slice(1).some(p => p
        && typeof p.pathRule === 'string'
        && path.normalize(p.pathRule).toLowerCase() === lower
        && normalizeMagpieClassName(p.classNameRule) === normClass
        && (p.autoScale === 1 || p.autoScale === true)
        && p.scalingMode === expectedIdx);
    }
    const running = await isProcessRunning('Magpie.exe');
    if (alreadyMatched && running) {
      return { ok: true, matched: true, restarted: false, exe: realExe, className: normClass, mode: cleanMode };
    }
    await stopAllMagpieIfRunning();
    const mergedClasses = [...new Set([normClass, ...(Array.isArray(classes) ? classes : [])])];
    syncMagpieConfigFile(cfgPath, realExe, {
      name: game && game.name ? game.name : path.basename(realExe, '.exe'),
      mode: cleanMode,
      enabled: true,
      classNames: mergedClasses,
    });
    spawnSilentMagpie(magExe);
    return { ok: true, matched: false, restarted: true, exe: realExe, className: normClass, mode: cleanMode };
  }

  async function launch(tool, { silent = false } = {}) {
    if (tool === 'magpie') {
      const exe = findMagpieExe();
      if (!exe) throw new Error('Magpie n’est pas encore installé.');
      const args = silent ? ['-t'] : [];
      const child = spawn(exe, args, { cwd: path.dirname(exe), detached: true, windowsHide: silent, stdio: 'ignore' });
      if (silent) managedMagpiePid = child.pid || null;
      child.unref();
      statusCache = null;
      return { ok: true, tool: 'magpie', exe, silent };
    }
    throw new Error(`Lancement non pris en charge pour ${tool}`);
  }

  return {
    status, install, gameStatus, enableForGame, disableForGame, launch,
    magpieGameStatus, configureMagpieForGame, prepareMagpieForGame, notifyGameWindow, stopManagedMagpie,
  };
}

module.exports = {
  create,
  parseSha256Sums,
  pickReleaseAsset,
  resolveGameExe,
  resolveGameDir,
  hasKernelAntiCheat,
  OPTISCALER_ENGINES,
  normalizeOptiEngine,
  buildOptiScalerIni,
  sanitizeAnrPluginInis,
  MAGPIE_MODES,
  MAGPIE_MODE_IDS,
  COMMON_GAME_WINDOW_CLASSES,
  normalizeMagpieClassName,
  syncMagpieConfigFile,
};
