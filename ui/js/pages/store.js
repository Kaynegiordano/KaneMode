// Boutique & espace « Pour vous » : recommandations personnalisées calculées d'après votre vraie
// bibliothèque (genres les plus joués, coups de cœur, compatibilité manette, jeux déjà possédés exclus),
// offres gratuites, promotions multi-boutiques (Steam, GOG, Epic, Ubisoft, EA, Humble, Xbox et
// revendeurs officiels Fanatical, Gamesplanet, GreenManGaming…), comparateur de prix en direct avec
// raccourcis Instant Gaming / GG.deals, liste de souhaits (« Suivis ») et plateformes installées.
import { t, tn, locale } from '../i18n.js';
import { el, esc, icon, api, lib, sourceOf, toast, store, native, sfx } from '../core.js';
import { definePage, nav, focusIn, focused, glyph, renderHints } from '../nav.js';
import { dialog, openKeyboard } from '../widgets.js';
import { setBackground, openLauncher } from './game.js';

const STORES = {
  steam: { label: t('Steam'), color: '#1a9fff' },
  epic: { label: t('Epic'), color: '#3a3a3a' },
  gog: { label: 'GOG', color: '#8f3fd1' },
  ubisoft: { label: 'Ubisoft', color: '#0070ff' },
  ea: { label: 'EA App', color: '#ff4747' },
  xbox: { label: 'Xbox / Microsoft', color: '#107c10' },
  humble: { label: 'Humble Store', color: '#cc2929' },
  fanatical: { label: 'Fanatical', color: '#e67e22' },
  gamesplanet: { label: 'Gamesplanet', color: '#2563eb' },
  gmg: { label: 'GreenManGaming', color: '#2e9e4f' },
  reseller: { label: t('Revendeur officiel'), color: '#5c6bc0' },
  gamerpower: { label: t('Offert'), color: '#1f9d55' },
};

const RESELLER_STORES = new Set(['fanatical', 'gamesplanet', 'gmg', 'humble', 'reseller']);

const EXTERNAL_COMPARATORS = [
  { id: 'instantgaming', label: 'Instant Gaming', color: '#ff5400' },
  { id: 'ggdeals', label: 'GG.deals', color: '#2b6cb0' },
  { id: 'itad', label: 'IsThereAnyDeal', color: '#1e88e5' },
  { id: 'ea', label: 'EA App', color: '#ff4747' },
  { id: 'xbox', label: 'Xbox / Microsoft', color: '#107c10' },
];

const shoulder = k => { const s = el('span', 'shoulder', glyph(k)); s.dataset.glyph = k; return s; };

const TABS = [
  { id: 'foryou', label: () => t('Pour vous') },
  { id: 'free', label: () => t('Gratuits') },
  { id: 'promos', label: () => t('Promotions') },
  { id: 'trending', label: () => t('Tendances') },
  { id: 'wishlist', label: () => t('Suivis') },
  { id: 'platforms', label: () => t('Plateformes') },
];

const ALL_STORE_FILTERS = [
  ['all', () => t('Toutes les boutiques')],
  ['steam', () => 'Steam'],
  ['gog', () => 'GOG'],
  ['epic', () => 'Epic'],
  ['ubisoft', () => 'Ubisoft'],
  ['resellers', () => t('Revendeurs officiels')],
  ['ea', () => 'EA App'],
  ['xbox', () => 'Xbox / Microsoft'],
  ['gamerpower', () => t('Offert')],
];

function matchesStoreFilter(item, filter) {
  if (!filter || filter === 'all') return true;
  if (filter === 'resellers') return RESELLER_STORES.has(item.store);
  return item.store === filter;
}

function activeStoreFilters(rawList) {
  const present = new Set((rawList || []).map(x => x.store));
  const hasResellers = [...present].some(s => RESELLER_STORES.has(s));
  return ALL_STORE_FILTERS.filter(([id]) => {
    if (id === 'all' || id === 'steam' || id === 'gog' || id === 'epic') return true;
    if (id === 'resellers') return hasResellers;
    return present.has(id);
  });
}

function reasonText(r) {
  if (!r || !r.kind) return t('Sélectionné pour vous');
  switch (r.kind) {
    case 'becauseGame': return t('Parce que vous jouez à {game}', { game: r.game });
    case 'genre': return t('Recommandé · {genre}', { genre: r.genre });
    case 'free': return t('Gratuit à conserver');
    case 'historicLow': return t('Plus bas historique · −{pct} %', { pct: r.pct });
    case 'handheldDeal': return t('Compatible manette · −{pct} %', { pct: r.pct });
    case 'acclaimed': return t('Plébiscité · Metacritic {score}', { score: r.score });
    case 'deal': return t('Forte remise · −{pct} %', { pct: r.pct });
    case 'handheld': return t('Idéal à la manette');
    default: return t('Tendance du moment');
  }
}

function storeMeta(id, shop) {
  const s = STORES[id] || { label: id || 'Boutique', color: '#3b4a5e' };
  return { label: shop || s.label, color: s.color };
}

function priceHtml(p) {
  if (!p || !p.final) return `<span class="store-price muted">${esc(t('Voir sur la boutique'))}</span>`;
  const isFree = p.pct === 100 || p.cents === 0 || /gratuit|free/i.test(p.final);
  const label = isFree ? t('Gratuit') : p.final;
  return `<span class="store-price${isFree ? ' free' : ''}">${p.base && p.base !== p.final ? `<s>${esc(p.base)}</s> ` : ''}<b>${esc(label)}</b></span>`;
}

// Chargement paresseux du cache boutique (évite un JSON.parse synchrone au démarrage de KaneMode)
let feedCache;

definePage('store', {
  libBound: true,
  title: () => t('Boutique'),
  initialFocus() { return 'stab:' + (this.tab || 'foryou'); },
  render(params = {}) {
    if (params.tab) { this.tab = params.tab; params.tab = null; }
    this.tab = TABS.some(x => x.id === this.tab) ? this.tab : (store.get('storetab', 'foryou') || 'foryou');
    this.storeFilter = this.storeFilter || 'all';
    store.set('storetab', this.tab);

    const root = this.el;
    root.innerHTML = '';

    if (feedCache === undefined) feedCache = store.get('storeFeed', null);
    const data = this.data || feedCache || { profile: { topGenres: [], ownedCount: 0 }, forYou: [], free: [], promos: [], trending: [], wishlist: [] };
    this.itemsById = new Map();

    const rawList = this.searchResults
      ? this.searchResults.items
      : this.tab === 'foryou' ? (data.forYou || [])
        : this.tab === 'free' ? (data.free || [])
          : this.tab === 'promos' ? (data.promos || [])
            : this.tab === 'trending' ? (data.trending || [])
              : (data.wishlist || []);

    const filters = activeStoreFilters(rawList);
    if (!filters.some(f => f[0] === this.storeFilter)) this.storeFilter = 'all';

    // Barre d'onglets façon SteamOS / Winhanced
    const bar = el('div', 'toolbar library-toolbar');
    bar.append(shoulder('lb'));
    const strip = el('div', 'row library-tabs');
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', t('Boutique'));
    const installedLaunchers = lib.launchers.filter(l => l.installed);
    const counts = {
      foryou: (data.forYou || []).length,
      free: (data.free || []).length,
      promos: (data.promos || []).length,
      trending: (data.trending || []).length,
      wishlist: (data.wishlist || []).length,
      platforms: installedLaunchers.length,
    };
    for (const entry of TABS) {
      const b = el('div', 'tab' + (entry.id === this.tab && !this.searchResults ? ' active' : ''),
        `${entry.id === 'foryou' ? icon('i-star') : ''}${esc(entry.label())}${counts[entry.id] ? `<span class="count">${counts[entry.id]}</span>` : ''}`);
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(entry.id === this.tab && !this.searchResults));
      strip.append(nav(b, () => { this.searchResults = null; this.setTab(entry.id, true); }, 'stab:' + entry.id));
    }
    bar.append(strip, shoulder('rb'));

    const controls = el('div', 'library-actions');
    if (this.tab !== 'platforms' || this.searchResults) {
      const curFilter = filters.find(f => f[0] === this.storeFilter) || filters[0];
      controls.append(nav(el('div', 'chip-btn', `${icon('i-store')}${esc(curFilter[1]())}`), () => {
        const idx = filters.findIndex(f => f[0] === this.storeFilter);
        this.storeFilter = filters[(idx + 1) % filters.length][0];
        this.render();
        focusIn(this.el, 'sfilter');
      }, 'sfilter'));
    }
    controls.append(nav(el('div', 'chip-btn primary', `${icon('i-search')}${esc(this.searchResults ? t('Effacer la recherche') : t('Comparer un jeu'))}`), () => {
      if (this.searchResults) {
        this.searchResults = null;
        this.render();
        focusIn(this.el, 'ssearch');
      } else {
        this.promptSearch();
      }
    }, 'ssearch'));
    bar.append(controls);
    root.append(bar);

    if (this.tab === 'platforms' && !this.searchResults) {
      const vis = lib.visible();
      root.append(el('h2', 'row-title', t('Boutiques et plateformes <small>{length} détectées sur ce PC</small>', { length: installedLaunchers.length })));
      if (installedLaunchers.length) {
        const grid = el('div', 'store-platforms-grid');
        for (const l of installedLaunchers) {
          const count = vis.filter(g => g.source === l.id).length;
          const tile = el('div', 'card tile launcher-tile',
            `${l.icon ? `<img src="${l.icon}" alt="">` : icon('i-store')}<span>${esc(l.name)}<small>${count ? `${tn(count, '{n} élément', '{n} éléments')} · ` : ''}${esc(l.sub || '')}</small></span>`);
          tile.style.setProperty('--src', sourceOf(l.id).color);
          grid.append(nav(tile, () => openLauncher(l), 'launcher:' + l.id));
        }
        root.append(grid);
      } else {
        root.append(el('div', 'empty', t('Aucune boutique ou plateforme détectée sur ce PC.')));
      }
      renderHints();
      return;
    }

    // Accès rapide 1 clic aux boutiques installées (Steam, Epic, GOG…) dès l'ouverture de « Pour vous »
    if (this.tab === 'foryou' && !this.searchResults && installedLaunchers.length) {
      const qbar = el('div', 'row store-quick-launchers');
      for (const l of installedLaunchers) {
        const chip = el('div', 'chip-btn store-launcher-pill',
          `${l.icon ? `<img src="${esc(l.icon)}" alt="">` : icon('i-store')}<span>${esc(l.name)}</span>`);
        chip.style.setProperty('--src', sourceOf(l.id).color);
        qbar.append(nav(chip, () => openLauncher(l), 'qlaunch:' + l.id));
      }
      root.append(qbar);
    }

    // En-tête d'affinités « Pour vous »
    const genres = (data.profile && data.profile.topGenres) || [];
    if (this.tab === 'foryou' && !this.searchResults && genres.length) {
      const aff = el('div', 'store-affinity');
      aff.innerHTML = `<span class="aff-lead">${icon('i-star')}<b>${esc(t('Sélection personnalisée'))}</b><small>${esc(t('Vos jeux déjà possédés sont masqués automatiquement'))}</small></span>`
        + `<div class="aff-tags">${genres.slice(0, 4).map(g => `<span class="pill">${esc(g.label)}${g.anchorGame ? ` · <em>${esc(g.anchorGame)}</em>` : ''}</span>`).join('')}</div>`;
      root.append(aff);
    }

    if (this.searchResults) {
      root.append(el('h2', 'row-title', `${esc(t('Comparateur multi-boutiques'))} <small>${esc(t('« {q} » · {n} offre(s)', { q: this.searchResults.query, n: this.searchResults.items.length }))}</small>`));
      // Raccourcis directs 1 clic vers les boutiques / comparateurs externes (Instant Gaming, GG.deals, EA, Xbox…)
      const extBar = el('div', 'row store-external-bar');
      extBar.append(el('span', 'store-ext-label', t('Vérifier aussi sur :')));
      for (const site of EXTERNAL_COMPARATORS) {
        const btn = el('div', 'chip-btn store-ext-pill', `${icon('i-open')}<span>${esc(site.label)}</span>`);
        btn.style.setProperty('--src', site.color);
        extBar.append(nav(btn, () => this.openExternalCompare(site.id, this.searchResults.query, site.label), 'sext:' + site.id));
      }
      root.append(extBar);
    }

    const list = rawList.filter(x => matchesStoreFilter(x, this.storeFilter));

    // Carte vedette « Pour vous » (numéro 1 des recommandations)
    if (this.tab === 'foryou' && !this.searchResults && list.length) {
      const hero = list[0];
      this.itemsById.set(hero.id, hero);
      const sm = storeMeta(hero.store, hero.shop);
      const pct = hero.price && hero.price.pct;
      const isLow = !!(hero.historyLow && hero.historyLow.isHistoricLow);
      const spot = el('div', 'card store-spotlight',
        `<span class="spot-art"></span>` +
        `<div class="spot-body">` +
          `<div class="spot-badges">` +
            `<span class="pill src" style="--src:${sm.color}">${esc(sm.label)}</span>` +
            `<span class="store-reason">${esc(reasonText(hero.reason))}</span>` +
            (isLow ? `<span class="store-low-pill">${esc(t('Plus bas historique'))}</span>` : '') +
            (hero.controller === 'full' ? `<span class="pill pad full">${icon('i-gamepad')}${esc(t('Compatible manette'))}</span>` : '') +
            (hero.wishlisted ? `<span class="store-wish-pill">★ ${esc(t('Suivi'))}</span>` : '') +
          `</div>` +
          `<h2>${esc(hero.title)}</h2>` +
          (hero.description ? `<p class="spot-desc">${esc(hero.description)}</p>` : (hero.genres && hero.genres.length ? `<p class="spot-desc">${esc(hero.genres.join(' · '))}</p>` : '')) +
          `<div class="spot-foot">${pct ? `<span class="deal-pct">−${pct} %</span>` : ''}${priceHtml(hero.price)}` +
            (hero.otherOffers && hero.otherOffers.length ? `<small class="spot-compare">${esc(tn(hero.otherOffers.length + 1, '{n} boutique', '{n} boutiques comparées'))}</small>` : '') +
          `</div>` +
        `</div>`);
      spot.dataset.storeId = hero.id;
      if (hero.image) spot.querySelector('.spot-art').style.backgroundImage = 'url(' + JSON.stringify(hero.image) + ')';
      root.append(nav(spot, () => this.openOffer(hero), 'soffer:' + hero.id));
    }

    const gridItems = (this.tab === 'foryou' && !this.searchResults) ? list.slice(1) : list;
    if (gridItems.length) {
      const grid = el('div', 'store-grid');
      gridItems.forEach((item, idx) => {
        this.itemsById.set(item.id, item);
        const card = this.buildCard(item);
        card.dataset.idx = String(idx);
        grid.append(card);
      });
      root.append(grid);
    } else if (!list.length) {
      const msg = this.loading
        ? t('Chargement des offres et recommandations…')
        : this.tab === 'wishlist'
          ? t('Aucun jeu suivi pour l’instant. Placez-vous sur une offre et appuyez sur {glyph} pour suivre son prix.', { glyph: glyph('x') })
          : this.searchResults
            ? t('Aucune offre directe trouvée ; essayez Instant Gaming ou GG.deals ci-dessus.')
            : t('Aucune offre disponible hors ligne pour ce filtre.');
      root.append(el('div', 'empty', msg));
    }

    renderHints();
    if (!this.loadedOnce) {
      this.loadedOnce = true;
      this.fetchFeed();
    }
  },

  buildCard(d) {
    const sm = storeMeta(d.store, d.shop);
    const pct = d.price && d.price.pct;
    const isLow = !!(d.historyLow && d.historyLow.isHistoricLow);
    const badge = d.owned ? t('Possédé') : (d.kind === 'free' || pct === 100) ? t('Gratuit') : d.kind === 'soon-free' ? t('Gratuit bientôt') : pct ? `−${pct} %` : d.kind === 'soon' ? t('Bientôt') : d.kind === 'new' ? t('Nouveau') : null;
    const badgeCls = d.owned ? 'owned' : (d.kind === 'free' || pct === 100) ? 'free' : d.kind === 'soon-free' || d.kind === 'soon' ? 'soon' : pct ? 'promo' : 'new';
    const subReason = d.reason ? reasonText(d.reason) : (isLow ? t('Plus bas historique') : (d.genres && d.genres.length ? d.genres.slice(0, 2).join(' · ') : ''));
    const c = el('div', 'card wide deal-card store-card' + (d.wishlisted ? ' is-wish' : ''),
      `${d.image ? `<img src="${esc(d.image)}" alt="" loading="lazy" decoding="async">` : ''}` +
      `<span class="deal-store" style="--src:${sm.color}">${esc(sm.label)}</span>` +
      (d.wishlisted ? `<span class="store-wish-dot" title="${esc(t('Suivi'))}">★</span>` : '') +
      (badge ? `<span class="deal-badge ${badgeCls}">${esc(badge)}</span>` : '') +
      `<div class="deal-foot">` +
        `<b>${esc(d.title)}</b>` +
        (subReason ? `<em class="store-sub">${esc(subReason)}</em>` : '') +
        `<div class="store-card-row">${priceHtml(d.price)}${d.otherOffers && d.otherOffers.length ? `<span class="store-multi">+${d.otherOffers.length}</span>` : (isLow ? `<span class="store-low-tag">${esc(t('Record'))}</span>` : '')}</div>` +
      `</div>`);
    const img = c.querySelector('img');
    if (img) { img.onload = () => img.classList.add('ready'); img.onerror = () => img.remove(); if (img.complete && img.naturalWidth) img.classList.add('ready', 'instant'); }
    c.dataset.storeId = d.id;
    return nav(c, () => this.openOffer(d), 'soffer:' + d.id);
  },

  async fetchFeed() {
    this.loading = true;
    try {
      const r = await api.get('/api/store/foryou');
      if (r && (r.forYou || r.free || r.promos)) {
        this.data = r;
        feedCache = r;
        store.set('storeFeed', r);
      }
      if (r && r.stale && (this.retries = (this.retries || 0) + 1) <= 2) {
        setTimeout(() => { if (this.el.classList.contains('active')) this.fetchFeed(); }, 9000);
      }
    } catch { /* hors ligne : garde le cache */ }
    finally {
      this.loading = false;
      if (this.el.classList.contains('active') && !this.searchResults) {
        const keep = focused && this.el.contains(focused) ? focused.dataset.key : null;
        this.render();
        if (keep) focusIn(this.el, keep, { scroll: false });
      }
    }
  },

  async promptSearch() {
    const q = await openKeyboard({
      title: t('Comparer les prix dans les boutiques'),
      placeholder: t('Cyberpunk 2077, Baldur’s Gate 3, Hades…'),
      submitLabel: t('Comparer'),
    });
    if (!q || !q.trim()) return;
    this.loading = true;
    toast(t('Comparaison multi-boutiques en cours…'));
    try {
      const r = await api.get('/api/store/search?q=' + encodeURIComponent(q.trim()));
      this.searchResults = { query: r.query || q.trim(), items: r.items || [] };
      this.render();
      const first = this.el.querySelector('[data-store-id]');
      focusIn(this.el, first ? first.dataset.key : 'sext:instantgaming');
    } catch (e) { toast(e.message, { error: true }); }
    finally { this.loading = false; }
  },

  async toggleWish(item) {
    if (!item) return;
    try {
      const r = await api.post('/api/store/wishlist', { item });
      item.wishlisted = !!r.wishlisted;
      if (this.data) {
        this.data.wishlist = r.wishlist || [];
        for (const list of [this.data.forYou, this.data.free, this.data.promos, this.data.trending]) {
          for (const x of list || []) if (x.id === item.id) x.wishlisted = item.wishlisted;
        }
      }
      toast(item.wishlisted ? t('★ {title} ajouté aux suivis', { title: item.title }) : t('{title} retiré des suivis', { title: item.title }));
      const keep = focused && this.el.contains(focused) ? focused.dataset.key : null;
      this.render();
      if (keep) focusIn(this.el, keep, { scroll: false });
    } catch (e) { toast(e.message, { error: true }); }
  },

  async launchStoreOffer(offer) {
    const sm = storeMeta(offer.store, offer.shop);
    native.send('foreground');
    try {
      const r = await api.post('/api/store/open', { id: offer.id, item: offer });
      toast(r.app ? t('Ouverture dans {label}…', { label: sm.label }) : t('Ouverture de la page {a}…', { a: sm.label }));
    } catch (e) {
      native.send('external-cancel');
      toast(e.message, { error: true });
    }
  },

  async openExternalCompare(site, title, label) {
    native.send('foreground');
    try {
      await api.post('/api/store/compare-external', { site, title });
      toast(t('Ouverture de {label}…', { label }));
    } catch (e) {
      native.send('external-cancel');
      toast(e.message, { error: true });
    }
  },

  async openOffer(d) {
    const sm = storeMeta(d.store, d.shop);
    const details = [];
    if (d.reason) details.push(`<b>${esc(reasonText(d.reason))}</b>`);
    if (d.description) details.push(esc(d.description));
    const tags = [
      d.genres && d.genres.length ? esc(d.genres.join(' · ')) : null,
      d.metacritic ? `Metacritic ${d.metacritic}` : null,
      d.controller === 'full' ? esc(t('Compatible manette')) : d.controller === 'partial' ? esc(t('Compatibilité manette partielle')) : null,
      d.until ? esc(t('Jusqu’au {d}', { d: new Date(d.until).toLocaleDateString(locale, { day: 'numeric', month: 'long' }) })) : null,
    ].filter(Boolean);
    if (tags.length) details.push(tags.join(' · '));

    const priceSummary = d.price && d.price.final
      ? `${d.price.base && d.price.base !== d.price.final ? `${esc(d.price.base)} → ` : ''}<b>${esc(d.price.final)}</b>${d.price.pct && d.price.pct < 100 ? ` (−${d.price.pct} %)` : ''}${d.price.approx ? ` <small>(${esc(t('conversion € estimée'))})</small>` : ''}`
      : esc(t('Voir le prix en boutique'));
    details.push(`${esc(sm.label)} : ${priceSummary}`);

    if (d.historyLow && d.historyLow.final) {
      details.push(d.historyLow.isHistoricLow
        ? `<b>${esc(t('Plus bas prix historique atteint !'))}</b>`
        : esc(t('Plus bas historique connu : {price}', { price: d.historyLow.final })));
    }

    const otherBtns = (d.otherOffers || []).slice(0, 4).map((o, idx) => {
      const osm = storeMeta(o.store, o.shop);
      const p = o.price && o.price.final ? ` · ${o.price.final}` : '';
      return { label: t('Ouvrir sur {store}{price}', { store: osm.label, price: p }), value: 'other:' + idx, icon: 'i-open' };
    });

    const choice = await dialog({
      title: d.title,
      text: details.join('<br>'),
      buttons: [
        { label: t('Ouvrir sur {store}{price}', { store: sm.label, price: d.price && d.price.final ? ' · ' + d.price.final : '' }), value: 'open', icon: 'i-store', primary: true },
        ...otherBtns,
        { label: d.wishlisted ? t('Retirer des suivis') : t('Suivre ce jeu (liste de souhaits)'), value: 'wish', icon: 'i-star' },
        { label: t('Comparer sur toutes les boutiques'), value: 'compare', icon: 'i-search' },
        { label: t('Voir sur Instant Gaming'), value: 'ext:instantgaming', icon: 'i-open' },
        { label: t('Tous les revendeurs (GG.deals)'), value: 'ext:ggdeals', icon: 'i-open' },
        { label: t('Fermer'), value: null },
      ],
    });
    if (choice === 'open') return this.launchStoreOffer(d);
    if (choice && choice.startsWith('other:')) {
      const o = (d.otherOffers || [])[+choice.slice(6)];
      if (o) return this.launchStoreOffer({ ...d, ...o });
    }
    if (choice === 'ext:instantgaming') return this.openExternalCompare('instantgaming', d.title, 'Instant Gaming');
    if (choice === 'ext:ggdeals') return this.openExternalCompare('ggdeals', d.title, 'GG.deals');
    if (choice === 'wish') return this.toggleWish(d);
    if (choice === 'compare') {
      this.loading = true;
      toast(t('Comparaison des boutiques pour {title}…', { title: d.title }));
      try {
        const r = await api.get('/api/store/search?q=' + encodeURIComponent(d.title));
        this.searchResults = { query: d.title, items: r.items || [] };
        this.render();
        const first = this.el.querySelector('[data-store-id]');
        focusIn(this.el, first ? first.dataset.key : 'sext:instantgaming');
      } catch (e) { toast(e.message, { error: true }); }
      finally { this.loading = false; }
    }
  },

  setTab(id, keepOnTab) {
    if (id === this.tab && !this.searchResults) return;
    this.tab = id;
    this.render();
    this.el.scrollTop = 0;
    if (keepOnTab) focusIn(this.el, 'stab:' + id);
    else focusIn(this.el.querySelector('.store-spotlight, .store-grid, .store-platforms-grid') || this.el);
  },

  onFocus(target) {
    const id = target && target.dataset && target.dataset.storeId;
    const item = id && this.itemsById && this.itemsById.get(id);
    if (item && item.image) setBackground(item.image);
    renderHints();
  },

  button(k) {
    if (k === 'y') { this.promptSearch(); return true; }
    if (k === 'x') {
      const id = focused && focused.dataset && focused.dataset.storeId;
      const item = id && this.itemsById && this.itemsById.get(id);
      if (item) { this.toggleWish(item); return true; }
    }
    if (k === 'lb' || k === 'rb') {
      const i = TABS.findIndex(x => x.id === this.tab);
      const next = TABS[(i + (k === 'rb' ? 1 : -1) + TABS.length) % TABS.length];
      const onTab = this.el.querySelector('.tab.focused');
      this.searchResults = null;
      sfx('move');
      this.setTab(next.id, !!onTab);
      return true;
    }
    return false;
  },

  hints() {
    const onOffer = !!(focused && focused.dataset && focused.dataset.storeId);
    return [
      [['lb', 'rb'], t('<span class="label-long">Onglets</span>')],
      ...(onOffer ? [['x', t('Suivre')]] : []),
      ['y', t('Comparer')],
      ['a', t('Ouvrir')],
      ['b', t('Retour')],
    ];
  },
});
