// Moteur de navigation : pages, couches (menus, dialogues), focus spatial et entrées
// manette / clavier / souris.
import { t } from './i18n.js';
import { $, $$, sfx, reduceMotion, settings, native, emit, on, isUiPaused, uiZoom } from './core.js';
import { prioritizeArt, prunePendingArt } from './cards.js';
import { createInputGate } from './input-gate.js';
import { createMouseFreshness } from './mouse-relay.js';
const inputGate = createInputGate();
let handoffTimer, bgSuspended = false, systemOskOpen = false, isHandheld = false, xpads = [];
let lastTouchAt = -1e9, lastRealPadAt = -1e9;
// Mode souris (Start maintenu, voir native/KaneMode.App/XInputPads.cs) : déclaré en tête pour éviter toute TDZ au démarrage masqué
export const mouseMode = { on: false };
export const mouseDiagnostic = { status: 'off', accepted: 0, rejected: 0, source: '', x: 0, y: 0 };
const startAt = {};
const START_HOLD_MS = 900;
const canNavigate = () => !systemOskOpen && inputGate.allows(!document.hidden, document.hasFocus() || xpads.length > 0);
export function suspendNavigation() {
  bgSuspended = false;
  inputGate.suspend(); swallow = true;
  for (const k in startAt) delete startAt[k];
  clearTimeout(handoffTimer);
  // Un moteur qui ne s'ouvre pas ne doit pas bloquer définitivement l'interface.
  handoffTimer = setTimeout(resumeNavigation, 20000);
}
export function resumeNavigation({ fromBackground = false } = {}) {
  clearTimeout(handoffTimer); handoffTimer = 0;
  const wasSuspended = bgSuspended || fromBackground;
  bgSuspended = false;
  inputGate.resume();
  if (wasSuspended) swallow = true;
}
native.on(m => {
  if (m.type === 'native') {
    isHandheld = !!m.handheld;
    if ((m.handheld || m.padConnected) && state.input === 'kbd' && !input.last) setInput('pad', state.padStyle);
  } else if (m.type === 'background') {
    bgSuspended = true;
    inputGate.suspend(); swallow = true;
    for (const k in startAt) delete startAt[k];
    clearTimeout(handoffTimer); handoffTimer = 0;
  } else if (m.type === 'resume') resumeNavigation({ fromBackground: true });
  else if (m.type === 'system-osk') {
    systemOskOpen = !!m.open;
    swallow = true;
    for (const k in startAt) delete startAt[k];
  }
});
window.addEventListener('focus', () => { if (bgSuspended && !handoffTimer && !document.hidden) resumeNavigation({ fromBackground: true }); });
document.addEventListener('pointerdown', e => { if (e.pointerType === 'touch') lastTouchAt = performance.now(); }, true);
document.addEventListener('pointermove', e => { if (e.pointerType === 'touch') lastTouchAt = performance.now(); }, true);

export const DIRS = ['up', 'down', 'left', 'right'];
export const narrowSettingsMq = matchMedia('(max-width: 800px)');
export const state = { page: null, history: [], layers: [], input: 'kbd', padStyle: 'xbox' };
const pages = {};
export const actions = {};     // actions des éléments statiques (data-action)
export const hooks = {};       // menu, qam, search : fournis par main.js

// ---------- Pages ----------
export function definePage(id, def) {
  def.id = id;
  def.el = $('#page-' + id);
  pages[id] = def;
  return def;
}
export const page = id => pages[id];
export const currentPage = () => pages[state.page];

export function go(id, params = {}, { push = true, scroll = null } = {}) {
  emit('activity');
  const from = pages[state.page], to = pages[id];
  if (!to) return;
  if (from) {
    from.savedFocus = focused && from.el.contains(focused) ? keyOf(focused) : from.savedFocus;
    if (push && from !== to) state.history.push({ id: from.id, params: from.params, focus: from.savedFocus, scroll: posOf(from.el, 'y') });
    anims.delete(from.el);
    from.el.classList.remove('active');
    from.leave && from.leave();
  }
  to.params = params;
  state.page = id;
  to.el.classList.add('active');
  for (const p of Object.values(pages)) {
    p.el.inert = p !== to;
    p.el.setAttribute('aria-hidden', String(p !== to));
  }
  const keep = from === to ? to.el.scrollTop : 0;
  anims.delete(to.el);
  prunePendingArt(to.el);
  to.render(params);
  // Retour sur une page : elle revient telle qu'on l'a quittée, sans remonter en haut puis
  // redescendre jusqu'au jeu choisi
  to.el.scrollTop = scroll != null ? scroll : keep;
  $('#page-title').textContent = to.title ? to.title(params) : '';
  $$('#menu [data-page]').forEach(m => m.classList.toggle('current', m.dataset.page === id));
  focusIn(to.el, params.focus || (to.initialFocus && to.initialFocus(params)) || (from === to ? keyOf(focused) : null), { scroll: 'instant' });
  renderHints();
}

/** Re-rend la page courante (données changées) en conservant le focus. */
export function refresh() {
  const p = currentPage();
  if (!p) return;
  const key = focused && p.el.contains(focused) ? keyOf(focused) : null;
  const top = p.el.scrollTop;
  prunePendingArt(p.el);
  p.render(p.params, { refresh: true });
  p.el.scrollTop = top;
  if (!state.layers.length) focusIn(p.el, key, { scroll: !!key && !p.el.querySelector(`[data-key="${CSS.escape(key)}"]`) });
  renderHints();
}

export function back() {
  const L = topLayer();
  if (L) { sfx('back'); return closeLayer(L); }
  const p = currentPage();
  // Widget Game Bar : pas de pages, B ferme la Game Bar (hooks.back, voir widget.js)
  if (!p) { if (hooks.back) { sfx('back'); hooks.back(); } return; }
  if (p.back && p.back() === true) return;
  if (!state.history.length) return;
  sfx('back');
  const h = state.history.pop();
  pages[h.id].savedFocus = h.focus;
  go(h.id, { ...h.params, focus: h.focus }, { push: false, scroll: h.scroll });
}

/** Retire de l'historique les pages d'un parcours terminé (ex. assistant d'ajout). */
export function dropHistory(ids) { state.history = state.history.filter(h => !ids.includes(h.id)); }
export function resetHistory() { state.history = []; }

// ---------- Couches ----------
export const topLayer = () => state.layers[state.layers.length - 1];

// Une couche modale garde le clavier et le lecteur d'écran dans ses propres contrôles.
function syncLayers() {
  const top = topLayer();
  const background = $('#pages') || $('#hud');
  if (background) background.inert = !!top;
  for (const layer of state.layers) layer.el.inert = layer !== top;
}

export function openLayer(layer) {
  layer.returnFocus = focused;
  state.layers.push(layer);
  emit('activity');
  layer.el.classList.add('open');
  layer.el.setAttribute('aria-hidden', 'false');
  if (layer.el.getAttribute('role') === 'dialog') {
    const title = layer.el.querySelector('h2, .osk-title');
    if (title) layer.el.setAttribute('aria-label', title.textContent);
  }
  syncLayers();
  if (layer.scrim && $('#scrim')) $('#scrim').classList.add('show');
  layer.onOpen && layer.onOpen();
  sfx('open');
  focusIn(layer.el, layer.focusKey, { scroll: false });
  renderHints();
  return layer;
}
export function closeLayer(layer = topLayer(), result) {
  if (!layer) return;
  state.layers = state.layers.filter(l => l !== layer);
  layer.el.classList.remove('open');
  layer.el.inert = true;
  layer.el.setAttribute('aria-hidden', 'true');
  syncLayers();
  if (!state.layers.some(l => l.scrim) && $('#scrim')) $('#scrim').classList.remove('show'); // pas de voile dans le widget Game Bar
  if (layer.returnFocus && layer.returnFocus.isConnected) setFocus(layer.returnFocus, { scroll: false, sound: false });
  else focusIn(scope());
  layer.onClose && layer.onClose(result);
  emit('activity');
  renderHints();
}

export const scope = () => (topLayer() ? topLayer().el : currentPage() ? currentPage().el : document.body);

// ---------- Focus ----------
export let focused = null;
const keyOf = e => (e && e.dataset ? e.dataset.key || null : null);

export const navItems = (root = scope()) => $$('[data-nav]', root).filter(e => !e.disabled && e.getAttribute('aria-disabled') !== 'true' && !e.closest('[inert]') && (e.offsetParent !== null || e.getClientRects().length));

export function focusIn(root, key, opts) {
  const items = navItems(root);
  const target = (key && items.find(e => e.dataset.key === key)) || items.find(e => e.dataset.autofocus != null) || items[0];
  if (target) setFocus(target, { sound: false, ...opts });
}

// Place de l'élément sélectionné dans le contenu de la page (voir move)
let spot = null;
// Colonne horizontale mémorisée lors d'une série de déplacements verticaux (évite de dériver vers la gauche/droite)
let anchorX = null;
const spotOnScreen = () => spot && { x: spot.x, y: spot.y - (spot.sc ? spot.sc.scrollTop * spot.k : 0) };
export function setFocus(target, { scroll = true, sound = true, keepAnchor = false } = {}) {
  if (!target) return;
  if (!keepAnchor) anchorX = null;
  if (target !== focused) {
    if (focused) focused.classList.remove('focused');
    focused = target;
    target.classList.add('focused');
    // Le focus réel suit aussi la sélection : clavier et lecteurs d'écran retrouvent le même contrôle.
    target.tabIndex = -1;
    if (!target.hasAttribute('role') && !target.matches('button, input, select, textarea, a[href]')) target.setAttribute('role', 'button');
    if (target.classList.contains('card')) prioritizeArt(target);
    if (sound) sfx('move');
  }
  if (document.activeElement !== target && target.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true });
  // Mémoire de position : chaque rangée, groupe d'options et zone retient son dernier élément
  const row = target.closest('.row'), zone = target.closest('[data-zone]'), seg = target.closest('.segmented, .swatches');
  if (row) row._navLast = target;
  if (zone) zone._navLast = target;
  if (seg) seg._navLast = target;
  const owner = topLayer() || currentPage();
  if (owner && owner.onFocus) owner.onFocus(target);
  const revealed = scroll ? reveal(target, scroll === 'instant') : null;
  // Réutilise la mesure déjà faite dans reveal() (zéro double reflow / getBoundingClientRect)
  const sc = revealed ? revealed.scY : scrollerOf(target, 'y');
  const c = (revealed && revealed.rect) || target.getBoundingClientRect();
  const k = uiZoom || 1;
  spot = { sc, k, x: c.left + c.width / 2, y: c.top + c.height / 2 + (sc ? sc.scrollTop * k : 0) };
}

// ---------- Défilement ----------
// Défilement doux maison. scrollIntoView({behavior:'smooth'}) repartait de zéro à chaque répétition
// d'une direction maintenue (toutes les 90 ms) : la bibliothèque avançait par à-coups. Ici, chaque
// appui déplace seulement la cible ; l'animation en cours la rattrape sans jamais s'arrêter.
const anims = new Map(); // conteneur → { axis, target, last }
function scrollerOf(e, axis) {
  for (let p = e.parentElement; p && p !== document.documentElement; p = p.parentElement) {
    if (axis === 'y' ? p.scrollHeight <= p.clientHeight + 1 : p.scrollWidth <= p.clientWidth + 1) continue;
    const cs = getComputedStyle(p);
    const o = axis === 'y' ? cs.overflowY : cs.overflowX;
    if (o === 'auto' || o === 'scroll') return p;
  }
  return null;
}
const px = v => parseFloat(v) || 0;
/** Position de défilement de `sc` en cours (ou visée par l'animation). */
const posOf = (sc, axis) => { const a = anims.get(sc); return a && a.axis === axis ? a.target : axis === 'y' ? sc.scrollTop : sc.scrollLeft; };
export function scrollToPos(sc, axis, want, instant) {
  const max = axis === 'y' ? sc.scrollHeight - sc.clientHeight : sc.scrollWidth - sc.clientWidth;
  want = Math.round(Math.max(0, Math.min(max, want)));
  const cur = axis === 'y' ? sc.scrollTop : sc.scrollLeft;
  const set = v => { if (axis === 'y') sc.scrollTop = v; else sc.scrollLeft = v; };
  if (instant || reduceMotion || settings.reduceMotion || isUiPaused()) { anims.delete(sc); set(want); return; }
  const a = anims.get(sc);
  if (a && a.axis === axis) { a.target = want; a.max = max; return; }
  if (Math.abs(want - cur) < 1) return;
  const anim = { axis, target: want, last: cur, max, t: performance.now(), timer: 0 };
  anims.set(sc, anim);
  // Filet de sécurité léger sans setInterval : si Chromium suspend rAF, on saute à la cible
  const armWatchdog = () => {
    clearTimeout(anim.timer);
    anim.timer = setTimeout(() => {
      if (anims.get(sc) !== anim) return;
      anims.delete(sc);
      set(anim.target);
    }, 180);
  };
  armWatchdog();
  const step = now => {
    if (anims.get(sc) !== anim) { clearTimeout(anim.timer); return; }
    if (isUiPaused()) { clearTimeout(anim.timer); anims.delete(sc); set(anim.target); return; }
    const pos = axis === 'y' ? sc.scrollTop : sc.scrollLeft;
    // Défilement par l'utilisateur (molette, doigt) pendant l'animation : on le laisse faire
    if (Math.abs(pos - anim.last) > 3) { clearTimeout(anim.timer); anims.delete(sc); return; }
    const dt = Math.min(64, now - anim.t);
    anim.t = now;
    const d = anim.target - pos;
    if (Math.abs(d) < 1) { clearTimeout(anim.timer); set(anim.target); anims.delete(sc); return; }
    // Rattrapage exponentiel indépendant de la fréquence de l'écran (60 ou 120 Hz), vif et sans à-coup
    let move = d * (1 - Math.pow(0.70, dt / 16.7));
    if (Math.abs(move) < 1) move = Math.sign(d);
    const next = Math.max(0, Math.min(anim.max, pos + move));
    set(next);
    // Ne pas relire scrollTop immédiatement après écriture (évite un layout sync par frame)
    anim.last = next;
    armWatchdog();
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
/** Fait défiler juste assez pour montrer l'élément (marges : scroll-padding du conteneur). */
function reveal(target, instant) {
  let scY = null, r = null;
  const k = uiZoom || 1;
  for (const axis of ['y', 'x']) {
    const sc = scrollerOf(target, axis);
    if (axis === 'y') scY = sc;
    if (!sc) continue;
    if (!r) r = target.getBoundingClientRect();
    const cs = getComputedStyle(sc), c = sc.getBoundingClientRect();
    const cur = axis === 'y' ? sc.scrollTop : sc.scrollLeft, pos = posOf(sc, axis);
    const size = axis === 'y' ? sc.clientHeight : sc.clientWidth;
    // Position de l'élément dans le contenu du conteneur
    const start = (axis === 'y' ? r.top - c.top : r.left - c.left) / k + cur;
    const end = start + (axis === 'y' ? r.height : r.width) / k;
    const padA = px(axis === 'y' ? cs.scrollPaddingTop : cs.scrollPaddingLeft), padB = px(axis === 'y' ? cs.scrollPaddingBottom : cs.scrollPaddingRight);
    let want = pos;
    if (start - padA < want) want = start - padA;
    else if (end + padB > want + size) want = Math.min(start - padA, end + padB - size);
    if (want !== pos) scrollToPos(sc, axis, want, instant);
  }
  return { scY, rect: r };
}

// Nombre de colonnes d'une grille CSS mis en cache par largeur (évite getComputedStyle à chaque touche)
function gridColumns(group) {
  const w = group.clientWidth;
  if (group._colsW === w && group._cols) return group._cols;
  const cols = getComputedStyle(group).gridTemplateColumns.split(' ').filter(Boolean).length || 1;
  group._colsW = w;
  group._cols = cols;
  return cols;
}

// Dernier élément visité d'un groupe (rangée, zone), s'il est toujours affiché
const lastOf = (group, items) => (group && group._navLast && group._navLast.isConnected && items.includes(group._navLast) ? group._navLast : null);

export function move(dir, { repeat = false } = {}) {
  // Clavier virtuel (.kb) : confinement strict aux touches avec bouclage sur les bords (gauche↔droite, haut↔bas),
  // impossible de sortir accidentellement du clavier vers les résultats ou la barre d'état en tapant.
  if (focused && focused.isConnected && scope().contains(focused) && focused.classList.contains('key')) {
    const kb = focused.closest('.kb');
    if (kb) {
      const rows = [...kb.querySelectorAll('.kb-row')].map(r => [...r.querySelectorAll('.key[data-nav]')]).filter(r => r.length);
      const ri = rows.findIndex(r => r.includes(focused));
      if (ri >= 0) {
        if (dir === 'left' || dir === 'right') {
          const row = rows[ri];
          const ci = row.indexOf(focused);
          return setFocus(row[(ci + (dir === 'right' ? 1 : row.length - 1)) % row.length], { scroll: false });
        }
        const nextRow = rows[(ri + (dir === 'down' ? 1 : rows.length - 1)) % rows.length];
        const r = focused.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        let best = nextRow[0], bestDist = Infinity;
        for (const k of nextRow) {
          const c = k.getBoundingClientRect();
          const d = Math.abs(c.left + c.width / 2 - cx);
          if (d < bestDist) { bestDist = d; best = k; }
        }
        return setFocus(best, { scroll: false });
      }
    }
  }
  // Dans les rangées et grilles (Bibliothèque, Boutique, Émulation), le voisin est connu en O(1) sans mesurer toute la page.
  if (focused && focused.isConnected && scope().contains(focused) && !focused._dir) {
    const group = focused.parentElement;
    const isCard = focused.classList.contains('card') || focused.classList.contains('kw-tile');
    const isGrid = group && (group.classList.contains('grid') || group.classList.contains('kw-grid') || group.classList.contains('store-grid'));
    const isRow = group && (group.classList.contains('row') || group.classList.contains('kw-row'));
    if (isCard && (isGrid || isRow)) {
      let candidate;
      if (dir === 'left' || dir === 'right') {
        if (isGrid) {
          const columns = gridColumns(group);
          const index = focused.dataset.idx != null ? +focused.dataset.idx : Array.prototype.indexOf.call(group.children, focused);
          const next = index + (dir === 'right' ? 1 : -1);
          if (next >= 0 && next < group.children.length && Math.floor(next / columns) === Math.floor(index / columns)) {
            candidate = group.children[next];
          }
        } else {
          let sib = dir === 'right' ? focused.nextElementSibling : focused.previousElementSibling;
          while (sib && (!sib.hasAttribute('data-nav') || sib.hidden || sib.disabled)) {
            sib = dir === 'right' ? sib.nextElementSibling : sib.previousElementSibling;
          }
          candidate = sib;
        }
      } else if (isGrid) {
        const columns = gridColumns(group);
        const index = focused.dataset.idx != null ? +focused.dataset.idx : Array.prototype.indexOf.call(group.children, focused);
        const next = index + (dir === 'down' ? columns : -columns);
        candidate = group.children[next];
        // Dernière ligne incomplète : garder la colonne la plus proche.
        if (!candidate && dir === 'down' && Math.floor(index / columns) < Math.floor((group.children.length - 1) / columns)) candidate = group.lastElementChild;
      }
      if (candidate && candidate.hasAttribute('data-nav') && !candidate.hidden) return setFocus(candidate, { keepAnchor: dir === 'up' || dir === 'down' });
    }
  }
  let items = navItems();
  if (!items.length) return;
  if (!focused || !items.includes(focused)) {
    // Élément sélectionné retiré (bloc redessiné) : on reprend l'élément le plus proche de sa place,
    // au lieu du premier de la page (qui ramenait tout en haut)
    const at = spot && (!spot.sc || (spot.sc.isConnected && scope().contains(spot.sc))) ? spotOnScreen() : null;
    if (!at) return setFocus(items[0]);
    const d = e => { const c = e.getBoundingClientRect(); return Math.hypot(c.left + c.width / 2 - at.x, c.top + c.height / 2 - at.y); };
    return setFocus(items.reduce((a, b) => (d(b) < d(a) ? b : a)));
  }
  if (focused._dir && focused._dir(dir) === true) return; // ex. curseurs
  const vertical = dir === 'up' || dir === 'down';
  // Zones (ex. catégories à gauche et réglages à droite dans Paramètres) : haut et bas restent
  // strictement dans la zone courante (sauf barre d'onglets horizontale empilée sur petit écran <= 800 px).
  const zone = focused.closest('[data-zone]');
  const horizStrip = zone && zone.classList.contains('settings-nav') && narrowSettingsMq.matches;
  if (vertical && zone && !horizStrip) items = items.filter(e => zone.contains(e));
  // Contrôles horizontaux multi-options (.segmented, .swatches, .order-row, .pin-row) :
  // Gauche / Droite parcourt les options sans jamais s'échapper vers une autre colonne (zone),
  // et Haut / Bas passe directement au réglage précédent ou suivant même si les options sont sur 2 lignes.
  const inlineGroup = focused.closest('.segmented, .swatches, .order-row, .pin-row');
  if (!vertical && inlineGroup) {
    const groupItems = items.filter(e => inlineGroup.contains(e));
    const idx = groupItems.indexOf(focused);
    const adj = idx >= 0 ? groupItems[idx + (dir === 'right' ? 1 : -1)] : null;
    if (adj) return setFocus(adj);
    if (zone) return;
    items = items.filter(e => !inlineGroup.contains(e));
  }
  if (!vertical && zone && repeat) items = items.filter(e => zone.contains(e));
  const segGroup = focused.closest('.segmented, .swatches');
  if (vertical && segGroup) items = items.filter(e => !segGroup.contains(e));
  // Rangée horizontale (.row) : haut et bas quittent toujours la rangée (jamais de saut latéral dans la même ligne)
  const curRow = focused.closest('.row');
  if (vertical && curRow) items = items.filter(e => !curRow.contains(e));
  const r = focused.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  if (vertical) {
    if (anchorX == null) anchorX = cx;
  } else {
    anchorX = null;
  }
  const refX = vertical && anchorX != null ? anchorX : cx;
  // Grande grille (Bibliothèque / Émulation) : éviter de mesurer 500 cartes hors écran en entrant depuis le haut/bas
  const gridLimits = new Map();
  const cands = [];
  for (const e of items) {
    if (e === focused) continue;
    const p = e.parentElement;
    if (vertical && p && p.children.length > 60 && (p.classList.contains('grid') || p.classList.contains('kw-grid') || p.classList.contains('store-grid'))) {
      let lim = gridLimits.get(p);
      if (!lim) {
        const pr = p.getBoundingClientRect();
        const cols = gridColumns(p);
        const n = p.children.length;
        if (dir === 'down' && pr.top >= r.bottom - 4) lim = { min: 0, max: Math.min(n - 1, cols * 2) };
        else if (dir === 'up' && pr.bottom <= r.top + 4) lim = { min: Math.max(0, n - cols * 2), max: n - 1 };
        else lim = { min: 0, max: n - 1 };
        gridLimits.set(p, lim);
      }
      const idx = e.dataset.idx != null ? +e.dataset.idx : -1;
      if (idx >= 0 && (idx < lim.min || idx > lim.max)) continue;
    }
    const c = e.getBoundingClientRect();
    if (!c.width && !c.height) continue;
    const ex = c.left + c.width / 2, ey = c.top + c.height / 2;
    let gap, off;
    if (!vertical) {
      if (dir === 'right' ? ex <= cx + 1 : ex >= cx - 1) continue;
      if (c.bottom <= r.top + 4 || c.top >= r.bottom - 4) continue; // même rangée
      gap = dir === 'right' ? c.left - r.right : r.left - c.right;
      off = Math.abs(ey - cy);
    } else {
      if (dir === 'down' ? ey <= cy + 1 : ey >= cy - 1) continue;
      gap = dir === 'down' ? c.top - r.bottom : r.top - c.bottom;
      // Un élément dans la même colonne passe toujours devant un élément décalé, tout en départageant
      // plusieurs éléments superposés par leur proximité avec la colonne visée (refX).
      const overlap = Math.min(c.right, r.right) - Math.max(c.left, r.left);
      off = overlap > 0 ? Math.abs(ex - refX) * 0.25 : 140 + Math.abs(ex - refX);
    }
    cands.push({ e, gap: Math.max(gap, 0), off });
  }
  // Rien sur la même ligne : gauche et droite rejoignent quand même la zone voisine
  if (!cands.length && !vertical && zone) {
    const others = items.filter(e => {
      const z = e.closest('[data-zone]');
      if (!z || z === zone) return false;
      const c = e.getBoundingClientRect();
      return dir === 'right' ? c.left >= r.right - 1 : c.right <= r.left + 1;
    });
    if (!others.length) return;
    const near = others.slice().sort((a, b) => Math.abs(a.getBoundingClientRect().top - r.top) - Math.abs(b.getBoundingClientRect().top - r.top))[0];
    return setFocus(lastOf(near.closest('[data-zone]'), others) || near);
  }
  // Plus rien dans cette direction : on fait défiler pour montrer ce qui reste (notifications de
  // l'accès rapide, fin d'une page…), sinon ces informations resteraient sous la barre des boutons
  if (!cands.length) {
    const scrolled = vertical && nudgeScroll(focused, dir);
    // Tout en haut d'une page principale (hors zones de menus / sous-menus et hors répétition maintenue) :
    // Haut ouvre la barre d'état (notifications, réseau, batterie, heure).
    if (!scrolled && dir === 'up' && !repeat && !zone && !state.layers.length && hooks.statusUp) hooks.statusUp();
    return;
  }
  // Score spatial pondéré : évite qu'un petit bouton décalé de 500 px ne vole le focus à la vraie carte
  // située juste dans l'axe un peu plus bas, tout en respectant l'ordre naturel des rangées.
  const weight = vertical ? 1.8 : 2.5;
  let next = cands.slice().sort((a, b) => (a.gap + a.off * weight) - (b.gap + b.off * weight) || a.gap - b.gap || a.off - b.off)[0].e;
  // Retour dans une rangée, un sélecteur ou une zone déjà visitée : on retrouve l'élément actif ou quitté
  if (vertical) {
    const row = next.closest('.row');
    if (row && row !== curRow) next = lastOf(row, items) || next;
    const nextSeg = next.closest('.segmented, .swatches');
    if (nextSeg && nextSeg !== segGroup) {
      const active = nextSeg.querySelector('.active[data-nav]');
      next = (active && items.includes(active) ? active : null) || lastOf(nextSeg, items) || next;
    }
  } else {
    const z = next.closest('[data-zone]');
    if (z && z !== zone) next = lastOf(z, items) || next;
  }
  setFocus(next, { keepAnchor: vertical });
}

function nudgeScroll(from, dir) {
  for (let e = from.parentElement; e && e !== document.body; e = e.parentElement) {
    const oy = getComputedStyle(e).overflowY;
    if ((oy !== 'auto' && oy !== 'scroll') || e.scrollHeight <= e.clientHeight + 2) continue;
    const pos = posOf(e, 'y');
    const room = dir === 'down' ? e.scrollHeight - e.clientHeight - pos : pos;
    if (room < 2) continue;
    scrollToPos(e, 'y', pos + (dir === 'down' ? 1 : -1) * Math.min(room, e.clientHeight * 0.6));
    return true;
  }
  return false;
}

/** Rend un élément navigable ; `act` est appelé à la validation. */
export function nav(elm, act, key) {
  elm.dataset.nav = '';
  elm.tabIndex = -1;
  if (!elm.hasAttribute('role') && !elm.matches('button, input, select, textarea, a[href]')) elm.setAttribute('role', 'button');
  if (key != null) elm.dataset.key = key;
  if (act) elm._act = act;
  return elm;
}

export function activate(t) {
  if (!canNavigate() || inputLock.on) return;
  if (!t || !scope().contains(t) || t.disabled || t.getAttribute('aria-disabled') === 'true' || t.closest('[inert]')) return;
  const sound = t.dataset.sfx || 'select';
  if (t._act) { sfx(sound); return t._act(t); }
  const a = t.dataset.action && actions[t.dataset.action];
  if (a) { sfx(sound); a(t); }
}

// ---------- Dispatch des boutons ----------
export const inputLock = { on: false }; // vrai pendant la vidéo de démarrage
// Dernière action de l'utilisateur : les mises à jour de fond attendent qu'il ne navigue plus
export const input = { last: 0 };
export function press(k, opts) {
  if (!canNavigate()) return;
  input.last = Date.now();
  emit('activity');
  if (inputLock.on) return;
  const L = topLayer(), P = currentPage();
  const owner = L || P;
  if (owner && owner.button && owner.button(k, opts) === true) return;
  // Widget Game Bar : pas de pages, ses boutons propres (LB / RB : catégories) passent par hooks.button
  if (!owner && hooks.button && hooks.button(k, opts) === true) return;
  if (DIRS.includes(k)) return move(k, opts);
  switch (k) {
    case 'a':
      if (!focused || !focused.isConnected || !scope().contains(focused)) { focusIn(scope()); return; }
      return activate(focused);
    case 'b': return back();
    case 'menu':
      if (L && L.name === 'menu') return closeLayer(L);
      if (L && L.name !== 'qam') return;
      if (L) closeLayer(L);
      return hooks.menu && hooks.menu();
    case 'view':
      if (L && L.name === 'qam') return closeLayer(L);
      if (L && L.name !== 'menu') return;
      if (L) closeLayer(L);
      return hooks.qam && hooks.qam();
    case 'y':
      if (!L && state.page !== 'search') return go('search');
  }
}

// ---------- Indications de boutons ----------
const G = {
  xbox: { a: 'a|A', b: 'b|B', x: 'x|X', y: 'y|Y', lb: '|LB', rb: '|RB', lt: '|LT', rt: '|RT', left: '|◀', right: '|▶' },
  ps: { a: 'ps-a|✕', b: 'ps-b|○', x: 'ps-x|□', y: 'ps-y|△', lb: '|L1', rb: '|R1', lt: '|L2', rt: '|R2', left: '|◀', right: '|▶' },
  kbd: { a: 'key|' + t('Entrée'), b: 'key|' + t('Échap'), x: 'key|X', y: 'key|Y', lb: 'key|Pg↑', rb: 'key|Pg↓', lt: 'key|' + t('Début'), rt: 'key|' + t('Fin'), menu: 'key|M', view: 'key|Q', left: 'key|←', right: 'key|→' },
};
export function glyph(k) {
  const style = settings.padGlyphs === 'auto' ? state.padStyle : settings.padGlyphs;
  const set = state.input === 'pad' ? G[style] : G.kbd;
  // Menu principal et accès rapide : symbole du bouton Select (deux fenêtres) ou Start (trois traits)
  if (state.input === 'pad' && (k === 'menu' || k === 'view')) return `<span class="glyph"><svg><use href="#i-${padButton(k) === 'select' ? 'view' : 'menu'}"/></svg></span>`;
  const [cls, label] = (set[k] || '|' + k).split('|');
  return `<span class="glyph ${cls}">${label}</span>`;
}

export function renderHints() {
  const host = $('#hints');
  if (!host) return; // widget Game Bar : pas de barre d'indications
  const L = topLayer(), P = currentPage();
  const h = (k, label) => {
    const keys = Array.isArray(k) ? k : [k];
    return `<span class="hint" data-hint="${keys[0]}">${keys.map(glyph).join('')}<span>${label}</span></span>`;
  };
  const right = (L && L.hints ? L.hints() : P && P.hints ? P.hints(P.params) : [['a', t('Sélectionner')], ['b', t('Retour')]]);
  const left = L && L.noGlobal ? [] : [['menu', t('Menu')], ['view', t('<span class="label-long">Accès rapide</span>')]];
  const html = `<span class="left">${left.map(x => h(...x)).join('')}</span>${right.map(x => h(...x)).join('')}`;
  if (host._lastHtml !== html) {
    host._lastHtml = html;
    host.innerHTML = html;
  }
  $$('.shoulder[data-glyph]').forEach(s => {
    const g = glyph(s.dataset.glyph);
    if (s._glyphHtml !== g) { s._glyphHtml = g; s.innerHTML = g; }
  });
}

function setInput(mode, padStyle) {
  document.body.classList.toggle('pad-mode', mode === 'pad');
  const changed = mode !== state.input || (padStyle && padStyle !== state.padStyle);
  state.input = mode;
  if (padStyle) state.padStyle = padStyle;
  if (changed) renderHints();
}

// ---------- Clavier physique ----------
const KEYS = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  Enter: 'a', ' ': 'a', Escape: 'b', Backspace: 'b',
  m: 'menu', M: 'menu', q: 'view', Q: 'view', x: 'x', X: 'x', f: 'x', F: 'x', y: 'y', Y: 'y', '/': 'y',
  PageUp: 'lb', PageDown: 'rb', Home: 'lt', End: 'rt',
};
const ALLY_DESKTOP_KEYS = new Set(['Enter', 'Escape', 'Tab', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Backspace']);
let lastAllyHealAt = -1e9;
function maybeHealAllyDesktopMode(key) {
  if (!native.available || !ALLY_DESKTOP_KEYS.has(key)) return;
  const now = performance.now();
  if (now - lastAllyHealAt < 2500 || now - lastRealPadAt < 1500) return;
  if (xpads.some(p => p.buttons.some(b => b.pressed))) return;
  lastAllyHealAt = now;
  native.send('ally-heal', {});
}
function maybeHealAllyDesktopPointer() {
  if (!native.available || !isHandheld || mouseMode.on) return false;
  const now = performance.now();
  if (now - lastTouchAt < 800 || now - lastRealPadAt < 1500) return false;
  if (xpads.some(p => p.buttons.some(b => b.pressed))) return false;
  if (now - lastAllyHealAt >= 2500) {
    lastAllyHealAt = now;
    native.send('ally-heal', {});
  }
  return true;
}

addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  maybeHealAllyDesktopMode(e.key);
  if (e.key === 'Tab') {
    e.preventDefault();
    if (inputLock.on) return;
    setInput('kbd');
    input.last = Date.now();
    emit('activity');
    const items = navItems(), index = items.indexOf(focused);
    if (items.length) setFocus(items[index < 0 ? (e.shiftKey ? items.length - 1 : 0) : (index + (e.shiftKey ? -1 : 1) + items.length) % items.length]);
    return;
  }
  // Saisie de texte (clavier virtuel ou recherche) : les caractères vont au champ.
  const typing = (topLayer() && topLayer().typing) || (!topLayer() && currentPage() && currentPage().typing);
  if (typing && typing(e) === true) { e.preventDefault(); setInput('kbd'); return; }
  const k = KEYS[e.key];
  if (!k) return;
  e.preventDefault();
  setInput('kbd');
  press(k, { repeat: e.repeat });
});

// Coller du texte (Ctrl+V) dans un champ : utile pour une clé API.
document.addEventListener('paste', e => {
  const t = (topLayer() && topLayer().onPaste) || (!topLayer() && currentPage() && currentPage().onPaste);
  if (t) { e.preventDefault(); t(e.clipboardData.getData('text').trim()); }
});

// ---------- Manette (API Gamepad, disposition standard) ----------
// Select (View / Create) ouvre le menu principal, Start (Menu / Options) l'accès rapide ;
// Paramètres → Manette permet d'inverser.
const PAD = { 0: 'a', 1: 'b', 2: 'x', 3: 'y', 4: 'lb', 5: 'rb', 6: 'lt', 7: 'rt', 8: 'select', 9: 'start', 10: 'l3', 11: 'r3', 12: 'up', 13: 'down', 14: 'left', 15: 'right', 16: 'menu' };
// Repli DirectInput / xinputhid brut (quand Chromium expose mapping === '' au lieu de 'standard', ex. 0B05:1B4C) :
// boutons 6/7 = View/Menu (Select/Start) et croix directionnelle sur le chapeau POV axes[9].
const RAW_XBOX_PAD = { 0: 'a', 1: 'b', 2: 'x', 3: 'y', 4: 'lb', 5: 'rb', 6: 'select', 7: 'start', 8: 'l3', 9: 'r3', 10: 'menu' };
const RAW_SONY_PAD = { 0: 'x', 1: 'a', 2: 'b', 3: 'y', 4: 'lb', 5: 'rb', 6: 'lt', 7: 'rt', 8: 'select', 9: 'start', 10: 'l3', 11: 'r3', 12: 'menu' };
const STD_KEYS = ['a', 'b', 'x', 'y', 'lb', 'rb', 'lt', 'rt', 'select', 'start', 'l3', 'r3', 'up', 'down', 'left', 'right', 'menu'];
const KEY_XBIT = { a: 0x1000, b: 0x2000, x: 0x4000, y: 0x8000, lb: 0x100, rb: 0x200, select: 0x20, start: 0x10, l3: 0x40, r3: 0x80, up: 0x1, down: 0x2, left: 0x4, right: 0x8, menu: 0x400 };
const isStandardPad = p => !!(p && (p.native || p.mapping === 'standard' || (p.buttons && p.buttons.length >= 17)));
function collectPadButtons(p, down) {
  if (isStandardPad(p)) {
    p.buttons.forEach((b, i) => { if (b.pressed && PAD[i]) down.add(PAD[i]); });
    return;
  }
  const sony = isSony(p.id);
  const table = sony ? RAW_SONY_PAD : RAW_XBOX_PAD;
  p.buttons.forEach((b, i) => { if (b.pressed && table[i]) down.add(table[i]); });
  if (!sony && p.axes && p.axes.length >= 5) {
    const z = axis(p, 2);
    if (z > 0.35) down.add('lt');
    else if (z < -0.35) down.add('rt');
  }
  const hat = p.axes && p.axes[9];
  if (typeof hat === 'number' && hat >= -1.05 && hat <= 1.05) {
    const dir = Math.round((hat + 1) * 3.5);
    if (dir === 0 || dir === 1 || dir === 7) down.add('up');
    if (dir === 1 || dir === 2 || dir === 3) down.add('right');
    if (dir === 3 || dir === 4 || dir === 5) down.add('down');
    if (dir === 5 || dir === 6 || dir === 7) down.add('left');
  }
}
function rightStickAxes(p) {
  if (isStandardPad(p) || !p.axes || p.axes.length < 5) return [axis(p, 2), axis(p, 3)];
  return isSony(p.id) ? [axis(p, 2), axis(p, 5)] : [axis(p, 3), axis(p, 4)];
}
const padAction = k => (k === 'select' ? (settings.padSwap ? 'view' : 'menu') : k === 'start' ? (settings.padSwap ? 'menu' : 'view') : k);
/** Bouton physique d'une action globale (pour les indications) */
const padButton = k => (k === 'menu' ? (settings.padSwap ? 'start' : 'select') : k === 'view' ? (settings.padSwap ? 'select' : 'start') : k);
export const padLive = { id: '', buttons: [], axes: [0, 0, 0, 0], connected: 0 };
let swallow = false;
addEventListener('focus', () => { if (bgSuspended && !handoffTimer && !document.hidden) resumeNavigation({ fromBackground: true }); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) swallow = true; });
const armed = {};
// Certains pilotes signalent un stick en butée tant qu'il n'a pas bougé :
// un axe n'est pris en compte qu'après être passé une fois par le centre.
const axis = (p, i) => {
  const v = p.axes[i] || 0, key = p.index + ':' + i;
  if (Math.abs(v) < 0.3) armed[key] = true;
  return armed[key] ? v : 0;
};
const isSony = id => /054c|playstation|dualsense|dualshock|wireless controller/i.test(id);
// Manettes déjà lues nativement par C# (XInput + HID &IG_00 + DualShockReports Sony/Nintendo) :
// lorsque `xpads` est actif, ignorer leur doublon WebView2 élimine les doubles appuis (> 90 ms de retard Chromium)
// et les mauvais index de boutons Bluetooth LE (mapping === '' dans Chromium).
const isNativeCoveredWebPad = p => !!(p && /045e|0b05|054c|057e|xinput|xbox|playstation|dualsense|dualshock|wireless controller|pro controller|joy-con/i.test(String(p.id || '')));

// Manettes XInput lues par l'app native (native/KaneMode.App/XInputPads.cs) : l'API Gamepad de
// WebView2 ne les voyait plus toujours au retour d'une autre application (KanePlay). Les deux sources
// sont lues ensemble : une manette XInput vue par les deux compte une fois (même appui fusionné), et
// une manette vue par une seule marche quand même. En 1.8.0, les manettes de l'app remplaçaient
// celles de WebView2 : sur la ROG Ally X, une manette XInput inactive privait ainsi l'interface de
// la vraie manette.
// Boutons XInput → disposition standard de l'API Gamepad (A, B, X, Y, LB, RB, LT, RT, View, Menu, L3, R3, croix)
const XBITS = [0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, -1, -2, 0x20, 0x10, 0x40, 0x80, 0x1, 0x2, 0x4, 0x8, 0x400];
export function setNativePads(list) {
  const next = (Array.isArray(list) ? list : []).map(x => ({
    id: x.kind === 'ps' ? 'DualShock 4 (KaneMode)' : 'Manette XInput (KaneMode)', index: 100 + x.i, mapping: 'standard', native: true,
    buttons: XBITS.map(bit => ({ pressed: bit === -1 ? x.lt > 30 : bit === -2 ? x.rt > 30 : (x.b & bit) !== 0 })),
    axes: [x.lx, x.ly, x.rx, x.ry],
  }));
  // Retour du multitâche (l'app native n'envoie une liste non vide que lorsque KaneMode est devant) :
  // si l'évènement de premier plan est arrivé directement sur WebView2 sans réveiller WPF, on reprend.
  const returning = next.length && bgSuspended && !handoffTimer && !document.hidden;
  if (returning) { bgSuspended = false; inputGate.resume(); }
  // Dès qu'une vraie manette est présente au lancement, l'interface démarre en mode console (icônes manette, curseur masqué)
  if (next.length && state.input === 'kbd' && !input.last) setInput('pad', next.some(p => isSony(p.id)) ? 'ps' : 'xbox');
  // Retour d'arrière-plan seulement : un bouton encore enfoncé (celui qui a quitté KanePlay ou le multitâche) ne compte pas,
  // sans jamais avaler le premier appui légitime d'une manette qui vient juste de se connecter dans KaneMode actif.
  if (returning && !xpads.length) swallow = true;
  xpads = next;
  // Traité tout de suite, sans attendre l'image suivante (voir readPads)
  readPads();
  if (next.length && !isUiPaused()) ensurePadLoop();
}

// Journal de l'app (diagnostic sur la console) : premier appui reçu par chaque source
const logged = new Set();
function logSource(p) {
  const src = p.native ? p.id + ' (app)' : 'WebView2 : ' + p.id;
  if (logged.has(src)) return;
  logged.add(src);
  native.send('log', { text: t('Manette : premier appui reçu par {src}', { src }) });
}

// État de chaque bouton, par manette (une manette fantôme au bouton bloqué ne gêne pas les autres)
const heldBy = {};
// Compteur d'étapes de répétition (pour accélérer doucement dans les longues listes) et anti-rebond du stick
const repeatSteps = {}, stickState = {};
// Dernier appui et dernière répétition de chaque action, toutes manettes : la même pression vue par
// l'app et par WebView2 n'agit qu'une fois, sans jamais rejeter deux appuis rapides sur la même manette.
const lastPress = {}, lastPressSource = {}, lastRepeat = {};
const CROSS_SOURCE_DEDUP_MS = 90;
const SAME_SOURCE_DEBOUNCE_MS = 24;
const REPEAT_INITIAL_MS = 300;
const REPEAT_BASE_MS = 95;
const REPEAT_FAST_MS = 68;
const STICK_ON = 0.45, STICK_OFF = 0.30, STICK_SNAPBACK_MS = 65, STICK_SNAPBACK_ON = 0.64;
const OPPOSITE_DIR = { left: 'right', right: 'left', up: 'down', down: 'up' };

// Lecture des manettes à chaque image. Quand Chromium croit la page masquée (fenêtre recouverte,
// retour de KanePlay), requestAnimationFrame s'arrête : une minuterie prend alors le relais, et les
// messages de manette de l'app sont traités dès leur arrivée.
let lastRead = 0;
// Allègement (2.4.0) : quand l'app fournit les manettes (XInput et HID, messages `xpad` traités dès
// leur arrivée), WebView2 est lu à 20 Hz au repos, et à 60 Hz sans bride dès qu'une direction est tenue
// (répétition parfaitement régulière sans à-coups).
let rafOn = false, padTimer = 0;
const nativeFeed = () => xpads.length > 0;
function poll() {
  rafOn = false;
  if (isUiPaused() && !mouseMode.on) return;
  readPads();
  if (!nativeFeed() && canNavigate() && !isUiPaused()) { rafOn = true; requestAnimationFrame(poll); }
}
function tickPads() {
  padTimer = 0;
  // Interface masquée derrière un jeu : zéro réveil JS (sauf mode souris actif)
  if (isUiPaused() && !mouseMode.on) return;
  const holding = Object.keys(heldBy).length > 0;
  if ((holding || performance.now() - lastRead > (nativeFeed() ? 40 : 100)) && (!isUiPaused() || xpads.length || mouseMode.on)) readPads();
  if (!rafOn && !nativeFeed() && canNavigate() && !isUiPaused()) { rafOn = true; requestAnimationFrame(poll); }
  padTimer = setTimeout(tickPads, canNavigate() && Object.keys(heldBy).length ? 16 : 50);
}
function ensurePadLoop() {
  if (GAMEBAR_PAGE) return;
  if (isUiPaused() && !mouseMode.on) return;
  if (!rafOn && !nativeFeed() && canNavigate() && !isUiPaused()) { rafOn = true; requestAnimationFrame(poll); }
  if (!padTimer) padTimer = setTimeout(tickPads, 50);
}
// Widgets Game Bar, par-dessus un jeu : pas de lecture à chaque image (120 fois par seconde sur la
// ROG Ally), qui prenait du temps au jeu. Le moniteur n'a pas besoin de manette ; le widget la lit
// 60 fois par seconde, seulement quand il a le focus (à 20, un appui bref pouvait être manqué et la
// navigation paraissait molle).
const GAMEBAR_PAGE = /\/(widget|monitor)\.html$/.exec(location.pathname);

function readPads() {
  lastRead = performance.now();
  if (!canNavigate()) {
    swallow = true;
    for (const k in startAt) delete startAt[k];
    // Le relais souris est distinct de la navigation : il reste permis derrière une autre fenêtre.
    if (mouseMode.on) relayMouse(navigator.getGamepads ? [...navigator.getGamepads()].filter(p => p && p.connected !== false) : [], performance.now());
    return; // Chromium peut toujours exposer une DualShock lorsque KanePlay a le premier plan.
  }
  const rawWeb = navigator.getGamepads ? [...navigator.getGamepads()].filter(p => p && p.connected !== false) : [];
  const web = native.available && xpads.length > 0 ? rawWeb.filter(p => !isNativeCoveredWebPad(p)) : rawWeb;
  const pads = [...xpads, ...web];
  const now = performance.now();
  let source = null;
  // Dans l'app native, `xpads` est déjà dédupliqué (sans compter ViGEmBus ni doubler XInput+HID) :
  // ne jamais laisser WebView2 gonfler le compteur en « 2 manettes connectées ».
  padLive.connected = native.available && xpads.length > 0 ? xpads.length : Math.max(xpads.length, web.length);
  if (pads.length && state.input === 'kbd' && !input.last) setInput('pad', pads.some(p => isSony(p.id)) ? 'ps' : 'xbox');
  const seen = new Set();
  for (const p of pads) {
    const down = new Set();
    collectPadButtons(p, down);
    const x = axis(p, 0), y = axis(p, 1);
    const [rx, ry] = rightStickAxes(p);
    // Stick analogique : seuil vif (0,45) avec hystérésis de relâchement (0,30) et protection anti-rebond
    // (snap-back) pour que lâcher un coup de stick franc ne déclenche jamais la direction opposée.
    const st = stickState[p.index] || (stickState[p.index] = { dir: null, releasedDir: null, releasedAt: -1e9 });
    const ax = Math.abs(x), ay = Math.abs(y);
    const activeH = st.dir === 'left' || st.dir === 'right';
    const activeV = st.dir === 'up' || st.dir === 'down';
    const threshX = activeH ? STICK_OFF : STICK_ON;
    const threshY = activeV ? STICK_OFF : STICK_ON;
    let stickDir = null;
    if (ax > threshX || ay > threshY) {
      const horiz = activeH ? ax >= ay * 0.82 : activeV ? ax > ay * 1.22 : ax >= ay;
      if (horiz && ax > threshX) stickDir = x < 0 ? 'left' : 'right';
      else if (!horiz && ay > threshY) stickDir = y < 0 ? 'up' : 'down';
      if (stickDir && st.releasedDir && stickDir === OPPOSITE_DIR[st.releasedDir] && now - st.releasedAt < STICK_SNAPBACK_MS) {
        const mag = (stickDir === 'left' || stickDir === 'right') ? ax : ay;
        if (mag < STICK_SNAPBACK_ON) stickDir = null;
      }
    }
    if (st.dir && !stickDir) { st.releasedDir = st.dir; st.releasedAt = now; }
    st.dir = stickDir;
    if (stickDir) down.add(stickDir);
    if (down.size) { lastRealPadAt = now; padLive._activeIndex = p.index; }
    if (down.size || (padLive._activeIndex === p.index && !source) || (!source && padLive._activeIndex == null && (p.native || xpads.length === 0))) {
      source = p;
      padLive.id = p.id;
      padLive.buttons = isStandardPad(p) ? p.buttons.map(b => b.pressed) : STD_KEYS.map(k => down.has(k));
      padLive.axes = [x, y, rx, ry];
    }
    // Start avec un autre bouton (Select + Start maintenus pour quitter un jeu) : ni mode souris, ni
    // action de Start au relâchement (4.32 : la souris s'activait en quittant un jeu)
    const chord = startAt[p.index + ':start'];
    if (chord && [...down].some(k => k !== 'start')) chord.chord = true;
    const srcTag = p.native ? 'native:' + p.index : 'web:' + p.index;
    for (const k of down) {
      const id = p.index + ':' + k;
      seen.add(id);
      // Retour sur KaneMode (depuis KanePlay, un jeu) : un bouton encore enfoncé ne compte pas.
      // La souris est un contrôle supplémentaire : la navigation à la manette reste disponible.
      if (swallow) { heldBy[id] = Infinity; continue; }
      if (!heldBy[id]) {
        heldBy[id] = now + REPEAT_INITIAL_MS; // délai avant répétition
        repeatSteps[id] = 0;
        // Start agit au relâchement : maintenu 1 s, il active le mode souris (app native)
        if (k === 'start') { startAt[id] = { t: now, mode: mouseMode.on, chord: down.size > 1 }; continue; }
        const minGap = lastPressSource[k] === srcTag ? SAME_SOURCE_DEBOUNCE_MS : CROSS_SOURCE_DEDUP_MS;
        if (now - (lastPress[k] || -1e9) < minGap) continue;
        lastPress[k] = now;
        lastPressSource[k] = srcTag;
        if (p.native && !document.hasFocus()) native.send('refocus');
        logSource(p);
        setInput('pad', isSony(p.id) ? 'ps' : 'xbox');
        press(padAction(k));
      } else if (DIRS.includes(k) && now >= heldBy[id]) {
        const step = (repeatSteps[id] || 0) + 1;
        repeatSteps[id] = step;
        const interval = step >= 8 ? REPEAT_FAST_MS : REPEAT_BASE_MS;
        heldBy[id] = now + interval;
        if (now - (lastRepeat[k] || -1e9) < 52) continue;
        lastRepeat[k] = now;
        press(k, { repeat: true });
      }
    }
  }
  swallow = false;
  if (!source && pads[0]) {
    const p = pads[0];
    padLive._activeIndex = p.index;
    padLive.id = p.id;
    padLive.buttons = isStandardPad(p) ? p.buttons.map(b => b.pressed) : [];
    padLive.axes = [axis(p, 0), axis(p, 1), ...rightStickAxes(p)];
  }
  for (const id in heldBy) if (!seen.has(id)) { delete heldBy[id]; delete repeatSteps[id]; }
  if (mouseMode.on) relayMouse(rawWeb, now);
  // Start relâché : appui court = son action (accès rapide ou menu) ; appui long = mode souris
  for (const id in startAt) {
    if (seen.has(id)) {
      // Toujours tenu après 1,3 s sans basculement natif : le relais de l'interface le demande.
      // Le mode initial évite un second basculement si le lecteur natif a déjà traité le maintien.
      if (!startAt[id].sent && !startAt[id].chord && mouseMode.on === startAt[id].mode && now - startAt[id].t >= 1300) { startAt[id].sent = true; native.send('mouse-mode', { on: !startAt[id].mode }); }
      continue;
    }
    const held = now - startAt[id].t, chorded = startAt[id].chord;
    delete startAt[id];
    if (chorded || held >= START_HOLD_MS || now - (lastPress.start || -1e9) < Math.max(CROSS_SOURCE_DEDUP_MS, 200)) continue;
    lastPress.start = now;
    press(padAction('start'));
  }
}

// Mode souris : la manette vue par WebView2 est relayée à l'app, qui déplace la souris. En mode Xbox,
// l'app ne recevait rien par XInput : le curseur apparaissait mais ni le stick ni les boutons ne
// répondaient. Envoyé à chaque changement, et 10 fois par seconde tant qu'un stick est poussé.
let relayed = '', relayedAt = 0;
const mouseFreshness = createMouseFreshness();
function relayMouse(web, now) {
  web = web.filter(p => mouseFreshness.fresh(p, now, canNavigate()));
  const p = web.find(g => g.buttons.some(b => b.pressed) || g.axes.some(a => Math.abs(a) > 0.2)) || web[0];
  if (!p) {
    if (relayed) { relayed = ''; relayedAt = 0; native.send('mouse-pad', { b: 0, lx: 0, ly: 0, rx: 0, ry: 0, connected: false }); }
    return;
  }
  let b = 0;
  if (isStandardPad(p)) {
    p.buttons.forEach((x, i) => { if (x.pressed && XBITS[i] > 0) b |= XBITS[i]; });
  } else {
    const rawDown = new Set();
    collectPadButtons(p, rawDown);
    for (const k of rawDown) if (KEY_XBIT[k]) b |= KEY_XBIT[k];
  }
  const r = v => Math.round((v || 0) * 100) / 100;
  const rawRx = isStandardPad(p) || !p.axes || p.axes.length < 5 ? p.axes[2] : (isSony(p.id) ? p.axes[2] : p.axes[3]);
  const rawRy = isStandardPad(p) || !p.axes || p.axes.length < 5 ? p.axes[3] : (isSony(p.id) ? p.axes[5] : p.axes[4]);
  const msg = { b, lx: r(p.axes[0]), ly: r(p.axes[1]), rx: r(rawRx), ry: r(rawRy), source: p.id };
  const key = JSON.stringify(msg), moving = [msg.lx, msg.ly, msg.rx, msg.ry].some(a => Math.abs(a) > 0.2);
  if (key === relayed && !(moving || b) ) return;
  if (key === relayed && now - relayedAt < 100) return;
  relayed = key; relayedAt = now;
  native.send('mouse-pad', msg);
}

// Manettes déconnectées puis reconnectées par l'app (retour de KanePlay) : état remis à zéro
native.on(m => {
  if (m.type !== 'pads-reset') return;
  xpads = [];
  for (const o of [heldBy, repeatSteps, stickState, lastPress, lastPressSource, lastRepeat, armed, startAt]) for (const k in o) delete o[k];
  swallow = true;
  logged.clear();
});

native.on(m => {
  if (m.type === 'mouse-diagnostic') { Object.assign(mouseDiagnostic, m); return; }
  if (m.type !== 'mouse-mode') return;
  mouseMode.on = !!m.on;
  mouseDiagnostic.status = m.on ? 'idle' : 'off';
  relayed = ''; relayedAt = 0;
  mouseFreshness.reset();
  // En sortant du mode souris, Start (encore tenu) et le reste ne doivent pas agir
  if (!m.on) swallow = true;
  document.body.classList.toggle('mouse-mode', mouseMode.on);
  if (mouseMode.on) ensurePadLoop();
});

// ---------- Souris ----------
document.addEventListener('mousedown', () => { maybeHealAllyDesktopPointer(); }, true);
document.addEventListener('mousemove', e => {
  const now = performance.now();
  // Le tactile sur console portable ou un léger tremblement ne doit jamais basculer l'interface en mode clavier/souris
  if (now - lastTouchAt < 800) return;
  if (Math.abs(e.movementX) + Math.abs(e.movementY) < 3 || (!mouseMode.on && Date.now() - input.last < 600)) return;
  // Si Armoury Crate SE avait basculé le stick droit ROG Ally en souris (Mode Bureau), on répare le MCU sans afficher les touches clavier
  if (maybeHealAllyDesktopPointer() && xpads.length) return;
  if (document.body.classList.contains('pad-mode')) setInput('kbd');
  const t = e.target.closest('[data-nav]');
  if (t && scope().contains(t) && t !== focused) setFocus(t, { scroll: false, sound: false });
});
document.addEventListener('click', e => {
  const hint = e.target.closest('[data-hint]');
  if (hint) return press(hint.dataset.hint);
  if (e.target.id === 'scrim') return closeLayer();
  const t = e.target.closest('[data-nav]');
  if (t && scope().contains(t)) {
    setFocus(t, { scroll: false, sound: false });
    if (t._click) return t._click(e);
    activate(t);
  }
});

// Démarrage de la boucle manettes en fin de module (toutes les variables du module sont initialisées)
if (!GAMEBAR_PAGE) {
  ensurePadLoop();
  on('ui-pause', paused => {
    if (paused && !mouseMode.on) { clearTimeout(padTimer); padTimer = 0; }
    else ensurePadLoop();
  });
  window.addEventListener('focus', ensurePadLoop);
} else if (GAMEBAR_PAGE[1] === 'widget') {
  setInterval(() => { if (!document.hidden && document.hasFocus()) readPads(); }, 16);
}
