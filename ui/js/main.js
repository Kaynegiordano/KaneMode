// Démarrage : pages, menus latéraux, accès rapide, barre d'état, synchronisation avec l'hôte.
import { t, locale, translateDom } from './i18n.js';
import { $, $$, el, esc, icon, api, lib, settings, saveSettings, applyTheme, toast, busy, on, fmt, native, store, isUiPaused, setUiBooting } from './core.js';
import { state, go, refresh, openLayer, closeLayer, topLayer, currentPage, actions, hooks, focusIn, nav, resetHistory, input, inputLock, setNativePads, resumeNavigation } from './nav.js';
import { swapArt } from './cards.js';
import { confirmDialog, dialog } from './widgets.js';
import { playBoot } from './boot.js';
import { sleepNow } from './power.js';
import { renderQam, prefetchQam, startLive, stopLive, qamShortcuts, stepQamSection, trackQamFocus } from './qam.js';
import './statusbar.js';
import './edges.js';
import { exitToDesktop, openStreaming, running, resumeGame, stopGame } from './pages/game.js';
import { pickFile } from './pages/add.js';
import './personalization-runtime.js';
import './pages/home.js';
import './pages/library.js';
import './pages/store.js';
import './pages/search.js';
import './pages/add.js';
import './pages/settings.js';
import './pages/artpicker.js';
import './pages/emulation.js';

applyTheme();
// Résolution ou mise à l'échelle changée (widget Game Bar, Paramètres de Windows) : taille de
// l'interface recalculée et page redessinée pour la nouvelle taille d'écran
// Une erreur JavaScript imprévue ne doit jamais laisser la navigation à la manette suspendue
window.addEventListener('error', () => { if (!document.hidden) resumeNavigation(); });
window.addEventListener('unhandledrejection', () => { if (!document.hidden) resumeNavigation(); });
// Manettes XInput lues par l'app native (voir setNativePads)
native.on(m => { if (m.type === 'xpad') setNativePads(m.pads); });
// Limite d'images du pilote (AMD, NVIDIA, Intel) : jeux seulement, levée tant que KaneMode est au premier plan
native.on(m => {
  if (m.type === 'resume' || m.type === 'background') api.post('/api/graphics/front', { front: m.type === 'resume' }).catch(() => {});
});
if (native.available) api.post('/api/graphics/front', { front: true }).catch(() => {});
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { applyTheme(); refresh(); }, 250);
});
// Textes écrits dans index.html (menus, barre d'état…) : dans la langue choisie
translateDom(document.body);
// L'écran de démarrage couvre tout dès le chargement.
// Interface rechargée par l'app (fermeture de KanePlay) : ni logo ni son de démarrage
const RELOADED = new URLSearchParams(location.search).has('resume');
if (settings.bootMode !== 'none' && !RELOADED) $('#boot').hidden = false;
// ---------- Par-dessus KanePlay ----------
// Dans KanePlay, Select et Start ouvrent le menu et l'accès rapide de KaneMode (l'app native relaie) ;
// les refermer ramène à KanePlay, aller ailleurs dans KaneMode y reste.
const overlay = { active: false };
actions['overlay-leave'] = () => { if (overlay.active) { overlay.active = false; native.send('stay'); } };
function overlayClosed() {
  // Différé : passer du menu à l'accès rapide (Select ↔ Start) n'est pas une fermeture
  setTimeout(() => { if (overlay.active && !topLayer()) { overlay.active = false; native.send('return'); } }, 0);
}
native.on(m => {
  if (m.type !== 'open') return;
  while (topLayer()) closeLayer();
  overlay.active = true;
  (m.panel === 'menu' ? hooks.menu : hooks.qam)();
});
// Boutons de la console (ROG Ally) pressés alors que KaneMode est déjà devant : ouvre ou referme
native.on(m => {
  if (m.type === 'toggle') {
    const top = topLayer();
    if (top && top.name === m.panel) return closeLayer();
    while (topLayer()) closeLayer();
    (m.panel === 'menu' ? hooks.menu : hooks.qam)();
  } else if (m.type === 'home') {
    // Bouton de la console, ou widget Game Bar (« Ouvrir KaneMode », éventuellement sur une page)
    overlay.active = false;
    while (topLayer()) closeLayer();
    const target = m.page || 'home';
    if (target === 'dolby') {
      resetHistory(); state.history.push({ id: 'home', params: {} });
      go('settings', { section: 'dolby' }, { push: false });
      return;
    }
    if (currentPage() && currentPage().id !== target) {
      resetHistory();
      if (target !== 'home') state.history.push({ id: 'home', params: {} });
      go(target, {}, { push: false });
    }
  } else if (m.type === 'desktop-failed') {
    toast(t('Le mode Xbox est resté actif : KaneMode reste ouvert. Réessayez, ou utilisez la touche Windows.'), { error: true });
  }
});

actions.exit = () => { actions['overlay-leave'](); closeLayer(); exitToDesktop(); };
actions['stream-open'] = () => { actions['overlay-leave'](); closeLayer(); openStreaming(); };

async function openRecompLauncher() {
  actions['overlay-leave']();
  closeLayer();
  let info = null;
  try { info = await api.get('/api/recomp'); } catch { info = { installed: false }; }
  if (info && info.installed) {
    toast(t('Ouverture de RecompLauncher…'));
    native.send('foreground', { window: 'RecompLauncher' });
    try {
      const r = await api.post('/api/recomp/open');
      if (!r || !r.ok) throw new Error((r && r.error) || t('Impossible de lancer RecompLauncher'));
    } catch (e) {
      native.send('external-cancel');
      toast(e.message, { error: true });
    }
    return;
  }
  const choice = await dialog({
    title: 'RecompLauncher',
    text: t('RecompLauncher regroupe vos jeux PC recompilés et décompilés au même endroit (Zelda64Recomp, Ship of Harkinian, Sonic Unleashed Recompiled…). Il n’est pas encore détecté sur ce PC.'),
    buttons: [
      { label: t('Installer automatiquement (GitHub officiel)'), value: 'install', icon: 'i-download2', primary: true },
      { label: t('Choisir RecompLauncher.exe sur le disque…'), value: 'browse', icon: 'i-folder' },
      { label: t('Ouvrir la page GitHub des releases'), value: 'github', icon: 'i-open' },
      { label: t('Fermer'), value: null },
    ],
  });
  if (choice === 'install') {
    busy(t('Téléchargement et installation de RecompLauncher…'));
    try {
      const r = await api.post('/api/recomp/install');
      busy(null);
      if (r && r.installed) {
        toast(t('RecompLauncher {v} installé', { v: r.version || '' }), { notify: true });
        openRecompLauncher();
      } else {
        toast(t('Installation terminée · relancez RecompLauncher depuis le menu'), { notify: true });
      }
    } catch (e) {
      busy(null);
      toast(e.message, { error: true });
    }
  } else if (choice === 'browse') {
    const p = await pickFile('exe', t('Choisir RecompLauncher.exe'));
    if (!p) return;
    try {
      await api.post('/api/recomp/path', { path: p });
      toast(t('RecompLauncher enregistré'));
      openRecompLauncher();
    } catch (e) { toast(e.message, { error: true }); }
  } else if (choice === 'github') {
    native.send('foreground');
    api.post('/api/recomp/open-releases').then(() => toast(t('Ouverture de GitHub…'))).catch(e => toast(e.message, { error: true }));
  }
}
actions['recomp-open'] = openRecompLauncher;

// ---------- Menu principal ----------
function runningGame() {
  for (const id of running) {
    const g = lib.byId(id);
    if (g) return g;
  }
  return null;
}
function paintRunningChrome() {
  const g = runningGame();
  const pill = $('#top-running');
  if (pill) {
    pill.hidden = !g;
    if (g) $('span', pill).textContent = g.name;
  }
  const box = $('#menu-running');
  if (!box) return;
  box.hidden = !g;
  if (!g) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="mr-head"><i class="live-dot"></i><div><small>${esc(t('Partie en cours'))}</small><b>${esc(g.name)}</b></div></div><div class="mr-acts"></div>`;
  const acts = $('.mr-acts', box);
  acts.append(
    nav(el('div', 'mr-btn primary', `${icon('i-play')}<span>${esc(t('Reprendre'))}</span>`), () => { actions['overlay-leave'](); closeLayer(); resumeGame(g); }, 'mr-resume'),
    nav(el('div', 'mr-btn danger', `${icon('i-power')}<span>${esc(t('Arrêter'))}</span>`), () => { actions['overlay-leave'](); closeLayer(); stopGame(g); }, 'mr-stop'),
  );
}
on('running', paintRunningChrome);
$('#top-running')?.addEventListener('click', e => {
  e.stopPropagation();
  const g = runningGame();
  if (g) go('game', { id: g.id });
});

hooks.menu = () => {
  paintRunningChrome();
  const g = runningGame();
  return openLayer({
    el: $('#menu'), name: 'menu', scrim: true, focusKey: g ? 'mr-resume' : state.page, onClose: overlayClosed,
    hints: () => [['a', t('Sélectionner')], ['b', t('Fermer')]],
  });
};
actions['menu-go'] = elm => {
  actions['overlay-leave']();
  closeLayer();
  const target = elm.dataset.page;
  resetHistory();
  if (target !== 'home') state.history.push({ id: 'home', params: {} });
  go(target, {}, { push: false });
};
// Menu d'alimentation au centre de l'écran (menu principal, accès rapide)
export function openPowerMenu() {
  actions['overlay-leave']();
  closeLayer();
  if (topLayer()) closeLayer();
  const warn = $('#power-warn');
  if (warn) {
    const active = [...running].map(id => lib.byId(id)).filter(Boolean);
    if (active.length) {
      warn.innerHTML = `${icon('i-info')}<span>${t('Partie en cours : <b>{name}</b> — redémarrer ou éteindre fermera le jeu sans sauvegarder.', { name: esc(active[0].name) })}</span>`;
      warn.hidden = false;
    } else {
      warn.hidden = true;
      warn.textContent = '';
    }
  }
  openLayer({ el: $('#power'), name: 'power', scrim: true, focusKey: 'sleep', hints: () => [['a', t('Choisir')], ['b', t('Annuler')]] });
}
actions['power-open'] = openPowerMenu;
actions['power-close'] = () => closeLayer();
const SYSTEM = {
  sleep: [t('Mettre en veille ?'), t('Le PC passe en veille. Appuyez sur un bouton de la manette pour le réveiller.'), t('Mettre en veille')],
  restart: [t('Redémarrer le PC ?'), t('Pensez à sauvegarder vos parties en cours.'), t('Redémarrer')],
  shutdown: [t('Éteindre le PC ?'), t('Pensez à sauvegarder vos parties en cours.'), t('Éteindre')],
};
actions.system = async elm => {
  const [title, text, ok] = SYSTEM[elm.dataset.system];
  closeLayer();
  // Comme sur SteamOS, la veille est immédiate ; redémarrer et éteindre demandent confirmation.
  if (elm.dataset.system === 'sleep') return sleepNow();
  if (!(await confirmDialog(title, text, ok, elm.dataset.system !== 'desktop'))) return;
  // App native : vraie veille / vrai redémarrage / vraie extinction. Navigateur : simulé.
  if (native.available) return native.send('power', { action: elm.dataset.system });
  await api.post('/api/action', { action: elm.dataset.system });
  toast(t('{ok} : simulé dans le prototype (aucune action réelle)', { ok }));
};

// Retour sur KaneMode (fin d'un jeu, alt-tab) : la bibliothèque se met à jour (temps de jeu, installations…).
  // L'hôte refait aussi l'analyse des boutiques après le retour : la liste suit d'elle-même.
native.on(m => {
  if (m.type !== 'resume' || document.hidden) return;
  lib.load({ background: true }).catch(() => {});
  api.post('/api/library/refresh').catch(() => {});
});
if (native.available) document.documentElement.classList.add('native');

// ---------- Accès rapide ----------
let sysTimer;
async function pollSystem() {
  if (!$('#cpu-bar') || Date.now() - input.last < 350) return; // section « Moniteur » masquée ou navigation en cours
  try {
    const s = await api.get('/api/system');
    $('#cpu-bar').style.width = s.cpu + '%';
    $('#cpu-val').textContent = s.cpu + ' %';
    $('#mem-bar').style.width = Math.round(100 * s.memUsed / s.memTotal) + '%';
    $('#mem-val').textContent = fmt.gb(s.memUsed).replace(t(' Go'), '') + ' / ' + fmt.gb(s.memTotal);
  } catch { /* hôte injoignable */ }
}
// Raccourcis de l'accès rapide dans KaneMode (le widget Game Bar a les siens)
Object.assign(qamShortcuts, {
  leave: () => actions['overlay-leave'](),
  list: [
    ['i-power', t('Alimentation'), () => actions['power-open'](), 'sc-power'],
    ['i-gamepad', t('Streaming'), () => openStreaming(), 'sc-kaneplay'],
    ['i-edit', t('Clavier virtuel'), () => { if (topLayer()) closeLayer(); native.send('osk', { open: true }); }, 'sc-osk'],
    ['i-gamepad', t('Raccourcis manettes'), () => go('settings', { section: 'shortcuts' }), 'sc-shortcuts'],
    ['i-volume', 'Dolby Atmos', () => go('settings', { section: 'dolby' }), 'sc-dolby'],
    // Manette qui ne répond plus (retour d'une autre application) : déconnexion puis reconnexion
    ['i-refresh', t('Reconnecter les manettes'), () => { native.send('pads-reconnect'); toast(t('Manettes reconnectées')); }, 'sc-pads'],
  ],
});
hooks.qam = () => openLayer({
  el: $('#qam'), name: 'qam', scrim: true,
  onOpen: () => { renderQam().then(pollSystem); sysTimer = setInterval(pollSystem, 1500); startLive(); },
  onClose: () => { clearInterval(sysTimer); stopLive(); overlayClosed(); },
  onFocus: target => trackQamFocus(target),
  button: k => (k === 'lb' ? stepQamSection(-1) : k === 'rb' ? stepQamSection(1) : false),
  hints: () => [[['lb', 'rb'], t('<span class="label-long">Sections</span>')], ['a', t('Sélectionner')], [['left', 'right'], t('Régler')], ['b', t('Fermer')]],
});

// ---------- Barre d'état ----------
// Horloge : 24 h ou 12 h, secondes au choix (Paramètres → Apparence) — en pause derrière un jeu
let clockTimer = 0;
const tick = () => {
  if (isUiPaused()) return;
  const clock = $('#clock');
  const text = new Date().toLocaleTimeString(locale, {
    hour: settings.clock24 ? '2-digit' : 'numeric', minute: '2-digit', ...(settings.clockSeconds ? { second: '2-digit' } : {}), hour12: !settings.clock24,
  });
  if (clock.textContent !== text) clock.textContent = text;
  const batPct = $('#battery span');
  if (batPct.hidden !== !settings.batteryPct) batPct.hidden = !settings.batteryPct;
};
function startClock() {
  if (clockTimer || isUiPaused()) return;
  tick();
  clockTimer = setInterval(tick, 1000);
}
function stopClock() {
  if (!clockTimer) return;
  clearInterval(clockTimer);
  clockTimer = 0;
}
on('ui-pause', paused => (paused ? stopClock() : startClock()));
startClock();
// Batterie, notifications, réseau et météo de la barre d'état : voir statusbar.js
// Réseau : câble, Wi-Fi (plus pâle quand le signal est faible) ou hors ligne. Relu toutes les 20 s
// et au retour sur KaneMode ; l'icône Wi-Fi restait affichée même en filaire.
const NET = { ethernet: ['i-ethernet', t('Connecté par câble')], wifi: ['i-wifi', t('Wi-Fi')], none: ['i-wifi-off', t('Hors ligne')] };
async function paintNet() {
  if (isUiPaused()) return;
  try {
    const n = await api.get('/api/net');
    if (!NET[n.kind]) { setTimeout(paintNet, 3000); return; } // réglages système pas encore prêts
    const [icon, label] = NET[n.kind];
    const el = $('#net-icon');
    el.querySelector('use').setAttribute('href', '#' + icon);
    el.classList.toggle('net-off', n.kind === 'none');
    el.classList.toggle('net-weak', n.kind === 'wifi' && n.signal != null && n.signal < 40);
    el.setAttribute('aria-label', n.kind === 'wifi' && n.signal != null ? `${label} · ${n.signal} %` : label);
  } catch { setTimeout(paintNet, 5000); } // hôte pas encore prêt
}
paintNet();
let netTimer = 0;
function startNetPoll() { if (!netTimer && !isUiPaused()) netTimer = setInterval(paintNet, 20000); }
function stopNetPoll() { if (netTimer) { clearInterval(netTimer); netTimer = 0; } }
on('ui-pause', paused => { if (paused) stopNetPoll(); else { paintNet(); startNetPoll(); } });
startNetPoll();
native.on(m => { if (m.type === 'resume' || m.type === 'wake') paintNet(); });
window.addEventListener('kanemode-net', paintNet); // connexion changée depuis le panneau Réseau
// Mode souris (Start maintenu 1 s, comme dans KanePlay) : l'app native déplace la vraie souris
native.on(m => {
  if (m.type !== 'mouse-mode') return;
  $('#mouse-pill').hidden = !m.on;
  toast(m.on ? t('Mode souris · stick : curseur · A : clic · Y : clic droit · B : retour · X + stick : défilement · Start maintenu : quitter') : t('Mode souris désactivé'));
});
addEventListener('gamepadconnected', e => toast(t('Manette connectée : {a}', { a: e.gamepad.id.replace(/\(.*?\)/g, '').trim() || t("manette") })));

// ---------- Synchronisation ----------
function paintMenuFoot() {
  const games = lib.visible().filter(g => g.type === 'game').length;
  $('#menu-foot').innerHTML = t('{games} jeux · {a} applis<br>{length} boutiques détectées{b}', { games, a: lib.visible().length - games, length: lib.launchers.filter(l => l.installed).length, b: settings.demo ? t("<br>Bibliothèque de démonstration active") : '' });
}
// Bibliothèque modifiée. Une action de l'utilisateur redessine tout de suite ; une mise à jour de
// fond attend qu'il ne navigue plus et qu'aucun menu ne soit ouvert, pour ne jamais saccader.
let fullTimer = 0;
function applyLibrary() {
  clearTimeout(fullTimer);
  if (Date.now() - input.last < 1500 || topLayer()) { fullTimer = setTimeout(applyLibrary, 700); return; }
  paintMenuFoot();
  const p = currentPage();
  if (p && p.libBound) refresh();
}
on('library', ({ background } = {}) => {
  if (background) return applyLibrary();
  clearTimeout(fullTimer);
  paintMenuFoot();
  const p = currentPage();
  if (p && p.libBound) refresh();
});

// Données seules (métadonnées, temps de jeu, visuels) : mises à jour sur place, sans redessiner
on('library-soft', ({ art = [] } = {}) => {
  for (const g of art) {
    $$(`.card[data-id="${CSS.escape(g.id)}"]`).forEach(c => swapArt(c, g));
  }
  // Panneau d'information de l'élément sélectionné (description, genres, temps de jeu…)
  const p = currentPage();
  if (p && p.soft) p.soft();
  else if (p && p.onFocus && !topLayer()) {
    const f = p.el.querySelector('.focused[data-id]');
    if (f) p.onFocus(f);
  }
});

// Les métadonnées arrivent en arrière-plan, sans indicateur : on relit quand l'hôte signale du nouveau.
let statusTimer = 0;
async function pollLibStatus() {
  if (isUiPaused() || !document.hasFocus()) return;
  try {
    const s = await api.get('/api/status');
    if (s.version !== lib.version) await lib.load({ background: true });
  } catch { /* hôte injoignable */ }
}
function startStatusPoll() { if (!statusTimer && !isUiPaused()) statusTimer = setInterval(pollLibStatus, 4000); }
function stopStatusPoll() { if (statusTimer) { clearInterval(statusTimer); statusTimer = 0; } }
on('ui-pause', paused => (paused ? stopStatusPoll() : startStatusPoll()));
startStatusPoll();

// ---------- Mises à jour de KaneMode ----------
function paintUpdate(last) {
  const v = last && last.available && last.latest ? last.latest.version : null;
  $('#menu-update').hidden = !v;
  $('#update-dot').hidden = !v;
  if (v) $('#menu-update span').textContent = t('Mise à jour {v} disponible', { v });
}
async function checkUpdate() {
  try {
    const u = await api.get('/api/update');
    if (u && u.current) {
      if (settings.lastSeenVersion && settings.lastSeenVersion !== u.current) {
        settings.lastSeenVersion = u.current;
        saveSettings();
        toast(t('KaneMode {v} installé · découvrez les nouveautés dans Paramètres → Système', { v: u.current }), { notify: true });
      } else if (!settings.lastSeenVersion) {
        settings.lastSeenVersion = u.current;
        saveSettings();
      }
    }
    paintUpdate(u.last);
    if (!u.auto) return;
    const last = +(localStorage.getItem('km.updateChecked') || 0);
    // Au plus une fois par heure (GitHub limite les requêtes sans compte)
    if (u.last && Date.now() - last < 3600e3) return;
    localStorage.setItem('km.updateChecked', String(Date.now()));
    const r = await api.post('/api/update/check');
    paintUpdate(r);
    if (r.available && localStorage.getItem('km.updateToast') !== r.latest.version) {
      localStorage.setItem('km.updateToast', r.latest.version);
      toast(t('KaneMode {version} disponible · Menu → Mise à jour', { version: r.latest.version }), { notify: true });
    }
  } catch { /* hors ligne */ }
}
// ---------- Pilotes disponibles ----------
// L'hôte vérifie une fois par jour la carte graphique (NVIDIA, AMD, Intel) et, sur console ASUS, le
// BIOS et les pilotes du constructeur : chaque nouvelle version est signalée une fois
async function checkDrivers() {
  try {
    const r = await api.get('/api/drivers/summary');
    const seen = new Set(store.get('driverNotified', []));
    const fresh = (r.items || []).filter(i => !seen.has(i.key));
    if (!fresh.length) return;
    fresh.forEach(i => seen.add(i.key));
    store.set('driverNotified', [...seen].slice(-50));
    toast(fresh.length === 1 ? t('Nouveau pilote : {title} · Paramètres → Appareil et pilotes', { title: fresh[0].title })
      : t('{length} nouveaux pilotes disponibles · Paramètres → Appareil et pilotes', { length: fresh.length }), { notify: true });
  } catch { /* hôte injoignable */ }
}
setTimeout(checkDrivers, 90e3); // l'hôte vérifie une minute après le démarrage
setInterval(checkDrivers, 3 * 3600e3);

actions['update-open'] = () => {
  actions['overlay-leave']();
  closeLayer();
  resetHistory();
  state.history.push({ id: 'home', params: {} });
  go('settings', { section: 'system', focus: 'upd-check' }, { push: false });
};

// ---------- Démarrage ----------
(async () => {
  // Pendant le démarrage, bg-paused ne doit jamais figer #boot ni #splash
  setUiBooting(true);
  // La bibliothèque se charge et l'accueil se rend immédiatement sous l'écran de démarrage :
  // dès la fin de l'intro (ou son passage), l'accueil est déjà prêt et ses visuels décodés.
  let homeMounted = false, uiRevealed = false;
  const mountHome = () => {
    if (homeMounted || state.page) return;
    homeMounted = true;
    try { go('home', {}, { push: false }); } catch { homeMounted = false; }
  };
  const revealUi = () => {
    if (uiRevealed) return;
    uiRevealed = true;
    clearTimeout(bootGuard);
    mountHome();
    const boot = $('#boot');
    if (boot && !boot.hidden && !boot.classList.contains('fade')) {
      boot.classList.add('fade');
      setTimeout(() => { if (boot.classList.contains('fade')) { boot.hidden = true; boot.replaceChildren(); } }, 600);
    }
    const splash = $('#splash');
    if (splash) splash.classList.add('hide');
    inputLock.on = false;
    setUiBooting(false);
    const cur = currentPage();
    if (cur && cur.el) focusIn(cur.el);
  };
  // Garde-fou absolu : quoi qu'il arrive (audio, vidéo, /api/library lent), l'intro et le splash disparaissent toujours
  const bootGuard = setTimeout(revealUi, settings.bootMode === 'video' ? 16000 : 6500);
  const loading = lib.load()
    .then(() => { if (!RELOADED) mountHome(); })
    .catch(() => toast(t('Hôte injoignable : lancez « node host/server.js »'), { error: true }));
  const started = performance.now();
  try {
    if (!RELOADED) await playBoot();
    // Ne jamais bloquer indéfiniment sur /api/library : si l'hôte est lent, l'accueil s'affiche et se met à jour à réception
    await Promise.race([loading, new Promise(r => setTimeout(r, 4000))]);
    mountHome();
    // Après le logo animé, pas de second logo : l'accueil apparaît directement.
    const wait = settings.splash && settings.bootMode === 'none' && !RELOADED ? Math.max(0, 1100 - (performance.now() - started)) : 0;
    if (wait > 0) setTimeout(revealUi, wait);
    else revealUi();
  } catch {
    revealUi();
  }
  prefetchQam();
  // Nouvelle version de KaneMode ? Vérifiée au démarrage puis toutes les heures (canal choisi
  // dans Paramètres → Système) ; signalée dans le menu et en haut de l'écran.
  checkUpdate();
  setInterval(checkUpdate, 3600e3);
  // KaneMode reste ouvert des jours en mode Xbox : on vérifie aussi au retour d'un jeu et au réveil
  native.on(m => { if (m.type === 'resume' || m.type === 'wake') checkUpdate(); });
  // Première fois sur une console portable : interface agrandie pour son petit écran
  api.get('/api/device').then(d => {
    const hh = d && d.handheld;
    if (!hh || settings.handheldSeen === hh.id) return;
    settings.handheldSeen = hh.id;
    if (settings.uiScale === 100) settings.uiScale = 125;
    settings.lowFx = true; // plus fluide et plus économe sur une console portable
    saveSettings();
    toast(t('{name} détectée · interface adaptée (Paramètres → Appareil et pilotes)', { name: hh.name }), { notify: true });
  }).catch(() => {});
})();
