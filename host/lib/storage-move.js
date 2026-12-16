// Gestion du stockage et déplacement sécurisé de jeux entre disques :
// - Jeux Steam : déplacement natif vers une bibliothèque Steam sur le disque cible (dossier common +
//   appmanifest_<id>.acf + mise à jour propre de libraryfolders.vdf).
// - Autres boutiques (Epic, GOG, Ubisoft, EA…) : copie vérifiée vers <Disque>\KaneModeGames\<dossier>
//   puis jonction NTFS transparente (mklink /J) à l'emplacement d'origine pour ne casser aucun lanceur.
// - Jeux ajoutés manuellement (custom) : copie vérifiée puis mise à jour du chemin cible.
// Sécurité absolue : copie complète + vérification taille/nombre de fichiers AVANT toute suppression,
// et nettoyage automatique de la destination en cas d'erreur ou d'annulation.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MIN_RESERVE_BYTES = 512 * 1024 * 1024; // 512 Mo de marge sur le disque cible

function driveOf(p) {
  const m = /^([a-zA-Z]:)/.exec(String(p || '').trim());
  return m ? m[1].toUpperCase() : null;
}

function isDedicatedDir(dir) {
  if (!dir || typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  const full = path.resolve(dir).replace(/[\\/]+$/, '');
  const parts = full.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return false; // ex. C:\Jeux\Hades (jamais C:\ ou C:\Jeux)
  const low = full.toLowerCase();
  const forbidden = [
    'c:\\windows', 'c:\\program files', 'c:\\program files (x86)',
    'c:\\programdata', 'c:\\users',
  ];
  if (forbidden.includes(low)) return false;
  if (/\\steam$/i.test(low) || /\\steamapps$/i.test(low) || /\\steamapps\\common$/i.test(low)) return false;
  try { return fs.existsSync(full) && fs.statSync(full).isDirectory(); } catch { return false; }
}

/**
 * Indique si un jeu peut être déplacé vers un autre disque, et vers quels disques.
 */
function inspectMovable(game, drives = []) {
  if (!game || game.demo || game.installed === false || game.streamHost || game.source === 'kaneplay' || game.source === 'rom') {
    return { movable: false, targets: [] };
  }
  if (!isDedicatedDir(game.installDir)) return { movable: false, targets: [] };
  const srcDrive = driveOf(game.installDir);
  if (!srcDrive) return { movable: false, targets: [] };
  const need = Math.max(0, Number(game.sizeOnDisk) || 0) + MIN_RESERVE_BYTES;
  const targets = (drives || [])
    .filter(d => d && d.letter && d.letter.toUpperCase() !== srcDrive)
    .map(d => ({
      letter: d.letter.toUpperCase(),
      free: Number(d.free) || 0,
      total: Number(d.total) || 0,
      enoughSpace: (Number(d.free) || 0) >= need,
    }));
  return { movable: targets.length > 0, srcDrive, targets };
}

/** Calcule le nombre de fichiers et la taille totale réelle d'un dossier (pour suivi et vérification). */
async function measureDir(dir, signal) {
  let files = 0, bytes = 0;
  const stack = [dir];
  while (stack.length) {
    if (signal && signal.aborted) throw new Error('Déplacement annulé');
    const cur = stack.pop();
    const entries = await fs.promises.readdir(cur, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        const st = await fs.promises.stat(full);
        files++;
        bytes += st.size;
      }
    }
  }
  return { files, bytes };
}

/** Copie récursive vérifiée avec progression en direct et annulation propre. */
async function copyDirWithProgress(src, dst, { onProgress, signal } = {}) {
  await fs.promises.mkdir(dst, { recursive: true });
  const stack = [[src, dst]];
  let filesCopied = 0, bytesCopied = 0;
  while (stack.length) {
    if (signal && signal.aborted) throw new Error('Déplacement annulé');
    const [from, to] = stack.pop();
    await fs.promises.mkdir(to, { recursive: true });
    const entries = await fs.promises.readdir(from, { withFileTypes: true });
    for (const e of entries) {
      if (signal && signal.aborted) throw new Error('Déplacement annulé');
      const sPath = path.join(from, e.name);
      const dPath = path.join(to, e.name);
      if (e.isDirectory()) {
        stack.push([sPath, dPath]);
      } else if (e.isFile()) {
        await fs.promises.copyFile(sPath, dPath);
        const st = await fs.promises.stat(dPath);
        filesCopied++;
        bytesCopied += st.size;
        if (onProgress) onProgress({ filesCopied, bytesCopied });
      }
    }
  }
  return { filesCopied, bytesCopied };
}

function createJunction(linkPath, targetPath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      fs.promises.symlink(targetPath, linkPath, 'dir').then(resolve, reject);
      return;
    }
    execFile('cmd.exe', ['/c', 'mklink', '/J', linkPath, targetPath], { windowsHide: true }, (err, _out, stderr) => {
      if (err) reject(new Error(stderr ? stderr.trim() : err.message));
      else resolve();
    });
  });
}

function removeLinkOnly(linkPath) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      fs.promises.unlink(linkPath).then(resolve, reject);
      return;
    }
    execFile('cmd.exe', ['/c', 'rmdir', linkPath], { windowsHide: true }, (err, _out, stderr) => {
      if (err) reject(new Error(stderr ? stderr.trim() : err.message));
      else resolve();
    });
  });
}

function isReparseOrSymlink(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/**
 * Met à jour Steam `libraryfolders.vdf` (texte) : ajoute la bibliothèque cible si absente et
 * transfère l'identifiant d'application vers la nouvelle bibliothèque sans perdre les autres champs.
 */
function updateSteamLibraryVdf(vdfPath, targetLibRoot, appId, sizeBytes) {
  if (!vdfPath || !fs.existsSync(vdfPath)) return false;
  const text = fs.readFileSync(vdfPath, 'utf8');
  const norm = s => path.resolve(s).replace(/[\\/]+$/, '').toLowerCase();
  const targetNorm = norm(targetLibRoot);
  const escapedTarget = path.resolve(targetLibRoot).replace(/[\\/]+$/, '').replace(/\\/g, '\\\\');
  const appStr = String(appId);

  // Parse simple conservant les bibliothèques et leurs apps
  const libBlocks = [];
  const blockRx = /"(\d+)"\s*\{([\s\S]*?)\n\t\}/g;
  let m;
  while ((m = blockRx.exec(text)) !== null) {
    const idx = +m[1];
    const body = m[2];
    const pathM = /"path"\s+"([^"]+)"/i.exec(body);
    const libPath = pathM ? pathM[1].replace(/\\\\/g, '\\') : '';
    libBlocks.push({ idx, full: m[0], body, path: libPath, start: m.index, end: m.index + m[0].length });
  }
  if (!libBlocks.length) return false;

  // Retire l'appId de l'ancienne bibliothèque dans le texte
  let next = text.replace(new RegExp(`\\r?\\n\\s*"${appStr}"\\s+"[^"]*"`, 'g'), '');

  const existing = libBlocks.find(b => b.path && norm(b.path) === targetNorm);
  if (existing) {
    // Insère l'appId dans le bloc "apps" de cette bibliothèque
    const targetPathEsc = existing.path.replace(/\\/g, '\\\\').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const appsRx = new RegExp(`("path"\\s+"${targetPathEsc}"[\\s\\S]*?"apps"\\s*\\{)`, 'i');
    if (appsRx.test(next)) {
      next = next.replace(appsRx, `$1\n\t\t\t"${appStr}"\t\t"${Math.max(0, Math.round(sizeBytes || 0))}"`);
    }
  } else {
    const nextIdx = Math.max(...libBlocks.map(b => b.idx)) + 1;
    const newBlock =
      `\n\t"${nextIdx}"\n\t{\n\t\t"path"\t\t"${escapedTarget}"\n\t\t"label"\t\t""\n\t\t"apps"\n\t\t{\n\t\t\t"${appStr}"\t\t"${Math.max(0, Math.round(sizeBytes || 0))}"\n\t\t}\n\t}`;
    const closeIdx = next.lastIndexOf('}');
    if (closeIdx > 0) next = next.slice(0, closeIdx) + newBlock + '\n' + next.slice(closeIdx);
  }

  fs.writeFileSync(vdfPath, next, 'utf8');
  return true;
}

/**
 * Détermine si le jeu Steam possède son appmanifest et sa structure steamapps\common.
 */
function findSteamLayout(game, targetDrive, steamRoot) {
  if (!game || game.source !== 'steam' || !game.steamAppId || !game.installDir) return null;
  const install = path.resolve(game.installDir);
  const commonDir = path.dirname(install);
  if (path.basename(commonDir).toLowerCase() !== 'common') return null;
  const steamappsDir = path.dirname(commonDir);
  if (path.basename(steamappsDir).toLowerCase() !== 'steamapps') return null;
  const acf = path.join(steamappsDir, `appmanifest_${game.steamAppId}.acf`);
  if (!fs.existsSync(acf)) return null;

  // Cherche une bibliothèque Steam déjà existante sur le disque cible, sinon <Disque>\SteamLibrary
  const vdfPath = steamRoot ? path.join(steamRoot, 'steamapps', 'libraryfolders.vdf') : null;
  let targetLibRoot = path.join(targetDrive + '\\', 'SteamLibrary');
  if (vdfPath && fs.existsSync(vdfPath)) {
    try {
      const txt = fs.readFileSync(vdfPath, 'utf8');
      const matches = [...txt.matchAll(/"path"\s+"([^"]+)"/gi)].map(x => x[1].replace(/\\\\/g, '\\'));
      const onDrive = matches.find(p => driveOf(p) === targetDrive.toUpperCase());
      if (onDrive) targetLibRoot = onDrive;
    } catch { /* utilise SteamLibrary par défaut */ }
  }
  const targetSteamapps = path.join(targetLibRoot, 'steamapps');
  const targetDir = path.join(targetSteamapps, 'common', path.basename(install));
  return { srcDir: install, srcAcf: acf, targetLibRoot, targetSteamapps, targetDir, vdfPath };
}

function createMover({ getDrives, getSteamRoot, isGameRunning, updateCustomPath, onComplete }) {
  let job = { phase: 'idle' };
  let controller = null;

  function status() {
    return { ...job };
  }

  function cancel() {
    if (controller && (job.phase === 'measuring' || job.phase === 'copying')) {
      controller.abort();
      return { ok: true };
    }
    return { ok: false, error: 'Aucun déplacement annulable en cours' };
  }

  async function start(game, rawTargetDrive) {
    if (job.phase === 'measuring' || job.phase === 'copying' || job.phase === 'finalizing') {
      throw new Error('Un déplacement est déjà en cours');
    }
    const targetDrive = driveOf(rawTargetDrive);
    if (!targetDrive) throw new Error('Disque cible invalide');
    if (isGameRunning && isGameRunning(game.id)) {
      throw new Error('Fermez le jeu avant de le déplacer');
    }
    const drives = getDrives();
    const info = inspectMovable(game, drives);
    if (!info.movable) throw new Error('Ce jeu ne peut pas être déplacé automatiquement');
    const targetInfo = info.targets.find(t => t.letter === targetDrive);
    if (!targetInfo) throw new Error('Le jeu est déjà sur ce disque');

    const srcDir = path.resolve(game.installDir);
    const wasJunction = isReparseOrSymlink(srcDir);
    const realSrc = wasJunction ? fs.realpathSync(srcDir) : srcDir;
    const steamRoot = getSteamRoot ? getSteamRoot() : null;
    const steamLayout = !wasJunction ? findSteamLayout(game, targetDrive, steamRoot) : null;

    const folderName = path.basename(realSrc);
    const destDir = steamLayout
      ? steamLayout.targetDir
      : path.join(targetDrive + '\\', 'KaneModeGames', folderName);

    if (fs.existsSync(destDir)) {
      throw new Error('Un dossier du même nom existe déjà sur le disque cible');
    }

    controller = new AbortController();
    const signal = controller.signal;
    job = {
      phase: 'measuring',
      gameId: game.id,
      gameName: game.name,
      from: info.srcDrive,
      to: targetDrive,
      destDir,
      mode: steamLayout ? 'steam' : (game.source === 'custom' ? 'custom' : 'junction'),
      filesCopied: 0,
      filesTotal: 0,
      bytesCopied: 0,
      bytesTotal: Number(game.sizeOnDisk) || 0,
      percent: 0,
      startedAt: Date.now(),
      error: null,
    };

    (async () => {
      try {
        const totals = await measureDir(realSrc, signal);
        job.filesTotal = totals.files;
        job.bytesTotal = totals.bytes;
        if (targetInfo.free < totals.bytes + MIN_RESERVE_BYTES) {
          throw new Error('Espace insuffisant sur le disque cible (prévoyez au moins 512 Mo de marge)');
        }

        job.phase = 'copying';
        const copied = await copyDirWithProgress(realSrc, destDir, {
          signal,
          onProgress: ({ filesCopied, bytesCopied }) => {
            job.filesCopied = filesCopied;
            job.bytesCopied = bytesCopied;
            job.percent = job.bytesTotal > 0 ? Math.min(99, Math.round((bytesCopied * 100) / job.bytesTotal)) : 99;
          },
        });

        // Vérification stricte avant toute modification de la source
        if (copied.filesCopied !== totals.files || copied.bytesCopied !== totals.bytes) {
          throw new Error('Vérification de copie incomplète : la source a été conservée intacte');
        }

        job.phase = 'finalizing';
        job.percent = 99;

        if (steamLayout) {
          await fs.promises.mkdir(steamLayout.targetSteamapps, { recursive: true });
          const destAcf = path.join(steamLayout.targetSteamapps, path.basename(steamLayout.srcAcf));
          await fs.promises.copyFile(steamLayout.srcAcf, destAcf);
          if (steamLayout.vdfPath) {
            updateSteamLibraryVdf(steamLayout.vdfPath, steamLayout.targetLibRoot, game.steamAppId, totals.bytes);
          }
          await fs.promises.rm(steamLayout.srcDir, { recursive: true, force: true });
          await fs.promises.rm(steamLayout.srcAcf, { force: true });
        } else if (game.source === 'custom' && !wasJunction && updateCustomPath) {
          const updated = updateCustomPath(game.id, realSrc, destDir);
          if (updated) {
            await fs.promises.rm(realSrc, { recursive: true, force: true });
          } else {
            // Repli sûr par jonction si la cible custom ne pointe pas dans installDir
            const bak = srcDir + '.kanemode-bak';
            await fs.promises.rename(srcDir, bak);
            try {
              await createJunction(srcDir, destDir);
            } catch (jErr) {
              await fs.promises.rename(bak, srcDir).catch(() => {});
              throw jErr;
            }
            await fs.promises.rm(bak, { recursive: true, force: true });
          }
        } else if (wasJunction) {
          await removeLinkOnly(srcDir);
          if (driveOf(srcDir) === targetDrive) {
            // Retour sur le disque d'origine : redevient un dossier normal sans jonction
            await fs.promises.rename(destDir, srcDir);
          } else {
            await createJunction(srcDir, destDir);
          }
          await fs.promises.rm(realSrc, { recursive: true, force: true });
        } else {
          const bak = srcDir + '.kanemode-bak';
          await fs.promises.rename(srcDir, bak);
          try {
            await createJunction(srcDir, destDir);
          } catch (jErr) {
            await fs.promises.rename(bak, srcDir).catch(() => {});
            throw jErr;
          }
          await fs.promises.rm(bak, { recursive: true, force: true });
        }

        job.phase = 'done';
        job.percent = 100;
        job.finishedAt = Date.now();
        if (onComplete) onComplete(game, job);
      } catch (err) {
        // Nettoyage automatique de la copie partielle ; le jeu source reste intact
        if (destDir && fs.existsSync(destDir)) {
          await fs.promises.rm(destDir, { recursive: true, force: true }).catch(() => {});
        }
        job.phase = signal.aborted ? 'cancelled' : 'error';
        job.error = err.message || 'Déplacement impossible';
        job.finishedAt = Date.now();
      } finally {
        controller = null;
      }
    })();

    return status();
  }

  return { status, start, cancel, inspectMovable };
}

module.exports = {
  driveOf,
  isDedicatedDir,
  inspectMovable,
  updateSteamLibraryVdf,
  findSteamLayout,
  createMover,
};
