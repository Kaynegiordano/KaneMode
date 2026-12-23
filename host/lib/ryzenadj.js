// Contrôle universel des APU AMD Ryzen via RyzenAdj (FlyGoat/RyzenAdj) — STRICTEMENT OPTIONNEL :
//  - Permet le réglage TDP (STAPM / Fast / Slow PPT), Auto-TDP, limite thermique (tctl-temp) et
//    horloge iGPU fixe (--gfx-clk) sur TOUTES les consoles portables AMD :
//    Steam Deck (Windows), AYANEO, GPD Win, OneXPlayer, ZOTAC Zone, AOKZOE, mini-PC Ryzen, etc.
//  - Sur ROG Ally et Legion Go, les appels WMI natifs (ASUS ATKACPI / Lenovo WMI) restent toujours
//    prioritaires pour le TDP standard afin de n'introduire aucun pilote tiers sans demande explicite.
//  - L'utilisateur est informé avant l'installation que RyzenAdj utilise un pilote bas niveau
//    (WinRing0/InpOutx64) pouvant entrer en conflit avec certains anti-triches noyau stricts.
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const REPO = 'FlyGoat/RyzenAdj';
const DEFAULT_LIMITS = { min: 5, max: 35, boostMax: 45 };

function httpGet(url, { maxRedirects = 6, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'KaneMode-RyzenAdj/1.0', Accept: 'application/vnd.github+json' },
      timeout,
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        return httpGet(new URL(res.headers.location, url).href, { maxRedirects: maxRedirects - 1, timeout }).then(resolve, reject);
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

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = destPath + '.part';
  const res = await httpGet(url, { timeout: 120000 });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    res.pipe(out);
    out.on('finish', () => out.close(resolve));
    out.on('error', reject);
    res.on('error', reject);
  });
  fs.renameSync(tmp, destPath);
}

function extractZip(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  return new Promise((resolve, reject) => {
    execFile('tar.exe', ['-xf', archivePath, '-C', destDir], { windowsHide: true, timeout: 120000 }, err => {
      if (!err) return resolve();
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
      { windowsHide: true, timeout: 120000 }, err2 => {
        if (err2) return reject(new Error(`Extraction impossible : ${err2.message}`));
        resolve();
      });
    });
  });
}

function pickWindowsAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  return list.find(a => /ryzenadj.*win64\.zip$/i.test(a.name))
    || list.find(a => /win64\.zip$/i.test(a.name))
    || list.find(a => /win.*\.zip$/i.test(a.name))
    || null;
}

function findFileRecursive(dir, matcher, depth = 3) {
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

/** Construit les arguments CLI sûrs (bornés) pour ryzenadj.exe. */
function buildTdpArgs({ spl, sppt, fppt }, limits = DEFAULT_LIMITS) {
  const s = Math.max(limits.min, Math.min(limits.max, Math.round(Number(spl) || 15)));
  const slow = Math.max(s, Math.min(limits.boostMax, Math.round(Number(sppt) || s)));
  const fast = Math.max(slow, Math.min(limits.boostMax, Math.round(Number(fppt) || slow)));
  return {
    watts: { spl: s, sppt: slow, fppt: fast },
    args: [`--stapm-limit=${s * 1000}`, `--slow-limit=${slow * 1000}`, `--fast-limit=${fast * 1000}`],
  };
}

function buildTempArgs(tempC) {
  const t = Math.max(65, Math.min(95, Math.round(Number(tempC) || 85)));
  return { tempC: t, args: [`--tctl-temp=${t}`] };
}

function buildGpuClockArgs(mhz) {
  const m = Math.round(Number(mhz) || 0);
  if (m <= 0) return { mhz: 0, args: ['--min-gfxclk-freq=0', '--max-gfxclk-freq=0'] };
  const clamped = Math.max(600, Math.min(3000, m));
  return { mhz: clamped, args: [`--gfx-clk=${clamped}`] };
}

function create({ dataDir, isAmdCpu = async () => false }) {
  const toolDir = path.join(dataDir, 'tools', 'ryzenadj');
  const metaPath = path.join(toolDir, 'kanemode-tool.json');
  const readMeta = () => { try { return JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { return null; } };
  let installing = null;
  let lastTdp = null, lastTemp = null, lastGpuClock = null;
  let cachedExe = undefined; // cache en mémoire du binaire (évite un parcours disque à chaque isReady())

  function findExe() {
    if (cachedExe !== undefined) return cachedExe;
    cachedExe = findFileRecursive(toolDir, name => /^ryzenadj\.exe$/i.test(name), 3);
    return cachedExe;
  }

  function execAdj(args) {
    const exe = findExe();
    if (!exe) return Promise.reject(new Error('RyzenAdj n’est pas installé.'));
    return new Promise((resolve, reject) => {
      execFile(exe, args, { cwd: path.dirname(exe), windowsHide: true, timeout: 10000 }, (err, out, serr) => {
        const text = `${out || ''}\n${serr || ''}`.trim();
        if (err) {
          const hint = /access|privilege|driver|inpout|winring0|permission/i.test(text)
            ? 'Droits administrateur requis par RyzenAdj (lancez KaneMode en administrateur ou utilisez le mode constructeur)'
            : (text.split(/\r?\n/).find(l => l.trim()) || err.message);
          return reject(new Error(hint));
        }
        resolve(text);
      });
    });
  }

  async function status() {
    const amdCpu = await isAmdCpu().catch(() => false);
    const exe = findExe();
    const meta = readMeta();
    return {
      supported: amdCpu,
      installed: !!exe,
      exe: exe || null,
      version: meta?.version || null,
      installing: !!installing,
      repo: REPO,
      limits: DEFAULT_LIMITS,
      lastTdp,
      lastTemp,
      lastGpuClock,
    };
  }

  async function install() {
    if (installing) return installing;
    installing = (async () => {
      const rel = await fetchJson(`https://api.github.com/repos/${REPO}/releases/latest`);
      const asset = pickWindowsAsset(rel && rel.assets);
      if (!asset) throw new Error('Paquet Windows introuvable sur FlyGoat/RyzenAdj');
      const staging = path.join(dataDir, 'tools', `.staging-ryzenadj-${Date.now()}`);
      const archive = path.join(staging, asset.name);
      fs.mkdirSync(staging, { recursive: true });
      try {
        await downloadFile(asset.browser_download_url, archive);
        const extracted = path.join(staging, 'out');
        await extractZip(archive, extracted);
        fs.rmSync(archive, { force: true });
        if (fs.existsSync(toolDir)) fs.rmSync(toolDir, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(toolDir), { recursive: true });
        fs.renameSync(extracted, toolDir);
        fs.writeFileSync(metaPath, JSON.stringify({
          tool: 'ryzenadj',
          version: rel.tag_name || rel.name,
          asset: asset.name,
          installedAt: new Date().toISOString(),
        }, null, 2));
      } finally {
        cachedExe = undefined;
        fs.rmSync(staging, { recursive: true, force: true });
      }
      return status();
    })().finally(() => { installing = null; });
    return installing;
  }

  async function uninstall() {
    if (fs.existsSync(toolDir)) fs.rmSync(toolDir, { recursive: true, force: true });
    cachedExe = null;
    lastTdp = null; lastTemp = null; lastGpuClock = null;
    return status();
  }

  async function applyTdp(value) {
    const v = typeof value === 'number' ? { spl: value, sppt: value, fppt: value } : (value || {});
    const { watts, args } = buildTdpArgs(v, DEFAULT_LIMITS);
    await execAdj(args);
    lastTdp = watts;
    return { tdp: watts, via: 'ryzenadj' };
  }

  async function applyTempLimit(tempC) {
    const { tempC: t, args } = buildTempArgs(tempC);
    await execAdj(args);
    lastTemp = t;
    return { tempC: t, via: 'ryzenadj' };
  }

  async function applyPowerBias(bias) {
    // Ne pas envoyer --power-saving sur un profil de performance / fps_max (bride les fréquences boost Phoenix/Z1E)
    const flag = bias === 'eco' ? '--power-saving' : (bias === 'cpu' || bias === 'max') ? '--max-performance' : null;
    if (!flag) return { ok: true, bias: bias || 'balanced' };
    await execAdj([flag]);
    return { ok: true, bias, via: 'ryzenadj' };
  }

  async function applyGpuClock(mhz) {
    const { mhz: target, args } = buildGpuClockArgs(mhz);
    try {
      await execAdj(args);
    } catch (e) {
      // Sur certains APU Ryzen récents, min/max-gfxclk-freq fonctionne là où --gfx-clk est ignoré
      if (target > 0) await execAdj([`--min-gfxclk-freq=${target}`, `--max-gfxclk-freq=${target}`]);
      else throw e;
    }
    lastGpuClock = target || null;
    return { mhz: target, via: 'ryzenadj' };
  }

  return {
    isReady: () => !!findExe(),
    status,
    install,
    uninstall,
    applyTdp,
    applyTempLimit,
    applyPowerBias,
    applyGpuClock,
  };
}

module.exports = {
  REPO,
  DEFAULT_LIMITS,
  pickWindowsAsset,
  buildTdpArgs,
  buildTempArgs,
  buildGpuClockArgs,
  create,
};
