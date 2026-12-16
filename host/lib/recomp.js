// Intégration de RecompLauncher (https://github.com/elripalda/RecompLauncher) :
// détection automatique sur Windows (installateur Tauri currentUser ou dossier personnalisé),
// téléchargement / installation silencieuse depuis la dernière release GitHub officielle,
// et lancement propre depuis le menu principal de KaneMode.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const RELEASES_URL = 'https://github.com/elripalda/RecompLauncher/releases';
const API_URL = 'https://api.github.com/repos/elripalda/RecompLauncher/releases?per_page=5';
const HEADERS = { 'User-Agent': 'KaneMode (https://github.com/Kaynegiordano/KaneMode)', Accept: 'application/vnd.github+json' };

const isFile = p => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };

function detectExe({ customPath = null, env = process.env } = {}) {
  if (customPath && isFile(customPath)) return customPath;
  const local = env.LOCALAPPDATA || '';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const home = env.USERPROFILE || '';

  const candidates = [
    local && path.join(local, 'RecompLauncher', 'RecompLauncher.exe'),
    local && path.join(local, 'Programs', 'RecompLauncher', 'RecompLauncher.exe'),
    path.join(pf, 'RecompLauncher', 'RecompLauncher.exe'),
    path.join(pf86, 'RecompLauncher', 'RecompLauncher.exe'),
    home && path.join(home, 'RecompLauncher', 'RecompLauncher.exe'),
  ];
  for (const p of candidates) {
    if (isFile(p)) return p;
  }
  return null;
}

function pickWindowsAsset(releases = []) {
  for (const rel of releases) {
    if (!rel || !Array.isArray(rel.assets)) continue;
    const asset = rel.assets.find(a =>
      a && typeof a.name === 'string' && /_x64-setup\.exe$/i.test(a.name) &&
      typeof a.browser_download_url === 'string' &&
      a.browser_download_url.startsWith('https://github.com/elripalda/RecompLauncher/releases/download/')
    );
    if (asset) {
      return {
        tag: String(rel.tag_name || ''),
        name: asset.name,
        url: asset.browser_download_url,
        size: Number(asset.size) || 0,
      };
    }
  }
  return null;
}

async function fetchLatestWindowsRelease() {
  const res = await fetch(API_URL, { headers: HEADERS, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`GitHub a répondu ${res.status}`);
  const releases = await res.json();
  const asset = pickWindowsAsset(Array.isArray(releases) ? releases : []);
  if (!asset) throw new Error('Installateur Windows introuvable dans les releases de RecompLauncher');
  return asset;
}

function runInstaller(installerPath, silent = true) {
  return new Promise((resolve, reject) => {
    const args = silent ? ['/S'] : [];
    execFile(installerPath, args, { windowsHide: silent, timeout: 180000 }, err => {
      if (err) reject(new Error(err.message || 'Échec de l’installation de RecompLauncher'));
      else resolve();
    });
  });
}

async function downloadAndInstall(dataDir, { env = process.env } = {}) {
  const rel = await fetchLatestWindowsRelease();
  const dlDir = path.join(dataDir, 'downloads');
  fs.mkdirSync(dlDir, { recursive: true });
  const file = path.join(dlDir, path.basename(rel.name));

  const res = await fetch(rel.url, { headers: { 'User-Agent': HEADERS['User-Agent'] }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`Téléchargement impossible (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100000) throw new Error('Fichier téléchargé incomplet');
  fs.writeFileSync(file, buf);

  await runInstaller(file, true);
  // Laisse le temps à NSIS de finir d'écrire RecompLauncher.exe
  let exe = null;
  for (let i = 0; i < 12; i++) {
    exe = detectExe({ env });
    if (exe) break;
    await new Promise(r => setTimeout(r, 500));
  }
  return { ok: true, version: rel.tag, installed: !!exe, exe, installer: file };
}

module.exports = {
  RELEASES_URL,
  detectExe,
  pickWindowsAsset,
  fetchLatestWindowsRelease,
  downloadAndInstall,
};
