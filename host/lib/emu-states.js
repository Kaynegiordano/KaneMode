// Points de reprise visuels de l'émulation (RetroArch) :
// liste les sauvegardes d'état d'un jeu (.state.auto, .state, .state1..N) avec leur miniature .png,
// active un emplacement comme reprise automatique avant lancement, ou supprime un point de reprise.
'use strict';
const fs = require('fs');
const path = require('path');

const STATE_RE = /^(.*)\.state(?:\.(auto)|(\d+))?$/i;

/**
 * Résout et valide qu'un chemin relatif reste strictement dans root et correspond bien à un fichier
 * d'état d'un des noms attendus pour ce jeu.
 */
function resolveState(root, names, rel) {
  if (!root || typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const baseRoot = path.resolve(root);
  const abs = path.resolve(baseRoot, rel);
  if (!abs.startsWith(baseRoot + path.sep)) return null;
  const name = path.basename(abs);
  const m = STATE_RE.exec(name);
  if (!m) return null;
  if (!names.has(m[1].toLowerCase())) return null;
  return { abs, base: m[1], slot: m[2] ? 'auto' : m[3] ? +m[3] : 0, dir: path.dirname(abs) };
}

/**
 * Liste les points de reprise d'un jeu dans le dossier states de RetroArch, du plus récent au plus
 * ancien (la reprise automatique en tête si son horodatage est égal).
 */
function listStates(root, names) {
  if (!root || !names || !names.size) return [];
  const baseRoot = path.resolve(root);
  const out = [];
  const walk = d => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const x of entries) {
      const p = path.join(d, x.name);
      if (x.isDirectory()) { walk(p); continue; }
      const m = STATE_RE.exec(x.name);
      if (!m || !names.has(m[1].toLowerCase())) continue;
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      const thumbPath = p + '.png';
      const thumb = fs.existsSync(thumbPath) ? thumbPath : null;
      const slot = m[2] ? 'auto' : m[3] ? +m[3] : 0;
      out.push({
        id: path.relative(baseRoot, p).replace(/\\/g, '/'),
        slot,
        mtime: Math.round(st.mtimeMs),
        size: st.size,
        thumb,
      });
    }
  };
  walk(baseRoot);
  out.sort((a, b) => (b.mtime - a.mtime) || (a.slot === 'auto' ? -1 : b.slot === 'auto' ? 1 : Number(a.slot) - Number(b.slot)));
  return out;
}

/**
 * Active un point de reprise choisi pour qu'il soit chargé automatiquement au prochain lancement :
 * si ce n'est pas déjà .state.auto, le copie vers <base>.state.auto (et sa miniature .png), en
 * mettant de côté l'ancienne reprise automatique en .bak une fois.
 */
function activateState(root, names, rel) {
  const info = resolveState(root, names, rel);
  if (!info || !fs.existsSync(info.abs)) throw new Error('Point de reprise introuvable');
  if (info.slot === 'auto') return { ok: true, id: rel };
  const target = path.join(info.dir, info.base + '.state.auto');
  const backup = target + '.bak';
  if (fs.existsSync(target) && !fs.existsSync(backup)) {
    try { fs.copyFileSync(target, backup); } catch { /* sans sauvegarde de secours */ }
  }
  fs.copyFileSync(info.abs, target);
  const srcPng = info.abs + '.png';
  const dstPng = target + '.png';
  if (fs.existsSync(srcPng)) {
    try { fs.copyFileSync(srcPng, dstPng); } catch { /* miniature ignorée */ }
  } else if (fs.existsSync(dstPng)) {
    try { fs.unlinkSync(dstPng); } catch { /* miniature ignorée */ }
  }
  return { ok: true, id: path.relative(path.resolve(root), target).replace(/\\/g, '/') };
}

/** Supprime un point de reprise et sa miniature .png éventuelle. */
function deleteState(root, names, rel) {
  const info = resolveState(root, names, rel);
  if (!info || !fs.existsSync(info.abs)) throw new Error('Point de reprise introuvable');
  fs.unlinkSync(info.abs);
  const png = info.abs + '.png';
  if (fs.existsSync(png)) {
    try { fs.unlinkSync(png); } catch { /* miniature ignorée */ }
  }
  return { ok: true };
}

module.exports = { listStates, activateState, deleteState, resolveState };
