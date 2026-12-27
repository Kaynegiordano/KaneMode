'use strict';
// 4.34 : fin d'un streaming lancé depuis KaneMode. Le moteur cachait sa fenêtre puis restait ouvert
// (nettoyage de la session, jusqu'à 30 s) pendant que KaneMode attendait sa fermeture : écran noir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (...f) => fs.readFileSync(path.join(__dirname, '..', ...f), 'utf8');

test('Moteur : pas de retour à KaneMode pendant la fermeture du jeu, KaneMode prévenu, sortie en 8 s au plus', () => {
  const main = read('engine', 'KanePlay', 'app', 'gui', 'main.qml');
  assert.match(main, /!\(currentItem instanceof QuitSegue\)/);
  const segue = read('engine', 'KanePlay', 'app', 'gui', 'StreamSegue.qml');
  assert.match(segue, /stackView\.replace\(stackView\.currentItem, component\.createObject/);
  assert.match(segue, /Ending the session\.\.\./, 'un texte à la place de la fenêtre noire');
  assert.match(read('engine', 'KanePlay', 'app', 'backend', 'kanemodebridge.cpp'), /open\\treturn/);
  assert.match(read('engine', 'KanePlay', 'app', 'main.cpp'), /waitForDone\(8000\)/);
  assert.match(read('engine', 'KanePlay', 'app', 'languages', 'qml_fr.ts'), /Fin de la session…/);
});

test('App : KaneMode revient devant dès le signal du moteur, et arrête un moteur resté ouvert', () => {
  const win = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(win, /parts\[1\] == "return"/);
  assert.match(win, /private async void ReturnFromKanePlay\(\)/);
  assert.match(win, /MainWindowHandle == IntPtr\.Zero/, 'jamais une session relancée');
});

test('Ménage : ancien lanceur par alias retiré, état du jeu streamé hors du journal', () => {
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'native', 'KaneMode.App', 'StreamHelper.cs')));
  assert.ok(!read('native', 'package', 'AppxManifest.xml').includes('ExecutionAlias'));
  assert.match(read('native', 'KaneMode.App', 'MainWindow.xaml.cs'), /type != "stream-game-state"\) Log\.Write/);
});

test('Combinaison de fin de streaming : LB + RB + Select + Y maintenus 5 secondes', () => {
  const fs = require('fs'), path = require('path');
  const pad = fs.readFileSync(path.join(__dirname, '..', 'engine', 'KanePlay', 'app', 'streaming', 'input', 'gamepad.cpp'), 'utf8');
  assert.match(pad, /#define GAMEPAD_QUIT_HOLD_MS 5000/);
  // L'appui lance le minuteur, il ne quitte plus ; relâché trop tôt, rien ne se passe
  assert.match(pad, /startGamepadComboTimer\(state, GAMEPAD_QUIT_HOLD_MS\)/);
  assert.match(pad, /state->quitHoldSince != 0 && state->buttons != QUIT_COMBO_FLAGS/);
  const timeout = pad.slice(pad.indexOf('void SdlInputHandler::handleGamepadComboTimeout'));
  assert.match(timeout, /state->buttons == QUIT_COMBO_FLAGS &&[\s\S]{0,120}GAMEPAD_QUIT_HOLD_MS - 50[\s\S]{0,900}setQuitHostApp\(\)/);
});

test('Performances streaming KanePlay : Wi-Fi anti-scan 60 s, VRR Flip Model 120 Hz, D3D11VA sync, limite FPS pilote levée et enveloppe silencieuse', () => {
  const kaneplay = require('../host/lib/kaneplay');
  assert.equal(kaneplay.env('show', { vrr: true }).KANEMODE_VRR, '1');
  assert.equal(kaneplay.env('show', { vrr: false }).KANEMODE_VRR, undefined);

  const netH = read('engine', 'KanePlay', 'app', 'streaming', 'networkinfo.h');
  const netCpp = read('engine', 'KanePlay', 'app', 'streaming', 'networkinfo.cpp');
  const sessCpp = read('engine', 'KanePlay', 'app', 'streaming', 'session.cpp');
  const prefsCpp = read('engine', 'KanePlay', 'app', 'settings', 'streamingpreferences.cpp');
  const d3dCpp = read('engine', 'KanePlay', 'app', 'streaming', 'video', 'ffmpeg-renderers', 'd3d11va.cpp');
  const ffCpp = read('engine', 'KanePlay', 'app', 'streaming', 'video', 'ffmpeg.cpp');
  const srv = read('host', 'server.js');

  assert.match(netH, /class WifiStreamingGuard/);
  assert.match(netCpp, /wlan_intf_opcode_media_streaming_mode/);
  assert.match(netCpp, /wlan_intf_opcode_background_scan_enabled/);
  assert.match(netCpp, /ProcessPowerThrottling/);
  assert.match(sessCpp, /WifiStreamingGuard wifiGuard;/);
  assert.match(prefsCpp, /kanemodeflipmodel_v1/);
  assert.match(prefsCpp, /kanemodevrr_v1/);
  assert.match(d3dCpp, /m_DecodeTextureArray/);
  assert.match(d3dCpp, /lumaTexMax/);
  assert.match(ffCpp, /avcodec_flush_buffers\(m_VideoDecoderCtx\)/);
  assert.match(srv, /return isStreamingActive\(\) \? 0 : c\.fpsLimit;/);
  assert.match(srv, /async function applyStreamEnergy\(on\)/);
});
