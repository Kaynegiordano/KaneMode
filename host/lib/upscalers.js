// Mise à l'échelle et génération d'images (AMD + NVIDIA) :
//   - OptiScaler (optiscaler/OptiScaler) : injection FSR 3.1 / XeSS / Frame Gen par jeu, réversible
//   - Magpie (Blinue/Magpie)             : remplaçant open-source de Lossless Scaling (fenêtre plein écran)
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const REPOS = {
  optiscaler: 'optiscaler/OptiScaler',
  magpie: 'Blinue/Magpie',
};
const MANIFEST_NAME = '.kanemode-optiscaler.json';
const PROXY_CANDIDATES = ['dxgi.dll', 'winmm.dll', 'version.dll', 'dbghelp.dll'];
const COMPANION_DLLS = /^((amd_fidelityfx|libxess|nvngx_dlss|ffx_fsr|sl\.)[^/\\]*\.dll)$/i;
const QUALITY_RATIOS = {
  ultraQuality: '1.3',
  quality: '1.5',
  balanced: '1.7',
  performance: '2.0',
  ultraPerformance: '3.0',
};
const MAGPIE_MODES = {
  fsr: { id: 'fsr', label: 'AMD FSR 1', match: ['fsr', 'amd fsr'], fallbackIdx: 1 },
  nis: { id: 'nis', label: 'NVIDIA NIS', match: ['nis', 'nvidia'], fallbackIdx: 1 },
  lanczos: { id: 'lanczos', label: 'Lanczos', match: ['lanczos'], fallbackIdx: 0 },
  anime4k: { id: 'anime4k', label: 'Anime4K', match: ['anime4k'], fallbackIdx: 4 },
};
const MAGPIE_MODE_IDS = Object.keys(MAGPIE_MODES);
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

/**
 * Génère un OptiScaler.ini calibré pour AMD (ROG Ally X) et NVIDIA.
 * Préserve des ratios distincts pour chaque palier de qualité et n'active OptiFG que si demandé.
 */
function buildOptiScalerIni({ preset = 'performance', fg = false, vendor = 'amd' } = {}) {
  const upscaler = vendor === 'nvidia' ? 'auto' : 'fsr31';
  const fgOn = fg === true;
  return [
    `; Généré par KaneMode — OptiScaler (AMD & NVIDIA · profil ${preset})`,
    '[Upscalers]',
    `Dx12Upscaler=${upscaler}`,
    'Dx11Upscaler=fsr31',
    'VulkanUpscaler=fsr31',
    '',
    '[FrameGen]',
    `FGType=${fgOn ? 'optifg' : 'nofg'}`,
    '',
    '[OptiFG]',
    `Enabled=${fgOn ? 'true' : 'false'}`,
    'AllowAsync=true',
    'HUDFix=true',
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
  ].join('\r\n');
}

/** Sélectionne l'archive officielle sur GitHub Releases. */
function pickReleaseAsset(tool, assets) {
  const list = Array.isArray(assets) ? assets : [];
  if (tool === 'optiscaler') {
    return list.find(a => /^optiscaler.*\.(7z|zip)$/i.test(a.name)) || list.find(a => /\.(7z|zip)$/i.test(a.name));
  }
  if (tool === 'magpie') {
    return list.find(a => /magpie.*x64\.zip$/i.test(a.name)) || list.find(a => /x64\.zip$/i.test(a.name));
  }
  return null;
}

/** Résout l'index de mode de mise à l'échelle dans config.json de Magpie. */
function resolveMagpieModeIndex(cfg, modeId) {
  const def = MAGPIE_MODES[modeId] || MAGPIE_MODES.fsr;
  const list = cfg && Array.isArray(cfg.scalingModes) ? cfg.scalingModes : [];
  for (let i = 0; i < list.length; i++) {
    const n = String((list[i] && list[i].name) || '').toLowerCase();
    if (def.match.some(m => n.includes(m))) return i;
  }
  return def.fallbackIdx;
}

/** Met à jour un profil de jeu dans config.json de Magpie (autoScale + démarrage silencieux en zone de notification). */
function syncMagpieConfigFile(configPath, exePath, { name = 'Jeu', mode = 'fsr', enabled = true } = {}) {
  const normExe = path.normalize(String(exePath || ''));
  if (!normExe) return null;
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { cfg = {}; }
  if (!cfg || typeof cfg !== 'object') cfg = {};
  // Garde Magpie silencieux en arrière-plan (zone de notification, aucune fenêtre pop-up)
  cfg.isShowNotifyIcon = true;
  cfg.showTrayIcon = true;
  if (typeof cfg.autoRestore !== 'boolean') cfg.autoRestore = true;
  const profiles = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
  const lower = normExe.toLowerCase();
  const idx = profiles.findIndex(p => p && typeof p.pathRule === 'string' && path.normalize(p.pathRule).toLowerCase() === lower);
  if (enabled) {
    const scalingMode = resolveMagpieModeIndex(cfg, mode);
    const existing = idx >= 0 ? profiles[idx] : {};
    const next = {
      ...existing,
      name: existing.name || `KaneMode · ${name}`,
      packaged: false,
      pathRule: normExe,
      classNameRule: existing.classNameRule || '',
      launcherPath: existing.launcherPath || '',
      autoScale: true,
      scalingMode,
      kanemodeManaged: true,
    };
    if (idx >= 0) profiles[idx] = next;
    else profiles.push(next);
  } else if (idx >= 0) {
    if (profiles[idx].kanemodeManaged || String(profiles[idx].name || '').startsWith('KaneMode · ')) {
      profiles.splice(idx, 1);
    } else {
      profiles[idx] = { ...profiles[idx], autoScale: false };
    }
  }
  cfg.profiles = profiles;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, configPath);
  return { configPath, pathRule: normExe, enabled, mode: enabled ? (MAGPIE_MODES[mode] ? mode : 'fsr') : null };
}

function create({ dataDir, getVendor = async () => 'amd', isAntiCheat = null }) {
  const toolsRoot = path.join(dataDir, 'tools');
  const dirOf = tool => path.join(toolsRoot, tool);
  const metaPath = tool => path.join(dirOf(tool), 'kanemode-tool.json');
  const readMeta = tool => { try { return JSON.parse(fs.readFileSync(metaPath(tool), 'utf8')); } catch { return null; } };
  const installing = new Map();
  let cachedOptiDll = undefined, cachedMagpieExe = undefined, statusCache = null;
  let managedMagpiePid = null;

  function invalidateCache() {
    cachedOptiDll = undefined;
    cachedMagpieExe = undefined;
    statusCache = null;
  }

  function findOptiDll() {
    if (cachedOptiDll !== undefined) return cachedOptiDll;
    cachedOptiDll = findFileRecursive(dirOf('optiscaler'), name => /^optiscaler\.dll$/i.test(name) || /^nvngx\.dll$/i.test(name), 3);
    return cachedOptiDll;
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
    const magMeta = readMeta('magpie');
    const v = {
      vendor,
      optiscaler: {
        installed: !!findOptiDll(),
        version: optiMeta?.version || null,
        installing: installing.has('optiscaler'),
        repo: REPOS.optiscaler,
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
        if (sumsAsset) {
          const sums = parseSha256Sums(await fetchText(sumsAsset.browser_download_url));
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
        // Active le mode portable de Magpie pour que KaneMode pilote config/config.json sans interférer ailleurs
        if (tool === 'magpie') {
          try { fs.writeFileSync(path.join(targetDir, 'portable'), '', 'utf8'); } catch { /* ignoré */ }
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
    const optiReady = !!findOptiDll();
    if (!dir) return { supported: false, optiReady, enabled: false, antiCheat: false, dir: null };
    const antiCheat = checkAntiCheat(game, dir);
    const mfPath = path.join(dir, MANIFEST_NAME);
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { /* non activé */ }
    return {
      supported: true,
      optiReady,
      enabled: !!(mf && mf.proxy && fs.existsSync(path.join(dir, mf.proxy))),
      antiCheat,
      preset: mf?.preset || 'performance',
      fg: mf ? mf.fg === true : false,
      proxy: mf?.proxy || null,
      version: mf?.version || null,
      dir,
    };
  }

  async function enableForGame(game, { preset = 'performance', fg = false, force = false } = {}) {
    const dir = resolveGameDir(game);
    if (!dir) throw new Error('Dossier du jeu introuvable (jeu non installé ou jeu streamé).');
    if (checkAntiCheat(game, dir) && !force) {
      const err = new Error(ANTICHEAT_BLOCK_MSG);
      err.code = 'ANTICHEAT';
      throw err;
    }
    const srcDll = findOptiDll();
    if (!srcDll) throw new Error('OptiScaler n’est pas encore installé. Installez-le dans Paramètres → Son et image.');
    // Nettoie une ancienne configuration KaneMode avant de réappliquer le préréglage
    const existing = gameStatus(game);
    if (existing.enabled) disableForGame(game);

    const proxy = PROXY_CANDIDATES.find(name => !fs.existsSync(path.join(dir, name)));
    if (!proxy) throw new Error('Toutes les DLL proxy habituelles existent déjà dans ce jeu.');

    const vendor = await getVendor().catch(() => 'amd');
    const created = [];
    fs.copyFileSync(srcDll, path.join(dir, proxy));
    created.push(proxy);

    // Copie des DLL compagnons (FidelityFX / XeSS) sans jamais écraser celles du jeu
    const srcDir = path.dirname(srcDll);
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (!entry.isFile() || !COMPANION_DLLS.test(entry.name)) continue;
      const dst = path.join(dir, entry.name);
      if (!fs.existsSync(dst)) {
        fs.copyFileSync(path.join(srcDir, entry.name), dst);
        created.push(entry.name);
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
    const fgOn = fg === true;
    fs.writeFileSync(iniPath, buildOptiScalerIni({ preset, fg: fgOn, vendor }), 'utf8');
    if (!hadIni) created.push('OptiScaler.ini');

    const meta = readMeta('optiscaler');
    fs.writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify({
      version: meta?.version || 'local',
      preset,
      fg: fgOn,
      vendor,
      proxy,
      created,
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
    if (isManaged) {
      try { if (!fs.existsSync(path.join(dir, 'portable'))) fs.writeFileSync(path.join(dir, 'portable'), '', 'utf8'); } catch { /* ignoré */ }
      return path.join(dir, 'config', 'config.json');
    }
    if (fs.existsSync(path.join(dir, 'portable')) || fs.existsSync(path.join(dir, 'config', 'config.json'))) {
      return path.join(dir, 'config', 'config.json');
    }
    const base = process.env.LOCALAPPDATA || '';
    return base ? path.join(base, 'Magpie', 'config', 'config.json') : path.join(dir, 'config', 'config.json');
  }

  function magpieGameStatus(game, saved = null) {
    const exe = resolveGameExe(game);
    const magExe = findMagpieExe();
    const mode = saved && MAGPIE_MODES[saved.mode] ? saved.mode : null;
    return {
      supported: !!exe,
      installed: !!magExe,
      enabled: !!(exe && mode),
      mode: mode || 'fsr',
      exe: exe || null,
    };
  }

  function configureMagpieForGame(game, { enabled = true, mode = 'fsr' } = {}) {
    const exe = resolveGameExe(game);
    if (!exe) throw new Error('Exécutable introuvable pour ce jeu.');
    const magExe = findMagpieExe();
    if (!magExe) throw new Error('Magpie n’est pas encore installé.');
    const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
    const cfgPath = findMagpieConfigPath(magExe);
    syncMagpieConfigFile(cfgPath, exe, { name: game && game.name ? game.name : path.basename(exe, '.exe'), mode: cleanMode, enabled: !!enabled });
    return magpieGameStatus(game, enabled ? { mode: cleanMode } : null);
  }

  function stopManagedMagpie() {
    if (!managedMagpiePid) return false;
    const pid = managedMagpiePid;
    managedMagpiePid = null;
    try { process.kill(pid); } catch { /* déjà fermé */ }
    statusCache = null;
    return true;
  }

  async function prepareMagpieForGame(game, { mode = 'fsr' } = {}) {
    const magExe = findMagpieExe();
    const exe = resolveGameExe(game);
    if (!magExe || !exe) return { ok: false };
    // Si KaneMode a déjà lancé une instance silencieuse, on la redémarre proprement pour recharger config.json
    stopManagedMagpie();
    const cleanMode = MAGPIE_MODES[mode] ? mode : 'fsr';
    const cfgPath = findMagpieConfigPath(magExe);
    syncMagpieConfigFile(cfgPath, exe, { name: game && game.name ? game.name : path.basename(exe, '.exe'), mode: cleanMode, enabled: true });
    const running = await isProcessRunning('Magpie.exe');
    if (!running) {
      const child = spawn(magExe, ['-t'], { cwd: path.dirname(magExe), detached: true, windowsHide: true, stdio: 'ignore' });
      managedMagpiePid = child.pid || null;
      child.unref();
      statusCache = null;
    }
    return { ok: true, mode: cleanMode, exe, started: !running };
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
    magpieGameStatus, configureMagpieForGame, prepareMagpieForGame, stopManagedMagpie,
  };
}

module.exports = {
  create,
  parseSha256Sums,
  pickReleaseAsset,
  resolveGameExe,
  resolveGameDir,
  hasKernelAntiCheat,
  buildOptiScalerIni,
  MAGPIE_MODES,
  MAGPIE_MODE_IDS,
  syncMagpieConfigFile,
};
