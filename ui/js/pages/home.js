// Accueil : jeux récents (et KanePlay), émulation, applications, boutiques.
import { t, tn } from '../i18n.js';
import { el, esc, icon, lib, fmt, sourceOf, settings, mergeOrder, favs } from '../core.js';
import { definePage, nav, go, hooks } from '../nav.js';
import { gameCard } from '../cards.js';
import { openGame, openLauncher, setBackground, heroUrl, running, resumeGame, launch, queryGame } from './game.js';
import { normalizePins, resumeEntry } from '../personalization.js';
import { dealsRow, findDeal, dealLine } from '../deals.js';

const byRecent = (a, b) => b.lastPlayed - a.lastPlayed || a.name.localeCompare(b.name, 'fr');

/** Rangées de l'accueil après les jeux récents : ordre et affichage personnalisables. */
export const HOME_ROWS = [
  { id: 'pins', label: t('Épinglés'), desc: t('Vos jeux et collections préférés') },
  { id: 'recent', label: t('Jeux récents'), desc: t('Vos dernières parties') },
  { id: 'favorites', label: t('Favoris'), desc: t('Tous vos jeux marqués d’une étoile') },
  { id: 'emulation', label: t('Émulation'), desc: t('Vos ROMs, par dernière partie') },
  { id: 'apps', label: t('Applications'), desc: t('Applis et raccourcis ajoutés') },
  { id: 'deals', label: t('Bons plans et nouveautés'), desc: t('Promos, nouveautés et jeux gratuits de Steam, Epic, GOG…') },
  { id: 'stores', label: t('Boutiques et plateformes'), desc: t('Lanceurs détectés') },
];
export function homeRows() {
  // Une rangée nouvelle (ex. bons plans) prend sa place par défaut, pas la dernière
  const order = mergeOrder(HOME_ROWS.map(r => r.id), settings.homeRows);
  const hidden = new Set(settings.homeHidden || []);
  if (settings.homeApps === false) hidden.add('apps');
  if (settings.homeStores === false) hidden.add('stores');
  return order.filter(id => !hidden.has(id));
}

const ROWS = {
  recent(root, vis) {
    const games = vis.filter(g => g.type === 'game' && g.installed && g.source !== 'rom' && g.source !== 'kaneplay').sort(byRecent);
    const bigArt = settings.bigArtMode !== false;
    root.append(el('h2', 'row-title', t('Jeux récents')));
    const row = el('div', 'row recent-row' + (bigArt ? ' big-art-shelf' : ''));
    games.slice(0, 12).forEach((g, i) => {
      const card = gameCard(g, i === 0 ? 'hero-card' : 'capsule', openGame);
      if (running.has(g.id)) card.append(el('span', 'running-pill', '<i class="live-dot"></i>' + esc(t('En cours'))));
      if (i === 0) {
        const sub = [fmt.played(g.lastPlayed), g.playtime ? fmt.playtime(g.playtime) : ''].filter(Boolean).join(' · ');
        card.append(el('span', 'hero-card-meta', `<b>${esc(g.name)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}`));
      }
      row.append(card);
    });
    row.append(nav(el('div', 'card capsule more-card', t('{a}<div>Toute la bibliothèque</div><small>{length} éléments</small>', { a: icon('i-grid'), length: vis.length })), () => go('library'), 'more'));
    root.append(row);
  },
  favorites(root, vis) {
    const games = vis.filter(g => favs.has(g.id)); if (!games.length) return;
    root.append(el('h2', 'row-title', t('Favoris')));
    const row = el('div', 'row'); games.slice(0, 14).forEach(g => row.append(gameCard(g, 'capsule', openGame)));
    root.append(row);
  },
  pins(root, vis) {
    const pins = normalizePins(settings.homePins, vis, lib.collections); if (!pins.length) return;
    root.append(el('h2', 'row-title', t('Épinglés')));
    const row = el('div', 'row');
    for (const pin of pins) {
      if (pin.type === 'game') {
        const card = gameCard(lib.byId(pin.id), 'capsule', openGame); card.dataset.key = 'pin-game:' + pin.id; row.append(card);
      } else {
        const collection = lib.collections.find(c => c.id === pin.id);
        const count = vis.filter(g => collection.ids.includes(g.id)).length;
        row.append(nav(el('div', 'card capsule collection-pin', icon('i-collection') + '<b>' + esc(collection.name) + '</b><small>' + tn(count, '{n} jeu', '{n} jeux') + '</small>'), () => go('library', { tab: 'col:' + collection.id }), 'pin-collection:' + pin.id));
      }
    }
    root.append(row);
  },
  emulation(root, vis) {
    const roms = vis.filter(g => g.source === 'rom').sort(byRecent);
    if (!roms.length) return;
    root.append(el('h2', 'row-title', t('Émulation <small>{length} jeux · {size} consoles</small>', { length: roms.length, size: new Set(roms.map(r => r.system)).size })));
    const rrow = el('div', 'row');
    roms.slice(0, 14).forEach(g => rrow.append(gameCard(g, 'capsule', openGame)));
    const all = el('div', 'card capsule more-card', t('{a}<div>Toute l’émulation</div>', { a: icon('i-rom') }));
    rrow.append(nav(all, () => go('library', { tab: 'rom' }), 'more-rom'));
    root.append(rrow);
  },
  apps(root, vis) {
    const apps = vis.filter(g => g.type === 'app' && g.installed && g.source !== 'kaneplay').sort(byRecent);
    root.append(el('h2', 'row-title', t('Applications <small>{length}</small>', { length: apps.length })));
    const arow = el('div', 'row');
    apps.forEach(g => arow.append(gameCard(g, 'wide', openGame)));
    const add = el('div', 'card wide more-card', t('{a}<div>Ajouter un jeu ou une appli</div>', { a: icon('i-plus') }));
    arow.append(nav(add, () => go('add'), 'add'));
    root.append(arow);
  },
  deals(root) { dealsRow(root); },
  stores(root, vis) {
    const installed = lib.launchers.filter(l => l.installed);
    root.append(el('h2', 'row-title', t('Boutiques et plateformes <small>{length} détectées sur ce PC</small>', { length: installed.length })));
    const lrow = el('div', 'row');
    for (const l of installed) {
      const count = vis.filter(g => g.source === l.id).length;
      const tile = el('div', 'card tile launcher-tile',
        `${l.icon ? `<img src="${l.icon}" alt="">` : icon('i-store')}<span>${esc(l.name)}<small>${count ? `${tn(count, '{n} élément', '{n} éléments')} · ` : ''}${esc(l.sub || '')}</small></span>`);
      tile.style.setProperty('--src', sourceOf(l.id).color);
      lrow.append(nav(tile, () => openLauncher(l), 'launcher:' + l.id));
    }
    root.append(lrow);
  },
};
definePage('home', {
  libBound: true,
  title: () => 'KaneMode',
  render() {
    const root = this.el;
    root.innerHTML = '';
    const vis = lib.visible();
    const bigArt = settings.bigArtMode !== false;
    document.body.classList.toggle('big-art', bigArt);
    root.classList.toggle('big-art-stage', bigArt);
    const resumed = resumeEntry(lib.resumable(), running);
    const latestAdded = !resumed ? vis.filter(g => g.type === 'game' && g.installed && g.source !== 'kaneplay')
      .sort((a, b) => (b.added || 0) - (a.added || 0) || b.lastPlayed - a.lastPlayed)[0] || null : null;
    const game = settings.homeResume && (resumed || latestAdded);
    root.classList.toggle('has-resume', !!game);
    if (game) {
      queryGame(game);
      const inProgress = running.has(game.id);
      const bannerKind = inProgress ? t('Partie en cours') : resumed ? t('Dernière partie') : t('Dernier jeu ajouté');
      const rs = sourceOf(game.source);
      const rm = game.meta || {};
      const rmeta = [
        `<span class="pill src" style="--src:${rs.color}">${esc(game.systemName || rs.label)}</span>`,
        game.playtime ? `<span class="resume-stat">${icon('i-clock')}${esc(fmt.playtime(game.playtime))}</span>` : '',
        rm.controller ? `<span class="pill pad ${rm.controller === 'full' ? 'full' : 'part'}">${icon('i-gamepad')}${esc(rm.controller === 'full' ? t('Compatible manette') : t('Compatibilité partielle'))}</span>` : '',
      ].filter(Boolean).join('');
      const tile = el('div', 'card resume-tile' + (inProgress ? ' is-running' : ''),
        `<span class="resume-art"></span><span class="resume-copy"><small>${inProgress ? '<i class="live-dot"></i>' : ''}${esc(bannerKind)}</small><h1>${esc(game.name)}</h1><span class="resume-meta">${rmeta}</span><b>${icon('i-play')}${esc(inProgress ? t('Reprendre') : t('Jouer'))}</b></span>`);
      tile.dataset.id = game.id;
      tile.setAttribute('aria-label', (inProgress ? t('Reprendre') : t('Jouer')) + ' · ' + game.name);
      const image = heroUrl(game); if (image) tile.querySelector('.resume-art').style.backgroundImage = 'url(' + JSON.stringify(image) + ')';
      nav(tile, () => inProgress ? resumeGame(game) : launch(game), 'home-resume');
      root.append(tile);
    }
    this.info = el('div', 'home-info');
    if (!vis.length) this.info.innerHTML = t('<h1>Bibliothèque vide</h1><p>Aucun jeu détecté. Ajoutez-en un, ou activez la bibliothèque de démonstration dans les Paramètres.</p>');
    root.append(this.info);

    // Rangées suivantes, dans l'ordre et avec l'affichage choisis (Paramètres → Apparence)
    for (const id of homeRows()) ROWS[id](root, vis);
    if (!root.querySelector('[data-nav]')) root.append(nav(el('div', 'chip-btn home-empty-library', t('Toute la bibliothèque')), () => go('library'), 'more'));
    const first = root.querySelector('[data-nav]'); if (first) first.dataset.autofocus = '';
  },
  onFocus(target) {
    // Offre d'une boutique (rangée des bons plans) : son visuel et ses informations
    const d = target.dataset.deal && findDeal(target.dataset.deal);
    if (d) {
      if (d.image) setBackground(d.image);
      this.info.innerHTML = `<h1>${esc(d.title)}</h1><p>${dealLine(d)}</p>`;
      return;
    }
    const g = target.dataset.id && lib.byId(target.dataset.id);
    if (!g) {
      const collection = target.dataset.key?.startsWith('pin-collection:') && lib.collections.find(c => c.id === target.dataset.key.slice(15));
      const label = target.classList.contains('more-card') ? target.querySelector('div')?.textContent : target.querySelector(':scope > span')?.firstChild?.textContent;
      const detail = target.querySelector('small')?.textContent;
      this.info.innerHTML = collection
        ? '<h1>' + esc(collection.name) + '</h1><p>' + tn(lib.visible().filter(g => collection.ids.includes(g.id)).length, '{n} jeu', '{n} jeux') + '</p>'
        : '<h1>' + esc(label || target.textContent.trim()) + '</h1>' + (detail ? '<p>' + esc(detail) + '</p>' : '');
      return;
    }
    setBackground(heroUrl(g));
    const s = sourceOf(g.source);
    const m = g.meta || {};
    const bigArt = settings.bigArtMode !== false;
    const inProgress = running.has(g.id);
    const padBadge = m.controller ? `<span class="pill pad ${m.controller === 'full' ? 'full' : 'part'}">${icon('i-gamepad')}${esc(m.controller === 'full' ? t('Compatible manette') : t('Compatibilité partielle'))}</span>` : '';
    const titleHtml = bigArt && g.art?.logo && target.dataset.key !== 'home-resume'
      ? `<div class="home-logo"><img src="${esc(g.art.logo)}" decoding="async" alt="${esc(g.name)}"></div>`
      : `<h1>${esc(g.name)}</h1>`;
    const ctaHtml = bigArt && target.dataset.key !== 'home-resume'
      ? `<span class="big-art-cta${inProgress ? ' is-running' : ''}">${icon('i-play')}${esc(inProgress ? t('Reprendre') : t('Jouer'))}</span>`
      : '';
    this.info.innerHTML = `${titleHtml}
      <p>${ctaHtml}<span class="pill src" style="--src:${s.color}">${esc(g.systemName || (g.source === 'kaneplay' ? t("Streaming depuis vos PC") : s.label))}</span>
      ${(g.demo ? t("<span class=\"pill demo\">Démo</span>") : '') + padBadge}
      <span>${t('Dernière session : <b>{played}</b>', { played: fmt.played(g.lastPlayed) })}</span>
      ${g.playtime ? `<span>${icon('i-clock').replace('<svg', '<svg width="14" height="14" style="fill:currentColor;vertical-align:-2px;margin-right:4px"')}${fmt.playtime(g.playtime)}</span>` : ''}
      ${g.sizeOnDisk ? `<span>${fmt.size(g.sizeOnDisk)}</span>` : ''}
      ${m.genres && m.genres.length ? `<span>${esc(m.genres.slice(0, 3).join(' · '))}</span>` : ''}</p>`;
    if (target.dataset.key === 'home-resume') { const h = this.info.querySelector('h1'); if (h) h.hidden = true; }
  },
  leave() { document.body.classList.remove('big-art'); },
  // B sur l'accueil (rien derrière) : le menu principal, comme Select
  back() { if (hooks.menu) { hooks.menu(); return true; } return false; },
  hints: () => [['b', t('Menu')], ['y', t('Rechercher')], ['a', t('Ouvrir')]],
});
