// Vérifie les points de reprise visuels RetroArch : listage, activation vers .state.auto,
// suppression avec miniature .png et refus des chemins hors dossier ou d'un autre jeu.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const emuStates = require('../host/lib/emu-states');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kanemode-states-'));
}

test('Points de reprise : liste .state.auto et emplacements avec miniatures, plus récent en tête', () => {
  const dir = tmpDir();
  const core = path.join(dir, 'snes9x');
  fs.mkdirSync(core, { recursive: true });
  const auto = path.join(core, 'Super Metroid.state.auto');
  const slot1 = path.join(core, 'Super Metroid.state1');
  const slot2 = path.join(core, 'Super Metroid.state2');
  const other = path.join(core, 'Autre Jeu.state.auto');
  fs.writeFileSync(auto, 'auto-bytes');
  fs.writeFileSync(auto + '.png', 'png-auto');
  fs.writeFileSync(slot1, 'slot1-bytes');
  fs.writeFileSync(slot1 + '.png', 'png-slot1');
  fs.writeFileSync(slot2, 'slot2-bytes');
  fs.writeFileSync(other, 'other-bytes');
  const t1 = new Date('2026-12-01T10:00:00Z');
  const t2 = new Date('2026-12-02T10:00:00Z');
  const t3 = new Date('2026-12-03T10:00:00Z');
  fs.utimesSync(auto, t1, t1);
  fs.utimesSync(slot2, t2, t2);
  fs.utimesSync(slot1, t3, t3);

  const list = emuStates.listStates(dir, new Set(['super metroid']));
  assert.equal(list.length, 3);
  assert.deepEqual(list.map(x => x.slot), [1, 2, 'auto']);
  assert.ok(list[0].thumb && list[0].thumb.endsWith('Super Metroid.state1.png'));
  assert.equal(list[1].thumb, null);
  assert.ok(list[2].thumb && list[2].thumb.endsWith('Super Metroid.state.auto.png'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Points de reprise : activer un emplacement manuel le copie vers .state.auto et garde .bak', () => {
  const dir = tmpDir();
  const auto = path.join(dir, 'Chrono.state.auto');
  const slot3 = path.join(dir, 'Chrono.state3');
  fs.writeFileSync(auto, 'ancien-auto');
  fs.writeFileSync(slot3, 'etat-slot3');
  fs.writeFileSync(slot3 + '.png', 'png-slot3');

  const r = emuStates.activateState(dir, new Set(['chrono']), 'Chrono.state3');
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(auto, 'utf8'), 'etat-slot3');
  assert.equal(fs.readFileSync(auto + '.bak', 'utf8'), 'ancien-auto');
  assert.equal(fs.readFileSync(auto + '.png', 'utf8'), 'png-slot3');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Points de reprise : suppression retire état et miniature, refuse traversée et autre jeu', () => {
  const dir = tmpDir();
  const s = path.join(dir, 'Zelda.state1');
  const other = path.join(dir, 'Mario.state1');
  fs.writeFileSync(s, 'zelda');
  fs.writeFileSync(s + '.png', 'png');
  fs.writeFileSync(other, 'mario');

  assert.throws(() => emuStates.deleteState(dir, new Set(['zelda']), '../Zelda.state1'));
  assert.throws(() => emuStates.deleteState(dir, new Set(['zelda']), 'Mario.state1'));
  emuStates.deleteState(dir, new Set(['zelda']), 'Zelda.state1');
  assert.equal(fs.existsSync(s), false);
  assert.equal(fs.existsSync(s + '.png'), false);
  assert.equal(fs.existsSync(other), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Points de reprise : RetroArch active savestate_thumbnail_enable et routes présentes', () => {
  const setupSrc = fs.readFileSync(path.join(__dirname, '..', 'host', 'lib', 'emu-setup.js'), 'utf8');
  assert.ok(setupSrc.includes("savestate_thumbnail_enable: 'true'"));
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'host', 'server.js'), 'utf8');
  assert.ok(srvSrc.includes("'GET /api/emu/states'"));
  assert.ok(srvSrc.includes("'POST /api/emu/states/load'"));
  assert.ok(srvSrc.includes("'POST /api/emu/states/delete'"));
});
