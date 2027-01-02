// Fiche d'un jeu + actions partagées : lancement, favoris, fond d'écran, lanceurs.
import { pinItem } from '../personalization-settings.js';
import { t, locale } from '../i18n.js';
import { $, $$, el, esc, icon, api, lib, fmt, favs, saveFavs, sourceOf, toast, busy, native, settings, emit, sfx } from '../core.js';
import { definePage, nav, go, back, openLayer, closeLayer, topLayer, currentPage, refresh, suspendNavigation, resumeNavigation, glyph, focusIn, renderHints } from '../nav.js';
import { art, badges } from '../cards.js';
import { dialog, confirmDialog, openKeyboard } from '../widgets.js';
import { installEmulator, extractGame } from './emulation.js';
import { pickFile } from './add.js';
import { playGameMusic, stopGameMusic, toggleMuteGameMusic, isGameMusicMuted } from '../game-music.js';

// ---------- Fond d'écran dynamique ----------
const layers = $$('.bg-layer');
let bgIdx = 0, bgWanted = '', bgTimer = 0, bgClearTimer = 0, bgImg = null;
export function setBackground(src) {
  if (!src || src === bgWanted) return;
  bgWanted = src;
  clearTimeout(bgTimer);
  bgTimer = setTimeout(() => {
    if (bgImg) { bgImg.onload = null; bgImg = null; }
    const img = bgImg = new Image();
    img.decoding = 'async';
    img.onload = () => {
      if (bgImg === img) bgImg = null;
      const applyBg = () => {
        if (bgWanted !== src) return;
        const prev = layers[bgIdx];
        const next = layers[bgIdx ^ 1];
        // will-change activé uniquement pendant le fondu, puis l'ancienne texture est libérée de la VRAM
        prev.classList.add('switching');
        next.classList.add('switching');
        next.style.backgroundImage = `url("${src}")`;
        next.classList.add('show');
        prev.classList.remove('show');
        bgIdx ^= 1;
        clearTimeout(bgClearTimer);
        bgClearTimer = setTimeout(() => {
          prev.classList.remove('switching');
          next.classList.remove('switching');
          if (!prev.classList.contains('show')) prev.style.backgroundImage = '';
        }, 650);
      };
      if (img.decode) img.decode().catch(() => {}).then(applyBg);
      else applyBg();
    };
    img.src = src;
  }, 220);
}
export const heroUrl = g => g.art.hero || g.art.header || g.art.portrait || null;

// ---------- Actions ----------
// KanePlay s'ouvre directement ; les autres entrées ouvrent leur fiche
export const openGame = g => (g.source === 'kaneplay' ? openStreaming() : go('game', { id: g.id }));

export function toggleFav(g) {
  favs.has(g.id) ? favs.delete(g.id) : favs.add(g.id);
  saveFavs();
  const on = favs.has(g.id);
  $$(`.card[data-id="${CSS.escape(g.id)}"]`).forEach(c => badges(c, g));
  const btn = $('#page-game [data-key="fav"]');
  if (btn) btn.classList.toggle('on', on);
  toast(on ? t('★ {name} ajouté aux favoris', { name: g.name }) : t('{name} retiré des favoris', { name: g.name }));
}

// ---------- Fond du lancement : une image du jeu tirée au hasard sur SteamGridDB ----------
const wallpapers = new Map();
/** Tire le fond à l'avance (ouverture de la fiche) pour qu'il soit prêt au lancement. */
export function prepareWallpaper(g) {
  if (g.demo || wallpapers.has(g.id)) return wallpapers.get(g.id);
  const p = api.get(`/api/launch/wallpaper?id=${encodeURIComponent(g.id)}`)
    .then(r => r.url && new Promise(ok => { const i = new Image(); i.onload = () => ok(r.url); i.onerror = () => ok(null); i.src = r.url; }))
    .catch(() => null);
  wallpapers.set(g.id, p);
  return p;
}

// ---------- Jeux en cours (suivis par l'app native) ----------
// « Jouer » devient « Reprendre » et un bouton permet de l'arrêter
export const running = new Set();
const tracked = g => native.available && g.installed && !g.demo && !g.streamHost && g.type !== 'app';
const gameRef = g => ({ id: g.id, steamAppId: g.steamAppId || 0, dir: g.trackDir || null, directPads: !!g.directPads, padMode: g.padMode || 'auto', padProfile: g.padProfile || null });
function setRunning(id, on) {
  if (running.has(id) === !!on) return;
  on ? running.add(id) : running.delete(id);
  emit('running');
  const p = currentPage();
  if (p && ((p.id === 'game' && p.params.id === id) || p.id === 'home')) refresh();
}
/** Demande à l'app native si le jeu tourne (fiche ouverte, retour sur KaneMode). */
export function queryGame(g) { if (tracked(g)) native.send('game-query', gameRef(g)); }

/** « Reprendre » : le jeu en cours repasse devant. */
export function resumeGame(g) { native.send('game-front', gameRef(g)); }

let stopTimer = null;
/** Arrête le jeu : fermeture demandée au jeu, puis proposée de force s'il ne répond pas. */
export async function stopGame(g) {
  if (!(await confirmDialog(t('Arrêter {name} ?', { name: g.name }), t('Le jeu reçoit une demande de fermeture, comme avec la croix de sa fenêtre : il peut sauvegarder ou demander confirmation.'), t('Arrêter')))) return;
  native.send('game-stop', { ...gameRef(g), force: false });
  toast(t('Fermeture de {name}…', { name: g.name }));
  clearTimeout(stopTimer);
  stopTimer = setTimeout(async () => {
    if (!running.has(g.id)) return;
    if (!(await confirmDialog(t('{name} ne s’est pas fermé', { name: g.name }), t('Forcer la fermeture arrête tous ses processus immédiatement. Ce qui n’a pas été sauvegardé est perdu.'), t('Forcer la fermeture')))) return;
    native.send('game-stop', { ...gameRef(g), force: true });
  }, 8000);
}

// Jeu demandé par une console qui streame ce PC (Sunshine → KaneMode.exe --stream-game) : lancé
// comme depuis la bibliothèque. Introuvable ou refusé : l'app native le dit au lanceur de Sunshine.
native.on(async m => {
  if (m.type !== 'stream-launch') return;
  let g = lib.byId(m.id);
  if (!g) { await lib.load({ background: true }).catch(() => {}); g = lib.byId(m.id); }
  if (!g || !g.installed) return native.send('stream-launch-failed', { id: m.id });
  launch(g, { stream: true }).catch(() => native.send('stream-launch-failed', { id: m.id }));
});

// Jeux quittés « complètement » (Select + Start maintenus 8 s) : leur reprise automatique est
// effacée une fois le jeu fermé (RetroArch l'écrit en quittant)
const forgetOnEnd = new Set();
native.on(m => {
  if (m.type === 'game-state') setRunning(m.id, m.running);
  else if (m.type === 'game-started') setRunning(m.id, true);
  else if (m.type === 'game-quitting' && m.full) forgetOnEnd.add(m.id);
  else if (m.type === 'game-ended') {
    // Jeu fermé (vu par l'app native, qui revient ici) : il peut être relancé tout de suite
    clearTimeout(stopTimer);
    setRunning(m.id, false);
    if (forgetOnEnd.delete(m.id)) {
      const g = lib.byId(m.id);
      setTimeout(() => api.post('/api/emu/forget-resume', { id: m.id })
        .then(() => toast(t('{name} repartira du début la prochaine fois', { name: g ? g.name : '' })))
        .catch(() => {}), 1200);
    }
    api.post('/api/launch/ended', { id: m.id }).catch(() => {});
    lib.load({ background: true }).catch(() => {});
  } else if (m.type === 'game-stop' && m.force && m.failed) {
    toast(t('Windows a refusé d’arrêter une partie du jeu (anti-triche ou droits administrateur)'), { error: true });
  } else if (m.type === 'game-front-failed') {
    const g = lib.byId(m.id);
    if (g) queryGame(g);
    toast(t('La fenêtre du jeu est introuvable'), { error: true });
  }
});
// Retour sur KaneMode : le jeu de la fiche ouverte tourne-t-il encore ?
native.on(m => {
  if (m.type !== 'resume') return;
  const p = currentPage();
  const g = p && p.id === 'game' && lib.byId(p.params.id);
  if (g) queryGame(g);
});

// Lancement en cours : l'écran reste affiché jusqu'à l'apparition du jeu, un second appui ne relance rien
let launching = null;
native.on(m => {
  if (m.type === 'launch-blocker') {
    if (launching && m.id === launching.g.id) {
      const L = launching.layer;
      launching = null;
      if (topLayer() === L) closeLayer(L);
    }
    toast(m.autoMouse
      ? t('Action requise : {title} · mode souris activé pour valider', { title: m.title })
      : t('Action requise : {title}', { title: m.title }), { notify: true });
    return;
  }
  if (!launching || m.id !== launching.g.id) return;
  if (m.type === 'game-started') {
    $('#launch-status').textContent = t('Bon jeu !');
    const L = launching.layer;
    launching = null;
    setTimeout(() => { if (topLayer() === L) closeLayer(L); }, 700);
  } else if (m.type === 'launch-timeout') {
    const L = launching.layer;
    launching = null;
    if (topLayer() === L) closeLayer(L);
  }
});

/** opts.fresh : jeu d'émulateur repris du début, sans la sauvegarde automatique. opts.emuOnly : son émulateur ouvert seul (Switch). */
export async function launch(g, opts = {}) {
  if (g.demo) return toast(t('Entrée de démonstration : il n’y a rien à lancer'), { error: true });
  if (!g.installed && g.canInstall === false) return toast(t('Ce connecteur ne propose pas l’installation de ce jeu sur Windows'), { error: true });
  if (launching) return;
  if (running.has(g.id)) return resumeGame(g);
  // Jeu installé : l'écran de lancement cache Steam et reste là jusqu'à ce que le jeu s'affiche
  const cover = tracked(g);
  const L = $('#launch');
  const bgEl = $('.launch-bg', L);
  bgEl.style.backgroundImage = heroUrl(g) ? `url("${heroUrl(g)}")` : '';
  bgEl.style.animation = 'none'; void bgEl.offsetWidth; bgEl.style.animation = '';
  const wanted = g.id;
  Promise.resolve(g.installed && !g.streamHost ? prepareWallpaper(g) : null).then(url => {
    if (url && L.classList.contains('open') && L.dataset.game === wanted) bgEl.style.backgroundImage = `url("${url}")`;
  });
  wallpapers.delete(g.id); // un autre fond la prochaine fois
  L.dataset.game = g.id;
  const title = $('#launch-title');
  title.innerHTML = `<h2>${esc(opts.emuOnly ? g.emulator || g.name : g.name)}</h2>`;
  if (g.art.logo && !opts.emuOnly) {
    const img = new Image();
    img.onload = () => title.replaceChildren(img);
    img.src = g.art.logo;
  }
  const status = $('#launch-status');
  // Jeu d'émulateur ou manettes directes : indication utile avant que le jeu ne prenne l'écran
  $('#launch-hint').innerHTML = g.source === 'rom' && !opts.emuOnly ? t('Pour revenir à KaneMode : maintenez <b>Select + Start</b> ou <b>Échap</b> 5 secondes. 8 secondes : quitter complètement, le jeu repartira du début.')
    : g.streamHost ? t('Pour quitter le jeu : maintenez <b>LB + RB + Select + Y</b> 5 secondes. <b>LB + RB + Select + Start</b> ouvre le menu du streaming.')
    : g.directPads ? t('Manettes directes activées (anti-triche) : la manette Xbox virtuelle est coupée le temps de la partie.') : '';
  status.textContent = g.streamHost ? t('Connexion à {streamHost}…', { streamHost: g.streamHost })
    : !g.installed ? t('Ouverture de {store} pour installer {name}…', { store: sourceOf(g.source).label, name: g.name })
    : opts.emuOnly ? t('Ouverture de {emulator}…', { emulator: g.emulator || t('l’émulateur') })
    : g.emulator ? t('Lancement de {name} avec {emulator}…', { name: g.name, emulator: g.emulator }) : t('Lancement de {name}…', { name: g.name });
  const layer = openLayer({
    el: L, name: 'launch', noGlobal: true, hints: () => [['b', t('Fermer')]],
    onClose() {
      delete L.dataset.game;
      // Fermé à la main (B) : KaneMode ne reste plus au-dessus, mais suit toujours le jeu
      if (launching && launching.layer === layer) { launching = null; native.send('launch-cancel'); }
    },
  });
  launching = { g, layer };
  stopGameMusic({ immediate: true });
  let waitForGame = false;
  try {
    const fgMsg = g.streamHost || g.source === 'kaneplay'
      ? { id: g.id, window: KANEPLAY_WINDOW }
      : { id: g.id, directPads: !!g.directPads, padMode: g.padMode || 'auto', padProfile: g.padProfile || null };
    native.send('foreground', fgMsg); // relevé des fenêtres avant le lancement, puis passage de la main
    let r = await api.post('/api/launch', { id: g.id, fresh: !!opts.fresh, emuOnly: !!opts.emuOnly, stream: !!opts.stream });
    // Premier jeu d'une console : son émulateur s'installe ici, puis le jeu démarre
    if (r.needsEmulator) {
      status.textContent = t('Installation de {name}…', { name: r.needsEmulator.name });
      const error = await installEmulator(r.needsEmulator.id, text => { if (launching && launching.layer === layer) status.textContent = text; });
      if (!launching || launching.layer !== layer) return;
      g = lib.byId(g.id) || g;
      r = error ? { ok: false, error } : await api.post('/api/launch', { id: g.id, fresh: !!opts.fresh, emuOnly: !!opts.emuOnly, stream: !!opts.stream });
      if (r.ok) native.send('foreground', fgMsg);
    }
    // Jeu dans une archive que l'émulateur ne lit pas : décompressé une fois, puis lancé
    if (r.needsExtract) {
      status.textContent = t('Décompression de {name}…', { name: g.name });
      const error = await extractGame(g.id, text => { if (launching && launching.layer === layer) status.textContent = text; });
      if (!launching || launching.layer !== layer) return;
      r = error ? { ok: false, error } : await api.post('/api/launch', { id: g.id, fresh: !!opts.fresh, emuOnly: !!opts.emuOnly, stream: !!opts.stream });
      if (r.ok) native.send('foreground', fgMsg);
    }
    if (r.needsBios) {
      native.send('external-cancel');
      launching = null;
      if (topLayer() === layer) closeLayer(layer);
      const c = await dialog({
        title: t('Il manque un fichier pour {system}', { system: g.systemName || g.name }),
        text: t('{what}. Il vient de votre propre console : déposez-le dans le dossier BIOS, puis relancez le jeu.', { what: esc(r.needsBios) }),
        buttons: [{ label: t('Ouvrir le dossier BIOS'), value: 'open', icon: 'i-folder', primary: true }, { label: t('Fermer'), value: null }],
      });
      if (c === 'open') api.post('/api/emu/open', { what: 'bios' }).catch(() => {});
      return;
    }
    if (r.ok && r.already && !g.installed) {
      status.textContent = t('Suivez l’installation dans {store}', { store: sourceOf(g.source).label });
    } else if (r.already || r.running) {
      status.textContent = t('{name} est déjà lancé', { name: g.name });
      if (cover) { queryGame(g); resumeGame(g); }
    } else if (r.ok && cover) {
      native.send('launch', { ...gameRef(g), name: g.name, cover: true });
      waitForGame = true;
    } else {
      if (!r.ok) native.send('external-cancel');
      status.textContent = r.ok ? (g.installed ? t('Bon jeu !') : t('Suivez l’installation dans {store}', { store: sourceOf(g.source).label })) : t('Impossible de lancer : {a}', { a: r.error || 'erreur inconnue' });
    }
    if (r.ok) lib.load({ background: true });
  } catch (e) {
    native.send('external-cancel');
    status.textContent = t('Impossible de lancer : {message}', { message: e.message });
  }
  if (waitForGame) return; // l'app native dira quand le jeu est là (ou au bout de 25 s)
  // Navigateur, installation, streaming : pas de suivi, l'écran se ferme tout seul
  setTimeout(() => {
    if (launching && launching.layer === layer) launching = null;
    if (topLayer() === layer) closeLayer(layer);
  }, 2800);
}

/** Quitte KaneMode et rend la main au bureau, en sortant d'abord du mode Xbox. */
export async function exitToDesktop() {
  if (native.available) return native.send('exit');
  if (!(await confirmDialog(t('Quitter KaneMode ?'), t('Hors de l’app, l’hôte s’arrête et cette page se ferme.'), t('Quitter')))) return;
  try { await api.post('/api/exit'); } catch { /* l'hôte s'arrête peut-être déjà */ }
  const bye = el('div', 'bye', t('<svg class="brand-mark"><use href="#i-brand"/></svg><h1>À bientôt</h1><p>KaneMode est fermé, le bureau Windows a repris la main.<br>Vous pouvez fermer cette fenêtre.</p>'));
  document.body.append(bye);
  setTimeout(() => window.close(), 600);
}

const KANEPLAY_WINDOW = 'KaneMode · Streaming'; // titre de la fenêtre du moteur intégré (engine/KanePlay, main.qml)
let streamRetry = 0, streamOpening = false;
/**
 * Écran de streaming (KanePlay intégré) : un fondu au noir, puis il prend le relais en plein écran.
 * B sur son accueil ramène ici ; une session en pause y reste prête à reprendre.
 */
export async function openStreaming({ retry = false } = {}) {
  if (streamOpening) return;
  streamOpening = true;
  suspendNavigation();
  if (!retry) streamRetry = Date.now();
  document.body.classList.add('handoff');
  setTimeout(() => document.body.classList.remove('handoff'), 2500);
  // KaneMode a le premier plan : il le cède à KanePlay, et guette sa fenêtre pour la mettre
  // lui-même devant (Windows ne la laisse pas toujours passer au premier plan)
  native.send('foreground', { window: KANEPLAY_WINDOW });
  try { const result = await api.post('/api/stream/open'); if (!result.ok) throw new Error(result.error || t('Moteur de streaming absent')); }
  catch (e) {
    streamRetry = 0; // rien n'a été lancé : pas de nouvelle tentative
    native.send('external-cancel');
    resumeNavigation();
    document.body.classList.remove('handoff');
    toast(e.message, { error: true });
  } finally { setTimeout(() => { streamOpening = false; }, 700); }
}
// KanePlay relancé juste après l'avoir quitté : la commande a pu partir vers l'instance qui se
// fermait. L'app native le détecte (plus aucun KanePlay ne tourne) et on relance, une fois.
native.on(m => {
  if (m.type !== 'foreground-lost' || m.window !== KANEPLAY_WINDOW) return;
  if (!streamRetry || Date.now() - streamRetry > 20000) {
    streamRetry = 0;
    resumeNavigation();
    document.body.classList.remove('handoff');
    return;
  }
  streamRetry = 0;
  openStreaming({ retry: true });
});

export async function openLauncher(l) {
  if (!l.installed) return toast(t('{name} n’est pas installé sur ce PC', { name: l.name }), { error: true });
  toast(t('Ouverture de {name}…', { name: l.name }));
  native.send('foreground');
  try {
    const result = await api.post('/api/launch', { id: 'launcher:' + l.id });
    if (!result.ok) throw new Error(result.error || t('Impossible de lancer cette boutique'));
  }
  catch (e) { native.send('external-cancel'); toast(e.message, { error: true }); }
}

async function openThing(g, what, label) {
  native.send('foreground');
  try {
    const result = await api.post('/api/open', { id: g.id, what });
    if (!result.ok) throw new Error(result.error || t('Rien à ouvrir'));
    toast(label);
  } catch (e) { native.send('external-cancel'); toast(e.message, { error: true }); }
}

/** Ajoute / retire un jeu des collections, ou en crée une nouvelle. */
export async function collectionsDialog(g) {
  const cols = lib.collections;
  const choice = await dialog({
    title: t('Collections : {name}', { name: g.name }),
    text: t('Choisissez une collection pour y ajouter le jeu, ou l’en retirer.'),
    buttons: [
      ...cols.map(c => ({ label: `${c.ids.includes(g.id) ? '✓ ' : ''}${c.name} (${c.ids.length})`, value: c.id, icon: 'i-collection' })),
      { label: t('Nouvelle collection…'), value: '__new', icon: 'i-plus', primary: !cols.length },
      { label: t('Fermer'), value: null },
    ],
  });
  if (!choice) return;
  if (choice === '__new') {
    const name = await openKeyboard({ title: t('Nom de la nouvelle collection'), placeholder: t('Coop canapé, À finir, Rétro…') });
    if (!name || !name.trim()) return;
    await api.post('/api/collections', { action: 'create', name: name.trim(), entryId: g.id });
    toast(t('Collection « {trim} » créée', { trim: name.trim() }));
  } else {
    const c = cols.find(x => x.id === choice);
    await api.post('/api/collections', { action: 'toggle', collection: choice, entryId: g.id });
    toast(c.ids.includes(g.id) ? t('Retiré de « {name} »', { name: c.name }) : t('Ajouté à « {name} »', { name: c.name }));
  }
  await lib.load();
}

async function options(g) {
  const custom = g.source === 'custom' && !g.demo;
  const removable = g.installed && !g.demo && !g.streamHost && g.source !== 'kaneplay';
  const steamInstalled = g.steamAppId && g.installed && !g.shortcut;
  const choice = await dialog({
    title: g.name,
    buttons: [
      { label: favs.has(g.id) ? t('Retirer des favoris') : t('Ajouter aux favoris'), value: 'fav', icon: 'i-star' },
      { label: t('Collections…'), value: 'collections', icon: 'i-collection' },
      { label: (settings.homePins || []).some(p => p.type === 'game' && p.id === g.id) ? t('Retirer de l’accueil') : t('Épingler sur l’accueil'), value: 'pin', icon: 'i-home' },
      ...(!g.demo && g.type === 'game' ? [{ label: t('Performance du jeu…'), value: 'mode', icon: 'i-cpu' }] : []),
      ...(!g.demo && g.type === 'game' && !g.streamHost && g.source !== 'rom' && g.source !== 'kaneplay' ? [{ label: t('Manette du jeu : {a}…', { a: padModeLabel(g) }), value: 'pad', icon: 'i-gamepad' }] : []),
      ...(!g.demo && g.type === 'game' && g.installed && !g.streamHost && g.source !== 'rom' && g.source !== 'kaneplay' ? [{ label: t('Mise à l’échelle (OptiScaler / Magpie)…'), value: 'upscaler', icon: 'i-bolt' }] : []),
      ...(!g.demo && !g.streamHost && g.source !== 'kaneplay' ? [{ label: t('HDR du jeu…'), value: 'hdr', icon: 'i-hdr' }] : []),
      ...(!g.demo ? [{ label: t('Visuels (SteamGridDB, image perso)…'), value: 'art', icon: 'i-image' }] : []),
      ...(!g.demo ? [{ label: t('Musique de la fiche…'), value: 'music', icon: 'i-music' }] : []),
      ...(!g.demo && g.installed && g.installDir && !g.streamHost && g.source !== 'rom' && g.source !== 'kaneplay' ? [{ label: t('Déplacer vers un autre disque…'), value: 'move-storage', icon: 'i-drive' }] : []),
      ...(steamInstalled ? [{ label: t('Désinstaller (via Steam)'), value: 'uninstall', icon: 'i-trash' }] : []),
      { label: g.type === 'app' ? t('Classer comme jeu') : t('Classer comme application'), value: 'type', icon: 'i-sort' },
      { label: g.hidden ? t('Réafficher dans la bibliothèque') : t('Masquer de la bibliothèque'), value: 'hide', icon: 'i-eye-off' },
      ...(removable || g.removed ? [{ label: g.removed ? t('Restaurer dans la bibliothèque') : t('Supprimer de la bibliothèque'), value: 'remove', icon: 'i-trash', danger: !g.removed }] : []),
      ...(custom ? [{ label: t('Modifier'), value: 'edit', icon: 'i-edit' }, ...(!removable && !g.removed ? [{ label: t('Supprimer de la bibliothèque'), value: 'delete', icon: 'i-trash', danger: true }] : [])] : []),
      { label: t('Fermer'), value: null },
    ],
  });
  if (choice === 'fav') toggleFav(g);
  if (choice === 'collections') collectionsDialog(g);
  if (choice === 'pin') pinItem('game', g.id);
  if (choice === 'mode') gamePerfDialog(g);
  if (choice === 'pad') gamePadDialog(g);
  if (choice === 'upscaler') gameUpscalerDialog(g);
  if (choice === 'hdr') gameHdrDialog(g);
  if (choice === 'art') go('artpicker', { id: g.id });
  if (choice === 'music') gameMusicDialog(g);
  if (choice === 'move-storage') moveGameStorageDialog(g);
  if (choice === 'uninstall' && (await confirmDialog(t('Désinstaller {name} ?', { name: g.name }), t('Steam va s’ouvrir pour confirmer la désinstallation.'), t('Continuer'), true))) {
    openThing(g, 'uninstall', t('Ouverture de Steam…'));
  }
  if (choice === 'type' || choice === 'hide') {
    const body = choice === 'type' ? { id: g.id, type: g.type === 'app' ? 'game' : 'app' } : { id: g.id, hidden: !g.hidden };
    await api.post('/api/override', body);
    await lib.load();
    toast(choice === 'type' ? t('Classé comme {a}', { a: body.type === 'app' ? 'application' : t("jeu") }) : body.hidden ? t('Masqué (visible dans l’onglet « Masqués »)') : t('Réaffiché'));
  }
  if (choice === 'edit') go('details', { editId: g.id, nonce: Math.random() });
  if (choice === 'delete') deleteCustom(g);
  if (choice === 'remove') removeFromLibrary(g);
}

export async function removeFromLibrary(g) {
  const removed = !g.removed;
  if (removed && !(await confirmDialog(t('Supprimer « {name} » ?', { name: g.name }), t('Le jeu reste installé. Il sera retiré de l’accueil, des recherches et des listes normales, même après une actualisation. Vous pourrez le restaurer dans l’onglet « Retirés ».'), t('Supprimer'), true))) return false;
  try {
    await api.post('/api/library/remove', { id: g.id, removed });
    await lib.load();
    toast(removed ? t('{name} supprimé', { name: g.name }) : t('{name} restauré dans la bibliothèque', { name: g.name }));
    go('library', { tab: removed ? 'all' : 'removed' });
    return true;
  } catch (error) { toast(error.message, { error: true }); return false; }
}

// Performance propre à un jeu : 4 modes unifiés (Autonomie, Équilibré, Performant, Personnalisé).
// L'hôte les applique à chaque lancement ; à la fermeture du jeu, les réglages d'avant reviennent.
const PERF_NAMES = {
  eco: t('Autonomie'), balanced: t('Équilibré'), performance: t('Performant'), anr: 'Apex Neural', custom: t('Personnalisé'),
  fps_max: t('Performant'), boost_720p: t('Performant'), battery_45: t('Autonomie'), native: t('Équilibré'),
};
const MAGPIE_MODE_LABELS = { fsr: 'FSR 1', nis: 'NIS', lanczos: 'Lanczos', anime4k: 'Anime4K' };
function optiBadge(opti) {
  if (!opti || !opti.enabled) return '';
  if (opti.engine === 'anr') return opti.fg ? 'ANR + ANR-FG' : 'ANR (SR + RR)';
  const base = opti.engine === 'fsr4' ? 'FSR 4' : opti.engine === 'auto' ? 'DLSS / Auto' : 'XeSS';
  if (!opti.fg) return base;
  return opti.fgOutput === 'fsrfg' ? `${base} + FSR-FG` : `${base} + XeFG`;
}
const CPU_PRESET_NAMES = {
  gpu: () => t('Priorité GPU (Boost OFF · EPP 75)'),
  balanced: () => t('Équilibré (Boost ON · EPP 40)'),
  cpu: () => t('Priorité CPU / Émulation (Boost ON · EPP 10)'),
};
const CPU_PRESET_SHORT = {
  gpu: () => t('Priorité GPU'),
  balanced: () => t('CPU/GPU équilibré'),
  cpu: () => t('Priorité CPU'),
};
function fluidityTargetText(fluid, plan = null) {
  if (!fluid) return t('Désactivée');
  if (fluid.target === 0) return t('Sans plafond');
  if (fluid.target === 90) return t('90 i/s');
  const out = plan && plan.targetFps ? plan.targetFps : 116;
  return t('{n} i/s VRR', { n: out });
}
/** « 61 i/s (min 52) en Performant · 38 i/s (min 29) en Équilibré » : moyennes mesurées sur cette console. */
const measured = modes => modes.map(m => {
  const low = m.low && m.low < m.avg ? t(' (min {low})', { low: m.low }) : '';
  return t('{n} i/s{low} en {mode}', { n: m.avg, low, mode: PERF_NAMES[m.mode] || m.mode });
}).join(' · ');

/** Menu simple à 4 modes sur la fiche du jeu : Autonomie, Équilibré, Performant, Personnalisé. */
async function gamePerfDialog(g) {
  const [modes, limits, stats, atdpInfo] = await Promise.all([
    api.get('/api/game-mode').catch(() => ({})),
    api.get('/api/game-fps').catch(() => ({})),
    api.get(`/api/game-fps/stats?id=${encodeURIComponent(g.id)}&limits=1`).catch(() => ({ modes: [], limits: [] })),
    api.get('/api/auto-tdp').catch(() => ({ games: {} })),
  ]);
  const preset = stats.preset || null;
  const mode = modes[g.id] || null;
  const fps = Number.isFinite(limits[g.id]) ? limits[g.id] : null;
  const fluid = stats.fluidity || null;
  const atdpMap = (atdpInfo && atdpInfo.games) || {};
  const gameAtdp = Object.hasOwn(atdpMap, g.id) ? atdpMap[g.id] : null;
  const hasManual = !!(mode || fps != null || stats.res || stats.cpu || gameAtdp != null);
  const hasCustom = !!(preset || hasManual || fluid);
  const isCustomOnly = hasManual && !preset;
  const canFluid = !g.streamHost && g.installed && g.source !== 'rom' && g.source !== 'kaneplay' && (stats.fluiditySupported || fluid);
  const mark = on => (on ? ' ✓' : '');
  const seen = stats.modes && stats.modes.length ? '<br>' + t('Mesuré sur cette console : {list}.', { list: esc(measured(stats.modes)) }) : '';

  // Pour un jeu streamé, pas de profils locaux 900p/720p : on ouvre directement les réglages personnalisés
  if (g.streamHost || g.source === 'kaneplay') return gamePerfAdvancedDialog(g);

  const choice = await dialog({
    title: t('Performance · {name}', { name: g.name }),
    text: t('Choisissez le mode de performance de {name} : appliqué au lancement puis remis à la normale à la fermeture.', { name: esc(g.name) }) + seen,
    buttons: [
      { label: t('Autonomie (40–45 i/s · Auto-TDP)') + mark(preset === 'eco' || preset === 'battery_45'), value: 'p:eco', icon: 'i-battery' },
      { label: t('Équilibré (60 i/s · netteté & fluidité)') + mark(preset === 'balanced' || preset === 'native'), value: 'p:balanced', icon: 'i-view', primary: !hasCustom || preset === 'balanced' },
      {
        label: (stats.optiXessEligible
          ? t('Performant (FPS max · Intel XeSS)')
          : t('Performant (FPS max · 900p + RSR)')) + mark(preset === 'performance' || preset === 'fps_max' || preset === 'boost_720p'),
        value: 'p:performance',
        icon: 'i-bolt',
      },
      ...(stats.anrEligible ? [{
        label: t('Apex Neural · ANR (SR + RR + FG · sans FSR)') + mark(preset === 'anr'),
        value: 'p:anr',
        icon: 'i-bolt',
        primary: preset === 'anr',
      }] : []),
      ...(canFluid ? [{
        label: (fluid
          ? t('Fluidité ×2 : {a}', { a: fluidityTargetText(fluid, stats.fluidityPlan) })
          : t('Fluidité ×2 (génération d’images VRR)…')) + mark(!!fluid),
        value: 'fluidity',
        icon: 'i-bolt',
      }] : []),
      { label: t('Personnalisé (FPS, résolution, OptiScaler / Magpie…)') + mark(isCustomOnly), value: 'advanced', icon: 'i-sliders' },
      ...(hasCustom ? [{ label: t('Par défaut (mode en cours)'), value: 'p:default', icon: 'i-refresh' }] : []),
      { label: t('Fermer'), value: null },
    ],
  });
  if (!choice) return;
  if (choice === 'fluidity') return gameFluidityDialog(g, 'perf');
  if (choice === 'advanced') return gamePerfAdvancedDialog(g);
  if (choice.startsWith('p:')) {
    const pick = choice.slice(2);
    try {
      if (pick === 'anr' && !stats.anrReady) {
        const goAnr = await confirmDialog(
          t('Installer Apex Neural Rendering (ANR) ?'),
          t('Télécharge le paquet officiel Apex Neural Rendering (SR + Ray Reconstruction + Frame Generation neuronal, vérifié par SHA-256 depuis GitHub) et désactive automatiquement FSR, RSR et AFMF sur ce jeu.'),
          t('Installer et activer'),
        );
        if (!goAnr) return;
        busy(t('Téléchargement d’Apex Neural Rendering (ANR)…'));
        try {
          await api.post('/api/upscalers/install', { tool: 'anr' });
        } finally {
          busy(null);
        }
      }
      const r = await api.post('/api/game-mode', { id: g.id, preset: pick === 'default' ? null : pick });
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      if (pick === 'default') {
        toast(t('Réglages par défaut remis pour {name}', { name: g.name }));
      } else if (pick === 'anr' && r && r.useAnr) {
        toast(t('Mode « Apex Neural » activé pour {name} (ANR SR/RR + FG · FSR désactivé)', { name: g.name }));
      } else if (r && r.useOptiXess && r.opti && r.opti.enabled) {
        toast(t('Mode « {p} » activé pour {name} ({engine} · résolution native)', { p: PERF_NAMES[pick] || pick, name: g.name, engine: optiBadge(r.opti) }));
      } else {
        const resNote = r && r.res && r.res.size ? ` (${r.res.size}${r.res.rsr ? ' + RSR' : ''})` : '';
        toast(t('Mode « {p} » activé pour {name}{res}', { p: PERF_NAMES[pick] || pick, name: g.name, res: resNote }));
      }
    } catch (e) { toast(e.message, { error: true }); }
  }
}

async function gamePerfAdvancedDialog(g) {
  const [modes, limits, stats, atdpInfo, upSt] = await Promise.all([api.get('/api/game-mode').catch(() => ({})), api.get('/api/game-fps').catch(() => ({})),
    api.get(`/api/game-fps/stats?id=${encodeURIComponent(g.id)}&limits=1`).catch(() => ({ modes: [], limits: [] })),
    api.get('/api/auto-tdp').catch(() => ({ games: {} })),
    !g.streamHost && g.installed && g.source !== 'rom' && g.source !== 'kaneplay'
      ? api.get(`/api/upscalers/game?id=${encodeURIComponent(g.id)}`).catch(() => null)
      : Promise.resolve(null)]);
  const MODES = [['eco', t('Autonomie')], ['balanced', t('Équilibré')], ['performance', t('Performant')]];
  const mode = modes[g.id] || null;
  const fps = Number.isFinite(limits[g.id]) ? limits[g.id] : null;
  const res = stats.res || null;
  const cpu = stats.cpu || null;
  const fluid = stats.fluidity || null;
  const atdpMap = (atdpInfo && atdpInfo.games) || {};
  const gameAtdp = Object.hasOwn(atdpMap, g.id) ? atdpMap[g.id] : null;
  const atdpLabel = v => (v === null ? (atdpInfo && atdpInfo.enabled ? t('Général ({n} i/s)', { n: atdpInfo.targetFps || 60 }) : t('Suivre le réglage général'))
    : v === 0 ? t('Désactivé pour ce jeu') : t('Cible {n} i/s', { n: v }));
  const hzNote = hz => (hz && hz !== stats.screen ? ' · ' + t('écran {hz} Hz', { hz }) : '');
  const fpsLabel = v => (v === null ? t('Limite générale') : v === 0 ? t('Sans limite') : t('{n} i/s', { n: v }) + hzNote(stats.refresh));
  const resLabel = r => (!r ? t('Inchangée') : r.size + (r.rsr ? ' + RSR' : ''));
  const upLabel = (() => {
    const parts = [];
    if (upSt && upSt.enabled) parts.push(optiBadge(upSt) || 'OptiScaler');
    if (upSt && upSt.magpie && upSt.magpie.enabled) parts.push(`Magpie ${MAGPIE_MODE_LABELS[upSt.magpie.mode] || 'FSR 1'}`);
    return parts.length ? parts.join(' + ') : t('Automatique');
  })();
  const cpuLabel = c => {
    if (!c) return t('Automatique');
    const parts = [];
    if (c.preset && CPU_PRESET_SHORT[c.preset]) parts.push(CPU_PRESET_SHORT[c.preset]());
    else if (typeof c.boost === 'boolean') parts.push(c.boost ? t('Boost ON') : t('Boost OFF'));
    if (c.gpuClock) parts.push(`${c.gpuClock} MHz`);
    return parts.length ? parts.join(' · ') : t('Automatique');
  };
  const mark = on => (on ? ' ✓' : '');
  const seen = stats.modes && stats.modes.length ? '<br>' + t('Mesuré sur cette console : {list}.', { list: esc(measured(stats.modes)) }) : '';
  const choice = await dialog({
    title: t('Personnalisé · {name}', { name: g.name }),
    text: t('Appliqué à chaque lancement de {name}. Les éventuels réglages doublons en jeu et dans le pilote sont désactivés automatiquement ; à la fermeture, vos réglages reviennent.', { name: esc(g.name) }) + seen,
    buttons: [
      { label: t('Mode de puissance : {a}', { a: mode ? MODES.find(m => m[0] === mode)[1] : t('Mode en cours') }), value: 'mode', icon: 'i-cpu' },
      ...(!g.streamHost ? [{ label: t('Limite d’images : {a}', { a: fpsLabel(fps) }), value: 'fps', icon: 'i-clock' }] : []),
      ...(!g.streamHost ? [{ label: t('Auto-TDP dynamique : {a}', { a: atdpLabel(gameAtdp) }), value: 'autotdp', icon: 'i-bolt' }] : []),
      ...(!g.streamHost && g.source !== 'kaneplay' ? [{ label: t('Résolution au lancement : {a}', { a: resLabel(res) }), value: 'res', icon: 'i-view' }] : []),
      ...(!g.streamHost && g.installed && g.source !== 'rom' && g.source !== 'kaneplay' ? [{ label: t('Fluidité ×2 (génération d’images) : {a}', { a: fluid ? fluidityTargetText(fluid, stats.fluidityPlan) : t('Désactivée') }), value: 'fluidity', icon: 'i-bolt' }] : []),
      ...(!g.streamHost && g.installed && g.source !== 'rom' && g.source !== 'kaneplay' ? [{ label: t('Mise à l’échelle : {a}', { a: upLabel }), value: 'upscaler', icon: 'i-bolt' }] : []),
      ...(!g.streamHost && g.source !== 'kaneplay' ? [{ label: t('Budget CPU / GPU (APU AMD) : {a}', { a: cpuLabel(cpu) }), value: 'cpu', icon: 'i-cpu' }] : []),
      { label: t('Retour'), value: null },
    ],
  });
  if (!choice) return;
  if (choice === 'fluidity') return gameFluidityDialog(g, 'advanced');
  if (choice === 'upscaler') return gameUpscalerDialog(g);
  const body = { id: g.id };
  if (choice === 'res') {
    const avail = Array.isArray(stats.resolutions) && stats.resolutions.length
      ? stats.resolutions.slice(0, 8)
      : ['1920x1080', '1600x900', '1440x810', '1280x720'];
    const pick = await dialog({
      title: t('Résolution au lancement'),
      text: t('Bascule l’écran avant l’ouverture du jeu puis restaure la résolution d’origine à la fermeture. En 720p ou 900p sur console portable, le gain d’images/s est massif.'),
      buttons: [
        { label: t('Inchangée (résolution actuelle)') + mark(!res), value: 'none' },
        ...avail.map(sz => ({ label: sz + mark(res && res.size === sz && !res.rsr), value: 'r:' + sz })),
        ...(stats.rsrSupported ? avail.filter(sz => sz !== stats.currentRes).slice(0, 4).map(sz => ({
          label: `${sz} + AMD RSR` + mark(res && res.size === sz && res.rsr),
          value: 'rsr:' + sz,
        })) : []),
        { label: t('Retour'), value: null },
      ],
    });
    if (pick) {
      if (pick === 'none') body.res = null;
      else if (pick.startsWith('rsr:')) body.res = { size: pick.slice(4), rsr: true };
      else if (pick.startsWith('r:')) body.res = { size: pick.slice(2), rsr: false };
    }
  } else if (choice === 'cpu') {
    const pick = await dialog({
      title: t('Budget CPU / GPU (APU AMD)'),
      text: t('Sur un APU AMD où processeur et GPU partagent les watts, couper le CPU Boost et relever l’EPP laisse plus de puissance au GPU (+10 à +20 % d’images/s et −10 °C sur la majorité des jeux 3D).'),
      buttons: [
        { label: t('Automatique (profil en cours)') + mark(!cpu), value: 'auto' },
        { label: CPU_PRESET_NAMES.gpu() + mark(cpu && cpu.preset === 'gpu'), value: 'p:gpu', primary: true },
        { label: CPU_PRESET_NAMES.balanced() + mark(cpu && cpu.preset === 'balanced'), value: 'p:balanced' },
        { label: CPU_PRESET_NAMES.cpu() + mark(cpu && cpu.preset === 'cpu'), value: 'p:cpu' },
        ...(stats.ryzenadjInstalled ? [{ label: t('Horloge iGPU fixe (RyzenAdj) : {a}', { a: cpu && cpu.gpuClock ? `${cpu.gpuClock} MHz` : t('Automatique') }), value: 'gpuclk' }] : []),
        { label: t('Retour'), value: null },
      ],
    });
    if (pick === 'auto') body.cpu = null;
    else if (pick && pick.startsWith('p:')) {
      const p = pick.slice(2);
      body.cpu = { preset: p, ...(cpu && cpu.gpuClock ? { gpuClock: cpu.gpuClock } : {}) };
    } else if (pick === 'gpuclk') {
      const clk = await dialog({
        title: t('Horloge iGPU fixe (RyzenAdj)'),
        text: t('Verrouiller la fréquence du GPU AMD lisse les micro-saccades (1 % lows) sur les jeux à 40–60 i/s, puis revient en automatique à la fermeture.'),
        buttons: [
          { label: t('Automatique') + mark(!(cpu && cpu.gpuClock)), value: '0' },
          ...[1200, 1400, 1600, 1800, 2000, 2200].map(m => ({ label: `${m} MHz` + mark(cpu && cpu.gpuClock === m), value: String(m) })),
          { label: t('Retour'), value: null },
        ],
      });
      if (clk != null) {
        const mhz = +clk;
        const next = { ...(cpu || {}) };
        if (mhz > 0) next.gpuClock = mhz; else delete next.gpuClock;
        body.cpu = Object.keys(next).length ? next : null;
      }
    }
  } else if (choice === 'autotdp') {
    const maxHz = Math.max(60, Number(stats.maxScreen) || 0, Number(stats.screen) || 0);
    const atdpTargets = [30, 40, 45, 60, ...(maxHz >= 90 ? [90] : []), ...(maxHz >= 120 ? [120] : [])];
    const pick = await dialog({
      title: t('Auto-TDP dynamique du jeu'),
      text: t('Ajuste automatiquement les watts de la console en direct pour tenir la cible d’images/s tout en économisant la batterie sur les scènes légères.'),
      buttons: [
        { label: t('Suivre le réglage général') + mark(gameAtdp === null), value: 'general' },
        { label: t('Désactivé pour ce jeu') + mark(gameAtdp === 0), value: 'a0' },
        ...atdpTargets.map(v => ({ label: t('Cible {n} i/s', { n: v }) + mark(gameAtdp === v), value: 'a' + v })),
        { label: t('Retour'), value: null },
      ],
    });
    if (pick) body.autoTdp = pick === 'general' ? null : +pick.slice(1);
  } else if (choice === 'mode') {
    const pick = await dialog({
      title: t('Mode de performance du jeu'),
      buttons: [
        { label: t('Aucun (mode en cours)') + mark(mode === null), value: 'none' },
        ...MODES.map(([v, l]) => ({ label: l + mark(v === mode), value: v })),
        { label: t('Retour'), value: null },
      ],
    });
    if (pick) body.mode = pick === 'none' ? null : pick;
  } else {
    // Limites qui divisent la fréquence de l'écran : rythme régulier ; une ancienne limite qui ne
    // tombe pas juste (45 i/s sur 120 Hz) reste affichée, signalée
    const aligned = stats.limits && stats.limits.length ? stats.limits : [30, 40, 45, 60, 90, 120].map(v => ({ fps: v, hz: null }));
    const list = fps > 0 && !aligned.some(l => l.fps === fps) ? [...aligned, { fps, hz: null, odd: true }].sort((a, b) => a.fps - b.fps) : aligned;
    const pick = await dialog({
      title: t('Limite d’images du jeu'),
      text: t('Chaque limite tombe juste avec l’écran : toutes les images durent le même temps, sans saccade. Moins d’images : moins de chaleur et plus d’autonomie.') + seen,
      buttons: [
        { label: t('Limite générale') + mark(fps === null), value: 'general' },
        { label: t('Sans limite') + mark(fps === 0), value: 'f0' },
        ...list.map(l => ({ label: t('{n} i/s', { n: l.fps }) + (l.odd ? ' · ' + t('irrégulière') : hzNote(l.hz)) + mark(l.fps === fps), value: 'f' + l.fps })),
        { label: t('Retour'), value: null },
      ],
    });
    if (pick) {
      body.fps = pick === 'general' ? null : +pick.slice(1);
      // Fréquence de l'écran pendant le jeu, accordée à la limite (aucune sans limite propre)
      const l = list.find(x => x.fps === body.fps);
      body.refresh = l && l.hz ? l.hz : null;
    }
  }
  if (Object.keys(body).length > 1) {
    try {
      const r = await api.post('/api/game-mode', body);
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      toast(r && Array.isArray(r.cleaned) && r.cleaned.length
        ? t('Réglage enregistré pour {name} (doublons en jeu désactivés)', { name: g.name })
        : t('Réglage enregistré pour {name}', { name: g.name }));
    }
    catch (e) { toast(e.message, { error: true }); return; }
  }
  return gamePerfAdvancedDialog(g);
}

async function paintPerfButton(btn, g, statsPromise = null) {
  if (!btn || !g) return;
  try {
    const [modes, limits, atdpInfo, stats, opti] = await Promise.all([
      api.get('/api/game-mode').catch(() => ({})),
      api.get('/api/game-fps').catch(() => ({})),
      api.get('/api/auto-tdp').catch(() => ({ games: {} })),
      statsPromise || api.get(`/api/game-fps/stats?id=${encodeURIComponent(g.id)}`).catch(() => ({})),
      !g.streamHost && g.installed && g.source !== 'rom' && g.source !== 'kaneplay'
        ? api.get(`/api/upscalers/game?id=${encodeURIComponent(g.id)}`).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!btn.isConnected) return;
    const mode = modes[g.id] || null;
    const fps = Number.isFinite(limits[g.id]) ? limits[g.id] : null;
    const atdpMap = (atdpInfo && atdpInfo.games) || {};
    const atdp = Object.hasOwn(atdpMap, g.id) ? atdpMap[g.id] : null;
    const optiOn = !!(opti && opti.enabled);
    const magOn = !!(opti && opti.magpie && opti.magpie.enabled);
    const fluid = stats && stats.fluidity;
    const parts = [];
    const badge = optiOn ? optiBadge(opti) : '';
    if (stats && stats.preset && PERF_NAMES[stats.preset]) {
      parts.push(PERF_NAMES[stats.preset]);
      if (fluid) parts.push(t('Fluidité ×2'));
      if (badge) parts.push(badge);
      if (magOn) parts.push('Magpie');
    } else {
      if (mode && PERF_NAMES[mode]) parts.push(PERF_NAMES[mode]);
      if (atdp > 0) parts.push(t('Auto-TDP {n} i/s', { n: atdp }));
      if (stats && stats.res && stats.res.size) parts.push(stats.res.size + (stats.res.rsr ? '+RSR' : ''));
      if (stats && stats.cpu && stats.cpu.preset && CPU_PRESET_SHORT[stats.cpu.preset]) parts.push(CPU_PRESET_SHORT[stats.cpu.preset]());
      if (fluid) parts.push(t('Fluidité ×2 ({a})', { a: fluidityTargetText(fluid, null) }));
      else if (fps != null) parts.push(fps === 0 ? t('Sans limite') : t('{n} i/s', { n: fps }));
      if (badge) parts.push(badge);
      if (magOn) parts.push('Magpie');
    }
    const val = btn.querySelector('.btn-perf-txt b');
    if (val) val.textContent = parts.length ? parts.join(' · ') : t('Mode en cours');
    btn.classList.toggle('on', parts.length > 0);
  } catch { /* hôte indisponible */ }
}

const PAD_PRESET_NAMES = {
  default: () => t('Par défaut'),
  nintendo: () => t('Style Nintendo (A↔B, X↔Y)'),
  bumper_jump: () => t('Saut sur gâchette (LB↔A, RB↔B)'),
  southpaw: () => t('Sticks inversés (Gaucher)'),
  swap_triggers: () => t('Échanger gâchettes (LT↔LB, RT↔RB)'),
  custom: () => t('Personnalisé'),
};
const GYRO_MODE_NAMES = {
  off: () => t('Désactivé'),
  lt: () => t('En visant (LT maintenu)'),
  always: () => t('Toujours actif'),
  lb: () => t('Bouton LB maintenu'),
  toggle_rs: () => t('Basculer avec clic droit (R3)'),
};
const REMAP_BUTTONS = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'LS', 'RS', 'BACK', 'START', 'UP', 'DOWN', 'LEFT', 'RIGHT'];

function padModeLabel(g) {
  const mode = g.padMode || 'auto';
  const base = mode === 'direct' ? t('Manettes directes')
    : mode === 'xbox' ? t('Manette Xbox virtuelle')
      : g.autoDirectPads ? t('Automatique (directes)') : t('Automatique');
  const p = g.padProfile;
  if (!p) return base;
  const extras = [];
  if ((p.preset && p.preset !== 'default') || (p.map && Object.keys(p.map).length) || p.swapSticks || p.invertRightY) extras.push(t('Remappé'));
  if (p.gyroMode && p.gyroMode !== 'off') extras.push(t('Gyro'));
  return extras.length ? `${base} · ${extras.join(' + ')}` : base;
}

async function savePadProfile(g, nextProfile) {
  const clean = nextProfile && (
    (nextProfile.preset && nextProfile.preset !== 'default') ||
    (nextProfile.map && Object.keys(nextProfile.map).length > 0) ||
    nextProfile.swapSticks ||
    nextProfile.invertRightY ||
    (nextProfile.gyroMode && nextProfile.gyroMode !== 'off')
  ) ? nextProfile : null;
  await api.post('/api/override', { id: g.id, padProfile: clean });
  g.padProfile = clean;
  native.send('game-pad-profile', { id: g.id, padProfile: clean });
  await lib.load();
  refresh();
}

async function gamePadDialog(g) {
  const cur = g.padMode || 'auto';
  const prof = {
    preset: 'default', swapSticks: false, invertRightY: false,
    gyroMode: 'off', gyroSensitivity: 1.0, gyroInvertX: false, gyroInvertY: false, gyroDeadzone: 1.2,
    ...(g.padProfile || {}),
    map: { ...((g.padProfile && g.padProfile.map) || {}) },
  };
  const mark = on => (on ? ' ✓' : '');
  const mapCount = Object.keys(prof.map).length;
  const presetLabel = (PAD_PRESET_NAMES[prof.preset] || PAD_PRESET_NAMES.default)() + (mapCount ? ` (+${mapCount})` : '');
  const gyroLabel = (GYRO_MODE_NAMES[prof.gyroMode] || GYRO_MODE_NAMES.off)() + (prof.gyroMode !== 'off' ? ` · ${prof.gyroSensitivity}×` : '');
  const modeLabel = cur === 'direct' ? t('Manettes directes') : cur === 'xbox' ? t('Manette Xbox virtuelle') : (g.autoDirectPads ? t('Automatique (manettes directes)') : t('Automatique'));

  const choice = await dialog({
    title: t('Manette & Gyro · {name}', { name: g.name }),
    text: t('Configurez le mode de manette, le remapping des boutons/sticks et le viseur gyroscopique (DualSense, DualShock 4, Switch Pro et capteur intégré ROG Ally) pour ce jeu.'),
    buttons: [
      { label: t('Mode de manette : {a}', { a: modeLabel }), value: 'mode', icon: 'i-gamepad' },
      { label: t('Profil de boutons : {a}', { a: presetLabel }), value: 'preset', icon: 'i-sliders' },
      { label: t('Personnaliser un bouton…') + (mapCount ? ` (${mapCount})` : ''), value: 'custom-btn', icon: 'i-edit' },
      { label: t('Sticks : {a}', { a: [prof.swapSticks ? t('Inversés') : t('Normaux'), prof.invertRightY ? t('Axe Y droit inversé') : null].filter(Boolean).join(' · ') }), value: 'sticks', icon: 'i-gamepad' },
      { label: t('Gyroscope (souris) : {a}', { a: gyroLabel }), value: 'gyro', icon: 'i-bolt' },
      ...(g.padProfile ? [{ label: t('Réinitialiser le profil manette'), value: 'reset', icon: 'i-restart', danger: true }] : []),
      { label: t('Fermer'), value: null },
    ],
  });
  if (!choice) return;

  try {
    if (choice === 'mode') {
      const autoDesc = g.autoDirectPads ? t('Automatique (manettes directes · anti-triche détecté)') : t('Automatique (selon vos réglages généraux)');
      const pick = await dialog({
        title: t('Mode de manette'),
        text: t('Le mode « Manettes directes » coupe la manette Xbox virtuelle et lève HidHide pendant {name}, en remettant votre vraie manette en Joueur 1 (recommandé pour les jeux à anti-triche comme Infinity Nikki).', { name: esc(g.name) }),
        buttons: [
          { label: autoDesc + mark(cur === 'auto'), value: 'auto', icon: 'i-gamepad' },
          { label: t('Manettes directes (sans pilote virtuel)') + mark(cur === 'direct'), value: 'direct', icon: 'i-gamepad' },
          { label: t('Manette Xbox virtuelle (ViGEm + HidHide)') + mark(cur === 'xbox'), value: 'xbox', icon: 'i-gamepad' },
          { label: t('Retour'), value: null },
        ],
      });
      if (pick) {
        await api.post('/api/override', { id: g.id, padMode: pick });
        g.padMode = pick;
        await lib.load();
        refresh();
        toast(t('Réglage enregistré pour {name}', { name: g.name }));
      }
      return gamePadDialog(g);
    }

    if (choice === 'preset') {
      const pick = await dialog({
        title: t('Profil de boutons'),
        text: t('Appliqué automatiquement pendant {name} via la manette virtuelle.', { name: esc(g.name) }),
        buttons: [
          ...['default', 'nintendo', 'bumper_jump', 'southpaw', 'swap_triggers'].map(id => ({
            label: PAD_PRESET_NAMES[id]() + mark(prof.preset === id),
            value: id,
            icon: 'i-sliders',
          })),
          { label: t('Retour'), value: null },
        ],
      });
      if (pick) {
        prof.preset = pick;
        await savePadProfile(g, prof);
        toast(t('Profil de boutons enregistré'));
      }
      return gamePadDialog(g);
    }

    if (choice === 'custom-btn') {
      const src = await dialog({
        title: t('Quel bouton remapper ?'),
        text: mapCount ? t('Remappings actifs : {list}', { list: Object.entries(prof.map).map(([k, v]) => `${k} → ${v}`).join(', ') }) : t('Choisissez le bouton physique à réaffecter pendant ce jeu.'),
        buttons: [
          ...REMAP_BUTTONS.map(b => ({ label: prof.map[b] ? `${b} → ${prof.map[b]}` : b, value: b })),
          ...(mapCount ? [{ label: t('Effacer tous les remappings personnalisés'), value: '__clear', danger: true }] : []),
          { label: t('Retour'), value: null },
        ],
      });
      if (src === '__clear') {
        prof.map = {};
        await savePadProfile(g, prof);
        toast(t('Remappings personnalisés effacés'));
      } else if (src) {
        const dst = await dialog({
          title: t('Réaffecter {btn} vers…', { btn: src }),
          buttons: [
            { label: t('Normal ({btn})', { btn: src }) + mark(!prof.map[src]), value: '__same' },
            ...REMAP_BUTTONS.filter(b => b !== src).map(b => ({ label: b + mark(prof.map[src] === b), value: b })),
            { label: t('Retour'), value: null },
          ],
        });
        if (dst === '__same') delete prof.map[src];
        else if (dst) prof.map[src] = dst;
        if (dst) {
          await savePadProfile(g, prof);
          toast(dst === '__same' ? t('{btn} rétabli', { btn: src }) : t('{a} → {b} enregistré', { a: src, b: dst }));
        }
      }
      return gamePadDialog(g);
    }

    if (choice === 'sticks') {
      const pick = await dialog({
        title: t('Options des sticks'),
        buttons: [
          { label: (prof.swapSticks ? t('Désactiver') : t('Activer')) + ' · ' + t('Échanger stick gauche et stick droit'), value: 'swap' },
          { label: (prof.invertRightY ? t('Désactiver') : t('Activer')) + ' · ' + t('Inverser l’axe Y du stick droit'), value: 'invY' },
          { label: t('Retour'), value: null },
        ],
      });
      if (pick === 'swap') prof.swapSticks = !prof.swapSticks;
      if (pick === 'invY') prof.invertRightY = !prof.invertRightY;
      if (pick) {
        await savePadProfile(g, prof);
        toast(t('Réglage des sticks enregistré'));
      }
      return gamePadDialog(g);
    }

    if (choice === 'gyro') {
      const pick = await dialog({
        title: t('Gyroscope (viseur souris)'),
        text: t('Transforme les mouvements de la manette (DualSense, DualShock 4, Switch Pro) ou de la console (ROG Ally / Ally X) en visée souris fluide en jeu.'),
        buttons: [
          ...['off', 'lt', 'always', 'lb', 'toggle_rs'].map(m => ({
            label: GYRO_MODE_NAMES[m]() + mark(prof.gyroMode === m),
            value: 'm:' + m,
            icon: 'i-bolt',
          })),
          { label: t('Sensibilité : {s}×', { s: prof.gyroSensitivity }), value: 'sens', icon: 'i-sliders' },
          { label: t('Inverser l’axe horizontal (X)') + mark(prof.gyroInvertX), value: 'invX' },
          { label: t('Inverser l’axe vertical (Y)') + mark(prof.gyroInvertY), value: 'invY' },
          { label: t('Retour'), value: null },
        ],
      });
      if (!pick) return gamePadDialog(g);
      if (pick.startsWith('m:')) {
        prof.gyroMode = pick.slice(2);
        await savePadProfile(g, prof);
        toast(t('Gyroscope : {m}', { m: GYRO_MODE_NAMES[prof.gyroMode]() }));
      } else if (pick === 'sens') {
        const sp = await dialog({
          title: t('Sensibilité du gyroscope'),
          buttons: [
            ...[0.5, 0.75, 1.0, 1.4, 2.0, 2.8].map(s => ({ label: `${s}×` + mark(Math.abs(prof.gyroSensitivity - s) < 0.05), value: String(s) })),
            { label: t('Retour'), value: null },
          ],
        });
        if (sp) {
          prof.gyroSensitivity = +sp;
          if (prof.gyroMode === 'off') prof.gyroMode = 'lt';
          await savePadProfile(g, prof);
          toast(t('Sensibilité du gyroscope : {s}×', { s: sp }));
        }
      } else if (pick === 'invX') {
        prof.gyroInvertX = !prof.gyroInvertX;
        await savePadProfile(g, prof);
      } else if (pick === 'invY') {
        prof.gyroInvertY = !prof.gyroInvertY;
        await savePadProfile(g, prof);
      }
      return gamePadDialog(g);
    }

    if (choice === 'reset') {
      await savePadProfile(g, null);
      toast(t('Profil manette réinitialisé'));
    }
  } catch (e) { toast(e.message, { error: true }); }
}

/** Section « Succès » de la fiche : les 6 derniers débloqués et les 6 prochains, puis tout sur demande. */
function achievementsSection(g, r) {
  const box = el('section', 'achievements');
  const pct = Math.round((100 * r.unlocked) / r.total);
  box.append(el('h2', 'row-title', `${esc(t('Succès'))} <small>${esc(t('{a} sur {b} · {p} %', { a: r.unlocked, b: r.total, p: pct }))}</small>`));
  box.append(el('div', 'ach-progress', `<div style="width:${pct}%"></div>`));
  const grid = el('div', 'ach-grid');
  const card = a => {
    const c = el('div', 'ach' + (a.unlocked ? ' on' : ''), `${a.icon ? `<img src="${esc(a.icon)}" alt="" loading="lazy">` : '<span class="ach-ph"></span>'}
      <div><b>${esc(a.hidden ? t('Succès caché') : a.name)}</b><small>${a.unlocked && a.at ? esc(new Date(a.at).toLocaleDateString(locale, { dateStyle: 'medium' })) : esc(a.hidden ? t('Il se dévoile en jouant') : t('À débloquer'))}</small></div>`);
    return nav(c, () => dialog({
      title: a.hidden ? t('Succès caché') : a.name,
      text: (a.hidden ? esc(t('Sa description se dévoile une fois débloqué.')) : esc(a.desc || '')) + (a.unlocked && a.at ? '<br>' + esc(t('Débloqué le {d}', { d: new Date(a.at).toLocaleString(locale, { dateStyle: 'long', timeStyle: 'short' }) })) : ''),
      buttons: [{ label: t('Fermer'), value: null }],
    }), 'ach:' + a.id);
  };
  const show = list => grid.replaceChildren(...list.map(card));
  const first = [...r.list.filter(a => a.unlocked).slice(0, 6), ...r.list.filter(a => !a.unlocked && !a.hidden).slice(0, 6)];
  show(first);
  box.append(grid);
  if (r.total > first.length) {
    const all = nav(el('div', 'ach ach-all', `<span class="ach-ph">${icon('i-grid')}</span><div><b>${esc(t('Tous les succès'))}</b><small>${esc(t('{n} au total', { n: r.total }))}</small></div>`), () => { show(r.list); all.remove(); }, 'ach-all');
    grid.after(all);
  }
  return box;
}

/** Frise des points de reprise visuels d'un jeu RetroArch (captures, reprise directe ou suppression). */
function saveStatesSection(g, list) {
  const box = el('section', 'save-states');
  box.append(el('h2', 'row-title', `${esc(t('Points de reprise'))} <small>${esc(t('{n} disponible(s)', { n: list.length }))}</small>`));
  const row = el('div', 'row states-row');
  const slotLabel = slot => (slot === 'auto' ? t('Reprise auto') : t('Emplacement {n}', { n: slot }));
  for (const s of list) {
    const when = s.mtime ? new Date(s.mtime).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '';
    const card = el('div', 'state-card',
      `<div class="state-thumb">${s.thumb ? `<img src="${esc(s.thumb)}" alt="" loading="lazy">` : icon('i-clock')}<span class="state-badge">${esc(slotLabel(s.slot))}</span></div>` +
      `<div class="state-meta"><b>${esc(slotLabel(s.slot))}</b><small>${esc(when)}</small></div>`);
    nav(card, async () => {
      const choice = await dialog({
        title: slotLabel(s.slot),
        text: when ? esc(when) : esc(g.name),
        buttons: [
          { label: t('Reprendre à ce moment'), value: 'load', icon: 'i-play', primary: true },
          { label: t('Supprimer ce point de reprise'), value: 'delete', icon: 'i-trash', danger: true },
          { label: t('Fermer'), value: null },
        ],
      });
      if (choice === 'load') {
        try {
          await api.post('/api/emu/states/load', { id: g.id, state: s.id });
          launch(g);
        } catch (err) { toast(err.message, { error: true }); }
      } else if (choice === 'delete' && (await confirmDialog(t('Supprimer ce point de reprise ?'), t('Cette sauvegarde d’état sera définitivement effacée.'), t('Supprimer'), true))) {
        try {
          await api.post('/api/emu/states/delete', { id: g.id, state: s.id });
          card.remove();
          if (!row.children.length) box.remove();
          toast(t('Point de reprise supprimé'));
        } catch (err) { toast(err.message, { error: true }); }
      }
    }, 'state:' + s.id);
    row.append(card);
  }
  box.append(row);
  return box;
}

// Fluidité ×2 par jeu (équivalent Windows/ADLX de MAKO Frame Generation) :
// active AFMF 2.1 (profil iGPU Performance sur ROG Ally X) ou Smooth Motion uniquement pendant le jeu,
// cale la limite d'images réelles sur la fenêtre FreeSync VRR (ex. 58×2 → 116 i/s ou 45×2 → 90 i/s),
// évite tout doublon si OptiScaler FG est déjà actif et coupe tout dès le retour aux menus.
async function gameFluidityDialog(g, returnTo = 'perf') {
  const stats = await api.get(`/api/game-fps/stats?id=${encodeURIComponent(g.id)}&limits=1`).catch(() => ({}));
  const cur = stats.fluidity || null;
  const curHz = Number.isFinite(stats.screen) && stats.screen >= 48 ? Math.round(stats.screen) : 120;
  const maxHz = Number.isFinite(stats.maxScreen) && stats.maxScreen >= 48 ? Math.round(stats.maxScreen) : curHz;
  const vrr = !!stats.vrr;
  const hz = vrr && maxHz >= 90 ? Math.max(curHz, maxHz) : curHz;
  const autoOut = vrr && hz >= 90 ? hz - 4 : hz;
  const autoBase = Math.max(30, Math.floor(autoOut / 2));
  const autoTarget = autoBase * 2;
  const mark = on => (on ? ' ✓' : '');
  const backFn = () => (returnTo === 'advanced' ? gamePerfAdvancedDialog(g) : gamePerfDialog(g));

  const canXefg = !!(stats.optiXessEligible && !stats.optiFg);
  let desc;
  if (stats.optiFg) {
    const fgName = stats.optiFgOutput === 'anrfg'
      ? 'Apex Neural FG (ANR)'
      : stats.optiFgOutput === 'fsrfg' ? 'AMD FSR-FG' : 'Intel XeFG + XeLL';
    desc = t('{fg} est actif sur {name} via OptiScaler : KaneMode utilise les vecteurs 3D du jeu avec HUD propre (sans AFMF en doublon) et cale le plafond VRR.', { fg: fgName, name: esc(g.name) });
  } else if (canXefg && !stats.driverFgSupported) {
    desc = t('Votre pilote n’expose pas AFMF / Smooth Motion, mais Intel XeFG + XeLL est prêt sur {name} via OptiScaler (vecteurs 3D + HUD propre).', { name: esc(g.name) });
  } else if (!stats.fluiditySupported && !cur) {
    desc = t('Votre pilote graphique actuel n’expose pas encore AFMF (AMD Radeon) ni Smooth Motion (NVIDIA RTX 40/50). Pour les jeux DirectX 12, vous pouvez injecter Intel XeFG + XeLL via OptiScaler.');
  } else if (stats.fluidityVendor === 'nvidia') {
    desc = t('Double la fluidité uniquement pendant {name} via NVIDIA Smooth Motion + Faible latence, et coupe tout dès le retour dans KaneMode.', { name: esc(g.name) });
  } else {
    desc = t('Double la fluidité uniquement pendant {name} via AMD AFMF 2.1 (profil iGPU Performance + anti-bavure) et coupe tout dès le retour aux menus ou au multitâche. Compatible avec les jeux à anti-triche.', { name: esc(g.name) });
  }

  const canEnable = !!(stats.driverFgSupported || stats.optiFg || cur);
  const fastMode = cur && cur.fastMotion === 'blend' ? 'blend' : 'repeat';
  const pick = await dialog({
    title: t('Fluidité ×2 · {name}', { name: g.name }),
    text: desc,
    buttons: [
      ...(canXefg ? [{
        label: t('Activer Intel XeFG + XeLL (OptiScaler · vecteurs 3D + HUD propre)'),
        value: 'enable-xefg',
        icon: 'i-bolt',
        primary: !canEnable,
      }] : []),
      ...(canEnable ? [
        {
          label: (vrr
            ? t('Adaptatif VRR · {out} i/s (base {base} i/s · recommandé)', { out: autoTarget, base: autoBase })
            : t('Adaptatif · {out} i/s (base {base} i/s · recommandé)', { out: autoTarget, base: autoBase })) + mark(cur && cur.target === 'auto'),
          value: 't:auto',
          icon: 'i-bolt',
          primary: !cur || cur.target === 'auto',
        },
        ...(hz >= 85 ? [{
          label: t('Équilibré · 90 i/s (base 45 i/s · autonomie & fraîcheur)') + mark(cur && cur.target === 90),
          value: 't:90',
          icon: 'i-battery',
        }] : []),
        {
          label: t('Maximum sans plafond (FPS libres ×2 + Anti-Lag)') + mark(cur && cur.target === 0),
          value: 't:0',
          icon: 'i-bolt',
        },
        ...(cur && stats.afmf21 && !stats.optiFg ? [{
          label: t('Mouvements rapides : {a}', { a: fastMode === 'blend' ? t('Fondu fluide') : t('Anti-bavure net (recommandé)') }),
          value: 'toggle-fast',
          icon: 'i-sliders',
        }] : []),
        ...(stats.optiFg ? [{
          label: t('Réglages OptiScaler (XeSS / XeFG / FSR 4)…'),
          value: 'open-opti',
          icon: 'i-sliders',
        }] : []),
        ...(cur ? [{ label: t('Désactiver Fluidité ×2 pour ce jeu'), value: 'off', icon: 'i-trash', danger: true }] : []),
      ] : (!canXefg ? [
        { label: t('Ouvrir OptiScaler (Intel XeSS + XeFG)…'), value: 'open-opti', icon: 'i-bolt', primary: true },
      ] : [])),
      { label: t('Retour'), value: null },
    ],
  });
  if (!pick) return backFn();
  if (pick === 'open-opti') return gameUpscalerDialog(g);
  if (pick === 'enable-xefg') {
    try {
      const optiRes = await api.post('/api/upscalers/game', { id: g.id, action: 'enable', engine: 'xess', preset: 'performance', fg: true });
      const nextFluid = cur || { target: 'auto', fastMotion: 'repeat', searchMode: 'auto' };
      await api.post('/api/game-mode', { id: g.id, fluidity: nextFluid });
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      toast(t('{engine} activé avec Fluidité ×2 pour {name}', { engine: optiBadge(optiRes) || 'XeSS + XeFG', name: g.name }));
    } catch (e) {
      toast(e.message, { error: true });
    }
    return gameFluidityDialog(g, returnTo);
  }

  try {
    let next = null;
    if (pick === 'off') {
      next = null;
    } else if (pick === 'toggle-fast') {
      next = { ...(cur || { target: 'auto' }), fastMotion: fastMode === 'blend' ? 'repeat' : 'blend' };
    } else if (pick.startsWith('t:')) {
      const rawT = pick.slice(2);
      const target = rawT === 'auto' ? 'auto' : +rawT;
      next = { target, fastMotion: fastMode, searchMode: (cur && cur.searchMode) || 'auto' };
    }
    await api.post('/api/game-mode', { id: g.id, fluidity: next });
    paintPerfButton($('#page-game [data-key="game-perf"]'), g);
    if (!next) {
      toast(t('Fluidité ×2 désactivée pour {name}', { name: g.name }));
    } else if (pick === 'toggle-fast') {
      toast(t('Mouvements rapides : {a}', { a: next.fastMotion === 'blend' ? t('Fondu fluide') : t('Anti-bavure net') }));
      return gameFluidityDialog(g, returnTo);
    } else {
      toast(t('Fluidité ×2 ({a}) activée pour {name}', { a: fluidityTargetText(next, { targetFps: autoTarget }), name: g.name }));
    }
  } catch (e) {
    toast(e.message, { error: true });
  }
  return backFn();
}

// Mise à l'échelle 100 % pilotée par KaneMode : OptiScaler (FSR 3.1 / XeSS + FG) ou Magpie auto silencieux
async function gameUpscalerDialog(g) {
  const st = await api.get(`/api/upscalers/game?id=${encodeURIComponent(g.id)}`).catch(() => null);
  if (!st || !st.supported) {
    toast(t('Dossier exécutable introuvable pour ce jeu'), { error: true });
    return;
  }
  const mag = st.magpie || {};
  const mark = on => (on ? ' ✓' : '');
  const activeDesc = [];
  if (st.enabled) activeDesc.push(t('OptiScaler actif ({engine} · {proxy}, touche Inser en jeu)', { engine: esc(optiBadge(st) || 'XeSS'), proxy: esc(st.proxy) }));
  if (mag.enabled) activeDesc.push(t('Magpie auto actif ({mode} · démarre en silence au lancement)', { mode: esc(MAGPIE_MODE_LABELS[mag.mode] || 'FSR 1') }));

  const engine = await dialog({
    title: t('Mise à l’échelle · {name}', { name: g.name }),
    text: activeDesc.length
      ? activeDesc.join('<br>')
      : t('Tout est configuré et activé automatiquement par KaneMode (aucun logiciel externe à ouvrir).'),
    buttons: [
      { label: t('OptiScaler · Intel XeSS / ANR & FSR 4 Lite') + mark(st.enabled), value: 'opti', icon: 'i-bolt', primary: !mag.enabled },
      { label: t('Magpie auto · Upscaling plein écran silencieux') + mark(mag.enabled), value: 'magpie', icon: 'i-view' },
      ...(st.enabled || mag.enabled ? [{ label: t('Tout désactiver (Automatique)'), value: 'off-all', icon: 'i-trash', danger: true }] : []),
      { label: t('Fermer'), value: null },
    ],
  });
  if (!engine) return;
  try {
    if (engine === 'off-all') {
      if (st.enabled) await api.post('/api/upscalers/game', { id: g.id, action: 'disable' });
      if (mag.enabled) await api.post('/api/upscalers/game', { id: g.id, tool: 'magpie', action: 'disable' });
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      toast(t('Mise à l’échelle remise en automatique pour {name}', { name: g.name }));
      return;
    }
    if (engine === 'magpie') {
      if (!mag.installed) {
        const goInstall = await confirmDialog(
          t('Installer Magpie ?'),
          t('Magpie est gratuit et open-source (GitHub officiel). KaneMode écrit automatiquement son profil et le lance en silence au démarrage du jeu (sans fenêtre à ouvrir).'),
          t('Installer'),
        );
        if (!goInstall) return;
        toast(t('Téléchargement de Magpie…'));
        await api.post('/api/upscalers/install', { tool: 'magpie' });
        toast(t('Magpie installé'));
        return gameUpscalerDialog(g);
      }
      const mPick = await dialog({
        title: t('Magpie auto · {name}', { name: g.name }),
        text: t('Choisissez le filtre d’upscaling (sans génération d’images) : KaneMode démarre Magpie en silence et met le jeu à l’échelle automatiquement.'),
        buttons: [
          { label: t('AMD FSR 1 (recommandé · net et polyvalent)') + mark(mag.enabled && mag.mode === 'fsr'), value: 'fsr', primary: true },
          { label: t('NVIDIA NIS (netteté marquée)') + mark(mag.enabled && mag.mode === 'nis'), value: 'nis' },
          { label: t('Lanczos (jeux rétro et interfaces fines)') + mark(mag.enabled && mag.mode === 'lanczos'), value: 'lanczos' },
          { label: t('Anime4K (jeux 2D et style animé)') + mark(mag.enabled && mag.mode === 'anime4k'), value: 'anime4k' },
          ...(mag.enabled ? [{ label: t('Désactiver Magpie pour ce jeu'), value: 'off', icon: 'i-trash', danger: true }] : []),
          { label: t('Retour'), value: null },
        ],
      });
      if (!mPick) return gameUpscalerDialog(g);
      if (mPick === 'off') {
        await api.post('/api/upscalers/game', { id: g.id, tool: 'magpie', action: 'disable' });
        paintPerfButton($('#page-game [data-key="game-perf"]'), g);
        toast(t('Magpie désactivé pour {name}', { name: g.name }));
      } else {
        await api.post('/api/upscalers/game', { id: g.id, tool: 'magpie', action: 'enable', mode: mPick });
        paintPerfButton($('#page-game [data-key="game-perf"]'), g);
        toast(t('Magpie auto ({mode}) activé pour {name}', { mode: MAGPIE_MODE_LABELS[mPick] || mPick, name: g.name }));
      }
      return;
    }
    if (!st.optiReady && !st.anrReady) {
      const goInstall = await confirmDialog(
        t('Installer OptiScaler ?'),
        t('OptiScaler est gratuit et open-source (GitHub officiel). Il permet d’injecter Intel XeSS / XeFG + XeLL et AMD FSR 4 Lite jeu par jeu sur AMD et NVIDIA.'),
        t('Installer'),
      );
      if (!goInstall) return;
      toast(t('Téléchargement d’OptiScaler…'));
      await api.post('/api/upscalers/install', { tool: 'optiscaler' });
      toast(t('OptiScaler installé'));
      return gameUpscalerDialog(g);
    }
    const curEngine = st.enabled ? (st.engine || 'xess') : '';
    const cur = st.enabled ? `${curEngine}:${st.preset}:${st.fg ? 'fg' : 'nofg'}` : 'off';
    const xefgHint = st.optiReady && !st.xefgReady
      ? '<br>' + t('Votre copie d’OptiScaler date d’avant v0.9.5 : mettez-la à jour ci-dessous pour activer Intel XeFG + XeLL.')
      : '';
    const pick = await dialog({
      title: t('OptiScaler & ANR · {name}', { name: g.name }),
      text: (st.enabled
        ? t('Actif dans ce jeu ({engine} · {proxy}) · touche Inser en jeu pour ouvrir le menu OptiScaler.', { engine: esc(optiBadge(st) || 'XeSS'), proxy: esc(st.proxy) })
        : t('Choisissez un moteur : Intel XeSS + XeFG ou Apex Neural Rendering (ANR SR + RR + FG, sans FSR) sur AMD (ROG Ally X) et NVIDIA. Réversible en un clic.')) + xefgHint,
      buttons: [
        ...(st.optiReady && !st.xefgReady ? [{ label: t('Mettre à jour OptiScaler (Intel XeSS / XeFG + XeLL)'), value: 'update-opti', icon: 'i-download2' }] : []),
        { label: t('Intel XeSS + XeFG & XeLL (recommandé · 50 % + ×2)') + mark(cur === 'xess:performance:fg'), value: 'xess:performance:fg', primary: curEngine !== 'anr' },
        { label: t('Intel XeSS seul · Qualité (upscaling net · 67 %)') + mark(cur === 'xess:quality:nofg'), value: 'xess:quality:nofg' },
        { label: t('Intel XeSS Ultra Perf + XeFG (max IPS · 33 % + ×2)') + mark(cur === 'xess:ultra:fg'), value: 'xess:ultra:fg' },
        { label: t('Apex Neural · ANR SR + RR + FG (50 % + ×2 · coupe FSR)') + mark(cur === 'anr:performance:fg'), value: 'anr:performance:fg', primary: curEngine === 'anr' },
        { label: t('Apex Neural · ANR SR + RR seul · Qualité (67 % · sans FG, coupe FSR)') + mark(cur === 'anr:quality:nofg'), value: 'anr:quality:nofg' },
        { label: t('AMD FSR 4 Lite (APU) + FSR-FG (secours · 50 % + ×2)') + mark(cur === 'fsr4:performance:fg'), value: 'fsr4:performance:fg' },
        { label: t('AMD FSR 4 Lite seul (secours sans Frame Gen · 67 %)') + mark(cur === 'fsr4:quality:nofg'), value: 'fsr4:quality:nofg' },
        ...(st.enabled ? [{ label: t('Désactiver et nettoyer les fichiers'), value: 'off', icon: 'i-trash', danger: true }] : []),
        { label: t('Retour'), value: null },
      ],
    });
    if (!pick) return gameUpscalerDialog(g);
    if (pick === 'update-opti') {
      toast(t('Mise à jour d’OptiScaler…'));
      await api.post('/api/upscalers/install', { tool: 'optiscaler' });
      toast(t('OptiScaler mis à jour (Intel XeSS + XeFG prêts)'));
      return gameUpscalerDialog(g);
    }
    if (pick === 'off') {
      await api.post('/api/upscalers/game', { id: g.id, action: 'disable' });
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      toast(t('OptiScaler retiré de {name}', { name: g.name }));
    } else {
      const [optiEngine, preset, fgMode] = pick.split(':');
      if (optiEngine === 'anr' && !st.anrReady) {
        busy(t('Téléchargement d’Apex Neural Rendering (ANR)…'));
        try {
          await api.post('/api/upscalers/install', { tool: 'anr' });
        } finally {
          busy(null);
        }
      } else if (optiEngine !== 'anr' && !st.optiReady) {
        busy(t('Téléchargement d’OptiScaler depuis GitHub…'));
        try {
          await api.post('/api/upscalers/install', { tool: 'optiscaler' });
        } finally {
          busy(null);
        }
      }
      if ((g.autoDirectPads || st.antiCheat) && !st.enabled) {
        const proceed = await confirmDialog(
          t('Anti-triche détecté sur {name}', { name: g.name }),
          t('Ce jeu embarque un anti-triche noyau (AntiCheatExpert) susceptible de bloquer l’injection de DLL OptiScaler. Voulez-vous quand même continuer ?'),
          t('Continuer'),
          true,
        );
        if (!proceed) return;
      }
      const r = await api.post('/api/upscalers/game', {
        id: g.id,
        action: 'enable',
        engine: optiEngine,
        preset,
        fg: fgMode === 'fg',
        force: !!(g.autoDirectPads || st.antiCheat),
      });
      paintPerfButton($('#page-game [data-key="game-perf"]'), g);
      const label = optiBadge(r) || 'OptiScaler';
      toast(r && Array.isArray(r.cleaned) && r.cleaned.length
        ? t('{engine} activé ({proxy}) · doublons en jeu désactivés', { engine: label, proxy: r.proxy || 'DLL' })
        : t('{engine} activé ({proxy}) · menu : Inser', { engine: label, proxy: r.proxy || 'DLL' }));
    }
  } catch (e) { toast(e.message, { error: true }); }
}

// HDR propre à un jeu : suit le réglage général (Paramètres → HDR automatique), toujours ou jamais
async function gameHdrDialog(g) {
  const modes = await api.get('/api/game-hdr').catch(() => ({}));
  const cur = modes[g.id] || null;
  const mark = v => (v === cur ? ' ✓' : '');
  const choice = await dialog({
    title: t('HDR du jeu'),
    text: t('Pendant {name}, Windows passe en HDR puis revient en SDR à la fermeture.', { name: esc(g.name) }),
    buttons: [
      { label: t('Automatique (réglage général)') + mark(null), value: 'auto' },
      { label: t('Toujours en HDR') + mark('on'), value: 'on' },
      { label: t('Jamais en HDR') + mark('off'), value: 'off' },
      { label: t('Fermer'), value: null },
    ],
  });
  if (!choice) return;
  const mode = choice === 'auto' ? null : choice;
  try {
    await api.post('/api/game-hdr', { id: g.id, mode });
    toast(mode === 'on' ? t('{name} passera toujours en HDR', { name: g.name }) : mode === 'off' ? t('{name} restera en SDR', { name: g.name }) : t('{name} suit le réglage général', { name: g.name }));
  } catch (e) { toast(e.message, { error: true }); }
}

export async function moveGameStorageDialog(g, onStarted = null) {
  const drives = await api.get('/api/storage').catch(() => []);
  const srcDrive = g.installDir ? String(g.installDir).slice(0, 2).toUpperCase() : null;
  const others = (Array.isArray(drives) ? drives : []).filter(d => d.letter && d.letter.toUpperCase() !== srcDrive);
  if (!others.length) {
    toast(t('Un seul disque est disponible sur ce PC'), { error: true });
    return false;
  }
  const size = Number(g.sizeOnDisk || g.size) || 0;
  const need = size + 512 * 1024 * 1024;
  const pick = await dialog({
    title: t('Déplacer « {name} »', { name: g.name }),
    text: t('Disque actuel : <b>{src}</b>{sz}. KaneMode copie d’abord tous les fichiers, vérifie la taille exacte, puis met à jour le lien (natif pour Steam, jonction NTFS transparente pour les autres boutiques) avant de libérer l’espace.', { src: esc(srcDrive || '?'), sz: size ? ` (${fmt.size(size)})` : '' }),
    buttons: [
      ...others.map(d => ({
        label: t('Vers le disque {letter} · {free} libres{warn}', { letter: d.letter, free: fmt.gb(d.free), warn: d.free < need ? t(' (espace insuffisant)') : '' }),
        value: d.letter,
        icon: 'i-drive',
        primary: d.free >= need,
      })),
      { label: t('Annuler'), value: null },
    ],
  });
  if (!pick) return false;
  const target = others.find(d => d.letter === pick);
  if (target && target.free < need) {
    toast(t('Espace insuffisant sur le disque {letter}', { letter: pick }), { error: true });
    return false;
  }
  try {
    const r = await api.post('/api/storage/move', { id: g.id, targetDrive: pick });
    toast(t('Déplacement de {name} vers {letter} lancé · suivi dans Paramètres → Stockage', { name: g.name, letter: pick }), { notify: true });
    if (onStarted) onStarted(r.job);
    return true;
  } catch (e) {
    toast(e.message, { error: true });
    return false;
  }
}

async function gameMusicDialog(g) {
  const info = await api.get(`/api/game-music?id=${encodeURIComponent(g.id)}`).catch(() => ({ available: false }));
  const status = info.available
    ? (info.source === 'custom' ? t('Piste personnalisée : {name}', { name: info.name }) : t('Bande-son détectée : {name}', { name: info.name }))
    : t('Aucune musique définie pour ce jeu (vous pouvez choisir un fichier .mp3, .wav, .ogg, .m4a ou .flac).');
  const choice = await dialog({
    title: t('Musique · {name}', { name: g.name }),
    text: esc(status),
    buttons: [
      { label: t('Choisir un fichier audio sur le disque…'), value: 'pick', icon: 'i-music', primary: true },
      ...(info.available ? [{ label: isGameMusicMuted() ? t('Rétablir le son sur la fiche') : t('Couper le son sur la fiche'), value: 'mute', icon: 'i-volume' }] : []),
      ...(info.customPath ? [{ label: t('Retirer la piste personnalisée'), value: 'clear', icon: 'i-trash', danger: true }] : []),
      { label: t('Fermer'), value: null },
    ],
  });
  if (!choice) return;
  if (choice === 'mute') {
    const m = toggleMuteGameMusic();
    const btn = $('#page-game [data-key="music-mute"]');
    if (btn) btn.classList.toggle('on', !m);
    toast(m ? t('Musique de fiche coupée') : t('Musique de fiche rétablie'));
    return;
  }
  if (choice === 'clear') {
    await api.post('/api/game-music', { id: g.id, path: null });
    await playGameMusic(g.id);
    toast(t('Piste personnalisée retirée'));
    refresh();
    return;
  }
  if (choice === 'pick') {
    const file = await pickFile('audio', t('Choisir une musique pour {name}', { name: g.name }));
    if (!file) return;
    try {
      await api.post('/api/game-music', { id: g.id, path: file });
      await playGameMusic(g.id);
      toast(t('Musique enregistrée pour {name}', { name: g.name }));
      refresh();
    } catch (e) { toast(e.message, { error: true }); }
  }
}

export async function deleteCustom(g) {
  if (!(await confirmDialog(t('Supprimer « {name} » ?', { name: g.name }), t('L’entrée est retirée de la bibliothèque. Le programme lui-même n’est pas désinstallé.'), t('Supprimer'), true))) return false;
  await api.del('/api/custom?id=' + encodeURIComponent(g.id));
  await lib.load();
  toast(t('{name} supprimé', { name: g.name }));
  if (currentPage().id === 'game' || currentPage().id === 'details') back();
  return true;
}

// ---------- Page ----------
const gameShoulder = k => { const s = el('span', 'shoulder', glyph(k)); s.dataset.glyph = k; return s; };

definePage('game', {
  libBound: true,
  render({ id }) {
    const root = this.el;
    const g = this.g = lib.byId(id);
    this.tab = 'overview';
    this.tabsList = ['overview', 'info'];
    if (!g) { root.innerHTML = t('<div class="empty" style="padding-top:120px">Cet élément n’existe plus.</div>'); return; }
    const src = sourceOf(g.source);
    const m = g.meta || {};
    if (g.installed && !g.streamHost) prepareWallpaper(g);

    const sticky = el('div', 'game-sticky',
      `<span class="gs-title">${esc(g.name)}</span><span class="pill src" style="--src:${src.color}">${esc(src.label)}</span>`);
    const hero = el('div', 'game-hero');
    hero.append(art(g, [g.art.hero, g.art.header], { showName: false }));
    const heroImg = hero.querySelector(':scope > img');
    if (heroImg) Object.assign(heroImg.style, { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' });
    const title = el('h1', 'game-logo');
    title.textContent = g.name;
    hero.append(title);
    if (g.art.logo) {
      const logo = new Image();
      logo.className = 'game-logo';
      logo.alt = g.name;
      logo.onload = () => title.replaceWith(logo);
      logo.src = g.art.logo;
    }

    const bar = el('div', 'game-bar');
    const noEmu = g.source === 'rom' && !g.demo && !g.launch;
    queryGame(g);
    const isRunning = running.has(g.id);
    const label = g.demo ? t('DÉMO') : noEmu ? t('ÉMULATEUR MANQUANT') : isRunning ? 'REPRENDRE' : g.installing ? t('INSTALLATION EN COURS') : !g.installed ? g.canInstall === false ? t('INSTALLATION INDISPONIBLE') : t('INSTALLER') : g.streamHost ? 'STREAMER' : g.type === 'app' ? t('LANCER') : 'JOUER';
    const play = el('div', 'btn-play' + (g.demo || noEmu || (!g.installed && g.canInstall === false) ? ' disabled' : isRunning ? ' running' : !g.installed ? ' install' : ''), `${icon(!g.installed && !noEmu ? 'i-download2' : 'i-play')}${label}`);
    nav(play, () => (noEmu ? go('emulation') : isRunning ? resumeGame(g) : launch(g)), 'play');
    play.dataset.autofocus = '';
    // Jeu en cours : l'arrêter (fermeture propre, puis forcée s'il ne répond pas)
    const stop = isRunning ? nav(el('div', 'btn-icon stop', icon('i-power')), () => stopGame(g), 'stop') : null;
    if (stop) stop.title = t('Arrêter le jeu');
    const fav = el('div', 'btn-icon' + (favs.has(g.id) ? ' on' : ''), icon('i-star'));
    fav.title = t('Favori');
    nav(fav, () => toggleFav(g), 'fav');
    const more = el('div', 'btn-icon', icon('i-gear'));
    more.title = t('Propriétés');
    nav(more, () => options(g), 'more');
    const musicBtn = !g.demo ? el('div', 'btn-icon' + (!isGameMusicMuted() ? ' on' : ''), icon('i-music')) : null;
    if (musicBtn) {
      musicBtn.hidden = true;
      musicBtn.title = t('Musique de la fiche');
      nav(musicBtn, () => {
        const m = toggleMuteGameMusic();
        musicBtn.classList.toggle('on', !m);
        toast(m ? t('Musique coupée') : t('Musique rétablie'));
      }, 'music-mute');
    }
    // Requête /api/game-fps/stats partagée entre le bouton performance et le bandeau de stats (évite un doublon)
    const fpsStatsPromise = !g.demo && !g.streamHost && g.type !== 'app'
      ? api.get(`/api/game-fps/stats?id=${encodeURIComponent(g.id)}`).catch(() => ({}))
      : null;
    // Mode de performance par jeu placé directement sur la fiche, juste après l'engrenage des paramètres
    const perfBtn = !g.demo && g.type === 'game'
      ? el('div', 'btn-perf', `${icon('i-bolt')}<span class="btn-perf-txt"><small>${esc(t('Mode performance'))}</small><b>${esc(t('Mode en cours'))}</b></span>`)
      : null;
    if (perfBtn) {
      perfBtn.title = t('Performance du jeu');
      nav(perfBtn, () => gamePerfDialog(g), 'game-perf');
      paintPerfButton(perfBtn, g, fpsStatsPromise);
    }
    const stat = (label, value) => `<div class="stat"><small>${label}</small><b>${value}</b></div>`;
    const padStat = m.controller ? stat(t('Manette'), `<span class="pill pad ${m.controller === 'full' ? 'full' : 'part'}">${icon('i-gamepad')}${esc(m.controller === 'full' ? t('Compatible manette') : t('Compatibilité partielle'))}</span>`) : '';
    const stats = el('div', 'stats',
      stat(t('Dernière session'), fmt.played(g.lastPlayed)) +
      (g.playtime ? stat(t('Temps de jeu'), fmt.playtime(g.playtime)) : '') +
      (g.playCount ? stat(t('Lancements'), g.playCount) : '') +
      (g.sizeOnDisk ? stat(t('Taille'), fmt.size(g.sizeOnDisk)) : '') +
      (g.streamHost ? stat(t('Streaming'), t('Streaming · {host}', { host: esc(g.streamHost) })) : '') +
      (g.systemName ? stat(t('Console'), esc(g.systemName) + (g.region ? ` · ${esc(g.region)}` : '')) : '') +
      (g.source === 'rom' ? stat(t('Émulateur'), g.emulator ? esc(g.emulator + (g.core ? ` (${g.core})` : '')) : t('<span style="color:#ff9a9d">Non trouvé</span>')) : '') +
      padStat +
      stat(t('Boutique'), `<span class="pill src" style="--src:${src.color}">${esc(src.label)}${g.shortcut ? t(' · non-Steam') : ''}</span>`));
    bar.append(...[play, stop, fav, more, perfBtn, stats].filter(Boolean));
    if (musicBtn) stats.before(musicBtn);
    if (isRunning) stats.insertAdjacentHTML('afterbegin', stat(t('État'), t('<span class="now-playing">En cours</span>')));

    // Barre d'onglets façon SteamOS (LB / RB) : Aperçu affiche tout par défaut ; les onglets filtrent
    const tabsBar = el('div', 'game-tabs');
    const tabsStrip = el('div', 'game-tabs-strip');
    tabsBar.append(gameShoulder('lb'), tabsStrip, gameShoulder('rb'));
    const slots = { states: el('div', 'game-slot'), ach: el('div', 'game-slot'), about: el('div', 'game-slot'), links: el('div', 'game-slot') };
    slots.states.dataset.slot = 'states';
    slots.ach.dataset.slot = 'ach';
    slots.about.dataset.slot = 'info';
    slots.links.dataset.slot = 'info';

    const paintTabs = () => {
      const defs = [
        ['overview', 'i-home', t('Aperçu')],
        ...(slots.states.childElementCount ? [['states', 'i-clock', t('Points de reprise')]] : []),
        ...(slots.ach.childElementCount ? [['ach', 'i-trophy', t('Succès')]] : []),
        ['info', 'i-info', t('Informations')],
      ];
      this.tabsList = defs.map(d => d[0]);
      if (!this.tabsList.includes(this.tab)) this.tab = 'overview';
      tabsStrip.replaceChildren(...defs.map(([tid, ic, lbl]) => {
        const b = el('div', 'gtab' + (tid === this.tab ? ' active' : ''), `${icon(ic)}<span>${esc(lbl)}</span>`);
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(tid === this.tab));
        return nav(b, () => this.setTab(tid, true), 'gtab:' + tid);
      }));
      this.applyTabVisibility();
      renderHints();
    };

    this.applyTabVisibility = () => {
      const cur = this.tab;
      slots.states.hidden = !(cur === 'overview' || cur === 'states');
      slots.ach.hidden = !(cur === 'overview' || cur === 'ach');
      slots.about.hidden = !(cur === 'overview' || cur === 'info');
      slots.links.hidden = !(cur === 'overview' || cur === 'info');
    };

    this.setTab = (tid, keepFocus = false) => {
      if (tid === this.tab) return;
      this.tab = tid;
      tabsStrip.querySelectorAll('.gtab').forEach(b => {
        const on = b.dataset.key === 'gtab:' + tid;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      this.applyTabVisibility();
      if (keepFocus) focusIn(tabsStrip, 'gtab:' + tid, { scroll: false });
    };

    if (this._stickyObs) { this._stickyObs.disconnect(); this._stickyObs = null; }
    root.replaceChildren(sticky, hero, bar, tabsBar, slots.states, slots.ach, slots.about, slots.links);
    // IntersectionObserver au lieu de onscroll + hero.offsetHeight (zéro travail JS ni reflow pendant le défilement)
    this._stickyObs = new IntersectionObserver(entries => {
      const entry = entries[0];
      if (!entry) return;
      sticky.classList.toggle('show', !entry.isIntersecting && root.scrollTop > 120);
    }, { root, rootMargin: '-40px 0px 0px 0px', threshold: 0 });
    this._stickyObs.observe(hero);

    // Succès Steam (cache de Steam sur ce PC) : progression, derniers débloqués, prochains à débloquer
    if (g.steamAppId) api.get(`/api/achievements?id=${encodeURIComponent(g.id)}`).then(r => {
      if (r && r.total && this.g === g) { slots.ach.replaceChildren(achievementsSection(g, r)); paintTabs(); }
    }).catch(() => {});
    // Points de reprise visuels (RetroArch) : captures et reprise directe à l'emplacement choisi
    if (g.source === 'rom' && g.emulatorId === 'retroarch' && !g.demo) {
      api.get(`/api/emu/states?id=${encodeURIComponent(g.id)}`).then(r => {
        if (r && Array.isArray(r.states) && r.states.length && this.g === g) { slots.states.replaceChildren(saveStatesSection(g, r.states)); paintTabs(); }
      }).catch(() => {});
    }
    // Images/s mesurées sur cette console (pilote AMD), comme les moyennes des joueurs Steam Deck
    if (fpsStatsPromise) fpsStatsPromise.then(r => {
      const top = r && r.modes && r.modes[0];
      if (top && this.g === g) stats.insertAdjacentHTML('beforeend', stat(t('Images/s sur cette console'), esc(t('{n} i/s en {mode}', { n: top.avg, mode: PERF_NAMES[top.mode] || top.mode }))));
    }).catch(() => {});

    if (m.description || (m.genres && m.genres.length) || g.demo) {
      slots.about.append(el('h2', 'row-title', t('À propos')));
      const about = el('div', 'about');
      const facts = [
        m.developers && m.developers.length && [t('Développeur'), m.developers.join(', ')],
        m.publishers && m.publishers.length && [t('Éditeur'), m.publishers.join(', ')],
        m.release && [t('Sortie'), m.release],
        m.controller && [t('Manette'), m.controller === 'full' ? t('Compatible manette') : t('Compatibilité partielle')],
        m.metacritic && [t('Metacritic'), `<span class="score">${m.metacritic}</span>`],
      ].filter(Boolean);
      about.innerHTML = `<div>
          <p>${esc(m.description || (g.demo ? t('Entrée de démonstration : elle montre comment un jeu de cette boutique apparaîtrait dans la bibliothèque.') : ''))}</p>
          ${m.genres && m.genres.length ? `<div class="chips">${m.genres.map(x => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : ''}
        </div>
        <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${k === 'Metacritic' ? v : esc(v)}</dd>`).join('')}</dl>`;
      slots.about.append(about);
    }

    const links = el('div', 'link-row');
    const link = (iconId, label, sub, act, key, cls = '') => {
      const l = el('div', 'link ' + cls, `${icon(iconId)}<div><span>${esc(label)}</span><small>${esc(sub)}</small></div>`);
      links.append(nav(l, act, key));
    };
    if (g.installDir && !g.demo) link('i-folder', t('Fichiers locaux'), g.installDir, () => openThing(g, 'folder', t('Ouverture du dossier…')), 'folder');
    if (m.steamId && !g.demo) link('i-store', t('Page du magasin'), t('Boutique Steam : actualités, DLC, avis'), () => openThing(g, 'store', t('Ouverture de la boutique Steam…')), 'store');
    const launcher = lib.launcher(g.source);
    if (launcher && launcher.installed && !g.demo) link('i-open', t('Ouvrir {name}', { name: launcher.name }), t('Lanceur de la boutique'), () => openLauncher(launcher), 'launcher');
    if (!g.demo) link('i-image', t('Visuels'), g.customArt && g.customArt.length ? t('Personnalisés · SteamGridDB ou image perso') : t('SteamGridDB ou image perso'), () => go('artpicker', { id: g.id }), 'art');
    link('i-collection', t('Collections'), (lib.collections.filter(c => c.ids.includes(g.id)).map(c => c.name).join(', ')) || t('Ranger ce jeu dans une collection'), () => collectionsDialog(g), 'collections');
    if (g.source === 'custom' && !g.demo) {
      link('i-edit', t('Modifier'), t('Nom, type, jaquette, arguments'), () => go('details', { editId: g.id, nonce: Math.random() }), 'edit');
      if (!g.installed && !g.removed) link('i-trash', t('Supprimer'), t('Retirer de la bibliothèque'), () => deleteCustom(g), 'delete', 'danger');
    }
    if (g.removed || (g.installed && !g.demo && !g.streamHost && g.source !== 'kaneplay')) link('i-trash', g.removed ? t('Restaurer dans la bibliothèque') : t('Supprimer de la bibliothèque'), t('Le jeu reste installé sur cette machine'), () => removeFromLibrary(g), 'remove-library', g.removed ? '' : 'danger');
    if (links.children.length) {
      slots.links.append(el('h2', 'row-title', t('Raccourcis')), links);
    }
    if (g.launch && g.source === 'custom') {
      slots.links.append(el('div', 'empty', t('Cible : {a} {b}', { a: esc(g.launch.target), b: esc(g.launch.args || '') })));
    }
    if (g.romPath) slots.links.append(el('div', 'empty', `ROM : ${esc(g.romPath)}`));
    paintTabs();
    setBackground(heroUrl(g));
    if (!g.demo) {
      playGameMusic(g.id).then(info => {
        if (musicBtn && musicBtn.isConnected && this.g === g) {
          musicBtn.hidden = !(info && info.available);
        }
      }).catch(() => {});
    } else {
      stopGameMusic();
    }
  },
  leave() {
    if (this._stickyObs) { this._stickyObs.disconnect(); this._stickyObs = null; }
    stopGameMusic();
  },
  hints() {
    const tabs = this.tabsList && this.tabsList.length > 1 ? [[['lb', 'rb'], t('<span class="label-long">Onglets</span>')]] : [];
    return [...tabs, ['x', t('Favori')], ['a', t('Sélectionner')], ['b', t('Retour')]];
  },
  button(k) {
    if (k === 'x' && this.g) { toggleFav(this.g); return true; }
    if ((k === 'lb' || k === 'rb') && this.tabsList && this.tabsList.length > 1) {
      const i = this.tabsList.indexOf(this.tab);
      const next = this.tabsList[(Math.max(0, i) + (k === 'rb' ? 1 : -1) + this.tabsList.length) % this.tabsList.length];
      sfx('move');
      this.setTab(next, !!this.el.querySelector('.gtab.focused'));
      return true;
    }
    return false;
  },
});
