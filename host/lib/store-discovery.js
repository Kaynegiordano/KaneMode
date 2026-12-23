// Boutique unifiée & moteur de découverte « Pour vous » (inspiré de Winhanced / Steam Discovery) :
// croise les préférences réelles de la bibliothèque (genres les plus joués, coups de cœur, compatibilité
// manette), écarte les jeux déjà possédés, compare les prix entre Steam, GOG, Epic, Ubisoft, EA,
// Humble, Xbox/Microsoft et revendeurs officiels (Fanatical, Gamesplanet, GreenManGaming, etc. via
// CheapShark et IsThereAnyDeal facultatif), et gère la liste de souhaits (« Suivis »).
'use strict';

const fs = require('fs');
const path = require('path');
const dealsLib = require('./deals');

const HEADERS = { 'User-Agent': 'KaneMode (https://github.com/Kaynegiordano/KaneMode)', Accept: 'application/json' };
const STEAM_LANG = { fr: 'french', en: 'english' };
const GOG_LOCALE = { fr: 'fr-FR', en: 'en-US' };
const CACHE_TTL = 4 * 3600e3;

const clean = s => String(s || '').replace(/[™®©]/g, '').trim();
const normKey = s => clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\b(complete|definitive|deluxe|ultimate|enhanced|gold|standard|premium|goty|game of the year|director s cut|remastered|anniversary|edition)\b/g, '')
  .replace(/[^a-z0-9]+/g, '').trim();
const euros = cents => (cents == null ? null : (cents / 100).toFixed(2).replace('.', ',') + ' €');
const parseCents = s => {
  if (!s) return null;
  if (/gratuit|free/i.test(String(s))) return 0;
  const m = /(\d+)[,.](\d{2})/.exec(String(s));
  return m ? (+m[1] * 100 + +m[2]) : null;
};

async function getJson(url, opts = {}) {
  const r = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body ? { ...HEADERS, 'Content-Type': 'application/json' } : HEADERS,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const shopIdentity = item => {
  if (!item) return '';
  if (item.store === 'reseller' && item.shop) return 'reseller:' + normKey(item.shop);
  return String(item.store || '');
};

/**
 * Construit le profil d'affinités du joueur à partir de sa bibliothèque KaneMode.
 * Poids = base + heures jouées + sessions récentes + nombre de lancements.
 */
function buildProfile(libraryGames = []) {
  const ownedKeys = new Set();
  const ownedSteamIds = new Set();
  const genreMap = new Map(); // normGenre -> { label, score, anchorGame, anchorScore }
  const nowSec = Math.floor(Date.now() / 1000);

  for (const g of libraryGames) {
    if (!g || g.demo || g.removed || g.type === 'app' || g.source === 'kaneplay') continue;
    const nk = normKey(g.name);
    if (nk) ownedKeys.add(nk);
    const sid = Number(g.steamAppId || (g.meta && g.meta.steamId) || 0);
    if (sid > 0) ownedSteamIds.add(sid);

    const genres = (g.meta && Array.isArray(g.meta.genres) ? g.meta.genres : []).filter(Boolean);
    if (!genres.length) continue;
    const hours = Math.min(25, (Number(g.playtime) || 0) / 60);
    const recency = g.lastPlayed && (nowSec - g.lastPlayed) < 45 * 86400 ? 3.5 : g.lastPlayed ? 1.2 : 0;
    const plays = Math.min(4, (Number(g.playCount) || 0) * 0.5);
    const weight = 1 + hours * 0.8 + recency + plays + (g.installed ? 0.6 : 0);

    for (const rawGenre of genres.slice(0, 4)) {
      const gk = normKey(rawGenre);
      if (!gk) continue;
      const cur = genreMap.get(gk) || { key: gk, label: rawGenre, score: 0, anchorGame: null, anchorScore: -1 };
      cur.score += weight;
      const anchorWeight = hours * 1.2 + recency + plays;
      if (anchorWeight > cur.anchorScore && g.name) {
        cur.anchorGame = g.name;
        cur.anchorScore = anchorWeight;
      }
      genreMap.set(gk, cur);
    }
  }

  const topGenres = [...genreMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map(({ key, label, score, anchorGame }) => ({ key, label, score: Math.round(score * 10) / 10, anchorGame }));

  return {
    ownedCount: ownedKeys.size,
    ownedKeys,
    ownedSteamIds,
    topGenres,
  };
}

/**
 * Classe et explique les offres candidates selon le profil d'affinités du joueur.
 * Renvoie uniquement des jeux non possédés, enrichis d'un motif structuré (`reason`) et des offres concurrentes (`otherOffers`).
 */
function rankCandidates(candidates, profile, wishlistIds = new Set()) {
  const byTitle = new Map();
  for (const item of candidates || []) {
    if (!item || !item.title) continue;
    const tk = normKey(item.title);
    if (!tk) continue;
    if (profile.ownedKeys.has(tk)) continue;
    if (item.app && profile.ownedSteamIds.has(Number(item.app))) continue;
    if (!byTitle.has(tk)) byTitle.set(tk, []);
    const group = byTitle.get(tk);
    const sid = shopIdentity(item);
    const existingIdx = group.findIndex(x => shopIdentity(x) === sid);
    if (existingIdx < 0) {
      group.push(item);
    } else if (group[existingIdx].price && group[existingIdx].price.approx && item.price && !item.price.approx) {
      // Préfère toujours un prix exact EUR à une estimation USD convertie pour la même boutique
      group[existingIdx] = item;
    }
  }

  const genreRank = new Map(profile.topGenres.map((g, idx) => [g.key, { idx, ...g }]));
  const scored = [];

  for (const offers of byTitle.values()) {
    // Choisit la meilleure offre (prix le plus bas en centimes, sinon remise la plus forte)
    offers.sort((a, b) => {
      const ca = a.price && Number.isFinite(a.price.cents) ? a.price.cents : parseCents(a.price && a.price.final);
      const cb = b.price && Number.isFinite(b.price.cents) ? b.price.cents : parseCents(b.price && b.price.final);
      if (ca != null && cb != null && ca !== cb) return ca - cb;
      const aExact = a.price && !a.price.approx ? 1 : 0;
      const bExact = b.price && !b.price.approx ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return ((b.price && b.price.pct) || 0) - ((a.price && a.price.pct) || 0);
    });
    const best = { ...offers[0] };
    // Fusionne les genres / notes / compatibilité manette / plus bas historique connus sur l'une des boutiques
    const mergedGenres = [...new Set(offers.flatMap(o => o.genres || []).filter(Boolean))].slice(0, 4);
    if (mergedGenres.length) best.genres = mergedGenres;
    best.controller = best.controller || offers.map(o => o.controller).find(Boolean) || null;
    best.metacritic = best.metacritic || offers.map(o => o.metacritic || o.rating).find(Boolean) || null;
    best.description = best.description || offers.map(o => o.description).find(Boolean) || null;
    best.historyLow = best.historyLow || offers.map(o => o.historyLow).find(Boolean) || null;
    best.image = best.image || offers.map(o => o.image).find(Boolean) || null;
    best.wishlisted = wishlistIds.has(best.id);
    if (offers.length > 1) {
      best.otherOffers = offers.slice(1, 6).map(o => ({
        id: o.id,
        store: o.store,
        shop: o.shop || null,
        price: o.price || null,
        app: o.app || null,
        slug: o.slug || null,
        url: o.url || null,
      }));
    }

    // Calcul du score « Pour vous »
    let score = 0;
    let matchedGenre = null;
    for (const g of best.genres || []) {
      const hit = genreRank.get(normKey(g));
      if (hit && (!matchedGenre || hit.idx < matchedGenre.idx)) matchedGenre = hit;
      if (hit) score += Math.max(12, 38 - hit.idx * 6);
    }
    const pct = (best.price && best.price.pct) || 0;
    const isFree = best.kind === 'free' || pct === 100 || (best.price && best.price.cents === 0);
    const isLow = !!(best.historyLow && best.historyLow.isHistoricLow);
    if (isFree) score += 28;
    else if (pct >= 50) score += 18 + Math.min(12, Math.round((pct - 50) / 4));
    else if (pct >= 20) score += 10;

    if (isLow) score += 12;
    if (best.controller === 'full') score += 14;
    else if (best.controller === 'partial') score += 6;
    if (best.metacritic >= 85) score += 14;
    else if (best.metacritic >= 75) score += 7;
    if (best.kind === 'top') score += 10;
    if (best.kind === 'new') score += 6;
    if (best.wishlisted) score += 20;

    // Motif personnalisé lisible et traduisible côté interface
    let reason;
    if (matchedGenre && matchedGenre.anchorGame) {
      reason = { kind: 'becauseGame', game: matchedGenre.anchorGame, genre: matchedGenre.label };
    } else if (matchedGenre) {
      reason = { kind: 'genre', genre: matchedGenre.label };
    } else if (isFree) {
      reason = { kind: 'free' };
    } else if (isLow && pct >= 20) {
      reason = { kind: 'historicLow', pct };
    } else if (best.controller === 'full' && pct >= 30) {
      reason = { kind: 'handheldDeal', pct };
    } else if (best.metacritic >= 84) {
      reason = { kind: 'acclaimed', score: best.metacritic };
    } else if (pct >= 50) {
      reason = { kind: 'deal', pct };
    } else if (best.controller === 'full') {
      reason = { kind: 'handheld' };
    } else {
      reason = { kind: 'trending' };
    }

    best.score = score;
    best.reason = reason;
    scored.push(best);
  }

  scored.sort((a, b) => b.score - a.score || ((b.price && b.price.pct) || 0) - ((a.price && a.price.pct) || 0));
  return scored;
}

/** Recherche CheapShark multi-boutiques (Epic, Ubisoft, Fanatical, Gamesplanet, GMG, etc.) + plus bas historique. */
async function searchCheapShark(query, rate) {
  const games = await getJson(`https://www.cheapshark.com/api/1.0/games?title=${encodeURIComponent(query)}&limit=5`, { timeoutMs: 7000 });
  if (!Array.isArray(games) || !games.length) return [];
  // Interroge les offres détaillées des 3 premiers résultats pour comparer toutes les boutiques d'un coup
  const detailed = await Promise.allSettled(
    games.slice(0, 3).map(g => getJson(`https://www.cheapshark.com/api/1.0/games?id=${encodeURIComponent(g.gameID)}`, { timeoutMs: 7000 }))
  );
  const out = [];
  for (let i = 0; i < detailed.length; i++) {
    const res = detailed[i];
    if (res.status !== 'fulfilled' || !res.value || !res.value.info) continue;
    const info = res.value.info;
    const title = clean(info.title || games[i].external);
    if (!title) continue;
    const appId = Number(info.steamAppID || games[i].steamAppID) > 0 ? Number(info.steamAppID || games[i].steamAppID) : null;
    const image = appId
      ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`
      : (/^https:\/\//.test(info.thumb || '') ? info.thumb : null);
    const cheapestEver = res.value.cheapestPriceEver && res.value.cheapestPriceEver.price;
    for (const d of (res.value.deals || []).slice(0, 12)) {
      if (!d || !d.dealID || !/^[A-Za-z0-9%._-]+$/.test(d.dealID)) continue;
      const mapped = dealsLib.mapCheapSharkStore(d.storeID);
      const price = dealsLib.usdPriceToEur(d.price, d.retailPrice, d.savings, rate);
      if (!price) continue;
      const historyLow = dealsLib.formatHistoryLow(cheapestEver, price.cents, rate);
      out.push({
        id: 'cs:' + d.dealID,
        store: mapped.store,
        shop: mapped.shop,
        kind: price.pct ? 'promo' : 'catalog',
        title,
        image,
        price,
        historyLow,
        app: appId,
        url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
      });
    }
  }
  return out;
}

/** Recherche IsThereAnyDeal v2 (prix exacts en EUR sur 30+ boutiques dont EA, Humble, Xbox + plus bas historique). */
async function searchItad(query, apiKey) {
  if (!apiKey) return [];
  const found = await getJson(`https://api.isthereanydeal.com/games/search/v1?key=${encodeURIComponent(apiKey)}&title=${encodeURIComponent(query)}&results=4`, { timeoutMs: 7000 });
  if (!Array.isArray(found) || !found.length) return [];
  const byId = new Map(found.filter(g => g && g.id && g.title).map(g => [g.id, g]));
  const ids = [...byId.keys()];
  if (!ids.length) return [];
  const prices = await getJson(`https://api.isthereanydeal.com/games/prices/v3?key=${encodeURIComponent(apiKey)}&country=FR`, {
    method: 'POST',
    body: ids,
    timeoutMs: 8000,
  });
  if (!Array.isArray(prices)) return [];
  const out = [];
  for (const entry of prices) {
    const meta = byId.get(entry && entry.id);
    if (!meta || !Array.isArray(entry.deals)) continue;
    const assets = meta.assets || {};
    const img = assets.banner400 || assets.banner600 || assets.boxart || null;
    const lowAll = entry.historyLow && entry.historyLow.all;
    for (const deal of entry.deals.slice(0, 12)) {
      if (!deal || !deal.url || !/^https:\/\/(itad\.link|isthereanydeal\.com)\//i.test(deal.url)) continue;
      const mapped = dealsLib.mapItadShop(deal.shop);
      const price = dealsLib.formatItadPrice(deal.price, deal.regular, deal.cut);
      if (!price) continue;
      out.push({
        id: 'itad:' + entry.id + ':' + (deal.shop && deal.shop.id || mapped.store),
        store: mapped.store,
        shop: mapped.shop,
        kind: price.cents === 0 ? 'free' : price.pct ? 'promo' : 'catalog',
        title: clean(meta.title),
        image: /^https:\/\//.test(img || '') ? img : null,
        price,
        historyLow: dealsLib.formatHistoryLow(lowAll, price.cents),
        until: deal.expiry || null,
        url: deal.url,
        exactEur: true,
      });
    }
  }
  return out;
}

/**
 * Recherche simultanée et comparaison de prix entre Steam, GOG, CheapShark (Epic, Ubisoft,
 * Fanatical, Gamesplanet, GMG, revendeurs officiels), IsThereAnyDeal (si clé configurée)
 * et les offres gratuites en cache.
 */
async function searchMultiStore(query, { lang = 'fr', cachedDeals = [], profile = null, wishlistIds = new Set(), itadKey = null } = {}) {
  const q = clean(query);
  if (!q) return [];
  const qNorm = normKey(q);
  const steamL = STEAM_LANG[lang] || 'french';
  const gogL = GOG_LOCALE[lang] || 'fr-FR';
  const rate = await dealsLib.getUsdToEurRate();

  const [steamRes, gogRes, csRes, itadRes] = await Promise.allSettled([
    getJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=${steamL}&cc=FR`),
    getJson(`https://catalog.gog.com/v1/catalog?limit=10&query=like:${encodeURIComponent(q)}&productType=in:game,pack&countryCode=FR&locale=${gogL}&currencyCode=EUR`),
    searchCheapShark(q, rate),
    itadKey ? searchItad(q, itadKey) : Promise.resolve([]),
  ]);

  const raw = [];
  if (steamRes.status === 'fulfilled' && steamRes.value && Array.isArray(steamRes.value.items)) {
    for (const x of steamRes.value.items.slice(0, 10)) {
      const p = x.price;
      const pct = p && p.initial > p.final && p.initial > 0 ? Math.round(100 * (1 - p.final / p.initial)) : 0;
      raw.push({
        id: 'steam:' + x.id,
        store: 'steam',
        shop: 'Steam',
        kind: pct > 0 ? 'promo' : 'catalog',
        title: clean(x.name),
        image: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${x.id}/header.jpg`,
        price: p ? {
          final: p.final === 0 ? 'Gratuit' : euros(p.final),
          base: pct > 0 ? euros(p.initial) : null,
          pct: pct || null,
          cents: p.final,
        } : null,
        controller: x.controller_support === 'full' ? 'full' : x.controller_support === 'partial' ? 'partial' : null,
        metacritic: Number(x.metascore) > 0 ? Number(x.metascore) : null,
        app: x.id,
      });
    }
  }

  if (gogRes.status === 'fulfilled' && gogRes.value && Array.isArray(gogRes.value.products)) {
    for (const p of gogRes.value.products.slice(0, 10)) {
      if (!/^https:\/\/www\.gog\.com\//.test(p.storeLink || '')) continue;
      const pct = p.price && p.price.discount ? Math.abs(parseInt(p.price.discount, 10)) || null : null;
      raw.push({
        id: 'gog:' + p.id,
        store: 'gog',
        shop: 'GOG',
        kind: pct ? 'promo' : 'catalog',
        title: clean(p.title),
        image: p.coverHorizontal ? p.coverHorizontal.replace(/\.(png|jpg|webp)$/i, '_ggvgm.jpg') : null,
        price: p.price ? {
          final: p.price.final,
          base: pct ? p.price.base : null,
          pct,
          cents: parseCents(p.price.final),
        } : null,
        genres: Array.isArray(p.genres) ? p.genres.map(g => clean(typeof g === 'string' ? g : g && g.name)).filter(Boolean).slice(0, 4) : [],
        rating: Number.isFinite(+p.reviewsRating) && +p.reviewsRating > 0 ? Math.round(+p.reviewsRating * 2) : null,
        url: p.storeLink,
      });
    }
  }

  // Offres ITAD EUR exactes avant CheapShark USD estimé
  if (itadRes.status === 'fulfilled' && Array.isArray(itadRes.value)) {
    raw.push(...itadRes.value);
  }
  if (csRes.status === 'fulfilled' && Array.isArray(csRes.value)) {
    raw.push(...csRes.value);
  }

  for (const d of cachedDeals) {
    if (d && d.title && normKey(d.title).includes(qNorm) && (d.store === 'epic' || d.store === 'gamerpower')) {
      raw.push({ ...d });
    }
  }

  // Déduplication par (titre normalisé + boutique) : garde Steam/GOG direct ou ITAD EUR exact avant CheapShark USD
  const dedup = new Map();
  for (const item of raw) {
    const tk = normKey(item.title);
    if (!tk) continue;
    const dk = tk + '|' + shopIdentity(item);
    const prev = dedup.get(dk);
    if (!prev) {
      dedup.set(dk, item);
    } else {
      // Garde le premier (exact EUR), mais récupère son plus bas historique s'il manque
      if (!prev.historyLow && item.historyLow) prev.historyLow = item.historyLow;
      if (!prev.image && item.image) prev.image = item.image;
    }
  }

  const out = [...dedup.values()].map(item => {
    const tk = normKey(item.title);
    const owned = !!(profile && (profile.ownedKeys.has(tk) || (item.app && profile.ownedSteamIds.has(Number(item.app)))));
    return { ...item, owned, wishlisted: wishlistIds.has(item.id) };
  });

  // Trie : correspondance exacte / début de titre d'abord, puis meilleur prix en centimes
  out.sort((a, b) => {
    const ka = normKey(a.title), kb = normKey(b.title);
    const ra = ka === qNorm ? 0 : ka.startsWith(qNorm) ? 1 : 2;
    const rb = kb === qNorm ? 0 : kb.startsWith(qNorm) ? 1 : 2;
    if (ra !== rb) return ra - rb;
    const ca = a.price && Number.isFinite(a.price.cents) ? a.price.cents : parseCents(a.price && a.price.final);
    const cb = b.price && Number.isFinite(b.price.cents) ? b.price.cents : parseCents(b.price && b.price.final);
    if (ca != null && cb != null && ca !== cb) return ca - cb;
    return ((b.price && b.price.pct) || 0) - ((a.price && a.price.pct) || 0);
  });

  return out;
}

function create(dataDir, { deals, readConfig, writeConfig, getLibraryGames }) {
  const CACHE_FILE = path.join(dataDir, 'store-foryou.json');
  let extraCache = null;
  try { extraCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { extraCache = null; }
  let refreshing = null;

  const getWishlist = () => {
    const list = (readConfig() || {}).storeWishlist;
    return Array.isArray(list) ? list : [];
  };

  function toggleWishlist(item) {
    if (!item || typeof item.id !== 'string' || !item.id || !item.title) throw new Error('Offre invalide');
    const cfg = readConfig();
    const list = Array.isArray(cfg.storeWishlist) ? [...cfg.storeWishlist] : [];
    const idx = list.findIndex(x => x.id === item.id);
    let added = false;
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      added = true;
      list.unshift({
        id: item.id,
        store: item.store,
        shop: item.shop || null,
        kind: item.kind || 'catalog',
        title: clean(item.title).slice(0, 140),
        image: item.image || null,
        price: item.price || null,
        historyLow: item.historyLow || null,
        app: Number.isInteger(item.app) ? item.app : null,
        slug: typeof item.slug === 'string' ? item.slug : null,
        url: typeof item.url === 'string' ? item.url : null,
        genres: Array.isArray(item.genres) ? item.genres.slice(0, 4) : [],
        addedAt: Date.now(),
      });
    }
    cfg.storeWishlist = list.slice(0, 120);
    writeConfig(cfg);
    return { ok: true, wishlisted: added, count: cfg.storeWishlist.length, wishlist: cfg.storeWishlist };
  }

  /** Enrichit quelques candidats (genres, Metacritic, manette, description) et cibles par genre. */
  async function refreshExtras(profile, dealItems, lang) {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const steamMeta = { ...((extraCache && extraCache.steamMeta) || {}) };
      const genrePicks = [];
      const steamL = STEAM_LANG[lang] || 'french';
      const gogL = GOG_LOCALE[lang] || 'fr-FR';

      // 1. Découverte ciblée sur les 2 genres préférés du joueur (Steam + GOG)
      for (const g of profile.topGenres.slice(0, 2)) {
        try {
          const sr = await getJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(g.label)}&l=${steamL}&cc=FR`);
          for (const x of ((sr && sr.items) || []).slice(0, 6)) {
            const p = x.price;
            const pct = p && p.initial > p.final && p.initial > 0 ? Math.round(100 * (1 - p.final / p.initial)) : 0;
            genrePicks.push({
              id: 'steam:' + x.id,
              store: 'steam',
              kind: pct > 0 ? 'promo' : 'top',
              title: clean(x.name),
              image: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${x.id}/header.jpg`,
              price: p ? { final: p.final === 0 ? 'Gratuit' : euros(p.final), base: pct > 0 ? euros(p.initial) : null, pct: pct || null, cents: p.final } : null,
              controller: x.controller_support === 'full' ? 'full' : x.controller_support === 'partial' ? 'partial' : null,
              metacritic: Number(x.metascore) > 0 ? Number(x.metascore) : null,
              genres: [g.label],
              app: x.id,
            });
          }
        } catch { /* hors ligne */ }
        try {
          const gr = await getJson(`https://catalog.gog.com/v1/catalog?limit=6&order=desc:trending&query=like:${encodeURIComponent(g.label)}&productType=in:game&countryCode=FR&locale=${gogL}&currencyCode=EUR`);
          for (const p of ((gr && gr.products) || []).slice(0, 5)) {
            if (!/^https:\/\/www\.gog\.com\//.test(p.storeLink || '')) continue;
            const pct = p.price && p.price.discount ? Math.abs(parseInt(p.price.discount, 10)) || null : null;
            genrePicks.push({
              id: 'gog:' + p.id,
              store: 'gog',
              kind: pct ? 'promo' : 'top',
              title: clean(p.title),
              image: p.coverHorizontal ? p.coverHorizontal.replace(/\.(png|jpg|webp)$/i, '_ggvgm.jpg') : null,
              price: p.price ? { final: p.price.final, base: pct ? p.price.base : null, pct, cents: parseCents(p.price.final) } : null,
              genres: Array.isArray(p.genres) ? p.genres.map(x => clean(typeof x === 'string' ? x : x && x.name)).filter(Boolean).slice(0, 4) : [g.label],
              rating: Number.isFinite(+p.reviewsRating) && +p.reviewsRating > 0 ? Math.round(+p.reviewsRating * 2) : null,
              url: p.storeLink,
            });
          }
        } catch { /* hors ligne */ }
      }

      // 2. Détails Steam (genres, manette, description courte) sur les premières offres avec appId non encore en cache
      const toEnrich = dealItems.filter(d => d.app && !steamMeta[d.app]).slice(0, 8);
      for (const d of toEnrich) {
        try {
          const r = await getJson(`https://store.steampowered.com/api/appdetails?appids=${d.app}&l=${steamL}&cc=FR`);
          const info = r && r[d.app] && r[d.app].success ? r[d.app].data : null;
          if (info) {
            const cats = info.categories || [];
            steamMeta[d.app] = {
              genres: (info.genres || []).map(g => g.description).filter(Boolean).slice(0, 4),
              controller: cats.some(c => c.id === 28) ? 'full' : cats.some(c => c.id === 18) ? 'partial' : null,
              metacritic: info.metacritic && info.metacritic.score || null,
              description: String(info.short_description || '').replace(/<[^>]+>/g, '').trim().slice(0, 260) || null,
            };
          }
        } catch { /* limite atteinte ou hors ligne */ }
      }

      extraCache = {
        t: Date.now(),
        lang,
        genreSig: profile.topGenres.slice(0, 2).map(g => g.key).join(','),
        genrePicks,
        steamMeta,
      };
      try { fs.writeFileSync(CACHE_FILE, JSON.stringify(extraCache)); } catch { /* ignoré */ }
      return extraCache;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  function feed({ allowRefresh = true } = {}) {
    const cfg = readConfig() || {};
    const lang = cfg.lang || 'fr';
    const d = deals.get({ allowRefresh });
    const libGames = getLibraryGames();
    const profile = buildProfile(libGames);
    const wishlist = getWishlist();
    const wishlistIds = new Set(wishlist.map(w => w.id));

    const sig = profile.topGenres.slice(0, 2).map(g => g.key).join(',');
    const stale = !extraCache || (Date.now() - extraCache.t > CACHE_TTL) || extraCache.lang !== lang || extraCache.genreSig !== sig;
    if (stale && allowRefresh && (d.items || []).length) {
      refreshExtras(profile, d.items, lang).catch(() => {});
    }

    const steamMeta = (extraCache && extraCache.steamMeta) || {};
    const enrich = item => {
      if (item.app && steamMeta[item.app]) {
        const m = steamMeta[item.app];
        return {
          ...item,
          genres: item.genres && item.genres.length ? item.genres : m.genres,
          controller: item.controller || m.controller,
          metacritic: item.metacritic || m.metacritic,
          description: item.description || m.description,
        };
      }
      return item;
    };

    const baseItems = (d.items || []).map(enrich);
    const extraItems = ((extraCache && extraCache.genrePicks) || []).map(enrich);
    const allCandidates = [...baseItems, ...extraItems];

    const forYou = rankCandidates(allCandidates, profile, wishlistIds).slice(0, 36);
    const withStatus = list => list.map(item => {
      const tk = normKey(item.title);
      return {
        ...item,
        owned: profile.ownedKeys.has(tk) || !!(item.app && profile.ownedSteamIds.has(Number(item.app))),
        wishlisted: wishlistIds.has(item.id),
      };
    });

    const free = withStatus(baseItems.filter(x => x.kind === 'free' || x.kind === 'soon-free' || (x.price && x.price.pct === 100)));
    const promos = withStatus(baseItems.filter(x => x.kind === 'promo' || (x.price && x.price.pct > 0 && x.price.pct < 100)))
      .sort((a, b) => ((b.price && b.price.pct) || 0) - ((a.price && a.price.pct) || 0));
    const trending = withStatus(baseItems.filter(x => x.kind === 'top' || x.kind === 'new' || x.kind === 'soon'));

    // Rafraîchit le prix affiché des éléments suivis s'ils sont présents dans les offres actuelles
    const liveById = new Map(allCandidates.map(x => [x.id, x]));
    const liveWishlist = wishlist.map(w => {
      const hit = liveById.get(w.id);
      return hit ? { ...w, price: hit.price || w.price, historyLow: hit.historyLow || w.historyLow, image: hit.image || w.image, kind: hit.kind || w.kind, wishlisted: true } : { ...w, wishlisted: true };
    });

    const availableStores = [...new Set(baseItems.map(x => x.store).filter(Boolean))];

    return {
      t: d.t || (extraCache && extraCache.t) || 0,
      stale: !!(d.stale || stale),
      hasItadKey: !!(cfg.itadKey && String(cfg.itadKey).trim()),
      availableStores,
      profile: {
        ownedCount: profile.ownedCount,
        topGenres: profile.topGenres,
      },
      forYou,
      free,
      promos,
      trending,
      wishlist: liveWishlist,
    };
  }

  async function search(q) {
    const cfg = readConfig() || {};
    const lang = cfg.lang || 'fr';
    const d = deals.get({ allowRefresh: false });
    const profile = buildProfile(getLibraryGames());
    const wishlistIds = new Set(getWishlist().map(w => w.id));
    const items = await searchMultiStore(q, {
      lang,
      cachedDeals: d.items || [],
      profile,
      wishlistIds,
      itadKey: cfg.itadKey || null,
    });
    return { query: clean(q), items };
  }

  function findAny(id, payloadItem = null) {
    const direct = deals.find(id);
    if (direct) return direct;
    const wl = getWishlist().find(x => x.id === id);
    if (wl) return wl;
    const gp = ((extraCache && extraCache.genrePicks) || []).find(x => x.id === id);
    if (gp) return gp;
    if (payloadItem && typeof payloadItem === 'object' && payloadItem.store) return payloadItem;
    return null;
  }

  return { feed, search, toggleWishlist, getWishlist, findAny };
}

module.exports = { normKey, buildProfile, rankCandidates, searchMultiStore, create };
