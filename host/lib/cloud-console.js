// Détection et intégration des clients de streaming consoles (PS5 / PS4 via Chiaki-ng & PXPlay)
// et des services Cloud Gaming (Better xCloud / Xbox Cloud & Remote Play, GeForce NOW, Boosteroid,
// Amazon Luna, PlayStation Plus). Lecture locale uniquement, aucun téléchargement automatique.
'use strict';

const fs = require('fs');
const path = require('path');

const isFile = p => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };

function findFirstFile(candidates) {
  for (const p of candidates) {
    if (isFile(p)) return p;
  }
  return null;
}

function searchSubdirs(baseDirs, folderRx, exeNames) {
  for (const root of baseDirs) {
    if (!root) continue;
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !folderRx.test(e.name)) continue;
      for (const exe of exeNames) {
        const direct = path.join(root, e.name, exe);
        if (isFile(direct)) return direct;
        const bin = path.join(root, e.name, 'bin', exe);
        if (isFile(bin)) return bin;
      }
    }
  }
  return null;
}

function envPaths(env = process.env) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  const roaming = env.APPDATA || '';
  const home = env.USERPROFILE || '';
  return { pf, pf86, local, roaming, home };
}

function findBrowserAppHost(env = process.env) {
  const { pf, pf86, local } = envPaths(env);
  return findFirstFile([
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]);
}

function detectChiaki(env = process.env) {
  const { pf, pf86, local, home } = envPaths(env);
  const exeNames = ['chiaki-ng.exe', 'chiaki.exe'];
  const direct = findFirstFile([
    path.join(pf, 'chiaki-ng', 'chiaki-ng.exe'),
    path.join(pf, 'Chiaki-ng', 'chiaki-ng.exe'),
    path.join(pf, 'Chiaki', 'chiaki.exe'),
    path.join(pf86, 'chiaki-ng', 'chiaki-ng.exe'),
    path.join(pf86, 'Chiaki', 'chiaki.exe'),
    local && path.join(local, 'Programs', 'chiaki-ng', 'chiaki-ng.exe'),
    local && path.join(local, 'chiaki-ng', 'chiaki-ng.exe'),
    local && path.join(local, 'Chiaki', 'chiaki.exe'),
  ]);
  if (direct) return direct;
  return searchSubdirs(
    [pf, pf86, local && path.join(local, 'Programs'), home && path.join(home, 'Downloads'), home && path.join(home, 'Desktop')],
    /^chiaki/i,
    exeNames,
  );
}

function detectPxplay(env = process.env) {
  const { pf, pf86, local, home } = envPaths(env);
  const exeNames = ['PXPlay.exe', 'PSPlay.exe'];
  const direct = findFirstFile([
    path.join(pf, 'PXPlay', 'PXPlay.exe'),
    path.join(pf, 'PSPlay', 'PSPlay.exe'),
    path.join(pf86, 'PXPlay', 'PXPlay.exe'),
    path.join(pf86, 'PSPlay', 'PSPlay.exe'),
    local && path.join(local, 'Programs', 'PXPlay', 'PXPlay.exe'),
    local && path.join(local, 'Programs', 'PSPlay', 'PSPlay.exe'),
    local && path.join(local, 'PXPlay', 'PXPlay.exe'),
  ]);
  if (direct) return direct;
  return searchSubdirs(
    [pf, pf86, local && path.join(local, 'Programs'), home && path.join(home, 'Downloads')],
    /^(pxplay|psplay)/i,
    exeNames,
  );
}

function detectBetterXcloudApp(env = process.env) {
  const { pf, local } = envPaths(env);
  return findFirstFile([
    local && path.join(local, 'Programs', 'better-xcloud', 'Better xCloud.exe'),
    local && path.join(local, 'Programs', 'Better xCloud', 'Better xCloud.exe'),
    path.join(pf, 'Better xCloud', 'Better xCloud.exe'),
  ]);
}

function detectGeforceNow(env = process.env) {
  const { local, pf } = envPaths(env);
  return findFirstFile([
    local && path.join(local, 'NVIDIA Corporation', 'GeForceNOW', 'CEF', 'GeForceNOW.exe'),
    path.join(pf, 'NVIDIA Corporation', 'GeForceNOW', 'CEF', 'GeForceNOW.exe'),
  ]);
}

function detectPsPlus(env = process.env) {
  const { pf86, pf } = envPaths(env);
  return findFirstFile([
    path.join(pf86, 'PlayStationPlus', 'pspluslauncher.exe'),
    path.join(pf, 'PlayStationPlus', 'pspluslauncher.exe'),
  ]);
}

function normalizeTarget(s) {
  return String(s || '').trim().toLowerCase();
}

/**
 * Retourne la liste des services Cloud Gaming et Remote Play console avec leur état réel sur ce PC.
 */
function detectServices({ env = process.env, libraryGames = [] } = {}) {
  const browser = findBrowserAppHost(env);
  const chiakiExe = detectChiaki(env);
  const pxplayExe = detectPxplay(env);
  const betterXcloudExe = detectBetterXcloudApp(env);
  const gfnExe = detectGeforceNow(env);
  const psPlusExe = detectPsPlus(env);

  const libTargets = new Set();
  const libNames = new Set();
  for (const g of libraryGames || []) {
    if (!g || g.removed) continue;
    if (g.name) libNames.add(String(g.name).toLowerCase());
    if (g.launch && g.launch.target) libTargets.add(normalizeTarget(g.launch.target));
  }
  const hasEntry = (name, target, url) =>
    libNames.has(name.toLowerCase()) ||
    (target && libTargets.has(normalizeTarget(target))) ||
    (url && libTargets.has(normalizeTarget(url)));

  const items = [
    {
      id: 'chiaki',
      kind: 'console',
      name: 'Chiaki-ng (PS5 / PS4)',
      subtitle: 'PS5 / PS4 Remote Play',
      installed: !!chiakiExe,
      exe: chiakiExe,
      args: chiakiExe ? '--fullscreen' : '',
      url: null,
      downloadUrl: 'https://github.com/streetpea/chiaki-ng/releases',
      inLibrary: hasEntry('Chiaki-ng (PS5 / PS4)', chiakiExe, null) || libNames.has('chiaki') || libNames.has('chiaki-ng'),
    },
    {
      id: 'pxplay',
      kind: 'console',
      name: 'PXPlay (PS5 / PS4)',
      subtitle: 'PS5 / PS4 Remote Play',
      installed: !!pxplayExe,
      exe: pxplayExe,
      args: '',
      url: null,
      downloadUrl: 'https://streamingdv.com/pxplay',
      inLibrary: hasEntry('PXPlay (PS5 / PS4)', pxplayExe, null) || libNames.has('pxplay') || libNames.has('psplay'),
    },
    {
      id: 'better-xcloud',
      kind: 'cloud',
      name: 'Better xCloud (Xbox)',
      subtitle: 'Xbox Cloud & Remote Play',
      installed: !!betterXcloudExe,
      exe: betterXcloudExe || browser,
      args: betterXcloudExe ? '' : (browser ? '--app=https://www.xbox.com/play --start-fullscreen' : ''),
      url: 'https://www.xbox.com/play',
      guideUrl: 'https://better-xcloud.github.io/',
      inLibrary: hasEntry('Better xCloud (Xbox)', betterXcloudExe, 'https://www.xbox.com/play') || libNames.has('xbox cloud gaming'),
    },
    {
      id: 'xbox-remote',
      kind: 'console',
      name: 'Xbox Remote Play',
      subtitle: 'xbox.com/play/consoles',
      installed: false,
      exe: browser,
      args: browser ? '--app=https://www.xbox.com/play/consoles --start-fullscreen' : '',
      url: 'https://www.xbox.com/play/consoles',
      guideUrl: 'https://better-xcloud.github.io/',
      inLibrary: hasEntry('Xbox Remote Play', null, 'https://www.xbox.com/play/consoles'),
    },
    {
      id: 'geforce-now',
      kind: 'cloud',
      name: 'GeForce NOW',
      subtitle: gfnExe ? 'Application PC' : 'geforcenow.com',
      installed: !!gfnExe,
      exe: gfnExe,
      args: '',
      url: 'https://play.geforcenow.com',
      inLibrary: hasEntry('GeForce NOW', gfnExe, 'https://play.geforcenow.com'),
    },
    {
      id: 'boosteroid',
      kind: 'cloud',
      name: 'Boosteroid Cloud',
      subtitle: 'boosteroid.com',
      installed: false,
      exe: null,
      args: '',
      url: 'https://cloud.boosteroid.com',
      inLibrary: hasEntry('Boosteroid Cloud', null, 'https://cloud.boosteroid.com'),
    },
    {
      id: 'luna',
      kind: 'cloud',
      name: 'Amazon Luna',
      subtitle: 'luna.amazon.fr',
      installed: false,
      exe: null,
      args: '',
      url: 'https://luna.amazon.fr',
      inLibrary: hasEntry('Amazon Luna', null, 'https://luna.amazon.fr'),
    },
    {
      id: 'ps-plus',
      kind: 'cloud',
      name: 'PlayStation Plus',
      subtitle: psPlusExe ? 'Application PC' : 'playstation.com',
      installed: !!psPlusExe,
      exe: psPlusExe,
      args: '',
      url: 'https://www.playstation.com/fr-fr/ps-plus/',
      inLibrary: hasEntry('PlayStation Plus', psPlusExe, 'https://www.playstation.com/fr-fr/ps-plus/'),
    },
  ];

  return { items, hasBrowserAppHost: !!browser };
}

module.exports = { detectServices, detectChiaki, detectPxplay, detectBetterXcloudApp, detectGeforceNow, detectPsPlus };
