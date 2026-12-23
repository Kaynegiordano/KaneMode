// Bibliothèque : onglets (installés, types, favoris, émulation, collections, boutiques), tri, grille.
import { t } from '../i18n.js';
import { el, esc, icon, lib, favs, fmt, settings, saveSettings, sourceOf, store, sfx } from '../core.js';
import { definePage, nav, go, focusIn, glyph, renderHints } from '../nav.js';
import { gameCard } from '../cards.js';
import { openGame, setBackground, heroUrl } from './game.js';

const shoulder = k => { const s = el('span', 'shoulder', glyph(k)); s.dataset.glyph = k; return s; };
const clean = n => n.replace(/[™®]/g, '');
/** Initiale d'un jeu pour le tri par nom : lettre sans accent, « # » pour un chiffre ou un symbole. */
const initial = g => {
  const c = clean(g.name).trim().normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : '#';
};

// Comme sur SteamOS : en parcourant la liste triée par nom, la lettre en cours s'affiche en grand
// sur le côté (à la hauteur correspondante dans la liste), accompagnée d'un repère sur la première
// jaquette de chaque initiale et d'une barre d'initiales rapide.
const MANY = 6;
let letterEl, letterTimer;
function showLetter(ch, ratio) {
  if (!letterEl) { letterEl = el('div', 'letter-hint'); document.body.append(letterEl); }
  if (letterEl.textContent !== ch) letterEl.textContent = ch;
  // Positionnement GPU-composité via translate3d(--ly) au lieu de top (zéro reflow)
  const pct = 16 + Math.min(1, Math.max(0, ratio)) * 64;
  letterEl.style.setProperty('--ly', `calc(${pct.toFixed(2)}vh - 56px)`);
  letterEl.classList.add('show');
  clearTimeout(letterTimer);
  letterTimer = setTimeout(() => letterEl.classList.remove('show'), 1100);
}
function hideLetter() {
  clearTimeout(letterTimer);
  if (letterEl) letterEl.classList.remove('show');
}
const countWhere = (list, fn) => { let n = 0; for (const x of list) if (fn(x)) n++; return n; };

const SORTS = [
  { id: 'name', label: t('Nom'), fn: (a, b) => clean(a.name).localeCompare(clean(b.name), 'fr') },
  { id: 'recent', label: t('Dernière session'), fn: (a, b) => b.lastPlayed - a.lastPlayed },
  { id: 'playtime', label: t('Temps de jeu'), fn: (a, b) => b.playtime - a.playtime },
  { id: 'size', label: t('Taille'), fn: (a, b) => b.sizeOnDisk - a.sizeOnDisk },
];

function tabs() {
  const vis = lib.visible();
  const has = f => vis.some(f);
  const list = [
    { id: 'installed', label: t('Installés'), filter: g => g.installed },
    { id: 'all', label: t('Tout'), filter: () => true },
    { id: 'favs', label: t('Favoris'), filter: g => favs.has(g.id) },
    { id: 'games', label: t('Jeux'), filter: g => g.type === 'game' && g.installed },
    { id: 'apps', label: t('Applications'), filter: g => g.type === 'app' },
  ];
  if (has(g => !g.installed)) list.push({ id: 'uninstalled', label: t('Non installés'), filter: g => !g.installed });
  // Équivalent de « Great on Deck » : jeux notés compatibles manette par la boutique Steam.
  if (has(g => g.meta && g.meta.controller === 'full')) list.push({ id: 'pad', label: t('Compatibles manette'), filter: g => g.installed && g.meta && g.meta.controller === 'full' });
  if (has(g => g.source === 'rom')) list.push({ id: 'rom', label: t('Émulation'), color: sourceOf('rom').color, filter: g => g.source === 'rom' });
  for (const c of lib.collections) list.push({ id: 'col:' + c.id, label: c.name, collection: true, filter: g => c.ids.includes(g.id) });
  const sources = [...new Set(vis.map(g => g.source))].filter(s => s !== 'rom')
    .sort((a, b) => (a === 'steam' ? -1 : b === 'steam' ? 1 : a.localeCompare(b)));
  for (const s of sources) list.push({ id: 'src:' + s, label: sourceOf(s).label, color: sourceOf(s).color, filter: g => g.source === s });
  if (lib.games.some(g => g.hidden && !g.removed)) list.push({ id: 'hidden', label: t('Masqués'), filter: g => g.hidden && !g.removed, all: true });
  if (lib.games.some(g => g.removed)) list.push({ id: 'removed', label: t('Retirés'), filter: g => g.removed, all: true });
  return list;
}

definePage('library', {
  libBound: true,
  title: () => t('Bibliothèque'),
  initialFocus() { return 'tab:' + this.tab; },
  render(params = {}) {
    if (params.tab) { this.tab = params.tab; params.tab = null; }
    this.tab = this.tab || store.get('libtab', 'installed');
    const list = tabs(), visible = lib.visible();
    const cur = list.find(x => x.id === this.tab) || list[0];
    this.tab = cur.id;
    store.set('libtab', this.tab);
    const root = this.el;
    root.innerHTML = '';
    this.lastRow = undefined;
    this.alphaPills = new Map();
    this.activePill = null;

    const bar = el('div', 'toolbar library-toolbar');
    bar.append(shoulder('lb'));
    const strip = el('div', 'row library-tabs');
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', t('Bibliothèque'));
    for (const entry of list) {
      const pool = entry.all ? lib.games : visible;
      const b = el('div', 'tab' + (entry.id === cur.id ? ' active' : ''),
        `${entry.color ? `<span class="dot" style="--src:${entry.color}"></span>` : ''}${entry.collection ? icon('i-collection') : ''}${esc(entry.label)}<span class="count">${countWhere(pool, entry.filter)}</span>`);
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(entry.id === cur.id));
      strip.append(nav(b, () => this.setTab(entry.id, true), 'tab:' + entry.id));
    }
    bar.append(strip, shoulder('rb'));
    const controls = el('div', 'library-actions');
    const sort = SORTS.find(s => s.id === settings.sort) || SORTS[0];
    const sb = el('div', 'chip-btn', t('{a}Tri : {label}', { a: icon('i-sort'), label: sort.label }));
    controls.append(nav(sb, () => {
      settings.sort = SORTS[(SORTS.indexOf(sort) + 1) % SORTS.length].id;
      saveSettings();
      this.render();
      focusIn(this.el, 'sort');
    }, 'sort'));
    const add = el('div', 'chip-btn primary', t('{a}Ajouter', { a: icon('i-plus') }));
    controls.append(nav(add, () => go('add'), 'add'));
    bar.append(controls);
    root.append(bar);

    let items = (cur.all ? lib.games : visible).filter(cur.filter);
    // Émulation : filtre secondaire par console
    if (cur.id === 'rom') {
      const systems = [...new Map(items.map(g => [g.system, g.systemName])).entries()].sort((a, b) => a[1].localeCompare(b[1], 'fr'));
      if (!systems.some(([id]) => id === this.sys)) this.sys = 'all';
      const sub = el('div', 'subtabs');
      for (const [id, name] of [['all', t('Toutes les consoles')], ...systems]) {
        const n = id === 'all' ? items.length : countWhere(items, g => g.system === id);
        const entry = el('div', 'tab' + (this.sys === id ? ' active' : ''), `${esc(name)}<span class="count">${n}</span>`);
        sub.append(nav(entry, () => { this.sys = id; this.render(); focusIn(this.el, 'sys:' + id); }, 'sys:' + id));
      }
      root.append(sub);
      if (this.sys !== 'all') items = items.filter(g => g.system === this.sys);
    }
    items.sort(sort.fn);
    const byName = sort.id === 'name' && items.length >= MANY;
    const firstByLetter = new Map();
    if (byName) {
      items.forEach((g, idx) => {
        const ch = initial(g);
        if (!firstByLetter.has(ch)) firstByLetter.set(ch, { game: g, idx });
      });
      if (firstByLetter.size >= 2) {
        const alpha = el('div', 'row alpha-bar');
        let first = true;
        for (const [ch, info] of firstByLetter) {
          const pill = el('div', 'alpha-pill' + (first ? ' active' : ''), esc(ch));
          pill.dataset.letter = ch;
          this.alphaPills.set(ch, pill);
          if (first) this.activePill = pill;
          alpha.append(nav(pill, () => {
            focusIn(this.el, info.game.id);
            showLetter(ch, items.length > 1 ? info.idx / (items.length - 1) : 0);
          }, 'alpha:' + ch));
          first = false;
        }
        root.append(alpha);
      }
    }
    const grid = el('div', 'grid');
    let prevLetter = '';
    items.forEach((g, idx) => {
      const card = gameCard(g, 'capsule', openGame);
      card.dataset.idx = String(idx);
      if (byName) {
        const ch = initial(g);
        card.dataset.letter = ch;
        if (ch !== prevLetter) {
          prevLetter = ch;
          card.append(el('span', 'letter-mark', esc(ch)));
        }
      }
      const sub = g.playtime ? fmt.playtime(g.playtime) : (g.lastPlayed ? fmt.played(g.lastPlayed) : '');
      card.append(el('span', 'card-caption', `<b>${esc(g.name)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}`));
      grid.append(card);
    });
    root.append(grid);
    // Centrage de l'onglet actif après montage complet (évite un reflow forcé en milieu de rendu)
    const active = strip.querySelector('.active');
    if (active) strip.scrollLeft = Math.max(0, active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2);
    if (!items.length) {
      root.append(el('div', 'empty',
        cur.id === 'favs' ? t('Aucun favori pour l’instant. Sur la fiche d’un jeu, appuyez sur {glyph} pour l’ajouter.', { glyph: glyph('x') })
          : cur.collection ? t('Collection vide. Sur la fiche d’un jeu, choisissez « Collections » pour l’y ranger.')
            : t('Rien ici pour le moment.')));
    }
    renderHints(); // « Lettres » selon la taille de la liste affichée
  },
  setTab(id, keepOnTab) {
    if (id === this.tab) return;
    this.tab = id;
    this.render();
    this.el.scrollTop = 0;
    if (keepOnTab) focusIn(this.el, 'tab:' + id);
    else focusIn(this.el.querySelector('.grid') || this.el);
  },
  onFocus(target) {
    const g = target.dataset.id && lib.byId(target.dataset.id);
    if (!g) return;
    setBackground(heroUrl(g));
    const grid = target.closest('.grid');
    if (settings.sort === 'name' && grid && grid.children.length >= MANY) {
      const ch = target.dataset.letter || initial(g);
      const nextPill = this.alphaPills && this.alphaPills.get(ch);
      if (nextPill && nextPill !== this.activePill) {
        if (this.activePill) this.activePill.classList.remove('active');
        nextPill.classList.add('active');
        this.activePill = nextPill;
      }
      const idx = target.dataset.idx != null ? +target.dataset.idx : Array.prototype.indexOf.call(grid.children, target);
      const cols = grid._cols || (grid._cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length || 1);
      const row = Math.floor(idx / cols);
      if (this.lastRow === undefined || row !== this.lastRow) {
        const denom = Math.max(1, grid.children.length - 1);
        showLetter(ch, idx / denom);
      }
      this.lastRow = row;
    }
  },
  leave() { hideLetter(); },
  /** Gâchettes (tri par nom) : début de la lettre suivante, ou de la lettre en cours puis de la précédente. */
  jumpLetter(dir) {
    if (settings.sort !== 'name') return false;
    const grid = this.el.querySelector('.grid');
    const cards = grid ? [...grid.children] : [];
    if (cards.length < MANY) return false;
    const letters = cards.map(c => c.dataset.letter || '#');
    let i = Math.max(0, cards.findIndex(c => c.classList.contains('focused')));
    const start = j => { while (j > 0 && letters[j - 1] === letters[j]) j--; return j; };
    if (dir > 0) {
      const here = letters[i];
      while (i < cards.length && letters[i] === here) i++;
      if (i >= cards.length) return true;
    } else {
      const s = start(i);
      if (s === i && i === 0) return true;
      i = s === i ? start(i - 1) : s;
    }
    sfx('move');
    focusIn(this.el, cards[i].dataset.key);
    const cols = grid._cols || 1;
    this.lastRow = Math.floor(i / cols);
    showLetter(letters[i], i / (cards.length - 1));
    return true;
  },
  button(k) {
    if (k === 'lt' || k === 'rt') return this.jumpLetter(k === 'rt' ? 1 : -1);
    if (k !== 'lb' && k !== 'rb') return false;
    const list = tabs();
    const i = list.findIndex(x => x.id === this.tab);
    const next = list[(i + (k === 'rb' ? 1 : -1) + list.length) % list.length];
    const onTab = this.el.querySelector('.tab.focused');
    sfx('move');
    this.setTab(next.id, !!onTab);
    return true;
  },
  hints() {
    const many = settings.sort === 'name' && this.el.querySelectorAll('.grid [data-id]').length >= MANY;
    return [[['lb', 'rb'], t('<span class="label-long">Onglets</span>')], ...(many ? [[['lt', 'rt'], t('<span class="label-long">Lettres</span>')]] : []), ['y', t('Rechercher')], ['a', t('Ouvrir')], ['b', t('Retour')]];
  },
});
