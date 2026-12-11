// Mise à l'échelle, génération d'images et streaming IA (AMD + NVIDIA) :
//   - OptiScaler (optiscaler/OptiScaler) : injection FSR 3.1 / XeSS / Frame Gen par jeu, réversible
//   - Magpie (Blinue/Magpie)             : remplaçant open-source de Lossless Scaling (fenêtre plein écran)
//   - Veyra-NRVideo (Likely7/Veyra-NRVideo) : récepteur streaming / vidéo IA (pack AMD ou NVIDIA, SHA-256 vérifié)
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const net = require('net');
const { execFile, spawn } = require('child_process');

const REPOS = {
  optiscaler: 'optiscaler/OptiScaler',
  magpie: 'Blinue/Magpie',
  veyra: 'Likely7/Veyra-NRVideo',
};
const MANIFEST_NAME = '.kanemode-optiscaler.json';
const PROXY_CANDIDATES = ['dxgi.dll', 'winmm.dll', 'version.dll', 'dbghelp.dll'];
const COMPANION_DLLS = /^((amd_fidelityfx|libxess|nvngx_dlss|ffx_fsr|sl\.)[^/\\]*\.dll)$/i;
const PRESET_RATIOS = {
  quality: '1.5',
  balanced: '1.7',
  performance: '2.0',
  ultra: '3.0',
};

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

/** Trouve le dossier contenant l'exécutable principal d'un jeu PC (gère aussi Unreal Binaries/Win64). */
function resolveGameDir(game) {
  if (!game) return null;
  for (const cand of [game.exe, game.target, game.launch]) {
    if (typeof cand === 'string' && /\.exe$/i.test(cand) && fs.existsSync(cand)) {
      return path.dirname(cand);
    }
  }
  const root = [game.installDir, game.dir, game.folder].find(d => typeof d === 'string' && fs.existsSync(d));
  if (!root) return null;
  // Jeux Unreal Engine : le véritable .exe est souvent dans <Jeu>\Binaries\Win64\*-Win64-Shipping.exe
  const shipping = findFileRecursive(root, name => /-Win64-Shipping\.exe$/i.test(name), 3);
  if (shipping) return path.dirname(shipping);
  // Sinon, plus gros .exe à la racine (hors uninstall/crash/redist)
  try {
    const exes = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => e.isFile() && /\.exe$/i.test(e.name) && !/(unins|crash|redist|setup|helper|updater|eos|easyanticheat)/i.test(e.name))
      .map(e => ({ full: path.join(root, e.name), size: fs.statSync(path.join(root, e.name)).size }))
      .sort((a, b) => b.size - a.size);
    if (exes.length) return path.dirname(exes[0].full);
  } catch { /* dossier illisible */ }
  return root;
}

/** Génère un OptiScaler.ini calibré pour maximiser les IPS sur AMD (ROG Ally X) et NVIDIA. */
function buildOptiScalerIni({ preset = 'performance', fg = true, vendor = 'amd' }) {
  const ratio = PRESET_RATIOS[preset] || PRESET_RATIOS.performance;
  const upscaler = vendor === 'nvidia' ? 'auto' : 'fsr31';
  return [
    '; Généré par KaneMode — OptiScaler (AMD & NVIDIA)',
    '[Upscalers]',
    `Dx12Upscaler=${upscaler}`,
    'Dx11Upscaler=fsr31',
    'VulkanUpscaler=fsr31',
    '',
    '[FrameGen]',
    `FGType=${fg ? 'optifg' : 'nofg'}`,
    '',
    '[OptiFG]',
    `Enabled=${fg ? 'true' : 'false'}`,
    'AllowAsync=true',
    'HUDFix=true',
    '',
    '[QualityOverrides]',
    'QualityRatioOverrideEnabled=true',
    `QualityRatioUltraQuality=${ratio}`,
    `QualityRatioQuality=${ratio}`,
    `QualityRatioBalanced=${ratio}`,
    `QualityRatioPerformance=${ratio}`,
    `QualityRatioUltraPerformance=${ratio}`,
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

/** Sélectionne l'archive officielle sur GitHub Releases (pack AMD ou NVIDIA pour Veyra). */
function pickReleaseAsset(tool, assets, vendor) {
  const list = Array.isArray(assets) ? assets : [];
  if (tool === 'optiscaler') {
    return list.find(a => /^optiscaler.*\.(7z|zip)$/i.test(a.name)) || list.find(a => /\.(7z|zip)$/i.test(a.name));
  }
  if (tool === 'magpie') {
    return list.find(a => /magpie.*x64\.zip$/i.test(a.name)) || list.find(a => /x64\.zip$/i.test(a.name));
  }
  if (tool === 'veyra') {
    const gpuTag = vendor === 'amd' ? 'AMD' : 'NVIDIA';
    // Préfère le pack portable standard correspondant au GPU (sans RadioSub multi-volumes)
    const exact = new RegExp(`veyra.*-${gpuTag}-win64-portable\\.zip$`, 'i');
    return list.find(a => exact.test(a.name))
      || list.find(a => new RegExp(`${gpuTag}.*portable.*\\.zip$`, 'i').test(a.name))
      || list.find(a => /portable\.zip$/i.test(a.name));
  }
  return null;
}

/** Envoie une commande NDJSON au pipe IPC local de Veyra si déjà ouvert. */
function sendVeyraIpc(url) {
  return new Promise(resolve => {
    const pipe = '\\\\.\\pipe\\veyra-qml-ipc';
    const sock = net.createConnection(pipe);
    let done = false;
    const finish = ok => { if (!done) { done = true; sock.destroy(); resolve(ok); } };
    const timer = setTimeout(() => finish(false), 1200);
    sock.on('connect', () => {
      sock.write(JSON.stringify({ cmd: 'open', path: url, activate: true }) + '\n');
    });
    sock.on('data', d => {
      clearTimeout(timer);
      finish(/"ok"\s*:\s*true/.test(String(d)));
    });
    sock.on('error', () => { clearTimeout(timer); finish(false); });
  });
}

function create({ dataDir, getVendor = async () => 'amd' }) {
  const toolsRoot = path.join(dataDir, 'tools');
  const dirOf = tool => path.join(toolsRoot, tool);
  const metaPath = tool => path.join(dirOf(tool), 'kanemode-tool.json');
  const readMeta = tool => { try { return JSON.parse(fs.readFileSync(metaPath(tool), 'utf8')); } catch { return null; } };
  const installing = new Map();

  function findOptiDll() {
    return findFileRecursive(dirOf('optiscaler'), name => /^optiscaler\.dll$/i.test(name) || /^nvngx\.dll$/i.test(name), 3);
  }
  function findMagpieExe() {
    const local = findFileRecursive(dirOf('magpie'), name => /^magpie\.exe$/i.test(name), 2);
    if (local) return local;
    const base = process.env.LOCALAPPDATA || '';
    return [
      path.join(base, 'Magpie', 'Magpie.exe'),
      'C:\\Program Files\\Magpie\\Magpie.exe',
    ].find(p => fs.existsSync(p)) || null;
  }
  function findVeyraExe() {
    return findFileRecursive(dirOf('veyra'), name => /^(veyra|veyra_qml_ui)\.exe$/i.test(name), 3);
  }

  async function status() {
    const vendor = await getVendor().catch(() => 'amd');
    const [magpieRunning, veyraRunning] = await Promise.all([
      findMagpieExe() ? isProcessRunning('Magpie.exe') : Promise.resolve(false),
      findVeyraExe() ? isProcessRunning('Veyra.exe') : Promise.resolve(false),
    ]);
    const optiMeta = readMeta('optiscaler');
    const magMeta = readMeta('magpie');
    const veyraMeta = readMeta('veyra');
    return {
      vendor,
      optiscaler: {
        installed: !!findOptiDll(),
        version: optiMeta?.version || null,
        installing: installing.has('optiscaler'),
        repo: REPOS.optiscaler,
      },
      magpie: {
        installed: !!findMagpieExe(),
        running: magpieRunning,
        exe: findMagpieExe(),
        version: magMeta?.version || null,
        installing: installing.has('magpie'),
        repo: REPOS.magpie,
      },
      veyra: {
        installed: !!findVeyraExe(),
        running: veyraRunning,
        exe: findVeyraExe(),
        version: veyraMeta?.version || null,
        gpuPack: veyraMeta?.gpuPack || (vendor === 'amd' ? 'AMD' : 'NVIDIA'),
        installing: installing.has('veyra'),
        repo: REPOS.veyra,
      },
    };
  }

  async function install(tool) {
    if (!REPOS[tool]) throw new Error(`Outil inconnu : ${tool}`);
    if (installing.has(tool)) return installing.get(tool);
    const task = (async () => {
      const vendor = await getVendor().catch(() => 'amd');
      // Veyra publie parfois une release "-sources" en premier : on parcourt les releases récentes
      const releases = tool === 'veyra'
        ? await fetchJson(`https://api.github.com/repos/${REPOS[tool]}/releases?per_page=8`)
        : [await fetchJson(`https://api.github.com/repos/${REPOS[tool]}/releases/latest`)];
      let rel = null, asset = null;
      for (const r of releases) {
        if (!r || r.draft) continue;
        const hit = pickReleaseAsset(tool, r.assets, vendor);
        if (hit) { rel = r; asset = hit; break; }
      }
      if (!rel || !asset) throw new Error(`Aucun paquet Windows compatible trouvé pour ${tool} (${vendor.toUpperCase()})`);

      const targetDir = dirOf(tool);
      const staging = path.join(toolsRoot, `.staging-${tool}-${Date.now()}`);
      const archive = path.join(staging, asset.name);
      fs.mkdirSync(staging, { recursive: true });
      try {
        const actualHash = await downloadFile(asset.browser_download_url, archive);
        // Vérification SHA-256 stricte dès que SHA256SUMS.txt est présent (obligatoire pour Veyra)
        const sumsAsset = (rel.assets || []).find(a => /^sha256sums\.txt$/i.test(a.name));
        if (tool === 'veyra' && !sumsAsset) {
          throw new Error('SHA256SUMS.txt introuvable sur la release officielle Veyra : installation annulée par sécurité.');
        }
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
        fs.writeFileSync(metaPath(tool), JSON.stringify({
          tool,
          version: rel.tag_name || rel.name,
          asset: asset.name,
          sha256: actualHash,
          gpuPack: tool === 'veyra' ? (vendor === 'amd' ? 'AMD' : 'NVIDIA') : undefined,
          installedAt: new Date().toISOString(),
        }, null, 2));
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      return status();
    })().finally(() => installing.delete(tool));
    installing.set(tool, task);
    return task;
  }

  function gameStatus(game) {
    const dir = resolveGameDir(game);
    const optiReady = !!findOptiDll();
    if (!dir) return { supported: false, optiReady, enabled: false, dir: null };
    const mfPath = path.join(dir, MANIFEST_NAME);
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { /* non activé */ }
    return {
      supported: true,
      optiReady,
      enabled: !!(mf && mf.proxy && fs.existsSync(path.join(dir, mf.proxy))),
      preset: mf?.preset || 'performance',
      fg: mf ? mf.fg !== false : true,
      proxy: mf?.proxy || null,
      version: mf?.version || null,
      dir,
    };
  }

  async function enableForGame(game, { preset = 'performance', fg = true } = {}) {
    const dir = resolveGameDir(game);
    if (!dir) throw new Error('Dossier du jeu introuvable (jeu non installé ou jeu streamé).');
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
    fs.writeFileSync(iniPath, buildOptiScalerIni({ preset, fg, vendor }), 'utf8');
    if (!hadIni) created.push('OptiScaler.ini');

    const meta = readMeta('optiscaler');
    fs.writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify({
      version: meta?.version || 'local',
      preset,
      fg: !!fg,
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

  async function launch(tool, { url = '' } = {}) {
    if (tool === 'magpie') {
      const exe = findMagpieExe();
      if (!exe) throw new Error('Magpie n’est pas encore installé.');
      const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true, tool: 'magpie', exe };
    }
    if (tool === 'veyra') {
      const exe = findVeyraExe();
      if (!exe) throw new Error('Veyra-NRVideo n’est pas encore installé.');
      if (url && (await sendVeyraIpc(url))) {
        return { ok: true, tool: 'veyra', via: 'ipc' };
      }
      const args = url ? [url] : [];
      const child = spawn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true, tool: 'veyra', exe, via: 'spawn' };
    }
    throw new Error(`Lancement non pris en charge pour ${tool}`);
  }

  return { status, install, gameStatus, enableForGame, disableForGame, launch };
}

module.exports = {
  create,
  parseSha256Sums,
  pickReleaseAsset,
  resolveGameDir,
  buildOptiScalerIni,
};
