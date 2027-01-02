// Paramètres, organisés comme SteamOS : catégories à gauche, réglages à droite.
import { t, tn, tx, locale, LANGS, lang } from '../i18n.js';
import { el, esc, icon, api, lib, settings, saveSettings, effectiveSettings, setAppearance, sourceOf, toast, busy, fmt, native, mergeOrder, sfx, on, isUiPaused } from '../core.js';
import { definePage, nav, padLive, mouseDiagnostic, focusIn, go, focused, setFocus, renderHints, refresh, narrowSettingsMq } from '../nav.js';
import { segmented, switchRow, openKeyboard, confirmDialog, dialog } from '../widgets.js';
import { pickFile } from './add.js';
import { openGame, openStreaming, moveGameStorageDialog } from './game.js';
import { playBoot, chime } from '../boot.js';
import { sleepNow } from '../power.js';
import { showScreensaver } from '../screensaver.js';
import { QAM_SECTIONS, PERF_MODES } from '../qam.js';
import { HOME_ROWS } from './home.js';
import { renderPersonalization, ambienceNames } from '../personalization-settings.js';
import { AMBIENCES } from '../personalization.js';
import { renderDolby } from '../dolby-settings.js';
import { showWhatsNew } from '../whatsnew.js';
import { renderAccounts } from '../accounts-settings.js';
import { renderShortcutsView } from '../pad-shortcuts-view.js';

// Thèmes prêts : plusieurs réglages d'Apparence d'un coup (chacun reste modifiable ensuite)
const THEMES = [
  ['classic', t('Classique'), { accent: '#1a9fff', background: 'art', corners: 'soft', cardSize: 'm', solidPanels: false, font: 'segoe' }],
  ['neon', t('Néon'), { accent: '#ff4d8d', background: 'gradient', corners: 'round', cardSize: 'm', solidPanels: false, font: 'segoe' }],
  ['minimal', t('Minimal'), { accent: '#e6e9ee', background: 'dark', corners: 'square', cardSize: 's', solidPanels: true, font: 'system' }],
  ['retro', t('Rétro'), { accent: '#ff8a3d', background: 'dark', corners: 'square', cardSize: 'l', solidPanels: true, font: 'segoe' }],
  ['nature', t('Nature'), { accent: '#3fca5a', background: 'art', corners: 'round', cardSize: 'm', solidPanels: false, font: 'segoe' }],
];
// Un seul choix de thème : les thèmes prêts, puis les ambiances (qui règlent aussi sons et animations)
const ALL_THEMES = [...THEMES, ...AMBIENCES.map(({ id, ...values }) => ['amb:' + id, ambienceNames[id], { ...values, ambience: id }])];
const ACCENTS = ['#1a9fff', '#6a5cff', '#3fca5a', '#ff8a3d', '#ff4d8d', '#e5484d', '#1fc7c1', '#e6e9ee'];
const PAD_NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', t('Select'), t('Start'), 'L3', 'R3', '↑', '↓', '←', '→', t('Guide')];
// Dix rubriques : chacune réunit des blocs de réglages (BUILDERS), affichés l'un sous l'autre.
// Avant la 4.35, chaque bloc était une rubrique (19 en tout), avec des réglages en double.
export const SECTIONS = [
  ['library', 'i-library', t('Bibliothèque'), ['library', 'accounts', 'sgdb', 'covers']],
  ['emulation', 'i-rom', t('Émulation'), ['emulation']],
  ['stream', 'i-stream', t('Streaming'), ['stream']],
  ['look', 'i-palette', t('Apparence'), ['look', 'ambience', 'profiles', 'immersive', 'boot']],
  ['home', 'i-home', t('Accueil'), ['homeperso']],
  ['media', 'i-volume', t('Son et image'), ['sounds', 'dolby', 'hdr', 'upscaling']],
  ['pad', 'i-gamepad', t('Manette'), ['pad', 'qam']],
  ['shortcuts', 'i-info', t('Raccourcis manettes'), ['shortcuts']],
  ['energy', 'i-power', t('Énergie'), ['energy', 'handheldPerf', 'power']],
  ['access', 'i-info', t('Accessibilité'), ['access']],
  ['system', 'i-cpu', t('Système'), ['system', 'logs', 'device', 'storage', 'xbox']],
];
// Bloc (ou ancienne rubrique) demandé par une autre page → rubrique qui le contient
const PART_SECTION = { ...Object.fromEntries(SECTIONS.flatMap(([id, , , parts]) => parts.map(p => [p, id]))), personal: 'look' };
const sectionOf = id => (SECTIONS.some(([s]) => s === id) ? id : PART_SECTION[id] || 'library');
// Réglage demandé par une autre page → catégorie à afficher
const SECTION_OF = { 'sgdb-key': 'library', scan: 'library', demo: 'library', 'upd-apply': 'system', 'upd-check': 'system' };

export async function rescan() {
  busy(t('Analyse de la bibliothèque…'));
  try {
    const r = await api.post('/api/scan');
    await lib.load();
    toast(r.added.length ? `${tn(r.added.length, '{n} nouveauté', '{n} nouveautés')} : ${r.added.slice(0, 3).join(', ')}${r.added.length > 3 ? '…' : ''}` : t('Bibliothèque à jour, rien de nouveau'), { notify: r.added.length > 0 });
  } catch (e) { toast(e.message, { error: true }); }
  finally { busy(null); }
}

const h2 = (s, iconId, text) => s.append(el('h2', '', `${icon(iconId)}${text}`));
function actionRow(s, iconId, title, desc, act, key) {
  const r = el('div', 'set-row nav', `${icon(iconId)}<div class="txt"><b>${title}</b><small>${desc}</small></div><span></span>`);
  r.querySelector('svg').style.cssText = 'width:26px;height:26px;fill:var(--accent)';
  s.append(nav(r, act, key));
  return r;
}
function infoRow(s, title, desc, control) {
  const r = el('div', 'set-row', `<div class="txt"><b>${title}</b>${desc ? `<small>${desc}</small>` : ''}</div>`);
  r.style.gridTemplateColumns = '1fr auto';
  if (control) r.append(control);
  s.append(r);
  return r;
}
const toggle = (s, key, title, desc) => s.append(switchRow({ title, desc, on: effectiveSettings()[key], key, onToggle: v => setAppearance(key, v) }));

/**
 * Liste ordonnable (sections de l'accès rapide, rangées de l'accueil) : ▲ ▼ pour déplacer,
 * « Affichée / Masquée » pour montrer ou cacher.
 */
function orderList(s, items, orderKey, hiddenKey, prefix) {
  const box = el('div', 'order-list');
  s.append(box);
  const draw = focus => {
    const order = mergeOrder(items.map(i => i.id), settings[orderKey]);
    const hidden = new Set(settings[hiddenKey] || []);
    if (prefix === 'home') {
      if (settings.homeApps === false) hidden.add('apps');
      if (settings.homeStores === false) hidden.add('stores');
    }
    const commit = key => {
      settings[orderKey] = order;
      settings[hiddenKey] = [...hidden];
      if (prefix === 'home') {
        settings.homeApps = !hidden.has('apps');
        settings.homeStores = !hidden.has('stores');
      }
      saveSettings();
      draw(key);
    };
    box.replaceChildren();
    order.forEach((id, idx) => {
      const it = items.find(i => i.id === id);
      const r = el('div', 'set-row order-row' + (hidden.has(id) ? ' off' : ''), `<div class="txt"><b>${esc(it.label)}</b><small>${esc(it.desc || '')}</small></div>`);
      const move = d => {
        const key = `${prefix}:${id}:${d < 0 ? 'up' : 'down'}`;
        const edge = (d < 0 && idx === 0) || (d > 0 && idx === order.length - 1);
        return nav(el('div', 'chip-btn' + (edge ? ' dim' : ''), d < 0 ? '▲' : '▼'), () => {
          const j = idx + d;
          if (j < 0 || j >= order.length) return;
          [order[idx], order[j]] = [order[j], order[idx]];
          commit(key);
        }, key);
      };
      const vis = nav(el('div', 'chip-btn' + (hidden.has(id) ? '' : ' primary'), hidden.has(id) ? t('Masquée') : t('Affichée')), () => {
        hidden.has(id) ? hidden.delete(id) : hidden.add(id);
        commit(`${prefix}:${id}:vis`);
      }, `${prefix}:${id}:vis`);
      r.append(move(-1), move(1), vis);
      box.append(r);
    });
    if (focus) focusIn(box, focus);
  };
  draw();
}
const scaleSeg = key => segmented([90, 100, 110, 125, 150].map(v => ({ value: v, label: v + ' %' })), effectiveSettings().uiScale, v => setAppearance('uiScale', +v), key);

let page;
// Timers actifs de la page Paramètres (nettoyés dans leave() pour éviter toute fuite en arrière-plan)
const settingsTimers = new Set();
const trackInterval = (fn, ms) => {
  const id = setInterval(fn, ms);
  settingsTimers.add(id);
  return id;
};
const untrackInterval = id => {
  if (!id) return;
  clearInterval(id);
  settingsTimers.delete(id);
};

// État de la manette Xbox pour les jeux, donné par l'app (pilotes, manette branchée, mode télé)
let xboxState = null;
native.on(m => { if (m.type === 'xbox-pad') { xboxState = m; showXboxState(); } });
function showXboxState() {
  const row = page && page.xboxStatus;
  if (!row) return;
  const s = xboxState;
  const small = row.querySelector('small');
  const text = !s ? t('État inconnu (KaneMode hors de son application)')
    : !s.vigem || !s.hidhide ? t('Pilotes à installer : {list}', { list: [!s.vigem && 'ViGEmBus', !s.hidhide && 'HidHide'].filter(Boolean).join(', ') })
    : s.orderOutdated ? t('Mise à jour requise (bouton ci-dessous) : prend en charge le Joueur 1 sur ROG Ally (X) et manettes Xbox Bluetooth')
    : !s.order ? t('Installation à compléter (bouton ci-dessous) : sans elle, la manette Xbox n’est pas le joueur 1 et les jeux ne la voient pas')
    : !s.enabled ? t('Désactivée : les jeux voient vos manettes telles quelles')
    : s.autoYield && s.connected ? t('Active : manette externe prioritaire en joueur {n} (la manette intégrée reprend automatiquement à sa déconnexion)', { n: s.player || '?' })
    : s.autoYield ? t('Active : manette externe prioritaire (la manette intégrée reprend automatiquement à sa déconnexion)')
    : s.passthrough ? t('Active : manette intégrée en Joueur 1 direct (une manette externe prend automatiquement le dessus dès qu’elle est connectée)')
    : s.connected ? t('Active : les jeux voient une manette Xbox (joueur {n})', { n: s.player || '?' })
    : t('En attente d’une manette (ou jeu d’émulation, streaming : vraies manettes)');
  if (small.textContent !== text) small.textContent = text;
  // Interrupteur de la manette intégrée : son état est gardé par l'app (aussi changé depuis le widget Game Bar)
  const sw = page.builtinRow && page.builtinRow.querySelector('.switch');
  if (s && sw && sw.classList.contains('on') !== (s.builtin !== false)) {
    sw.classList.toggle('on', s.builtin !== false);
    page.builtinRow.setAttribute('aria-checked', String(s.builtin !== false));
  }
}
const rerender = focus => page.show(page.section, focus);

// ---------- Appareil, réglages Windows, pilotes
const device = (force = false) => api.get(`/api/device?simulate=${encodeURIComponent(settings.simulateDevice || '')}${force ? '&refresh=1' : ''}`).catch(() => null);
async function openDevice(target) {
  try { await api.post('/api/device/open', { target, simulate: settings.simulateDevice || '' }); toast(t('Ouverture…')); }
  catch (e) { toast(e.message, { error: true }); }
}
async function openWin(p) {
  try { await api.post('/api/open-settings', { page: p }); toast(t('Ouverture des Paramètres Windows…')); }
  catch (e) { toast(e.message, { error: true }); }
}
const day = d => new Date(d).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });

// Blocs redessinés sur place (téléchargement, installation, analyse) : l'élément sélectionné et la
// position de la page restent les mêmes. Avant, le focus disparaissait avec l'ancien contenu et
// l'appui suivant ramenait tout en haut des Paramètres.
function snapshot(box) {
  const sc = box.closest('.settings');
  return { key: focused && box.contains(focused) ? focused.dataset.key : null, sc, top: sc ? sc.scrollTop : 0 };
}
function restore(box, snap, focus, fallback = []) {
  if (snap.sc) snap.sc.scrollTop = snap.top;
  const want = [focus, snap.key, ...fallback].find(k => k && box.querySelector(`[data-key="${CSS.escape(k)}"]`));
  if ((focus || snap.key) && want) focusIn(box, want);
  else if (focus || snap.key) focusIn(box);
}

// ---------- Console qui streame : jeux de ses PC à mettre dans la bibliothèque, avec leur jaquette
// et un logo streaming ; Jouer ouvre directement le jeu sur son PC (host/server.js, streamShortcuts)
async function streamShortcutsBlock(s) {
  const d = await api.get('/api/stream/catalog').catch(() => null);
  if (!d || !d.hosts.length) return;
  h2(s, 'i-library', t('Jeux de vos PC dans la bibliothèque'));
  s.append(el('div', 'notice', t('Les jeux cochés rejoignent votre bibliothèque avec un logo streaming : <b>Jouer</b> lance directement le jeu sur son PC, puis revient ici à la fin. Pour voir les jeux de KaneMode d’un PC, activez <b>Jeux proposés aux consoles</b> dans le KaneMode de ce PC.')));
  for (const h of d.hosts) {
    if (!h.apps.length) {
      infoRow(s, esc(h.name), t('Aucun jeu connu pour l’instant : ouvrez une fois le streaming de ce PC'));
      continue;
    }
    infoRow(s, `<span class="dot-ok"></span>${esc(h.name)}`, tn(h.apps.length, '{n} jeu ou appli', '{n} jeux ou applis'));
    for (const a of h.apps) {
      s.append(switchRow({
        title: a.name, desc: a.chosen ? t('Dans la bibliothèque') : '', on: a.chosen, key: `ss-${h.uuid}-${a.id}`,
        onToggle: async on => {
          try {
            await api.post('/api/stream/shortcut', { host: h.uuid, app: a.id, on });
            toast(on ? t('{a} ajouté à la bibliothèque', { a: a.name }) : t('{a} retiré de la bibliothèque', { a: a.name }));
            lib.load({ background: true }).catch(() => {});
          } catch (e) { toast(e.message, { error: true }); }
        },
      }));
    }
  }
}

// ---------- PC qui diffuse : ses jeux proposés aux consoles (applis de Sunshine, autorisation unique)
// Seulement sur un PC qui a Sunshine (host/lib/sunshine-games.js)
async function sunshineGamesBlock(s) {
  const box = el('div');
  s.append(box);
  async function render(focus) {
    const st = await api.get('/api/stream/sunshine-games').catch(() => null);
    const snap = snapshot(box);
    box.replaceChildren();
    if (!st || !st.sunshine) return;
    h2(box, 'i-desktop', t('Jeux proposés aux consoles'));
    const desc = !st.on ? t('Vos jeux installés deviennent des applis de Sunshine, avec leur jaquette : une console (Ally, PC portable) les ajoute à sa bibliothèque')
      : st.error ? t('Erreur : {a}', { a: esc(st.error) })
      : st.pending ? t('{n} jeu(x) · mise à jour à la fin du streaming en cours', { n: st.published })
      : t('{n} jeu(x) proposé(s) · mis à jour quand la bibliothèque change', { n: st.published });
    box.append(switchRow({
      title: t('Proposer mes jeux aux consoles'), desc, on: st.on, key: 'sg-on',
      onToggle: async on => {
        busy(on ? t('Publication des jeux dans Sunshine…') : t('Retrait des jeux de Sunshine…'));
        try {
          await api.post('/api/stream/sunshine-games', { on });
          toast(on ? t('Jeux proposés aux consoles · Sunshine redémarré') : t('Jeux retirés de Sunshine'), { notify: true });
        } catch (e) { toast(e.message, { error: true }); }
        busy();
        render('sg-on');
      },
    }));
    if (!st.on && !st.allowed) box.append(el('div', 'notice', t('La première fois, Windows demande les droits d’administrateur : KaneMode pourra ensuite mettre à jour les applis de Sunshine et le redémarrer, jamais pendant un streaming.')));
    if (!st.packaged) box.append(el('div', 'notice', t('Il faut l’app KaneMode installée sur ce PC : Sunshine lance les jeux par elle.')));
    restore(box, snap, focus);
  }
  await render();
}

// ---------- Complément PC hôte (streaming) : mise à l'échelle de ce PC quand une console y joue
// Seulement sur un PC qui a Sunshine (host/lib/hostscale.js)
async function hostScaleBlock(s) {
  const box = el('div');
  s.append(box);
  const act = async (remove, focus) => {
    const snap = snapshot(box);
    busy(remove ? t('Retrait du complément…') : t('Installation du complément…'));
    try {
      await api.post('/api/stream/hostscale', remove ? { remove: true } : {});
      toast(remove ? t('Complément retiré · Sunshine redémarré') : t('Complément installé · Sunshine redémarré'), { notify: true });
    } catch (e) { toast(e.message, { error: true }); }
    busy();
    await render();
    restore(box, snap, focus);
  };
  async function render() {
    const st = await api.get('/api/stream/hostscale').catch(() => null);
    box.replaceChildren();
    if (!st || !st.sunshine) return;
    h2(box, 'i-desktop', t('Complément PC hôte'));
    if (!st.installed) {
      infoRow(box, t('<span class="dot-ko"></span>Non installé'), t('Sunshine diffuse depuis ce PC : avec le complément, une console peut passer son écran à 150 % (par exemple) le temps du streaming'));
      if (st.bundled) actionRow(box, 'i-download2', t('Installer le complément'), t('Ajoute à Sunshine des variantes cachées de vos applis · droits d’administrateur demandés, Sunshine redémarre (streaming en cours coupé)'), () => act(false, 'hs-install'), 'hs-install');
      return;
    }
    infoRow(box, t('<span class="dot-ok"></span>Installé'), esc(t('{a} appli(s) de Sunshine × 5 échelles (100 à 200 %)', { a: st.apps })));
    if (st.missing.length || st.outdated) {
      const why = st.missing.length ? t('Sans variantes : {list}', { list: st.missing.join(', ') }) : t('Nouvelle version du complément dans KaneMode');
      actionRow(box, 'i-refresh', t('Mettre à jour le complément'), esc(why) + esc(t(' · Sunshine redémarre')), () => act(false, 'hs-update'), 'hs-update');
    }
    actionRow(box, 'i-trash', t('Retirer le complément'), t('Retire les variantes de Sunshine et le script de ce PC'), async () => {
      if (await confirmDialog(t('Retirer le complément ?'), t('Les consoles ne pourront plus changer l’échelle de ce PC pendant le streaming. Sunshine redémarre.'), t('Retirer'), true)) act(true, 'hs-install');
    }, 'hs-remove');
  }
  await render();
}

// ---------- Mises à jour de KaneMode (Releases GitHub)
async function updatesBlock(s) {
  h2(s, 'i-download2', t('Mises à jour'));
  const box = el('div');
  s.append(box);
  let timer = 0, drawn = false;
  const draw = async focus => {
    const u = await api.get('/api/update').catch(() => null);
    // Premier dessin : la catégorie est construite hors de l'écran, `box` n'y est pas encore
    if (!u || (drawn && !box.isConnected)) return clearInterval(timer);
    drawn = true;
    const snap = snapshot(box);
    box.replaceChildren();
    const l = u.last, j = u.job;
    infoRow(box, `KaneMode ${esc(u.current)}`, u.packaged ? t('App installée') : t('Version de développement (mise à jour par l’installateur)'));
    box.append(switchRow({ title: t('Vérifier au démarrage'), desc: t('Une notification signale une nouvelle version'), on: u.auto, key: 'upd-auto', onToggle: v => api.post('/api/update/prefs', { auto: v }) }));
    const status = !l ? t('Jamais vérifié') : l.available ? t('Version {a} disponible', { a: esc(l.latest.version) }) : l.latest ? t('À jour · dernière version {a}', { a: esc(l.latest.version) }) : t('Aucune version publiée');
    actionRow(box, 'i-refresh', t('Rechercher des mises à jour'), `${status}${l ? t(' · vérifié le {day}', { day: day(l.checked) }) : ''}`, async () => {
      busy(t('Recherche des mises à jour…'));
      try { await api.post('/api/update/check'); }
      catch (e) { toast(e.message, { error: true }); }
      finally { busy(null); }
      draw('upd-check');
    }, 'upd-check');
    if (l && l.available) {
      if (l.latest.notes) box.append(el('div', 'notice update-notes', esc(l.latest.notes).replace(/\r?\n/g, '<br>')));
      if (!u.packaged) {
        actionRow(box, 'i-globe', t('Ouvrir la page de téléchargement'), t('Installateur KaneMode-Setup sur GitHub'), () => api.post('/api/update/page'), 'upd-page');
      } else if (j.phase === 'downloading') {
        const pct = j.total ? Math.min(100, Math.round(100 * j.received / j.total)) : 0;
        infoRow(box, t('Téléchargement de la version {a}… {pct} %', { a: esc(j.version), pct }), t('{size} sur {size2}', { size: fmt.size(j.received), size2: fmt.size(j.total) }));
        untrackInterval(timer);
        timer = trackInterval(() => draw(), 1000);
      } else if (j.phase === 'ready' && j.version === l.latest.version) {
        untrackInterval(timer); timer = 0;
        actionRow(box, 'i-download2', t('Installer la version {a}', { a: esc(l.latest.version) }), t('KaneMode se ferme, s’installe et se relance tout seul (environ 30 secondes)'), async () => {
          if (!(await confirmDialog(t('Installer la mise à jour ?'), t('KaneMode va se fermer pendant l’installation, puis se relancer. Les jeux en cours ne sont pas fermés.'), t('Installer')))) return;
          try { await api.post('/api/update/apply'); busy(t('Installation de la mise à jour…')); }
          catch (e) { toast(e.message, { error: true }); }
        }, 'upd-apply');
      } else {
        untrackInterval(timer); timer = 0;
        if (j.phase === 'error') infoRow(box, t('<span class="dot-ko"></span>Échec du téléchargement'), esc(j.error || ''));
        actionRow(box, 'i-download2', t('Télécharger la version {a}', { a: esc(l.latest.version) }), t('{size} · empreinte SHA-256 vérifiée', { size: fmt.size(l.latest.msix.size) }), async () => {
          try { await api.post('/api/update/download'); } catch (e) { return toast(e.message, { error: true }); }
          draw('upd-apply');
        }, 'upd-dl');
      }
    }
    restore(box, snap, focus, ['upd-apply', 'upd-dl', 'upd-check']);
  };
  await draw();
}

async function driversBlock(s) {
  const box = el('div');
  s.append(box);
  let drawn = false;
  const draw = async focus => {
    const st = await api.get('/api/drivers').catch(() => ({}));
    if (drawn && !box.isConnected) return;
    drawn = true;
    const snap = snapshot(box);
    box.replaceChildren();
    const last = st.last;
    const items = last && last.ok ? last.items : [];
    const sub = st.searching ? t('Recherche en cours sur Windows Update…')
      : !last ? t('Jamais vérifié sur ce PC · via Windows Update, sans droits administrateur')
        : !last.ok ? t('Échec : {a}', { a: esc(last.error || 'erreur inconnue') })
          : `${items.length ? tn(items.length, '{n} mise à jour proposée', '{n} mises à jour proposées') : t('Aucune mise à jour de pilote en attente')} · ${t('vérifié le {date}', { date: day(last.checked) })}`;
    actionRow(box, 'i-search', t('Rechercher des mises à jour de pilotes'), sub, async () => {
      busy(t('Recherche des pilotes sur Windows Update…'));
      try { await api.post('/api/drivers/search'); }
      catch (e) { toast(e.message, { error: true }); }
      finally { busy(null); }
      draw('drv-search');
    }, 'drv-search');
    for (const it of items) {
      infoRow(box, esc(it.title), [it.class, it.provider || it.maker, it.date && t('version du {day}', { day: day(it.date) }), it.size ? fmt.size(it.size) : ''].filter(Boolean).map(esc).join(' · '));
    }
    if (items.length) {
      actionRow(box, 'i-download2', items.length > 1 ? t('Installer les {length} mises à jour', { length: items.length }) : t('Installer la mise à jour'),
        st.installing ? t('Installation en cours…') : t('Windows demande l’accord de l’administrateur ; un redémarrage peut être nécessaire'), async () => {
          if (st.installing) return toast(t('Installation déjà en cours'));
          if (!(await confirmDialog(t('Installer les pilotes ?'), t('Windows va demander l’autorisation de l’administrateur. Pendant l’installation, l’écran peut clignoter ou s’éteindre un instant.'), t('Installer')))) return;
          try { await api.post('/api/drivers/install', { ids: items.map(i => i.id) }); toast(t('Installation lancée · acceptez la demande de Windows')); }
          catch (e) { return toast(e.message, { error: true }); }
          // Suivi jusqu'à la fin de l'installation (arrêté aussi si on quitte Paramètres)
          const timer = trackInterval(async () => {
            if (!box.isConnected) { untrackInterval(timer); return; }
            const now = await api.get('/api/drivers').catch(() => null);
            if (!now || now.installing) return;
            untrackInterval(timer);
            const r = now.install;
            if (!r) toast(t('Installation annulée'), { error: true });
            else if (r.ok) toast(`${tn(r.installed, '{n} pilote installé', '{n} pilotes installés')}${r.reboot ? ` · ${t('redémarrez pour terminer')}` : ''}`, { notify: true });
            else toast(t('Échec de l’installation : {a}', { a: r.error || '' }), { error: true });
            draw('drv-search');
          }, 3000);
        }, 'drv-install');
    }
    if (st.install && !st.installing) {
      infoRow(box, st.install.ok ? t('Dernière installation réussie') : t('Dernière installation échouée'),
        st.install.ok ? `${tn(st.install.installed, '{n} pilote installé', '{n} pilotes installés')}${st.install.reboot ? ` · ${t('redémarrage nécessaire')}` : ''}` : esc(st.install.error || ''));
    }
    actionRow(box, 'i-open', t('Ouvrir Windows Update'), t('Mises à jour facultatives : pilotes proposés par les constructeurs'), () => openWin('optional-updates'), 'drv-wu');
    restore(box, snap, focus);
  };
  await draw();
}

// ---------- Pilotes graphiques des fabricants (NVIDIA, AMD, Intel)
// Chaque carte : pilote installé, dernier publié par son fabricant, téléchargement officiel. Vérifié
// par l'hôte une fois par jour (notification au démarrage), ou ici à la demande.
const GPU_STATUS = { new: '<span class="dot-ko"></span>', ok: '<span class="dot-ok"></span>', unknown: '' };
async function gpuBlock(s, d, hh) {
  h2(s, 'i-download2', t('Pilotes graphiques'));
  const box = el('div');
  s.append(box);
  let drawn = false;
  const draw = async focus => {
    const st = await api.get('/api/gpu-drivers').catch(() => null);
    if (!st || (drawn && !box.isConnected)) return;
    drawn = true;
    const snap = snapshot(box);
    box.replaceChildren();
    const last = st.last;
    const byName = new Map(((last && last.gpus) || []).map(g => [g.name, g]));
    const news = [...byName.values()].filter(g => g.status === 'new' && !g.preferOem).length;
    actionRow(box, 'i-search', t('Vérifier les pilotes graphiques'),
      st.checking ? t('Vérification sur les sites des fabricants…')
        : !last ? t('NVIDIA, AMD et Intel · vérifié chaque jour automatiquement')
          : `${news ? tn(news, '{n} nouveau pilote', '{n} nouveaux pilotes') : t('Pilotes à jour')} · ${t('vérifié le {date}', { date: day(last.checked) })}`,
      async () => {
        busy(t('Vérification des pilotes graphiques…'));
        try { await api.post('/api/gpu-drivers/check'); } catch (e) { toast(e.message, { error: true }); }
        busy(null);
        draw('gpu-check');
      }, 'gpu-check');
    for (const g of d.gpus) {
      const r = byName.get(g.name);
      const installed = r && r.installed ? r.installed : g.driver || '?';
      const when = g.date ? t(' du {a}', { a: new Date(g.date).toLocaleDateString(locale) }) : '';
      if (!r) { infoRow(box, esc(g.name), t('Pilote {a}{when}', { a: esc(g.driver || '?'), when })); continue; }
      const published = r.latest ? t('publié : {a}{b}{c}', { a: esc(r.latest), b: r.date ? t(" du {day}", { day: day(r.date) }) : r.dateText ? t(" du {a}", { a: esc(r.dateText) }) : '', c: r.sizeMb ? ` · ${r.sizeMb.toLocaleString(locale, { maximumFractionDigits: 1 })}${t(' Mo')}` : '' }) : r.error ? t('site du fabricant injoignable') : t('dernière version à vérifier sur le site');
      const desc = t('Installé : {a}{when} · {published}', { a: esc(installed), when, published });
      const title = `${GPU_STATUS[r.status] || ''}${esc(g.name)}${r.status === 'new' ? ` · ${esc(r.title || t('nouveau pilote'))} ${esc(r.latest)}` : r.status === 'ok' ? t(' · à jour') : ''}`;
      if (r.status === 'new' && r.url && !r.preferOem) {
        actionRow(box, 'i-download2', title, t('{desc} · télécharger sur le site officiel de {a}', { desc, a: esc(r.maker) }), () => openDevice(r.url), 'gpu:' + g.name);
      } else if (g.tool && g.tool.app) {
        actionRow(box, 'i-open', title, t('{desc} · ouvrir {a}', { desc, a: esc(g.tool.name) }), () => openDevice(g.tool.app.target), 'gpu:' + g.name);
      } else if (r.page) {
        actionRow(box, 'i-globe', title, t('{desc} · page officielle de {a}', { desc, a: esc(r.maker) }), () => openDevice(r.page), 'gpu:' + g.name);
      } else infoRow(box, title, desc);
    }
    if (hh && d.gpus.some(g => g.vendor === '1002')) box.append(el('div', 'notice', t('Sur une {a}, préférez les pilotes graphiques proposés par {b} ({c}) : ils sont réglés pour la console (consommation, écran, boutons). La version générique d’AMD est indiquée sans notification.', { a: esc(hh.name), b: esc(hh.maker), c: hh.maker === 'ASUS' ? t("Mises à jour officielles ASUS, plus haut") : esc(hh.tool ? hh.tool.name : 'site officiel') })));
    restore(box, snap, focus);
    // Jamais vérifié, ou il y a plus d'un jour : vérification tout de suite
    if (!st.checking && (!last || Date.now() - Date.parse(last.checked) > 24 * 3600e3) && !box.dataset.auto) {
      box.dataset.auto = '1';
      api.post('/api/gpu-drivers/check').catch(() => {}).then(() => draw());
    }
  };
  await draw();
}

// ---------- Mises à jour officielles du constructeur (BIOS et pilotes du modèle de console)
const OEM_STATUS = { new: '<span class="dot-ko"></span>', ok: '<span class="dot-ok"></span>', unknown: '' };
async function oemBlock(s, hh) {
  h2(s, 'i-download2', t('Mises à jour officielles {a}', { a: esc(hh.maker) }));
  const box = el('div');
  s.append(box);
  const sim = settings.simulateDevice || '';
  const check = async () => {
    try { await api.post('/api/oem/check', { simulate: sim }); }
    catch (e) { toast(e.message, { error: true }); }
  };
  let drawn = false;
  const draw = async focus => {
    const st = await api.get(`/api/oem?simulate=${encodeURIComponent(sim)}`).catch(() => null);
    if (!st || (drawn && !box.isConnected)) return;
    drawn = true;
    const snap = snapshot(box);
    box.replaceChildren();
    const last = st.last;
    const channels = last && last.ok ? last.channels : [];
    const drivers = (channels.find(c => c.items) || { items: [] }).items;
    const news = drivers.filter(i => i.status === 'new');
    const bios = channels.find(c => c.id.endsWith('-bios'));
    const count = news.length + (bios && bios.status === 'new' ? 1 : 0);
    const sub = st.checking ? t('Vérification sur le site {a}…', { a: esc(hh.maker) })
      : !last ? t('BIOS et pilotes publiés par {a} pour cette console', { a: esc(hh.maker) })
        : !last.ok ? t('Échec : {a}', { a: esc(last.error || 'erreur inconnue') })
          : `${count ? tn(count, '{n} mise à jour', '{n} mises à jour') : t('Aucune mise à jour')} · ${t('vérifié le {date}', { date: day(last.checked) })}`;
    actionRow(box, 'i-search', t('Vérifier les mises à jour du constructeur'), sub, async () => {
      busy(t('Vérification sur le site {maker}…', { maker: hh.maker }));
      await check();
      busy(null);
      draw('oem-check');
    }, 'oem-check');
    if (bios) {
      const desc = t('Installé : {a} · publié : {b}{c}{d}', { a: esc(bios.installed || '?'), b: esc(bios.latest), c: bios.date ? t(" du {day}", { day: day(bios.date) }) : '', d: bios.size ? ` · ${esc(bios.size)}` : '' });
      const title = `${OEM_STATUS[bios.status]}${esc(bios.title)}${bios.status === 'new' ? t(' · nouvelle version') : bios.status === 'ok' ? t(' · à jour') : ''}`;
      if (bios.url && bios.status !== 'ok') actionRow(box, 'i-download2', title, `${desc} · ${esc(bios.notes)}`, () => openDevice(bios.url), 'oem-bios');
      else infoRow(box, title, desc);
    }
    // Pilotes : ceux qui ont une version plus récente d'abord, puis ceux qui sont à jour
    for (const it of [...news, ...drivers.filter(i => i.status === 'ok')]) {
      const desc = [it.category, it.installed ? t('installé : {installed}', { installed: it.installed }) : '', t('publié : {version}', { version: it.version }), it.date && t('du {day}', { day: day(it.date) }), it.size].filter(Boolean).map(esc).join(' · ');
      const title = `${OEM_STATUS[it.status]}${esc(it.title)}${it.status === 'new' ? t(' · nouvelle version') : ''}`;
      if (it.url && it.status === 'new') actionRow(box, 'i-download2', title, desc + t(' · télécharger sur le site officiel'), () => openDevice(it.url), 'oem:' + it.title);
      else infoRow(box, title, desc);
    }
    const other = drivers.filter(i => i.status === 'unknown').length;
    if (other) infoRow(box, tn(other, '{n} autre pilote publié', '{n} autres pilotes publiés'), t('Outils ou matériel non détecté sur cette console : voir le site officiel'));
    if (hh.support) actionRow(box, 'i-globe', t('Assistance {a}', { a: esc(hh.maker) }), t('Toutes les versions, notes de version et manuels'), () => openDevice(hh.support), 'oem-site');
    restore(box, snap, focus);
    // Vérification automatique une fois par jour
    if (!st.checking && (!last || Date.now() - Date.parse(last.checked) > 24 * 3600e3) && !box.dataset.auto) {
      box.dataset.auto = '1';
      check().then(() => draw());
    }
  };
  await draw();
}

// ---------- Boutons dédiés de la console (ROG Ally : Command Center et Armoury Crate)
const BUTTON_ACTIONS = [
  { value: 'gamebar', label: t('Game Bar') }, { value: 'qam', label: t('Accès rapide') }, { value: 'menu', label: t('Menu') },
  { value: 'home', label: 'KaneMode' }, { value: 'taskview', label: t('Vue des tâches') }, { value: 'osk', label: t('Clavier virtuel') }, { value: 'screenshot', label: t('Capture') },
  { value: 'none', label: t('Rien') },
];
function buttonsBlock(s) {
  h2(s, 'i-gamepad', t('Boutons de la console'));
  // Sept choix : la rangée prend toute la largeur, sous le titre
  const row = (key, title, desc) => {
    const r = el('div', 'set-row', `<div class="txt"><b>${title}</b><small>${desc}</small></div>`);
    r.style.gridTemplateColumns = '1fr';
    r.append(segmented(BUTTON_ACTIONS, settings[key], v => { settings[key] = v; saveSettings(); }, key));
    s.append(r);
  };
  row('btnCC', t('Bouton Command Center'), t('Le petit bouton en haut à gauche de l’écran'));
  row('btnAC', t('Bouton Armoury Crate'), t('Le bouton sous Command Center'));
  row('btnACHold', t('Armoury Crate, appui long'), t('Maintenu une seconde'));
  toggle(s, 'blockAsusPrompt', t('Bloquer l’invite Armoury Crate SE'), t('Referme la fenêtre qui propose d’installer Armoury Crate quand on appuie sur ces boutons'));
  s.append(el('div', 'notice', native.available
    ? t('Ces boutons fonctionnent partout, même en jeu, tant que KaneMode est ouvert. <b>Vue des tâches</b> montre les fenêtres ouvertes, comme un appui long sur la touche Xbox. <b>Accès rapide</b> et <b>Menu</b> s’ouvrent par-dessus le jeu, et le refermer y ramène. <b>KaneMode</b> revient à l’accueil.')
    : t('Les boutons de la console sont lus par l’app KaneMode installée (pas dans le navigateur).')));
}

const BUILDERS = {
  dolby(s) { return renderDolby(s, { h2, infoRow, actionRow, rerender }); },
  // Blocs de l'ancienne rubrique Personnalisation, rangés dans Apparence, Accueil, Bibliothèque, Son et image
  ...Object.fromEntries(['ambience', 'homeperso', 'covers', 'profiles', 'sounds', 'immersive'].map(part =>
    [part, s => renderPersonalization(s, { h2, infoRow, actionRow, rerender, orderList, homeRows: HOME_ROWS }, [part])])),
  async library(s) {
    h2(s, 'i-library', t('Bibliothèque'));
    actionRow(s, 'i-refresh', t('Actualiser la bibliothèque'), t('Détecte les jeux de toutes les boutiques et les ROMs{a}', { a: lib.generated ? t(
      " · dernier scan le {toLocaleString}",
      { toLocaleString: new Date(lib.generated).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) }
    ) : '' }), rescan, 'scan');
    s.append(switchRow({
      title: t('Bibliothèque de démonstration'), key: 'demo', on: settings.demo,
      desc: t('Ajoute des jeux fictifs de toutes les boutiques et des ROMs pour voir une grosse bibliothèque. Marqués « DÉMO », ils ne se lancent pas.'),
      onToggle: async v => { settings.demo = v; saveSettings(); await lib.load(); toast(v ? t('Démo activée') : t('Démo désactivée')); },
    }));
    // Boutiques démarrées sans leur fenêtre peu après KaneMode : le premier jeu part tout de suite
    const cfg = await api.get('/api/config').catch(() => null);
    if (cfg && cfg.storesReady) {
      h2(s, 'i-play', t('Lancement des jeux'));
      s.append(el('div', 'notice', t('Une boutique fermée met du temps à s’ouvrir avant le jeu. Gardée prête en arrière-plan (sans fenêtre, dans la zone de notification), le jeu démarre tout de suite. Par défaut : les boutiques dont vous avez des jeux installés.')));
      for (const [id, name] of [['steam', t('Steam')], ['epic', t('Epic Games')]]) {
        if (!cfg.storesAvailable || !cfg.storesAvailable[id]) continue;
        s.append(switchRow({
          title: t('{name} prêt en arrière-plan', { name }), key: 'ready:' + id, on: !!cfg.storesReady[id],
          desc: t('Démarré sans fenêtre peu après KaneMode{a}', { a: cfg.storesReadyChosen[id] === undefined ? t(" · réglé automatiquement") : '' }),
          onToggle: v => api.post('/api/config', { storesReady: { [id]: v } }).then(() => toast(v ? t('{name} sera prêt pour vos jeux', { name }) : t('{name} ne sera plus démarré à l’avance', { name }))).catch(e => toast(e.message, { error: true })),
        }));
      }
    }

    h2(s, 'i-store', t('Boutiques et lanceurs'));
    const counts = {};
    lib.games.forEach(g => { counts[g.source] = (counts[g.source] || 0) + 1; });
    const rowFor = (id, name, img, installed) => {
      const n = counts[id] || 0;
      const lead = img ? `<img src="${img}" alt="">` : '<span class="noicon"></span>';
      const items = tn(n, '{n} élément', '{n} éléments');
      const status = installed === null ? items : installed ? `${t('Installé')} · ${items}` : n ? `${items} (${t('démo')})` : t('Non détecté sur ce PC');
      s.append(switchRow({
        lead, title: name, desc: t('{status} · afficher dans la bibliothèque', { status }), key: 'src:' + id, on: !settings.hiddenSources.includes(id),
        onToggle: v => { settings.hiddenSources = v ? settings.hiddenSources.filter(x => x !== id) : [...settings.hiddenSources, id]; saveSettings(); },
      }));
    };
    const launchers = [...lib.launchers].sort((a, b) => b.installed - a.installed || (counts[b.id] || 0) - (counts[a.id] || 0));
    for (const l of launchers) if (sourceOf(l.id).label !== l.id) rowFor(l.id, l.name, l.icon, l.installed);
    rowFor('custom', t('Ajouts perso'), null, null);
    rowFor('rom', t('Émulation'), null, null);
  },

  accounts(s) { return renderAccounts(s, { h2, infoRow, actionRow, rerender }); },
  async sgdb(s) {
    h2(s, 'i-image', 'SteamGridDB');
    const cfg = await api.get('/api/config');
    s.append(el('div', 'notice', t('Jaquettes, fonds, logos et icônes de la communauté SteamGridDB pour <b>tous</b> vos jeux (Steam, autres boutiques, ajouts perso, ROMs). <b>Rien à configurer</b> : ni compte, ni clé. Pour un jeu précis : fiche du jeu → <b>Visuels</b> (Récupérer à nouveau, Parcourir SteamGridDB, Importer votre image).')));
    const cfgToggle = (key, title, desc, on) => s.append(switchRow({ title, desc, on, key: 'cfg:' + key, onToggle: async v => { await api.post('/api/config', { [key]: v }); await lib.load(); } }));
    cfgToggle('sgdbAuto', t('Visuels automatiques'), t('Complète automatiquement les jaquettes, fonds et logos manquants'), cfg.sgdb.auto);
    cfgToggle('sgdbPreferSteam', t('Préférer les visuels officiels Steam'), t('Pour les jeux présents sur Steam ; sinon SteamGridDB passe en premier'), cfg.sgdb.preferSteam);
    infoRow(s, t('Style préféré des jaquettes'), t('Proposé en premier, automatiquement et dans « Parcourir »'), segmented(
      [{ value: '', label: t('Tous') }, { value: 'alternate', label: t('Alternatif') }, { value: 'blurred', label: t('Flou') }, { value: 'white_logo', label: t('Logo blanc') }, { value: 'material', label: t('Material') }],
      cfg.sgdb.style, async v => { await api.post('/api/config', { sgdbStyle: v }); toast(t('Style enregistré')); }, 'sgstyle'));
    s.append(el('div', 'notice', t('Les visuels posés dans Steam par SGDBoop ou Steam ROM Manager (dossier <code>grid</code>) sont repris automatiquement.')));
    h2(s, 'i-gear', t('Avancé'));
    actionRow(s, 'i-edit', t('Clé API personnelle (facultative)'), cfg.sgdb.key ? t('Utilisée ({a}) · passe par l’API officielle · A pour la remplacer', { a: esc(cfg.sgdb.hint) }) : t('Inutile au quotidien · utile seulement si l’accès public venait à changer'), async () => {
      const key = await openKeyboard({ title: t('Clé API SteamGridDB (Ctrl+V pour coller)'), placeholder: t('32 caractères') });
      if (!key) return;
      busy(t('Vérification de la clé…'));
      try { await api.post('/api/config', { sgdbKey: key.trim() }); toast(t('Clé SteamGridDB enregistrée')); await lib.load(); }
      catch (e) { toast(e.message, { error: true }); }
      finally { busy(null); }
      rerender('sgdb-key');
    }, 'sgdb-key');
    if (cfg.sgdb.key) {
      actionRow(s, 'i-trash', t('Retirer la clé'), t('Revient à l’accès public, sans clé'), async () => {
        if (!(await confirmDialog(t('Retirer la clé SteamGridDB ?'), t('Les visuels déjà choisis sont conservés.'), t('Retirer'), true))) return;
        await api.post('/api/config', { sgdbKey: null }); await lib.load(); rerender('sgdb-key');
      }, 'sgdb-del');
    }
  },

  async emulation(s) {
    h2(s, 'i-rom', t('Émulation'));
    const d = await api.get('/api/emulation');
    const roms = lib.games.filter(g => g.source === 'rom' && !g.demo);
    const emus = d.emulators.filter(e => e.path).length, systems = d.systems.filter(x => x.count).length;
    infoRow(s, `${tn(roms.length, '{n} ROM', '{n} ROMs')} · ${tn(emus, '{n} émulateur détecté', '{n} émulateurs détectés')}`, `${tn(d.romRoots.length, '{n} dossier de ROMs', '{n} dossiers de ROMs')} · ${tn(systems, '{n} console', '{n} consoles')}`);
    actionRow(s, 'i-rom', t('Gérer l’émulation'), t('Dossiers de ROMs, émulateurs, consoles prises en charge'), () => go('emulation'), 'open-emu');
  },

  async stream(s) {
    h2(s, 'i-gamepad', t('Streaming'));
    const d = await api.get('/api/stream').catch(() => null);
    if (!d || !d.engine) {
      infoRow(s, t('<span class="dot-ko"></span>Moteur de streaming absent'), t('L’app KaneMode l’embarque ; en développement : engine\\build-engine.ps1'));
      sunshineGamesBlock(s);
      return hostScaleBlock(s);
    }
    infoRow(s, t('<span class="dot-ok"></span>Streaming intégré{a}', { a: d.dev ? t(" (moteur compilé : engine\\out)") : '' }), t('Jouez aux jeux de vos autres PC (Sunshine, Apollo, GeForce Experience) en plein écran'));
    for (const h of d.hosts) {
      infoRow(s, `<span class="${h.paired ? 'dot-ok' : 'dot-ko'}"></span>${esc(h.name)}`, `${h.paired ? t('Appairé') : t('Non appairé')} · ${tn(h.apps, '{n} application', '{n} applications')}`);
    }
    actionRow(s, 'i-gamepad', t('Ouvrir le streaming'), t('PC trouvés automatiquement, appairage, bibliothèque de chaque PC, qualité, profils'), openStreaming, 'open-stream');
    s.append(el('div', 'notice', t('Les jeux de vos PC se choisissent dans le streaming, qui prend les couleurs de KaneMode (accent compris). Pendant un jeu, <b>Select + Start</b> maintenus 5 secondes quittent un jeu d’émulation, comme sur le PC ; <b>LB + RB + Select + Start</b> ouvre le menu du streaming ; <b>LB + RB + Select + Y</b> maintenus 5 secondes quittent la session et ferment le jeu sur le PC ; <b>Déconnecter</b>, dans le menu, le laisse ouvert pour le reprendre. Sur l’accueil du streaming, <b>B</b> revient à KaneMode.')));
    s.append(el('div', 'notice', t('<b>Bureau à distance</b> : dans le streaming, le profil <b>Bureau</b> donne un texte net, la souris du bureau et 60 i/s. <b>Réglages → Système → Mise à l’échelle du PC hôte</b> passe l’écran du PC à 150 % (par exemple) pendant la session, puis le remet comme avant. Il faut le <b>complément PC hôte</b> sur le PC qui diffuse : il s’installe ci-dessous quand KaneMode est aussi sur ce PC.')));
    await streamShortcutsBlock(s);
    sunshineGamesBlock(s);
    hostScaleBlock(s);
  },
  async upscaling(s) {
    h2(s, 'i-bolt', t('Mise à l’échelle & Boost IPS'));
    const st = await api.get('/api/upscalers').catch(() => null);
    if (!st) { infoRow(s, t('Outils indisponibles'), t('Impossible de lire l’état graphique pour le moment.')); return; }
    const g = st.graphics || {};
    const isAmd = (g.vendor || st.vendor) === 'amd';
    const isNv = (g.vendor || st.vendor) === 'nvidia';
    const FEAT_LABEL = { rsr: 'RSR', afmf: 'AFMF', antilag: isAmd ? 'Anti-Lag' : t('Faible latence'), smooth: 'Smooth Motion', nis: 'NIS' };
    if (g.available && (isAmd || isNv)) {
      const plan = isAmd ? ['rsr', 'antilag'] : ['antilag', 'nis'];
      const avail = plan.filter(f => g[f]);
      const primary = (isAmd ? ['rsr'] : ['nis']).filter(f => g[f]);
      const activePool = primary.length ? primary : avail;
      const boostOn = activePool.some(f => g[f]?.on);
      if (avail.length) {
        const gpuSummary = `${isAmd ? 'AMD' : 'NVIDIA'} : ${avail.map(f => FEAT_LABEL[f]).join(' + ')}`;
        s.append(switchRow({
          key: 'driver-boost',
          title: t('Boost IPS Pilote ({gpu})', { gpu: gpuSummary }),
          desc: isAmd
            ? t('Active Anti-Lag (et RSR si exposé) sans activer la génération d’images globale AFMF par défaut')
            : t('Active la faible latence et la mise à l’échelle NIS sans activer Smooth Motion global par défaut'),
          on: boostOn,
          onToggle: async on => {
            busy(on ? t('Activation du Boost IPS Pilote…') : t('Désactivation du Boost IPS Pilote…'));
            try {
              const r = await api.post('/api/graphics/boost', { on });
              const done = (r.applied || []).map(f => FEAT_LABEL[f] || f);
              if (done.length) {
                toast(on
                  ? t('Boost IPS Pilote activé ({list})', { list: done.join(' + ') })
                  : t('Boost IPS Pilote désactivé ({list})', { list: done.join(' + ') }));
              } else if (r.errors && r.errors.length) {
                toast(r.errors[0], { error: true });
              } else {
                toast(t('Aucune fonction Boost exposée par ce pilote · utilisez OptiScaler ou Magpie ci-dessous'), { error: true });
              }
            } catch (e) { toast(e.message, { error: true }); }
            busy(null);
            rerender('driver-boost');
          },
        }));
      }
      if (isAmd && !g.rsr) {
        s.append(el('div', 'notice', t('RSR n’est pas exposé par le pilote graphique actuel sur cet écran. <b>Anti-Lag</b>, <b>OptiScaler (Intel XeSS / XeFG + FSR 4 Lite par jeu)</b> et <b>Magpie</b> ci-dessous fonctionnent indépendamment de RSR, sans génération d’images globale forcée.')));
      }
    }
    const opt = st.optiscaler || {};
    actionRow(s, 'i-bolt',
      opt.installed
        ? (opt.xefgReady
          ? t('OptiScaler installé ({v}) · Intel XeSS & XeFG prêts', { v: esc(opt.version || 'local') })
          : t('OptiScaler installé ({v}) · mise à jour XeFG recommandée', { v: esc(opt.version || 'local') }))
        : t('Installer OptiScaler (Intel XeSS / XeFG & FSR 4 Lite par jeu)'),
      opt.installed
        ? t('Intel XeSS + XeFG/XeLL activé automatiquement en mode Performant (sans anti-triche) ou réglable jeu par jeu · A pour mettre à jour')
        : t('Gratuit et open-source (GitHub officiel) : injecte Intel XeSS / XeFG + XeLL et AMD FSR 4 Lite dans vos jeux PC'),
      async () => {
        busy(t('Téléchargement d’OptiScaler depuis GitHub…'));
        try { await api.post('/api/upscalers/install', { tool: 'optiscaler' }); toast(t('OptiScaler installé · activez-le depuis la fiche de chaque jeu')); }
        catch (e) { toast(e.message, { error: true }); }
        busy(null);
        rerender('optiscaler-install');
      }, 'optiscaler-install');

    const anr = st.anr || {};
    actionRow(s, 'i-bolt',
      anr.installed
        ? t('Apex Neural Rendering (ANR) installé ({v}) · SR + RR + FG prêts', { v: esc(anr.version || 'local') })
        : t('Installer Apex Neural Rendering (ANR · SR + Ray Reconstruction + FG)'),
      anr.installed
        ? t('Disponible comme préréglage 1 clic « Apex Neural » sur chaque fiche de jeu (coupe automatiquement FSR, RSR et AFMF) · A pour mettre à jour')
        : t('Paquet officiel apex-compute/ANR (DX12 / Vulkan sur AMD, Intel et NVIDIA) : upscaling neuronal, Ray Reconstruction et Frame Gen sans FSR'),
      async () => {
        busy(t('Téléchargement d’Apex Neural Rendering (ANR)…'));
        try { await api.post('/api/upscalers/install', { tool: 'anr' }); toast(t('Apex Neural Rendering (ANR) installé · préréglage prêt sur vos jeux')); }
        catch (e) { toast(e.message, { error: true }); }
        busy(null);
        rerender('anr-install');
      }, 'anr-install');

    const mag = st.magpie || {};
    actionRow(s, 'i-download2',
      mag.installed ? t('Magpie installé ({v}) · automatique par jeu', { v: esc(mag.version || 'local') }) : t('Installer Magpie (upscaling plein écran automatique)'),
      mag.installed
        ? t('Piloté automatiquement par KaneMode jeu par jeu (fiche du jeu → Performance → Personnalisé → Mise à l’échelle) · A pour mettre à jour')
        : t('Gratuit et open-source (GitHub Blinue/Magpie) : FSR 1, NIS, Lanczos, Anime4K sans jamais ouvrir de logiciel externe'),
      async () => {
        busy(t('Téléchargement de Magpie depuis GitHub…'));
        try { await api.post('/api/upscalers/install', { tool: 'magpie' }); toast(t('Magpie installé · activable jeu par jeu directement dans KaneMode')); }
        catch (e) { toast(e.message, { error: true }); }
        busy(null);
        rerender('magpie-install');
      }, 'magpie-install');
  },
  async look(s) {
    h2(s, 'i-palette', t('Apparence'));
    // Langue : l'interface se recharge pour l'appliquer partout (menus, widgets, streaming)
    const langName = t(LANGS.find(([id]) => id === lang)[1]);
    actionRow(s, 'i-globe', `${t('Langue')} · ${esc(langName)}`, esc(settings.lang ? t('Langue de l’interface, des widgets Game Bar et du streaming') : t('Automatique : langue de Windows')), async () => {
      const v = await dialog({
        title: t('Langue'),
        buttons: [{ label: t('Automatique (langue de Windows)'), value: 'auto', primary: !settings.lang }, ...LANGS.map(([value, label]) => ({ label: t(label), value, primary: settings.lang === value }))],
      });
      if (!v || v === (settings.lang || 'auto')) return;
      settings.lang = v === 'auto' ? undefined : v;
      saveSettings();
      location.reload();
    }, 'lang');
    const theme = ALL_THEMES.find(([, , v]) => Object.entries(v).every(([k, x]) => settings[k] === x));
    actionRow(s, 'i-palette', `${t('Thème')} · ${esc(theme ? theme[1] : t('Personnalisé'))}`, esc(t('Couleur, fond, coins et police en un choix · les ambiances règlent aussi les sons')), async () => {
      const v = await dialog({
        title: t('Thème'),
        buttons: [...ALL_THEMES.map(([value, label]) => ({ label, value, primary: theme && theme[0] === value })), { label: t('Fermer'), value: null }],
      });
      const th = ALL_THEMES.find(([id]) => id === v);
      if (!th) return;
      Object.assign(settings, th[2]);
      saveSettings();
      refresh();
    }, 'theme');
    const sw = infoRow(s, t('Couleur d’accent'), t('Boutons, curseurs et reflets · repris par le streaming'));
    const swatches = el('div', 'swatches');
    for (const c of ACCENTS) {
      const d = el('div', 'swatch' + (settings.accent === c ? ' active' : ''), icon('i-check'));
      d.style.setProperty('--sw', c);
      swatches.append(nav(d, () => { settings.accent = c; saveSettings(); swatches.querySelectorAll('.swatch').forEach(x => x.classList.toggle('active', x === d)); }, 'accent:' + c));
    }
    sw.append(swatches);
    const pick = (title, desc, key, options) => infoRow(s, title, desc, segmented(options.map(([value, label]) => ({ value, label })), effectiveSettings()[key], v => setAppearance(key, typeof settings[key] === 'boolean' ? v === 'true' : v), key));
    pick(t('Fond d’écran'), t('Derrière les menus'), 'background', [['art', t('Jaquette floue')], ['gradient', t('Dégradé animé')], ['dark', t('Uni')]]);
    infoRow(s, t('Taille de l’interface'), t('Pour un grand écran vu de loin, ou l’écran d’une console portable'), scaleSeg('scale'));
    pick(t('Taille des jaquettes'), t('Rangées de l’accueil et de l’émulation'), 'cardSize', [['s', t('Petite')], ['m', t('Moyenne')], ['l', t('Grande')]]);
    pick(t('Coins'), t('Jaquettes, boutons et panneaux'), 'corners', [['square', t('Carrés')], ['soft', t('Doux')], ['round', t('Arrondis')]]);
    pick(t('Police'), '', 'font', [['segoe', t('Segoe UI')], ['system', t('Système')]]);
    toggle(s, 'lowFx', t('Effets allégés'), t('Moins d’ombres, de flous et de reflets : plus fluide sur une console portable, plus économe en batterie'));
    toggle(s, 'solidPanels', t('Panneaux opaques'), t('Sans transparence ni flou : plus lisible, un peu plus léger pour la carte graphique'));
    toggle(s, 'badges', t('Toujours afficher la boutique'), t('Pastille de la boutique sur chaque jaquette de la bibliothèque'));

    h2(s, 'i-gamepad', t('Barre des boutons'));
    pick(t('Barre du bas'), t('Indications des boutons · compacte : plus de place pour l’interface'), 'hintsBar', [['full', t('Complète')], ['compact', t('Compacte')]]);

    h2(s, 'i-clock', t('Barre du haut'));
    pick(t('Horloge'), '', 'clock24', [['true', '24 h'], ['false', '12 h']]);
    toggle(s, 'clockSeconds', t('Afficher les secondes'), '');
    toggle(s, 'batteryPct', t('Pourcentage de batterie'), t('À côté de l’icône, sur les consoles et PC portables'));

    toggle(s, 'notifications', t('Notifications'), t('Nouveaux jeux détectés, ajouts…'));
  },

  async qam(s) {
    h2(s, 'i-grid', t('Accès rapide'));
    s.append(el('div', 'notice', t('Le panneau <b>Accès rapide</b> (bouton {a} de la manette, touche Q) règle vraiment Windows : mode de performance, volume, luminosité, Wi-Fi, Bluetooth, fréquence de l’écran, profil et puissance de la console. Choisissez ses sections et leur ordre.', { a: settings.padSwap ? t("Select") : t("Start") })));
    orderList(s, QAM_SECTIONS, 'qamOrder', 'qamHidden', 'qam');
  },

  async hdr(s) {
    const [p, sys] = await Promise.all([api.get('/api/hdr/auto'), api.get('/api/sys').catch(() => null)]);
    if (sys && sys.refresh && sys.refresh.available && sys.refresh.available.length > 1) {
      h2(s, 'i-view', t('Écran'));
      const rates = sys.refresh.available.filter(hz => hz >= 30).slice(-5);
      infoRow(s, t('Fréquence de l’écran'), t('Appliquée immédiatement à l’écran principal (120 Hz recommandé sur console VRR)'), segmented(
        rates.map(hz => ({ value: hz, label: hz + t(' Hz') })),
        sys.refresh.current,
        async v => {
          try {
            const r = await api.post('/api/sys', { cmd: 'refresh', value: +v });
            if (r && r.refresh) {
              sys.refresh.current = r.refresh;
              toast(t('Écran réglé sur {hz} Hz', { hz: r.refresh }));
            }
          } catch (e) { toast(e.message, { error: true }); }
        },
        'display-refresh',
      ));
    }
    h2(s, 'i-hdr', t('HDR automatique'));
    s.append(el('div', 'notice', p.screen < 0
      ? t('Aucun écran HDR pour l’instant. Ces réglages servent dès qu’une TV ou un écran HDR est branché.')
      : t('Windows passe en HDR quand il le faut et revient en SDR ensuite. KaneMode ne coupe que le HDR qu’il a lui-même allumé.')));
    const save = async patch => {
      try { Object.assign(p, await api.post('/api/hdr/auto', patch)); } catch (e) { toast(e.message, { error: true }); }
    };
    for (const [k, title, desc] of [
      ['games', t('Jeux lancés depuis KaneMode'), t('HDR au lancement, SDR à la fermeture')],
      ['outside', t('Jeux ouverts ailleurs'), t('Jeux de la bibliothèque lancés depuis Steam, l’app Xbox ou un raccourci')],
      ['noEmulation', t('Exclure l’émulation'), t('Jeux émulés, portages PC et émulateurs (RetroArch, Dolphin, Eden…), même lancés depuis Steam')],
      ['videos', t('Lecteurs vidéo'), t('VLC, MPC-HC, MPC-BE, PotPlayer ou mpv ouverts')],
      ['obs', t('Pause pendant OBS'), t('Pas de HDR automatique tant qu’OBS est ouvert : couleurs justes à l’enregistrement')],
    ]) s.append(switchRow({ title, desc, on: p[k], key: 'hdr-' + k, onToggle: v => save({ [k]: v }) }));
    // Streaming (comme le choix HDR de Remote Play) : suit le PC, toute la session, ou jamais
    infoRow(s, t('Streaming'), t('Automatique : quand le PC envoie du HDR (HDR activé dans les réglages du streaming)'), segmented([
      { value: 'auto', label: t('Automatique') }, { value: 'on', label: t('Toujours') }, { value: 'off', label: t('Jamais') },
    ], p.stream || 'auto', v => save({ stream: v }), 'hdr-stream'));
    s.append(el('div', 'notice', t('Chaque jeu peut avoir son propre choix : menu du jeu, <b>HDR du jeu</b>. « Toujours » passe avant l’exclusion de l’émulation.')));
  },

  async energy(s) {
    h2(s, 'i-power', t('Énergie'));
    s.append(el('div', 'notice', t('Profils appliqués d’eux-mêmes quand la console passe sur batterie ou sur secteur. Pour un réglage immédiat : accès rapide, section <b>Performance</b>.')));
    const [p, sys, d] = await Promise.all([api.get('/api/power/profiles'), api.get('/api/sys').catch(() => null), device()]);
    const save = async patch => {
      try { Object.assign(p, await api.post('/api/power/profiles', patch)); } catch (e) { toast(e.message, { error: true }); }
    };
    s.append(switchRow({
      title: t('Profils automatiques'), key: 'pw-auto', on: p.auto,
      desc: t('En branchant ou débranchant le chargeur, KaneMode applique le profil correspondant'),
      onToggle: v => save({ auto: v }),
    }));
    const hh = d && d.ok && d.handheld;
    if (hh && /^rog-ally/.test(hh.id)) s.append(switchRow({
      title: t('Puissance au branchement'), key: 'pw-plug-turbo', on: p.plugTurbo,
      desc: t('Branchée : Turbo à 30 W · débranchée : {w} W · un autre choix tient jusqu’au prochain branchement ou débranchement', { w: hh.id === 'rog-ally-x' ? 17 : 15 }),
      onToggle: v => save({ plugTurbo: v }),
    }));
    if (hh) s.append(switchRow({
      title: t('Éco avec l’économiseur d’énergie'), key: 'pw-saver-eco', on: p.saverEco,
      desc: /^rog-ally/.test(hh.id)
        ? t('Économiseur d’énergie de Windows actif : mode Éco à {w} W, icône de batterie verte · la puissance revient quand il s’arrête', { w: hh.id === 'rog-ally-x' ? 13 : 10 })
        : t('Économiseur d’énergie de Windows actif : mode Éco, icône de batterie verte · le profil revient quand il s’arrête'),
      onToggle: v => save({ saverEco: v }),
    }));
    const vendor = sys && sys.vendor && sys.vendor.modes ? sys.vendor : null;
    const VL = { silent: t('Silencieux'), quiet: t('Silencieux'), balanced: t('Équilibré'), performance: t('Performance'), turbo: t('Turbo') };
    for (const [src, title, icon1] of [['battery', t('Sur batterie'), 'i-battery'], ['ac', t('Sur secteur'), 'i-power']]) {
      h2(s, icon1, title);
      const prof = p[src] || {};
      const field = (label, desc, key, options) => infoRow(s, label, desc, segmented(
        [{ value: '', label: t('Inchangé') }, ...options.map(([value, lab]) => ({ value, label: lab }))],
        prof[key] ?? '', v => save({ [src]: { [key]: v === '' ? null : (typeof options[0][0] === 'number' ? +v : v) } }), `${src}-${key}`));
      field(t('Mode de performance'), t('Règle d’un coup Windows, le processeur et le profil de la console · les réglages suivants le précisent'), 'mode', PERF_MODES);
      if (vendor) field(t('Profil {a}', { a: hh ? esc(hh.maker) : t("de la console") }), t('Puissance et ventilateurs réglés par le constructeur'), 'vendor', vendor.modes.map(m => [m, VL[m] || m]));
      if (sys && sys.vendor && sys.vendor.tdp) field(t('Puissance (TDP, expérimental)'), t('{min} à {max} W, les trois limites égales', { min: sys.vendor.tdp.min, max: sys.vendor.tdp.max }), 'tdp', [8, 10, 15, 20, 25, 30].filter(w => w >= sys.vendor.tdp.min && w <= sys.vendor.tdp.max).map(w => [w, w + ' W']));
      if (sys && sys.cpu) {
        field(t('Limite du processeur'), t('Plus bas : moins de chaleur et plus d’autonomie'), 'cpuMax', [[50, '50 %'], [70, '70 %'], [85, '85 %'], [100, '100 %']]);
        infoRow(s, t('Turbo du processeur'), t('Désactivé : plus frais et plus économe, un peu moins rapide'), segmented(
          [{ value: '', label: t('Inchangé') }, { value: 'on', label: t('Activé') }, { value: 'off', label: t('Désactivé') }],
          prof.boost === true ? 'on' : prof.boost === false ? 'off' : '', v => save({ [src]: { boost: v === '' ? null : v === 'on' } }), `${src}-boost`));
        field(t('Priorité CPU / GPU (EPP)'), t('Priorité GPU (75) : libère des watts pour la puce graphique AMD · Priorité CPU (10) : émulation'), 'epp', [[75, t('GPU (75)')], [40, t('Équilibré (40)')], [10, t('CPU (10)')]]);
      }
      if (sys && sys.refresh && sys.refresh.available.length > 1) field(t('Fréquence de l’écran'), t('Moins d’images par seconde : plus d’autonomie'), 'refresh', sys.refresh.available.filter(hz => hz >= 30).slice(-4).map(hz => [hz, hz + t(' Hz')]));
      if (sys && sys.brightness != null) field(t('Luminosité'), '', 'brightness', [30, 50, 70, 100].map(v => [v, v + ' %']));
      actionRow(s, 'i-check', t('Appliquer maintenant'), t('Sans attendre de brancher ou débrancher le chargeur'), async () => {
        busy(t('Application du profil…'));
        try {
          const r = await api.post('/api/power/apply', { source: src, force: true });
          toast(r.errors && r.errors.length ? r.errors[0] : t('Profil « {toLowerCase} » appliqué', { toLowerCase: title.toLowerCase() }), { error: !!(r.errors && r.errors.length) });
        } catch (e) { toast(e.message, { error: true }); }
        finally { busy(null); }
      }, 'pw-apply-' + src);
    }
    if (hh && !vendor) {
      s.append(el('div', 'notice', t('Sur {a}, les profils de puissance du constructeur se règlent dans {b} (Paramètres → Appareil et pilotes) : KaneMode règle ici le mode d’alimentation de Windows, la fréquence et la luminosité.', { a: esc(hh.name), b: esc(hh.tool ? hh.tool.name : t("son logiciel")) })));
    } else if (vendor) {
      s.append(el('div', 'notice', t('Profils {a} : les mêmes que dans {b}. La puissance en watts est expérimentale : restez dans les valeurs proposées.', { a: esc(hh ? hh.maker : ''), b: esc(hh && hh.tool ? hh.tool.name : t("le logiciel du constructeur")) })));
    }
  },
  async handheldPerf(s) {
    const [cp, d] = await Promise.all([api.get('/api/console-perf').catch(() => null), device()]);
    if (!cp) return;
    const prefs = cp.prefs || {};
    const savePrefs = async patch => {
      try { Object.assign(prefs, await api.post('/api/console-perf/prefs', patch)); }
      catch (e) { toast(e.message, { error: true }); }
    };

    h2(s, 'i-bolt', t('Game Booster & Mémoire (APU AMD)'));
    s.append(switchRow({
      title: t('Priorité GPU automatique sur les jeux 3D (APU AMD)'), key: 'cp-auto-gpu', on: prefs.autoGpuPriority !== false,
      desc: t('Coupe CPU Boost et règle EPP à 75 automatiquement au lancement des jeux PC sur console AMD (hors émulation) pour donner plus de watts à l’iGPU'),
      onToggle: v => savePrefs({ autoGpuPriority: v }),
    }));
    s.append(switchRow({
      title: t('Purger la RAM avant chaque jeu'), key: 'cp-ram-launch', on: prefs.ramCleanOnLaunch !== false,
      desc: t('Vide la mémoire en veille avant l’ouverture d’un jeu : évite le swap SSD et les saccades sur consoles 16 Go'),
      onToggle: v => savePrefs({ ramCleanOnLaunch: v }),
    }));
    s.append(switchRow({
      title: t('Game Booster temps réel'), key: 'cp-booster', on: prefs.gameBooster !== false,
      desc: t('Priorité haute sur le jeu et mise en veille (EcoQoS) des navigateurs et tâches de fond pendant la partie, tout est restauré à la fermeture'),
      onToggle: v => savePrefs({ gameBooster: v }),
    }));
    s.append(switchRow({
      title: t('GPU Haute Performance automatique'), key: 'cp-gpu-pref', on: prefs.gpuHighPerf !== false,
      desc: t('Inscrit chaque jeu lancé en mode Haute Performance dans Windows DirectX'),
      onToggle: v => savePrefs({ gpuHighPerf: v }),
    }));
    actionRow(s, 'i-bolt', t('Libérer la RAM maintenant'),
      t('Nettoyage immédiat de la mémoire en veille (Standby List & Working Set)'),
      async () => {
        busy(t('Nettoyage de la mémoire…'));
        try {
          const r = await api.post('/api/console-perf/ram-clean');
          toast(r && r.freedMb > 0
            ? t('{mb} Mo de RAM libérés ({avail} Mo disponibles)', { mb: r.freedMb, avail: r.availAfterMb })
            : t('Mémoire déjà propre ({avail} Mo disponibles)', { avail: r ? r.availAfterMb : 0 }));
        } catch (e) { toast(e.message, { error: true }); }
        busy(null);
      }, 'cp-ram-now');

    const sc = cp.shaderCache || {};
    if (sc.present) {
      actionRow(s, 'i-trash',
        t('Vider le cache de shaders AMD ({mb} Mo · {n} fichiers)', { mb: sc.mb || 0, n: sc.files || 0 }),
        t('Supprime DxCache / VkCache / GLCache : utile en cas de saccades après une mise à jour de pilote AMD'),
        async () => {
          if (!(await confirmDialog(t('Vider le cache de shaders AMD ?'), t('Les shaders seront recompilés proprement au prochain lancement des jeux.'), t('Vider')))) return;
          busy(t('Nettoyage du cache de shaders AMD…'));
          try {
            const r = await api.post('/api/console-perf/shader-cache/clear');
            toast(t('{mb} Mo libérés ({n} fichiers supprimés)', { mb: r.freedMb || 0, n: r.removed || 0 }));
          } catch (e) { toast(e.message, { error: true }); }
          busy(null);
          rerender('cp-shaders');
        }, 'cp-shaders');
    }

    const gpus = (d && d.ok && d.gpus) || [];
    const primaryAmd = gpus.length > 0 && !gpus.some(g => String(g.vendor || '').toUpperCase() === '10DE') && gpus.some(g => String(g.vendor || '').toUpperCase() === '1002');
    if (primaryAmd && cp.vram && cp.vram.ramGb) {
      const v = cp.vram;
      const vText = v.vramGb != null
        ? t('RAM totale : {ram} Go · VRAM allouée : {vram} Go · conseillé : {rec} Go dans le BIOS ou le logiciel constructeur', { ram: v.ramGb, vram: v.vramGb, rec: v.recommendedGb })
        : t('RAM totale : {ram} Go · VRAM conseillée : {rec} Go (ou Auto)', { ram: v.ramGb, rec: v.recommendedGb });
      infoRow(s, v.status === 'low' ? t('VRAM AMD unifiée · faible') : v.status === 'high' ? t('VRAM AMD unifiée · élevée') : t('VRAM AMD unifiée'), vText);
    }

    h2(s, 'i-cpu', t('Optimisation Windows Console (réversible)'));
    const w = cp.windows || {};
    const flipTweak = async (name, value, key) => {
      busy(t('Application du réglage Windows…'));
      try {
        const r = await api.post('/api/console-perf/tweak', { name, value });
        toast(r && r.reboot ? t('Réglage enregistré (redémarrage requis pour prendre effet)') : t('Réglage Windows appliqué'));
      } catch (e) { toast(e.message, { error: true }); }
      busy(null);
      rerender(key);
    };
    if (w.gameMode !== null) s.append(switchRow({
      title: t('Mode Jeu Windows'), key: 'cp-gamemode', on: !!w.gameMode,
      desc: t('Stabilise la cadence d’images et bloque Windows Update pendant les parties'),
      onToggle: v => flipTweak('gameMode', v, 'cp-gamemode'),
    }));
    if (w.windowedOpt !== null) s.append(switchRow({
      title: t('Optimisations jeux fenêtrés (Flip Model)'), key: 'cp-winopt', on: !!w.windowedOpt,
      desc: t('Réduit la latence d’affichage et active le VRR / Auto HDR dans les jeux sans bordure'),
      onToggle: v => flipTweak('windowedOpt', v, 'cp-winopt'),
    }));
    if (w.hags !== null) s.append(switchRow({
      title: t('Planification GPU matérielle (HAGS)'), key: 'cp-hags', on: !!w.hags,
      desc: t('Délègue la file GPU au pilote (droits administrateur + redémarrage requis)'),
      onToggle: v => flipTweak('hags', v, 'cp-hags'),
    }));
    s.append(switchRow({
      title: t('Désactiver MPO (Multi-Plane Overlay)'), key: 'cp-mpo', on: !!w.mpoDisabled,
      desc: t('Utile sur AMD en cas de micro-saccades ou scintillements VRR en fenêtré (redémarrage requis)'),
      onToggle: v => flipTweak('mpoDisabled', v, 'cp-mpo'),
    }));
    const vbsOn = w.vbs === true || w.hvci === true;
    actionRow(s, 'i-lock',
      vbsOn ? t('Isolation du noyau (VBS / HVCI) : activée (−5 à −12 % FPS)') : t('Isolation du noyau (VBS / HVCI) : désactivée'),
      vbsOn
        ? t('Réduit sensiblement les performances brutes sur APU AMD · ouvrir Sécurité Windows pour la désactiver')
        : t('Déjà désactivée · performances brutes maximales sur APU AMD'),
      () => api.post('/api/open-settings', { page: 'core-isolation' }).catch(() => {}),
      'cp-vbs');
    if (cp.hasBackup) {
      actionRow(s, 'i-refresh', t('Restaurer les réglages Windows d’origine'),
        t('Remet tous les réglages Windows modifiés ici dans leur état initial'),
        async () => {
          if (!(await confirmDialog(t('Restaurer les réglages Windows ?'), t('Les réglages sauvegardés avant vos modifications seront rétablis.'), t('Restaurer')))) return;
          busy(t('Restauration…'));
          try {
            const r = await api.post('/api/console-perf/restore');
            toast(r && r.reboot ? t('Réglages restaurés (redémarrage recommandé)') : t('Réglages Windows restaurés'));
          } catch (e) { toast(e.message, { error: true }); }
          busy(null);
          rerender('cp-gamemode');
        }, 'cp-restore');
    }

    const rz = cp.ryzenadj || {};
    if (rz.supported) {
      h2(s, 'i-bolt', t('Contrôle universel APU AMD (RyzenAdj · optionnel)'));
      if (!rz.installed) {
        actionRow(s, 'i-download2', t('Installer RyzenAdj (TDP universel, température & horloge iGPU)'),
          t('Pour Steam Deck Windows, AYANEO, GPD, OneXPlayer, ZOTAC Zone, AOKZOE et mode avancé Ally / Legion Go · GitHub officiel FlyGoat/RyzenAdj'),
          async () => {
            const ok = await confirmDialog(
              t('Installer RyzenAdj ?'),
              t('RyzenAdj débloque le contrôle des watts (et Auto-TDP), la limite thermique et le verrouillage de fréquence iGPU sur tous les APU AMD.<br><br><b>Important</b> : RyzenAdj utilise un pilote bas niveau (WinRing0) pouvant entrer en conflit avec certains anti-triches noyau (Vanguard, ACE). Sur ROG Ally et Legion Go, le contrôle WMI constructeur reste toujours utilisé en priorité pour le TDP.'),
              t('Installer'),
            );
            if (!ok) return;
            busy(t('Téléchargement de RyzenAdj depuis GitHub…'));
            try {
              await api.post('/api/ryzenadj/install');
              toast(t('RyzenAdj installé · TDP universel, Auto-TDP et réglages iGPU disponibles'));
            } catch (e) { toast(e.message, { error: true }); }
            busy(null);
            rerender('rz-install');
          }, 'rz-install');
      } else {
        infoRow(s, t('Limite thermique APU (tctl-temp)'),
          t('Empêche l’APU AMD de dépasser cette température sans throttling brutal'),
          segmented([[75, '75 °C'], [80, '80 °C'], [85, '85 °C'], [90, '90 °C']].map(([value, label]) => ({ value, label })),
            rz.lastTemp ?? '', async v => {
              try { await api.post('/api/ryzenadj/temp', { tempC: +v }); toast(t('Limite thermique appliquée ({t} °C)', { t: v })); }
              catch (e) { toast(e.message, { error: true }); }
            }, 'rz-temp'));
        infoRow(s, t('Verrouillage horloge iGPU'),
          t('Stabilise les 1 % lows sur les jeux à 40–60 i/s (comme SteamOS) · Auto par défaut'),
          segmented([[0, t('Auto')], [1400, '1400'], [1600, '1600'], [1800, '1800'], [2000, '2000'], [2200, '2200']].map(([value, label]) => ({ value, label })),
            rz.lastGpuClock ?? 0, async v => {
              try {
                await api.post('/api/ryzenadj/gpu-clock', { mhz: +v });
                toast(+v > 0 ? t('Horloge iGPU fixée à {mhz} MHz', { mhz: v }) : t('Horloge iGPU remise en automatique'));
              } catch (e) { toast(e.message, { error: true }); }
            }, 'rz-gpuclk'));
        actionRow(s, 'i-trash', t('Désinstaller RyzenAdj ({v})', { v: esc(rz.version || 'installé') }),
          t('Supprime entièrement RyzenAdj de KaneMode'),
          async () => {
            if (!(await confirmDialog(t('Désinstaller RyzenAdj ?'), t('Le dossier RyzenAdj sera supprimé de KaneMode.'), t('Désinstaller'), true))) return;
            try { await api.post('/api/ryzenadj/uninstall'); toast(t('RyzenAdj désinstallé')); }
            catch (e) { toast(e.message, { error: true }); }
            rerender('rz-install');
          }, 'rz-uninstall');
      }
    }
  },
  async boot(s) {
    h2(s, 'i-media', t('Démarrage'));
    const cfg = await api.get('/api/config');
    const set = (k, v) => { settings[k] = v; saveSettings(); };
    infoRow(s, t('Animation'), t('Au lancement de KaneMode · n’importe quel bouton la passe'), segmented(
      [{ value: 'logo', label: t('Logo KaneMode') }, { value: 'video', label: t('Vidéo perso') }, { value: 'none', label: t('Aucune') }],
      settings.bootMode, v => {
        if (v === 'video' && !cfg.bootVideo) toast(t('Choisissez la vidéo plus bas (« Vidéo perso… »)'));
        set('bootMode', v);
      }, 'boot-mode'));
    infoRow(s, t('Son'), t('Joué avec le logo, qui apparaît pile sur son éclat, façon console de salon'), segmented(
      [{ value: 'chime', label: t('Son KaneMode') }, { value: 'custom', label: t('Son perso') }, { value: 'none', label: t('Aucun') }],
      settings.bootSound, v => {
        if (v === 'custom' && !cfg.bootSound) toast(t('Choisissez le son plus bas (« Son perso… »)'));
        set('bootSound', v);
      }, 'boot-sound'));
    infoRow(s, t('Volume du son'), t('Démarrage, mise en veille et réveil'), segmented(
      [25, 50, 70, 100].map(v => ({ value: v, label: v + ' %' })), settings.bootVolume,
      v => { set('bootVolume', +v); chime('wake'); }, 'boot-vol'));
    actionRow(s, 'i-play', t('Tester le démarrage'), t('Rejoue l’animation et le son choisis'), () => playBoot({ force: true, mode: settings.bootMode === 'none' ? 'logo' : settings.bootMode }), 'boot-play');
    h2(s, 'i-folder', t('Personnaliser'));
    actionRow(s, 'i-media', t('Vidéo perso…'), cfg.bootVideo ? t('Actuelle : {a} · A pour en choisir une autre', { a: esc(cfg.bootVideo) }) : t('Un fichier .mp4 ou .webm sur vos disques (votre ancienne vidéo est dans extras\\ du dossier KaneMode)'), async () => {
      const p = await pickFile('video', t('Choisir la vidéo de démarrage'));
      if (!p) return;
      await api.post('/api/config', { bootVideo: p });
      set('bootMode', 'video');
      toast(t('Vidéo de démarrage enregistrée'));
      rerender('boot-video');
    }, 'boot-video');
    if (cfg.bootVideo) actionRow(s, 'i-trash', t('Retirer la vidéo perso'), t('Revient au logo KaneMode'), async () => {
      await api.post('/api/config', { bootVideo: null });
      if (settings.bootMode === 'video') set('bootMode', 'logo');
      rerender('boot-video');
    }, 'boot-video-del');
    actionRow(s, 'i-music', t('Son perso…'), cfg.bootSound ? t('Actuel : {a} · A pour en choisir un autre', { a: esc(cfg.bootSound) }) : t('Un fichier .mp3, .wav, .ogg ou .m4a, idéalement de 2 à 5 secondes · le logo apparaît pile sur le pic du son'), async () => {
      const p = await pickFile('audio', t('Choisir le son de démarrage'));
      if (!p) return;
      await api.post('/api/config', { bootSound: p });
      set('bootSound', 'custom');
      toast(t('Son de démarrage enregistré'));
      rerender('boot-sound-pick');
    }, 'boot-sound-pick');
    if (cfg.bootSound) actionRow(s, 'i-trash', t('Retirer le son perso'), t('Revient au son KaneMode'), async () => {
      await api.post('/api/config', { bootSound: null });
      if (settings.bootSound === 'custom') set('bootSound', 'chime');
      rerender('boot-sound-pick');
    }, 'boot-sound-del');
    toggle(s, 'splash', t('Logo pendant le chargement'), t('Quand l’animation de démarrage est désactivée'));
  },

  async shortcuts(s) {
    const d = await device();
    renderShortcutsView(s, { h2, infoRow, device: d });
  },

  async pad(s) {
    h2(s, 'i-gamepad', t('Manette'));
    infoRow(s, t('Symboles des boutons'), t('Automatique : selon la manette utilisée'), segmented([{ value: 'auto', label: t('Automatique') }, { value: 'xbox', label: t('Xbox') }, { value: 'ps', label: 'PlayStation' }], settings.padGlyphs, v => { settings.padGlyphs = v; saveSettings(); }, 'glyphs'));
    infoRow(s, t('Boutons Select et Start'), t('Menu principal et accès rapide'), segmented(
      [{ value: 'false', label: t('Select : menu · Start : accès rapide') }, { value: 'true', label: t('Start : menu · Select : accès rapide') }],
      String(!!settings.padSwap), v => { settings.padSwap = v === 'true'; saveSettings(); renderHints(); }, 'padSwap'));
    infoRow(s, t('Mode souris'), t('Maintenez Start/Options 1 s. Dans KaneMode : stick gauche et boutons pour naviguer, stick droit pour le curseur. Dans les autres fenêtres : sticks pour le curseur, A/Croix pour cliquer, Y/Triangle pour le clic droit, B/Rond pour revenir en arrière, X/Carré maintenu avec le stick pour défiler, LB/L1 pour le clic du milieu, RB/R1 pour avancer, croix pour défiler par crans.'));
    s.append(el('div', 'notice', t('Le mode souris reste actif dans les autres fenêtres, les boutiques, les jeux et le streaming, jusqu’au prochain appui long sur Start/Options. Certaines fenêtres administrateur et les écrans sécurisés de Windows peuvent refuser les entrées.')));
    toggle(s, 'xboxPad', t('Manette Xbox pour les jeux'), t('Les jeux voient une seule manette Xbox : celle que vous tenez (console, Xbox, PlayStation, Nintendo), avec ses vibrations. Les jeux d’émulation et le streaming gardent les vraies manettes.'));
    page.builtinRow = switchRow({ title: t('Manette intégrée'), desc: t('Active par défaut ; cède automatiquement la place dès qu’une manette externe est connectée. Coupez-la ici pour l’ignorer en permanence dans les jeux (KaneMode l’écoute toujours).'), on: !xboxState || xboxState.builtin !== false, key: 'builtin-pad', onToggle: on => native.send('builtin-pad', { on }) });
    s.append(page.builtinRow);
    toggle(s, 'tvExternalPad', t('Mode TV : externe prioritaire'), t('Avec le profil d’affichage TV, la manette intégrée est mise de côté dès qu’une manette externe est connectée. Choix rapide aussi dans l’Accès rapide → Manettes.'));
    page.xboxStatus = infoRow(s, t('État'), '…');
    if (native.available) actionRow(s, 'i-refresh', t('Réparer et reconnecter les manettes'), t('Rétablit le Mode Manette matériel (ROG Ally / Ally X), lève tout masquage HidHide et relance la détection des boutons et de la croix directionnelle'), () => {
      native.send('pads-reconnect', {});
      native.send('xbox-pad', {});
      toast(t('Manettes réinitialisées'));
    }, 'pads-repair');
    if (!xboxState || !xboxState.vigem || !xboxState.hidhide || !xboxState.order) actionRow(s, 'i-download2', xboxState && xboxState.orderOutdated ? t('Mettre à jour le service Joueur 1…') : t('Installer les pilotes de manette…'), t('ViGEmBus et HidHide, gratuits, depuis leur page officielle · une autorisation de Windows à accepter, une seule fois'), async () => {
      busy(t('Installation des pilotes de manette…'));
      try {
        const r = await api.post('/api/pads/xbox-drivers');
        toast(r.restart ? t('Pilotes installés : redémarrez la console pour terminer') : t('Pilotes installés'));
      } catch (e) { toast(e.message, { error: true }); }
      finally { busy(null); native.send('xbox-pad', {}); }
    }, 'xbox-drivers');
    native.send('xbox-pad', {});
    showXboxState();

    h2(s, 'i-view', t('Game Bar et multitâche (manettes non-Xbox)'));
    toggle(s, 'padGuideShortcuts', t('Bouton PS / Home (PlayStation, Nintendo)'), t('Reproduit le bouton Xbox sur DualSense, DualShock 4, Switch Pro et Joy-Con : appui court pour la Game Bar, appui long (0,5 s) pour le multitâche.'));
    const padAct = (title, desc, key, opts) => infoRow(s, title, desc, segmented(
      opts.map(([value, label]) => ({ value, label })),
      settings[key], v => { settings[key] = v; saveSettings(); }, key));
    padAct(t('Appui court sur PS / Home'), t('Relâché avant 0,5 s'), 'padGuideShort', [
      ['gamebar', t('Game Bar')], ['taskview', t('Multitâche')], ['qam', t('Accès rapide')], ['home', t('Accueil')], ['none', t('Rien')],
    ]);
    padAct(t('Appui long sur PS / Home'), t('Maintenu 0,5 s (vibration courte)'), 'padGuideLong', [
      ['taskview', t('Multitâche')], ['gamebar', t('Game Bar')], ['osk', t('Clavier virtuel')], ['screenshot', t('Capture')], ['home', t('Accueil')], ['none', t('Rien')],
    ]);
    padAct(t('Bouton Mute (DualSense) / Capture (Switch)'), t('Un seul clic sans attendre d’appui long · jamais utilisé par les jeux PC'), 'padExtraAction', [
      ['taskview', t('Multitâche')], ['gamebar', t('Game Bar')], ['osk', t('Clavier virtuel')], ['screenshot', t('Capture')], ['none', t('Rien')],
    ]);
    toggle(s, 'padTouchpadExtra', t('Inclure le clic du pavé tactile (PS4 / PS5)'), t('Déclenche la même action que Mute / Capture · désactivé par défaut car certains jeux l’utilisent pour la carte.'));
    toggle(s, 'padComboShortcuts', t('Combinaisons universelles (Select + LB / RB / Y)'), t('Select + LB : Multitâche · Select + RB : Game Bar · Select + Y : Clavier virtuel · fonctionne avec toutes les manettes, en pause pendant le streaming.'));
    s.append(el('div', 'notice', t('Si Steam tourne en arrière-plan, désactivez « Le bouton Guide active Steam » dans ses réglages pour éviter les doubles déclenchements. Au-dessus d’un jeu administrateur, KaneMode bascule automatiquement sur le protocole Game Bar ou la manette Xbox virtuelle.')));

    page.padName = infoRow(s, t('Aucune manette détectée'), t('Appuyez sur un bouton de la manette pour la réveiller'));
    const tester = el('div', 'set-row');
    tester.style.gridTemplateColumns = '1fr';
    page.buttons = el('div', 'tester', PAD_NAMES.map(n => `<span>${n}</span>`).join(''));
    page.sticks = el('div', 'sticks', t('<div class="stick"><i></i></div>Stick gauche<div class="stick"><i></i></div>Stick droit'));
    tester.append(el('div', 'txt', t('<b>Testeur de boutons</b><small>Les boutons s’allument quand vous appuyez dessus</small>')), page.buttons, page.sticks);
    s.append(tester);
    page.mouseStatus = infoRow(s, t('Diagnostic du curseur'), t('Activez le mode souris puis déplacez le stick droit.'));
  },

  async access(s) {
    h2(s, 'i-info', t('Accessibilité'));
    toggle(s, 'reduceMotion', t('Réduire les animations'), t('Supprime les zooms, fondus et reflets'));
    toggle(s, 'highContrast', t('Contraste élevé'), t('Textes plus lisibles et contour jaune très visible autour de l’élément sélectionné'));
    infoRow(s, t('Taille de l’interface'), t('Aussi réglable dans Apparence'), scaleSeg('scale2'));
  },

  async power(s) {
    h2(s, 'i-moon', t('Veille'));
    toggle(s, 'preventIdleLock', t('Empêcher le verrouillage automatique de Windows'), t('Pendant KaneMode, le streaming et les jeux suivis · la veille choisie et le verrouillage manuel restent disponibles'));
    actionRow(s, 'i-moon', t('Mettre en veille maintenant'), native.available ? t('L’écran s’éteint en fondu ; au réveil, KaneMode revient là où vous étiez') : t('Simulée dans le navigateur : n’importe quel bouton réveille'), () => sleepNow(), 'sleep-now');
    const mins = (list, key, never = t('Jamais')) => segmented(list.map(v => ({ value: v, label: v ? `${v} min` : never })), settings[key], v => { settings[key] = +v; saveSettings(); }, key);
    infoRow(s, t('Écran de veille après'), t('Les illustrations de vos jeux défilent · le premier bouton le ferme, sans rien lancer'), mins([0, 1, 2, 3, 5, 10], 'screensaverAfter'));
    infoRow(s, t('Style de l’écran de veille'), t('Diaporama plein écran des jeux ou logo rebondissant rétro (SteamOS 3.9)'), segmented([
      { value: 'art', label: t('Diaporama Big Art') },
      { value: 'dvd', label: t('Logo rebondissant') },
    ], settings.screensaverStyle || 'art', v => { settings.screensaverStyle = v; saveSettings(); }, 'screensaverStyle'));
    actionRow(s, 'i-image', t('Aperçu de l’écran de veille'), t('Lance immédiatement l’écran de veille choisi · un bouton suffit pour revenir'), () => showScreensaver(), 'screensaver-preview');
    infoRow(s, t('Atténuer l’écran après'), t('Sans activité dans KaneMode · le moindre bouton le rallume'), mins([0, 1, 2, 5, 10], 'dimAfter'));
    infoRow(s, t('Veille automatique sur batterie'), t('Consoles portables et PC portables · jamais pendant un jeu'), mins([0, 5, 10, 15, 30], 'sleepAfterBattery'));
    infoRow(s, t('Veille automatique sur secteur'), t('PC branché ou console en charge'), mins([0, 15, 30, 60], 'sleepAfterAC'));
    toggle(s, 'wakeAnimation', t('Animation de réveil'), t('Logo KaneMode et carillon au retour de veille, puis vérification des manettes'));
    const d = await device();
    if (d && d.ok) infoRow(s, d.modernStandby ? t('Veille moderne (S0)') : d.s3 ? t('Veille classique (S3)') : t('Veille indisponible'),
      d.modernStandby ? t('Comme une console : le PC s’endort et se réveille en une seconde, les téléchargements peuvent continuer.')
        : d.s3 ? t('Le PC s’endort entièrement ; la manette ou le clavier peuvent le réveiller selon le BIOS.') : t('Ce PC ne propose pas de veille (voir les options d’alimentation).'));
    actionRow(s, 'i-open', t('Options d’alimentation de Windows'), t('Bouton d’alimentation, écran, veille du système'), () => openWin('power'), 'win-power');
    s.append(el('div', 'notice', t('Comme sur SteamOS, <b>Mettre en veille</b> agit tout de suite, sans confirmation. Réglez le <b>bouton d’alimentation</b> de la console sur « Veille » dans les options d’alimentation de Windows pour retrouver le même geste.')));
  },

  async device(s) {
    h2(s, 'i-battery', t('Cet appareil'));
    // Description en cache (immédiate) ; l'analyse complète (WMI, plusieurs secondes sur une
    // console) est relancée en arrière-plan pour la prochaine visite
    const d = await device();
    if (!this.deviceRefreshed) { this.deviceRefreshed = true; setTimeout(() => device(true), 1500); }
    if (!d || !d.ok) { s.append(el('div', 'notice', t('Impossible de décrire cet appareil.'))); return; }
    const hh = d.handheld;
    const bat = d.battery ? ` · ${t('batterie {p} %', { p: d.battery.percent })}${d.battery.charging ? t(' (en charge)') : ''}` : '';
    infoRow(s, hh ? t('<span class="dot-ok"></span>{a} détectée{b}', { a: esc(hh.name), b: d.simulated ? ' (simulation)' : '' }) : t('<span class="dot-ko"></span>Pas une console portable'),
      `${esc(d.manufacturer)} ${esc(d.model)}${d.family && d.family !== d.model ? ` (${esc(d.family)})` : ''} · ${esc(d.cpu)} · ${d.memoryGb}${t(' Go')}${d.screenInches ? t(' · écran {screenInches}″', { screenInches: d.screenInches }) : ''}${bat}`);
    if (settings.demo || d.simulated) {
      infoRow(s, t('Simuler une console'), t('Démo : pour voir ces réglages sur un PC de bureau'), segmented(
        [{ value: '', label: t('Non') }, { value: 'rog-ally', label: 'ROG Ally' }, { value: 'legion-go', label: t('Legion Go') }, { value: 'steam-deck', label: t('Steam Deck') }],
        settings.simulateDevice || '', v => { settings.simulateDevice = v; saveSettings(); rerender('simulateDevice-' + v); }, 'simulateDevice'));
    }
    if (hh) {
      const tool = hh.tool;
      if (tool && tool.app) actionRow(s, 'i-open', t('Ouvrir {a}', { a: esc(tool.name) }), t('Mises à jour du BIOS et des pilotes, performances (TDP), boutons, éclairage'), () => openDevice(tool.app.target), 'hh-tool');
      // ASUS : pas besoin d'Armoury Crate, KaneMode suit lui-même le BIOS et les pilotes (plus bas)
      else if (tool && hh.maker !== 'ASUS') actionRow(s, 'i-globe', t('Installer {a}', { a: esc(tool.name) }), t('Logiciel {a} absent · ouvre la page d’assistance officielle', { a: esc(hh.maker) }), () => openDevice(hh.support), 'hh-tool');
      if (hh.support && tool && tool.app && hh.maker !== 'ASUS') actionRow(s, 'i-globe', t('Assistance {a}', { a: esc(hh.maker) }), t('BIOS, pilotes et manuels sur le site officiel'), () => openDevice(hh.support), 'hh-support');
      actionRow(s, 'i-grid', t('Adapter l’interface à cet écran'), t('Textes et jaquettes plus grands pour un écran de {a}″ tenu en main', { a: d.screenInches || 7 }), () => {
        settings.uiScale = 125; settings.badges = false; saveSettings(); toast(t('Interface adaptée à la console'));
      }, 'hh-scale');
      if (hh.id.startsWith('rog-')) buttonsBlock(s);
      if (hh.maker === 'ASUS') oemBlock(s, hh); // se remplit tout seul, sans retenir l'affichage
    }

    gpuBlock(s, d, hh); // se remplit tout seul, sans retenir l'affichage
    h2(s, 'i-download2', t('Autres pilotes (Windows Update)'));
    driversBlock(s);
  },

  async storage(s) {
    h2(s, 'i-drive', t('Stockage'));
    const [rawDrives, moveJob] = await Promise.all([
      api.get('/api/storage').catch(() => []),
      api.get('/api/storage/move').catch(() => ({ phase: 'idle' })),
    ]);
    const drives = Array.isArray(rawDrives) ? rawDrives : [];
    const activeJob = moveJob && ['measuring', 'copying', 'finalizing'].includes(moveJob.phase);
    if (activeJob) {
      const phaseLbl = moveJob.phase === 'measuring' ? t('Calcul de la taille…')
        : moveJob.phase === 'finalizing' ? t('Finalisation et vérification…')
          : t('{pct} % ({done} / {tot})', { pct: moveJob.percent || 0, done: fmt.size(moveJob.bytesCopied || 0), tot: fmt.size(moveJob.bytesTotal || 0) });
      const card = el('div', 'drive', `<div class="drive-head"><b>${esc(t('Déplacement : {name}', { name: moveJob.gameName || '' }))}</b><small>${esc(moveJob.from || '')} → ${esc(moveJob.to || '')} · ${esc(phaseLbl)}</small></div>` +
        `<div class="drive-bar"><i class="games" style="width:${Math.max(2, moveJob.percent || 0)}%"></i></div>`);
      s.append(card);
      if (moveJob.phase !== 'finalizing') {
        actionRow(s, 'i-trash', t('Annuler le déplacement en cours'), t('Supprime la copie partielle et conserve le jeu d’origine intact'), async () => {
          await api.post('/api/storage/move/cancel');
          toast(t('Annulation demandée…'));
          setTimeout(() => rerender(), 800);
        }, 'move-cancel');
      }
      setTimeout(() => { if (s.isConnected) rerender(); }, 1800);
    } else if (moveJob && moveJob.phase === 'error' && moveJob.error) {
      s.append(el('div', 'notice', esc(t('Dernier déplacement interrompu ({name}) : {err}', { name: moveJob.gameName || '', err: moveJob.error }))));
    }
    const multiDrive = Array.isArray(drives) && drives.length > 1;
    if (multiDrive) {
      s.append(el('div', 'notice', t('Sélectionnez un jeu ci-dessous pour le déplacer vers un autre disque (natif pour Steam, jonction NTFS transparente pour les autres boutiques) ou ouvrir sa fiche.')));
    }
    for (const d of drives) {
      const games = d.games.reduce((a, g) => a + g.size, 0);
      const used = d.total - d.free;
      s.append(el('div', 'drive', t('<div class="drive-head"><b>Disque {letter}</b><small>{gb} libres sur {gb2}</small></div>\n        <div class="drive-bar"><i class="games" style="width:{toFixed}%"></i><i class="other" style="width:{toFixed2}%"></i></div>\n        <div class="legend"><span style="--c:var(--accent)">Jeux {gb3}</span><span style="--c:rgba(255,255,255,.28)">Autres {gb4}</span><span style="--c:rgba(255,255,255,.08)">Libre {gb5}</span></div>', { letter: d.letter, gb: fmt.gb(d.free), gb2: fmt.gb(d.total), toFixed: (100 * games / d.total).toFixed(2), toFixed2: (100 * Math.max(0, used - games) / d.total).toFixed(2), gb3: fmt.gb(games), gb4: fmt.gb(Math.max(0, used - games)), gb5: fmt.gb(d.free) })));
      for (const g of d.games.slice(0, 12)) {
        const e = lib.byId(g.id);
        const sub = `${fmt.size(g.size)}${g.movable && multiDrive ? ' · ' + t('Déplaçable') : ''}`;
        const r = el('div', 'set-row nav', `<div class="txt"><b>${esc(g.name)}</b><small>${esc(sub)}</small></div><span></span>`);
        r.style.gridTemplateColumns = '1fr auto';
        const onPick = async () => {
          if (multiDrive && g.movable && e) {
            const act = await dialog({
              title: g.name,
              text: t('Installé sur <b>{letter}</b> ({size}).', { letter: esc(d.letter), size: fmt.size(g.size) }),
              buttons: [
                { label: t('Déplacer vers un autre disque…'), value: 'move', icon: 'i-drive', primary: true },
                { label: t('Ouvrir la fiche du jeu'), value: 'open', icon: 'i-play' },
                { label: t('Fermer'), value: null },
              ],
            });
            if (act === 'move') {
              const started = await moveGameStorageDialog(e, () => setTimeout(() => rerender(), 400));
              if (started) rerender();
            } else if (act === 'open') openGame(e);
          } else if (e) {
            openGame(e);
          }
        };
        s.append(e ? nav(r, onPick, 'store:' + g.id) : r);
      }
    }
  },

  async xbox(s) {
    h2(s, 'i-desktop', t('Mode Xbox (plein écran)'));
    const x = await api.get('/api/xboxmode');
    infoRow(s, x.enabled ? t('<span class="dot-ok"></span>Mode Xbox activé') : t('<span class="dot-ko"></span>Mode Xbox non activé'),
      t('Windows {a} · {b}', { a: esc(x.windows), b: x.compatible ? (x.native ? 'build compatible (native)' : t("build compatible (ancienne méthode)")) : t("build non compatible : mettez Windows à jour") }));
    infoRow(s, 'XboxFullScreenExperienceTool', x.toolInstalled ? t('Installé : {a}', { a: esc(x.toolPath) }) : t('Non installé'));
    infoRow(s, t('Activation automatique du mode Xbox'), x.enabler ? t('Prête') : t('Non disponible sur cette installation'));
    infoRow(s, native.available ? t('<span class="dot-ok"></span>App native KaneMode') : t('<span class="dot-ko"></span>Version navigateur (prototype)'),
      native.available ? t('Déclarée à Windows comme application de jeu : elle peut devenir l’application d’accueil du mode Xbox.')
        : t('Seule l’app native peut devenir l’application d’accueil : native\\build.ps1 -Register'));
    actionRow(s, 'i-open', t('Ouvrir les réglages du mode Xbox'), t('Paramètres Windows > Jeux > Mode Xbox : choisissez KaneMode comme application d’accueil'), async () => {
      openWin('xbox');
    }, 'open-xbox-settings');
    s.append(el('div', 'notice', t('Le mode Xbox complet (celui qui permet de choisir l’application d’accueil) s’active avec <code>setup\\install.ps1</code>. Sur ce PC, {a}. Ensuite : réglages du mode Xbox → <b>Choisir l’application d’accueil</b> → <b>KaneMode</b>, et « Entrer en mode Xbox au démarrage ». Pour tout annuler : <code>setup\\uninstall.ps1 -RevertXboxMode</code>.', { a: x.enabled ? t("c’est déjà fait") : 'lancez-le en administrateur' })));
  },

  async system(s) {
    h2(s, 'i-cpu', t('Système'));
    const x = await api.get('/api/system').catch(() => null);
    const grid = el('div', 'sysgrid');
    if (x) {
      const cell = (k, v) => `<div><small>${k}</small><b>${esc(v)}</b></div>`;
      grid.innerHTML = cell(t('Processeur'), t('{trim} ({cores} cœurs)', { trim: x.cpuName.trim(), cores: x.cores })) + cell(t('Mémoire'), `${fmt.gb(x.memUsed)} / ${fmt.gb(x.memTotal)}`)
        + cell(t('Système'), x.os) + cell(t('Allumé depuis'), fmt.duration(x.uptime)) + cell(t('Hôte'), t('Node {node}', { node: x.node })) + cell(t('Données'), x.dataDir);
    }
    s.append(grid);
    updatesBlock(s);
    actionRow(s, 'i-star', t('Nouveautés de cette version'), t('Résumé des fonctions ajoutées dans la dernière mise à jour de KaneMode'), async () => {
      const u = await api.get('/api/update').catch(() => null);
      showWhatsNew((u && u.current) || '5.0.0');
    }, 'whats-new');
    h2(s, 'i-cpu', t('Interface'));
    actionRow(s, 'i-restart', t('Redémarrer l’interface'), t('Recharge KaneMode sans quitter'), () => location.reload(), 'reload');
  },

  // Journal : dernières erreurs de l'app, de l'hôte et du streaming, et copie de la fin des journaux
  async logs(s) {
    h2(s, 'i-file', t('Journal'));
    const r = await api.get('/api/logs').catch(() => null);
    actionRow(s, 'i-file', t('Copier le journal'), t('La fin des journaux de KaneMode et du streaming, à coller dans un message'), async () => {
      try {
        const { text } = await api.get('/api/logs?copy=1');
        await copyToClipboard(text);
        toast(t('Journal copié'));
      } catch (e) { toast(t('Copie impossible : {a}', { a: e.message }), { error: true }); }
    }, 'logs-copy');
    if (!r) { s.append(el('div', 'notice', t('Journal illisible pour l’instant.'))); return; }
    const day = at => { const d = new Date(String(at).replace(' ', 'T')); return isNaN(d) ? esc(at) : d.toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }); };
    const times = n => (n > 1 ? ' · ' + t('{n} fois', { n }) : '');
    const SOURCES = { app: t('App'), host: t('Hôte') };
    // Chaque erreur est sélectionnable (la liste défile à la manette) ; A copie cette erreur seule
    const entry = (text, desc, detail, key) => {
      const row = infoRow(s, esc(text), desc);
      row.classList.add('log-row');
      nav(row, async () => {
        try { await copyToClipboard([text, ...(detail || [])].join('\n')); toast(t('Erreur copiée')); }
        catch (e) { toast(t('Copie impossible : {a}', { a: e.message }), { error: true }); }
      }, key);
    };
    const list = r.app.slice(0, 12);
    if (!list.length) s.append(el('div', 'notice', t('Aucune erreur récente de KaneMode.')));
    list.forEach((e, i) => entry(e.text, `${SOURCES[e.source] || ''} · ${day(e.at)}${times(e.count)}`, e.detail, 'log:' + i));
    h2(s, 'i-stream', t('Dernière session de streaming'));
    if (!r.engine.at) s.append(el('div', 'notice', t('Pas encore de journal du streaming : il est écrit à partir de la prochaine session.')));
    else if (!r.engine.errors.length) s.append(el('div', 'notice', t('Aucune erreur pendant la session du {d}.', { d: day(r.engine.at) })));
    r.engine.errors.slice(0, 8).forEach((e, i) => entry(e.text, esc(e.at) + times(e.count), null, 'elog:' + i));
  },
};

/** Copie dans le presse-papiers (API du navigateur, sinon l'ancienne méthode). */
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* non autorisé : ancienne méthode */ }
  const area = el('textarea');
  area.value = text;
  area.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.append(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error(t('presse-papiers refusé'));
}

page = definePage('settings', {
  libBound: true,
  title: () => t('Paramètres'),
  initialFocus: p => p.section ? 'sec:' + sectionOf(p.section) : null,
  render(p = {}, { refresh = false } = {}) {
    // Rafraîchissement : on garde l'élément sélectionné ; nouvelle visite : celui demandé
    const keep = refresh && focused && this.el.contains(focused) ? focused.dataset.key : null;
    const asked = p.section || SECTION_OF[p.focus] || this.section || 'library';
    const section = sectionOf(asked);
    // Bloc demandé à l'intérieur d'une rubrique (ex. Dolby dans Son et image) : on y va directement
    this.part = !refresh && asked !== section && !p.focus ? asked : null;
    this.show(keep ? this.section || section : section, keep || p.focus || this.initialFocus(p));
  },
  /** Affiche une catégorie. Sans `focus`, le focus ne bouge pas (survol de la barre latérale). */
  async show(section, focus) {
    const root = this.el;
    // La barre latérale est construite une fois : seul le contenu change
    if (!this.wrap || !root.contains(this.wrap)) {
      this.wrap = el('div', 'settings-wrap');
      this.side = el('div', 'settings-nav');
      this.side.setAttribute('aria-label', t('Paramètres'));
      this.side.dataset.zone = 'side';
      for (const [id, iconId, label] of SECTIONS) {
        const it = el('div', 'menu-item', `${icon(iconId)}${label}`);
        this.side.append(nav(it, () => this.enter(id), 'sec:' + id));
      }
      const content = el('div', 'settings');
      content.dataset.zone = 'content';
      this.wrap.append(this.side, content);
      root.replaceChildren(el('div', 'page-head', t('<h1>Paramètres</h1>')), this.wrap);
    }
    const changed = section !== this.section;
    this.section = section;
    cancelAnimationFrame(this.raf);
    for (const m of this.side.children) {
      const cur = m.dataset.key === 'sec:' + section;
      m.classList.toggle('current', cur);
      if (cur) { m.setAttribute('aria-current', 'true'); m.dataset.autofocus = ''; this.side._navLast = m; }
      else { m.removeAttribute('aria-current'); delete m.dataset.autofocus; }
    }
    if (focus && focus.startsWith('sec:')) focusIn(root, focus, { scroll: false });
    // Construit hors de l'écran puis remplace d'un coup : pas de page vide ni de saut
    const s = el('div', 'settings');
    s.dataset.zone = 'content';
    const entry = SECTIONS.find(([id]) => id === section);
    if (entry) s.append(el('div', 'settings-section-title', `${icon(entry[1])}<h2>${esc(entry[2])}</h2>`));
    const token = (this.token = {});
    this.wrap.lastElementChild.setAttribute('aria-busy', 'true');
    this.wrap.lastElementChild.inert = changed;
    const job = (async () => {
      // Les blocs de la rubrique se préparent en même temps, puis se rangent dans l'ordre
      const built = await Promise.all((entry ? entry[3] : [section]).map(async part => {
        const box = el('div', 'settings-part');
        box.dataset.part = part;
        try { await BUILDERS[part](box); }
        catch (e) { box.append(el('div', 'notice', t('Impossible de charger cette section : {a}', { a: esc(e.message) }))); }
        return box;
      }));
      s.append(...built);
      if (token !== this.token) return; // une autre catégorie a été demandée entre-temps
      const firstGroup = s.querySelector('.settings-part > h2');
      if (entry && firstGroup && firstGroup.textContent.trim() === entry[2]) firstGroup.remove();
      const old = this.wrap.lastElementChild;
      const hadFocus = focused && old.contains(focused);
      const top = old.scrollTop;
      old.replaceWith(s);
      // Même catégorie (rafraîchissement) : on reste au même endroit
      if (!changed) s.scrollTop = top;
      if (focus && !focus.startsWith('sec:')) focusIn(root, focus);
      else if (hadFocus) focusIn(s);
      if (this.part) {
        const box = s.querySelector(`[data-part="${this.part}"]`);
        this.part = null;
        if (box && box.firstElementChild) { focusIn(box); box.firstElementChild.scrollIntoView({ block: 'start' }); }
      }
      if (section === 'pad') this.live();
    })();
    this.loading = job.finally(() => { if (this.loading === job) this.loading = null; });
    return this.loading;
  },
  /** A (ou droite) sur une catégorie : on entre dans ses réglages. */
  async enter(id) {
    clearTimeout(this.hover);
    if (id !== this.section || !this.wrap.lastElementChild.children.length) await this.show(id);
    else if (this.loading) await this.loading;
    const pane = this.wrap.lastElementChild;
    focusIn(pane, pane._navLast && pane.contains(pane._navLast) ? pane._navLast.dataset.key : null);
  },
  button(k, { repeat = false } = {}) {
    if (k === 'right' && !repeat && focused && this.side && this.side.contains(focused) && !narrowSettingsMq.matches) {
      const id = focused.dataset.key && focused.dataset.key.startsWith('sec:') && focused.dataset.key.slice(4);
      if (id) { sfx('move'); this.enter(id); return true; }
    }
    return false;
  },
  onFocus(t) {
    // Comme sur SteamOS : parcourir les catégories affiche leur contenu
    clearTimeout(this.hover);
    const id = t.dataset.key && t.dataset.key.startsWith('sec:') && t.dataset.key.slice(4);
    if (id && id !== this.section) this.hover = setTimeout(() => this.show(id), 160);
  },
  back() {
    // B dans les réglages : retour à la liste des catégories
    if (focused && this.wrap && this.wrap.lastElementChild.contains(focused)) {
      const cur = this.side.querySelector('.current');
      if (cur) { setFocus(cur); return true; }
    }
    return false;
  },
  live() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (isUiPaused() || !this.el.classList.contains('active') || this.section !== 'pad') return;
    // Références DOM mises en cache une fois (zéro querySelectorAll / allocation par frame à 120 Hz)
    const btns = [...this.buttons.children];
    const dots = [...this.sticks.querySelectorAll('i')];
    const detail = this.mouseStatus.querySelector('small');
    const statuses = {
      off: t('Activez le mode souris puis déplacez le stick droit.'),
      idle: t('En attente d’un mouvement du stick droit.'),
      moving: t('Windows accepte les mouvements du curseur.'),
      rejected: t('Windows refuse les mouvements du curseur.'),
      desktop: t('Le bureau Windows courant suspend les entrées.'),
      suspended: t('Entrées suspendues pendant la veille ou le verrouillage.'),
      'no-controller': t('Aucune manette détectée'),
    };
    const tick = () => {
      if (isUiPaused() || !this.el.classList.contains('active') || this.section !== 'pad') { this.raf = 0; return; }
      if (padLive.connected) {
        const html = `<div class="txt"><b>${esc(tx(padLive.id.replace(/\(.*?\)/g, '').trim()) || t('Manette'))}</b><small>${tn(padLive.connected, '{n} manette connectée', '{n} manettes connectées')} · ${/054c/i.test(padLive.id) ? 'PlayStation' : t('Xbox / standard')}</small></div>`;
        if (this.padName._lastHtml !== html) { this.padName._lastHtml = html; this.padName.innerHTML = html; }
      }
      for (let i = 0; i < btns.length; i++) btns[i].classList.toggle('on', !!padLive.buttons[i]);
      const [lx, ly, rx, ry] = padLive.axes;
      dots[0].style.transform = `translate3d(${lx * 27}px, ${ly * 27}px, 0)`;
      dots[1].style.transform = `translate3d(${rx * 27}px, ${ry * 27}px, 0)`;
      const status = (statuses[mouseDiagnostic.status] || statuses.idle) + ' ' + t('Mouvements acceptés : {accepted} · refusés : {rejected}', mouseDiagnostic);
      if (detail.textContent !== status) detail.textContent = status;
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  },
  leave() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    clearTimeout(this.hover);
    for (const id of settingsTimers) clearInterval(id);
    settingsTimers.clear();
  },
  hints: () => [['a', t('Modifier')], ['b', t('Retour')]],
});
on('ui-pause', paused => {
  if (!page) return;
  if (paused) { cancelAnimationFrame(page.raf); page.raf = 0; }
  else if (page.el.classList.contains('active') && page.section === 'pad' && !page.raf) page.live();
});
