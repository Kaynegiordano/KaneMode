// Anti-doublons du mode de performance par jeu de KaneMode :
// Lorsqu'un jeu utilise le mode de performance de KaneMode (profil énergétique par jeu, limite d'images
// accordée à l'écran ou OptiScaler), neutralise les réglages doublons en jeu (GameUserSettings.ini :
// double limiteur d'images, V-Sync en conflit, résolution dynamique, double génération d'images ou HDR
// forcé en SDR) ainsi que les doublons du pilote graphique (AFMF / Smooth Motion, RSR / NIS par-dessus
// OptiScaler) et restaure fidèlement les valeurs d'origine dès que le mode par jeu est retiré.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const BACKUP_SUFFIX = '.kanemode-perf.json';
const UE_SECTION = '[/Script/Engine.GameUserSettings]';
const INGAME_FG_KEYS = ['bEnableDLSSG', 'bUseFrameGeneration', 'FFXFIEnabled'];
const INGAME_FSR_BOOL_KEYS = ['bEnableFSR', 'bUseFSR', 'bEnableFSR2', 'bEnableFSR3', 'bEnableFSR4', 'FFXFIEnabled', 'bEnableFSRFrameInterpolation'];
const INGAME_FSR_ZERO_KEYS = ['FSRQuality', 'FSR2Quality', 'FSR3Quality', 'FFXSRQuality'];

function findShippingProjects(root, depth = 3) {
  const names = new Set();
  function walk(dir, d) {
    if (!dir || d < 0 || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isFile()) {
        const m = e.name.match(/^(.+?)-Win64-Shipping\.exe$/i);
        if (m && m[1]) names.add(m[1]);
      } else if (e.isDirectory() && d > 0 && !/^(Engine|AntiCheatExpert|MonoBleedingEdge|_CommonRedist)$/i.test(e.name)) {
        if (fs.existsSync(path.join(dir, e.name, 'Binaries', 'Win64'))) names.add(e.name);
        walk(path.join(dir, e.name), d - 1);
      }
    }
  }
  walk(root, depth);
  return [...names];
}

function findGameUserSettingsInis(game, localAppData = process.env.LOCALAPPDATA || '') {
  if (!game || game.demo || game.streamHost || game.source === 'rom' || game.source === 'kaneplay') return [];
  const roots = [game.installDir, game.trackDir, game.launch && game.launch.target && /\.exe$/i.test(game.launch.target) ? path.dirname(game.launch.target) : null]
    .filter(d => typeof d === 'string' && d.length > 3 && fs.existsSync(d));
  const projects = new Set();
  for (const r of roots) for (const p of findShippingProjects(r, 3)) projects.add(p);

  const candidates = [];
  const cfgVariants = ['Windows', 'WindowsNoEditor', 'WindowsClient'];
  for (const proj of projects) {
    if (localAppData) {
      for (const v of cfgVariants) candidates.push(path.join(localAppData, proj, 'Saved', 'Config', v, 'GameUserSettings.ini'));
    }
    for (const r of roots) {
      for (const v of cfgVariants) {
        candidates.push(path.join(r, proj, 'Saved', 'Config', v, 'GameUserSettings.ini'));
        candidates.push(path.join(r, 'Saved', 'Config', v, 'GameUserSettings.ini'));
      }
    }
  }
  const seen = new Set();
  return candidates.filter(f => {
    const key = f.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    try { return fs.statSync(f).isFile(); } catch { return false; }
  });
}

function parseBackup(iniPath) {
  try { return JSON.parse(fs.readFileSync(iniPath + BACKUP_SUFFIX, 'utf8')); }
  catch { return null; }
}

function applyIniOverrides(iniPath, desired, existingOnlyKeys = new Set()) {
  let raw;
  try { raw = fs.readFileSync(iniPath, 'utf8'); } catch { return []; }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const bak = parseBackup(iniPath) || { original: {} };
  const modified = [];

  for (const [key, wantVal] of Object.entries(desired)) {
    const re = new RegExp(`^(\\s*${key}\\s*=\\s*)(.*)$`, 'i');
    let foundIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) { foundIdx = i; break; }
    }
    if (foundIdx >= 0) {
      const m = lines[foundIdx].match(re);
      const curVal = (m[2] || '').trim();
      // FrameRateLimit=0 / 0.000000 est déjà illimité : pas besoin d'y toucher
      if (key === 'FrameRateLimit' && Number(curVal) === 0 && Number(wantVal) === 0) continue;
      if (curVal.toLowerCase() === String(wantVal).toLowerCase()) continue;
      if (!Object.hasOwn(bak.original, key)) bak.original[key] = curVal;
      lines[foundIdx] = `${m[1]}${wantVal}`;
      modified.push(key);
    } else if (!existingOnlyKeys.has(key)) {
      if (!Object.hasOwn(bak.original, key)) bak.original[key] = null;
      let secIdx = lines.findIndex(l => l.trim().toLowerCase() === UE_SECTION.toLowerCase());
      if (secIdx < 0) {
        if (lines.length && lines.at(-1) !== '') lines.push('');
        lines.push(UE_SECTION);
        secIdx = lines.length - 1;
      }
      lines.splice(secIdx + 1, 0, `${key}=${wantVal}`);
      modified.push(key);
    }
  }

  if (modified.length) {
    try {
      fs.writeFileSync(iniPath + BACKUP_SUFFIX, JSON.stringify(bak, null, 2), 'utf8');
      fs.writeFileSync(iniPath, lines.join(eol), 'utf8');
    } catch { return []; }
  }
  return modified;
}

function restoreIniOverrides(iniPath) {
  const bakPath = iniPath + BACKUP_SUFFIX;
  const bak = parseBackup(iniPath);
  if (!bak || !bak.original) return [];
  let raw;
  try { raw = fs.readFileSync(iniPath, 'utf8'); } catch { return []; }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  let lines = raw.split(/\r?\n/);
  const restored = [];

  for (const [key, origVal] of Object.entries(bak.original)) {
    const re = new RegExp(`^(\\s*${key}\\s*=\\s*)(.*)$`, 'i');
    if (origVal === null) {
      const beforeLen = lines.length;
      lines = lines.filter(l => !re.test(l));
      if (lines.length !== beforeLen) restored.push(key);
    } else {
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(re);
        if (m) { lines[i] = `${m[1]}${origVal}`; restored.push(key); break; }
      }
    }
  }
  try {
    fs.writeFileSync(iniPath, lines.join(eol), 'utf8');
    fs.rmSync(bakPath, { force: true });
  } catch { /* fichier verrouillé par le jeu : sera restauré à sa fermeture */ }
  return restored;
}

function buildDesiredOverrides({ mode = null, fps = null, refresh = null, opti = null, fluidity = null, hdr = null } = {}) {
  const optiOn = !!(opti && opti.enabled);
  const optiFg = !!(optiOn && opti.fg);
  const optiEngine = optiOn ? opti.engine : null;
  const isAnr = optiEngine === 'anr';
  const disableInGameFsr = optiOn && optiEngine && optiEngine !== 'fsr4';
  const fluidOn = !!(fluidity && (fluidity === true || fluidity.active || fluidity.target !== undefined));
  const anyFg = optiFg || fluidOn;
  const hasFpsCap = Number.isFinite(fps) && fps > 0;
  const active = Boolean(mode || hasFpsCap || optiOn || fluidOn);
  if (!active) return { active: false, desired: {}, existingOnly: new Set() };

  const desired = {};
  const existingOnly = new Set();

  // Préserve la résolution dynamique (DRS) quand seul un mode d'énergie de base est actif :
  // elle aide à lisser les 1 % lows ; on ne la coupe qu'avec OptiScaler/ANR ou un plafond d'images strict.
  if (optiOn || hasFpsCap) desired.bUseDynamicResolution = 'False';
  if (hasFpsCap || anyFg) desired.FrameRateLimit = '0.000000';
  if (anyFg || (hasFpsCap && refresh)) desired.bUseVSync = 'False';

  // Désactive tout réglage FSR / FidelityFX interne en jeu lorsque ANR ou XeSS prend la main
  if (disableInGameFsr) {
    for (const k of INGAME_FSR_BOOL_KEYS) { desired[k] = 'False'; existingOnly.add(k); }
    for (const k of INGAME_FSR_ZERO_KEYS) { desired[k] = '0'; existingOnly.add(k); }
  }

  if (isAnr) {
    // ANR remplace nvngx.dll (DLSS SR/RR) et nvngx_dlssg.dll (DLSS-G) : active DLSS si la clé existe en jeu, et coupe FSR-FG
    desired.bEnableDLSS = 'True';
    existingOnly.add('bEnableDLSS');
    if (optiFg) {
      desired.bEnableDLSSG = 'True';
      existingOnly.add('bEnableDLSSG');
    } else if (fluidOn) {
      for (const k of INGAME_FG_KEYS) { desired[k] = 'False'; existingOnly.add(k); }
      desired.FrameGenerationMode = '0';
      existingOnly.add('FrameGenerationMode');
    }
  } else if (anyFg) {
    for (const k of INGAME_FG_KEYS) { desired[k] = 'False'; existingOnly.add(k); }
    desired.FrameGenerationMode = '0';
    existingOnly.add('FrameGenerationMode');
  }
  if (hdr === 'off') {
    desired.bUseHDRDisplayOutput = 'False';
    existingOnly.add('bUseHDRDisplayOutput');
  }
  return { active: Object.keys(desired).length > 0, desired, existingOnly };
}

function syncGameConfigs(game, opts = {}, localAppData) {
  const inis = findGameUserSettingsInis(game, localAppData);
  if (!inis.length) return { files: 0, modified: [], restored: [] };
  const { active, desired, existingOnly } = buildDesiredOverrides(opts);
  const modified = [], restored = [];
  for (const ini of inis) {
    if (active) modified.push(...applyIniOverrides(ini, desired, existingOnly));
    else restored.push(...restoreIniOverrides(ini));
  }
  return { files: inis.length, modified: [...new Set(modified)], restored: [...new Set(restored)] };
}

function create({ gfx, localAppData } = {}) {
  const savedDriver = new Map(); // gameId → [{ feature, value }]

  async function beforeLaunch(game, opts = {}) {
    const cfgRes = syncGameConfigs(game, opts, localAppData);
    const optiOn = !!(opts.opti && opts.opti.enabled);
    const fluidOn = !!(opts.fluidity && (opts.fluidity === true || opts.fluidity.active || opts.fluidity.target !== undefined));
    const active = Boolean(opts.mode || (Number.isFinite(opts.fps) && opts.fps > 0) || optiOn || fluidOn);
    const driverCleaned = [];

    if (active && gfx) {
      try {
        const st = await gfx.state(true).catch(() => null);
        if (st && st.available) {
          const toRestore = [];
          // 1. Suspend temporairement la génération d'images globale du pilote (AFMF / Smooth Motion) pendant la partie
          for (const fgKey of ['afmf', 'smooth']) {
            if (st[fgKey] && st[fgKey].supported !== false && st[fgKey].on) {
              await gfx.set(fgKey, 0).catch(() => {});
              toRestore.push({ feature: fgKey, value: 1 });
              driverCleaned.push(fgKey);
            }
          }
          // 2. Si OptiScaler / ANR est actif sur ce jeu, suspend RSR / NIS du pilote (et les mises à niveau FSR du pilote si le moteur n'est pas FSR)
          if (optiOn) {
            const driverUpKeys = opts.opti.engine && opts.opti.engine !== 'fsr4'
              ? ['rsr', 'nis', 'ffxfsr', 'ffxfg']
              : ['rsr', 'nis'];
            for (const upKey of driverUpKeys) {
              if (st[upKey] && st[upKey].supported !== false && st[upKey].on) {
                await gfx.set(upKey, 0).catch(() => {});
                toRestore.push({ feature: upKey, value: 1 });
                driverCleaned.push(upKey);
              }
            }
          }
          if (toRestore.length && game && game.id) savedDriver.set(game.id, toRestore);
        }
      } catch { /* pilote non disponible */ }
    }

    // 3. Si OptiScaler est actif, ferme Magpie en arrière-plan pour éviter deux hooks de mise à l'échelle simultanés
    if (optiOn) {
      execFile('taskkill.exe', ['/IM', 'Magpie.exe', '/F'], { windowsHide: true, timeout: 3000 }, () => {});
    }

    if (cfgRes.modified.length || driverCleaned.length) {
      console.log(`Anti-doublons performance (${game && game.name}) : jeu=[${cfgRes.modified.join(', ')}] pilote=[${driverCleaned.join(', ')}]`);
    }
    return { ...cfgRes, driverCleaned };
  }

  async function afterGame(gameId) {
    const items = savedDriver.get(gameId);
    if (!items || !gfx) return;
    savedDriver.delete(gameId);
    for (const { feature, value } of items) {
      await gfx.set(feature, value).catch(() => {});
    }
  }

  return {
    syncConfig: (game, opts) => syncGameConfigs(game, opts, localAppData),
    beforeLaunch,
    afterGame,
  };
}

module.exports = {
  create,
  findGameUserSettingsInis,
  buildDesiredOverrides,
  syncGameConfigs,
};
