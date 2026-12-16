// Musique d'ambiance de la fiche de jeu : piste personnalisée par jeu (choisie sur le disque)
// ou bande-son locale détectée dans DATA/music/<id> ou dans un sous-dossier Soundtrack / OST du jeu.
'use strict';

const fs = require('fs');
const path = require('path');

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.webm']);
const OST_DIRS = ['soundtrack', 'ost', 'music', 'bgm', 'audio', 'bonus'];
const DIRECT_NAMES = /^(theme|ost|music|soundtrack|main[\s_-]*theme|menu[\s_-]*theme|bgm)\./i;

function isAudioFile(p) {
  if (!p || typeof p !== 'string') return false;
  const ext = path.extname(p).toLowerCase();
  if (!AUDIO_EXT.has(ext)) return false;
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function safeId(id) {
  return String(id || '').replace(/[^a-z0-9._-]+/gi, '_').slice(0, 120);
}

function pickFirstAudio(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const files = entries
    .filter(e => e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase()))
    .map(e => e.name)
    .sort((a, b) => {
      // Préfère un fichier « theme » / « main » / « 01 » si présent
      const score = n => (/main|theme|title|menu|01/i.test(n) ? 0 : 1);
      return score(a) - score(b) || a.localeCompare(b);
    });
  return files.length ? path.join(dir, files[0]) : null;
}

function findInInstallDir(installDir) {
  if (!installDir || typeof installDir !== 'string') return null;
  let entries;
  try { entries = fs.readdirSync(installDir, { withFileTypes: true }); } catch { return null; }
  // 1. Fichier thème explicite à la racine du jeu
  for (const e of entries) {
    if (e.isFile() && DIRECT_NAMES.test(e.name) && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
      return path.join(installDir, e.name);
    }
  }
  // 2. Sous-dossier Soundtrack / OST / Music (un seul niveau pour rester instantané)
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const low = e.name.toLowerCase();
    if (!OST_DIRS.some(d => low === d || low.includes('soundtrack') || low === 'ost')) continue;
    const hit = pickFirstAudio(path.join(installDir, e.name));
    if (hit) return hit;
  }
  return null;
}

/**
 * Résout la piste audio associée à un jeu : choix personnalisé > DATA/music/<id>.* > OST locale du jeu.
 */
function resolveGameMusic(game, { overridePath = null, musicDir = null } = {}) {
  if (!game) return null;
  if (overridePath && isAudioFile(overridePath)) {
    return { source: 'custom', file: overridePath, name: path.basename(overridePath) };
  }
  if (musicDir) {
    const sid = safeId(game.id);
    for (const ext of AUDIO_EXT) {
      const candidate = path.join(musicDir, sid + ext);
      if (isAudioFile(candidate)) {
        return { source: 'data', file: candidate, name: path.basename(candidate) };
      }
    }
  }
  if (game.installDir) {
    const local = findInInstallDir(game.installDir);
    if (local) return { source: 'local', file: local, name: path.basename(local) };
  }
  return null;
}

module.exports = { AUDIO_EXT, isAudioFile, safeId, resolveGameMusic };
