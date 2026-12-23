// Bons plans et nouveautés des boutiques : promotions, nouveautés et sorties à venir de Steam,
// jeux gratuits d'Epic, promotions et nouveautés de GOG, jeux offerts ailleurs (GamerPower),
// promotions multi-boutiques via l'API publique CheapShark (Epic, Ubisoft, Fanatical, Gamesplanet,
// GreenManGaming, GamersGate, GameBillet, WinGameStore, IndieGala…) avec conversion USD→EUR BCE,
// et prise en charge facultative d'une clé personnelle IsThereAnyDeal v2 (prix exacts en €,
// EA App, Humble Store, Microsoft/Xbox Store et plus bas historique).
// Résultat gardé dans DATA/deals.json et rafraîchi toutes les 4 h au plus (voir server.js).
'use strict';
const fs = require('fs');
const path = require('path');

const HEADERS = { 'User-Agent': 'KaneMode (https://github.com/Kaynegiordano/KaneMode)', Accept: 'application/json' };
const MAX_AGE = 4 * 3600e3;
const FX_MAX_AGE = 24 * 3600e3;
const DEFAULT_USD_TO_EUR = 0.94;

async function getJson(url, opts = {}) {
  const r = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body ? { ...HEADERS, 'Content-Type': 'application/json' } : HEADERS,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 10000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
const euros = cents => (cents == null ? null : (cents / 100).toFixed(2).replace('.', ',') + ' €');
const clean = s => String(s || '').replace(/[™®©]/g, '').trim();
const key = s => clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');

// Boutiques CheapShark actives → identifiant normalisé KaneMode + libellé
const CHEAPSHARK_STORES = {
  '1': { store: 'steam', shop: 'Steam' },
  '2': { store: 'reseller', shop: 'GamersGate' },
  '3': { store: 'gmg', shop: 'GreenManGaming' },
  '7': { store: 'gog', shop: 'GOG' },
  '8': { store: 'ea', shop: 'EA App' },
  '11': { store: 'humble', shop: 'Humble Store' },
  '13': { store: 'ubisoft', shop: 'Ubisoft' },
  '15': { store: 'fanatical', shop: 'Fanatical' },
  '21': { store: 'reseller', shop: 'WinGameStore' },
  '23': { store: 'reseller', shop: 'GameBillet' },
  '25': { store: 'epic', shop: 'Epic' },
  '27': { store: 'gamesplanet', shop: 'Gamesplanet' },
  '30': { store: 'reseller', shop: 'IndieGala' },
  '31': { store: 'reseller', shop: 'Battle.net' },
  '32': { store: 'reseller', shop: 'AllYouPlay' },
  '35': { store: 'reseller', shop: 'DreamGame' },
};

function mapCheapSharkStore(storeId) {
  return CHEAPSHARK_STORES[String(storeId || '')] || { store: 'reseller', shop: 'Boutique PC' };
}

/** Normalise le nom d'une boutique renvoyée par IsThereAnyDeal vers les catégories KaneMode. */
function mapItadShop(shop) {
  const name = clean(shop && shop.name);
  const low = name.toLowerCase();
  if (low === 'steam') return { store: 'steam', shop: 'Steam' };
  if (low === 'gog') return { store: 'gog', shop: 'GOG' };
  if (low.includes('epic')) return { store: 'epic', shop: 'Epic' };
  if (low.includes('ubisoft') || low.includes('uplay')) return { store: 'ubisoft', shop: 'Ubisoft' };
  if (low === 'ea' || low.includes('ea app') || low.includes('origin') || low.includes('electronic arts')) return { store: 'ea', shop: 'EA App' };
  if (low.includes('microsoft') || low.includes('xbox')) return { store: 'xbox', shop: 'Xbox / Microsoft' };
  if (low.includes('humble')) return { store: 'humble', shop: 'Humble Store' };
  if (low.includes('fanatical')) return { store: 'fanatical', shop: 'Fanatical' };
  if (low.includes('gamesplanet')) return { store: 'gamesplanet', shop: 'Gamesplanet' };
  if (low.includes('greenmangaming') || low.includes('green man gaming')) return { store: 'gmg', shop: 'GreenManGaming' };
  return { store: 'reseller', shop: name || 'Boutique PC' };
}

function usdPriceToEur(saleUsd, normalUsd, pctRaw, rate) {
  const sale = Number(saleUsd);
  const normal = Number(normalUsd);
  if (!Number.isFinite(sale) || sale < 0) return null;
  const r = Number.isFinite(rate) && rate > 0.3 && rate < 3 ? rate : DEFAULT_USD_TO_EUR;
  const saleCents = Math.round(sale * r * 100);
  const normalCents = Number.isFinite(normal) && normal > sale ? Math.round(normal * r * 100) : null;
  const pct = Number.isFinite(Number(pctRaw)) && Math.round(Number(pctRaw)) > 0
    ? Math.round(Number(pctRaw))
    : (normalCents && normalCents > saleCents ? Math.round(100 * (1 - saleCents / normalCents)) : null);
  return {
    final: saleCents === 0 ? 'Gratuit' : '≈ ' + euros(saleCents),
    base: normalCents ? '≈ ' + euros(normalCents) : null,
    pct: pct || null,
    cents: saleCents,
    approx: true,
  };
}

function formatItadPrice(priceObj, regularObj, cutRaw) {
  if (!priceObj) return null;
  const cents = Number.isFinite(priceObj.amountInt) ? priceObj.amountInt : Math.round(Number(priceObj.amount) * 100);
  if (!Number.isFinite(cents)) return null;
  const cur = String(priceObj.currency || 'EUR').toUpperCase();
  const fmt = c => (cur === 'EUR' ? euros(c) : (c / 100).toFixed(2).replace('.', ',') + ' ' + cur);
  const baseCents = regularObj
    ? (Number.isFinite(regularObj.amountInt) ? regularObj.amountInt : Math.round(Number(regularObj.amount) * 100))
    : null;
  const pct = Number.isFinite(Number(cutRaw)) && Math.round(Number(cutRaw)) > 0 ? Math.round(Number(cutRaw)) : null;
  return {
    final: cents === 0 ? 'Gratuit' : fmt(cents),
    base: baseCents && baseCents > cents ? fmt(baseCents) : null,
    pct,
    cents,
    approx: false,
  };
}

function formatHistoryLow(lowObj, currentCents, rate) {
  if (!lowObj) return null;
  if (typeof lowObj === 'object' && ('amountInt' in lowObj || 'amount' in lowObj)) {
    const cents = Number.isFinite(lowObj.amountInt) ? lowObj.amountInt : Math.round(Number(lowObj.amount) * 100);
    if (!Number.isFinite(cents)) return null;
    const cur = String(lowObj.currency || 'EUR').toUpperCase();
    const label = cur === 'EUR' ? euros(cents) : (cents / 100).toFixed(2).replace('.', ',') + ' ' + cur;
    return {
      final: label,
      cents,
      approx: false,
      isHistoricLow: Number.isFinite(currentCents) && currentCents <= cents + 5,
    };
  }
  const usd = Number(lowObj);
  if (!Number.isFinite(usd) || usd < 0) return null;
  const r = Number.isFinite(rate) && rate > 0.3 && rate < 3 ? rate : DEFAULT_USD_TO_EUR;
  const cents = Math.round(usd * r * 100);
  return {
    final: '≈ ' + euros(cents),
    cents,
    approx: true,
    isHistoricLow: Number.isFinite(currentCents) && currentCents <= cents + 10,
  };
}

// ---------------------------------------------------------------- taux USD→EUR (BCE Frankfurter)
let fxCache = { rate: DEFAULT_USD_TO_EUR, t: 0 };

async function getUsdToEurRate() {
  if (fxCache.t && Date.now() - fxCache.t < FX_MAX_AGE) return fxCache.rate;
  try {
    const j = await getJson('https://api.frankfurter.app/latest?from=USD&to=EUR', { timeoutMs: 5000 });
    const r = j && j.rates && Number(j.rates.EUR);
    if (Number.isFinite(r) && r > 0.3 && r < 3) {
      fxCache = { rate: r, t: Date.now() };
      return r;
    }
  } catch { /* hors ligne ou indisponible : garde le dernier taux connu */ }
  return fxCache.rate;
}

// ---------------------------------------------------------------- sources
// Langue des titres et descriptions de chaque boutique (prix et région : France)
const STEAM_LANG = { fr: 'french', en: 'english' };
const WEB_LANG = { fr: 'fr', en: 'en-US' };
let lang = 'fr';

async function steam() {
  const j = await getJson(`https://store.steampowered.com/api/featuredcategories?cc=fr&l=${STEAM_LANG[lang] || 'french'}`);
  const out = [];
  const add = (list, kind, limit) => {
    for (const x of ((list && list.items) || []).filter(x => x.type === 0).slice(0, limit)) {
      out.push({
        id: 'steam:' + x.id, store: 'steam', kind, title: clean(x.name),
        image: x.large_capsule_image || x.header_image || null,
        price: x.discounted && x.final_price != null ? { final: euros(x.final_price), base: euros(x.original_price), pct: x.discount_percent, cents: x.final_price } : x.final_price != null ? { final: x.final_price === 0 ? 'Gratuit' : euros(x.final_price), cents: x.final_price } : null,
        until: x.discount_expiration ? new Date(x.discount_expiration * 1000).toISOString() : null,
        controller: x.controller_support === 'full' ? 'full' : x.controller_support === 'partial' ? 'partial' : null,
        app: x.id,
      });
    }
  };
  add(j.specials, 'promo', 16);
  add(j.top_sellers, 'top', 10);
  add(j.new_releases, 'new', 10);
  add(j.coming_soon, 'soon', 6);
  return out;
}

async function epic() {
  const j = await getJson(`https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=${WEB_LANG[lang] || 'fr'}&country=FR&allowCountries=FR`);
  const out = [];
  for (const e of (j.data && j.data.Catalog && j.data.Catalog.searchStore && j.data.Catalog.searchStore.elements) || []) {
    const p = e.promotions || {};
    const free = offers => (offers || []).flatMap(o => o.promotionalOffers || []).find(o => o.discountSetting && o.discountSetting.discountPercentage === 0);
    const now = free(p.promotionalOffers), soon = free(p.upcomingPromotionalOffers);
    const offer = now || soon;
    if (!offer) continue;
    const slug = ((e.catalogNs && e.catalogNs.mappings) || []).concat(e.offerMappings || []).map(m => m.pageSlug).find(Boolean) || e.productSlug;
    if (!slug) continue;
    const img = (e.keyImages || []).find(i => i.type === 'OfferImageWide') || (e.keyImages || []).find(i => i.type === 'DieselStoreFrontWide') || (e.keyImages || [])[0];
    const base = e.price && e.price.totalPrice && e.price.totalPrice.originalPrice;
    out.push({
      id: 'epic:' + String(slug).replace(/\/.*$/, ''), store: 'epic', kind: now ? 'free' : 'soon-free', title: clean(e.title),
      // Version réduite par le serveur d'images d'Epic : ~40 Ko au lieu de ~3 Mo (image d'origine en 2560 px)
      image: img && /^https:\/\/cdn\d*\.epicgames\.com\//.test(img.url) ? img.url + '?h=360&w=640&resize=1&quality=medium' : img ? img.url : null,
      price: { final: 'Gratuit', base: base ? euros(base) : null, pct: 100, cents: 0 },
      from: offer.startDate, until: offer.endDate,
      slug: String(slug).replace(/\/.*$/, ''),
    });
  }
  return out;
}

async function gog() {
  const q = `productType=in:game,pack&countryCode=FR&locale=${lang === 'fr' ? 'fr-FR' : WEB_LANG[lang] || 'en-US'}&currencyCode=EUR`;
  const [promo, fresh] = await Promise.all([
    getJson(`https://catalog.gog.com/v1/catalog?limit=16&order=desc:trending&discounted=eq:true&${q}`),
    getJson(`https://catalog.gog.com/v1/catalog?limit=8&order=desc:releaseDate&releaseStatuses=in:new-arrival&${q}`).catch(() => ({ products: [] })),
  ]);
  const parseCents = s => {
    const m = /(\d+)[,.](\d{2})/.exec(String(s || ''));
    return m ? (+m[1] * 100 + +m[2]) : null;
  };
  const item = (p, kind) => ({
    id: 'gog:' + p.id, store: 'gog', kind, title: clean(p.title),
    // Variante « _ggvgm » (jpeg ~40 Ko) au lieu du png d'origine (~1,4 Mo)
    image: p.coverHorizontal ? p.coverHorizontal.replace(/\.(png|jpg|webp)$/i, '_ggvgm.jpg') : null,
    price: p.price && p.price.discount ? { final: p.price.final, base: p.price.base, pct: Math.abs(parseInt(p.price.discount, 10)) || null, cents: parseCents(p.price.final) } : p.price ? { final: p.price.final, cents: parseCents(p.price.final) } : null,
    genres: Array.isArray(p.genres) ? p.genres.map(g => clean(typeof g === 'string' ? g : g && g.name)).filter(Boolean).slice(0, 4) : [],
    rating: Number.isFinite(+p.reviewsRating) && +p.reviewsRating > 0 ? Math.round(+p.reviewsRating * 2) : null,
    url: /^https:\/\/www\.gog\.com\//.test(p.storeLink || '') ? p.storeLink : null,
  });
  return [...(promo.products || []).map(p => item(p, 'promo')), ...(fresh.products || []).map(p => item(p, 'new'))].filter(x => x.url);
}

// Jeux offerts sur d'autres boutiques (IndieGala, itch.io, Steam, GOG…) ; Epic a sa propre source
async function gamerpower() {
  const list = await getJson('https://www.gamerpower.com/api/giveaways?type=game&platform=pc&sort-by=popularity');
  return (Array.isArray(list) ? list : [])
    .filter(x => x.status === 'Active' && !/epic games/i.test(x.platforms || ''))
    .slice(0, 8)
    .map(x => {
      const m = /^(.*?)\s*\(([^)]+)\)\s*Giveaway$/i.exec(x.title || '');
      return {
        id: 'gp:' + x.id, store: 'gamerpower', kind: 'free', title: clean(m ? m[1] : String(x.title || '').replace(/\s*Giveaway$/i, '')),
        shop: m ? m[2] : null,
        image: x.image || x.thumbnail || null,
        price: { final: 'Gratuit', base: x.worth && x.worth !== 'N/A' ? x.worth : null, pct: 100, cents: 0 },
        until: /^\d{4}-\d\d-\d\d/.test(x.end_date || '') ? new Date(x.end_date.replace(' ', 'T') + 'Z').toISOString() : null,
        url: /^https:\/\/www\.gamerpower\.com\/open\//.test(x.open_giveaway_url || '') ? x.open_giveaway_url : null,
      };
    })
    .filter(x => x.url);
}

// Promotions multi-boutiques via l'API publique CheapShark (sans clé) : Epic payants, Ubisoft,
// Fanatical, Gamesplanet, GreenManGaming, GamersGate, GameBillet, WinGameStore, IndieGala…
async function cheapshark() {
  const rate = await getUsdToEurRate();
  const batches = [
    // Epic Games Store (promos payantes)
    'https://www.cheapshark.com/api/1.0/deals?storeID=25&onSale=1&lowerPrice=0.01&pageSize=14&sortBy=Deal%20Rating',
    // Ubisoft Store (Uplay)
    'https://www.cheapshark.com/api/1.0/deals?storeID=13&onSale=1&lowerPrice=0.01&pageSize=12&sortBy=Deal%20Rating',
    // Fanatical (revendeur officiel très actif)
    'https://www.cheapshark.com/api/1.0/deals?storeID=15&onSale=1&lowerPrice=0.5&pageSize=12&sortBy=Deal%20Rating',
    // Gamesplanet & GreenManGaming
    'https://www.cheapshark.com/api/1.0/deals?storeID=27,3&onSale=1&lowerPrice=0.5&pageSize=16&sortBy=Deal%20Rating',
    // Autres boutiques officielles (GamersGate, GameBillet, WinGameStore, IndieGala, AllYouPlay, DreamGame)
    'https://www.cheapshark.com/api/1.0/deals?storeID=2,23,21,30,32,35&onSale=1&lowerPrice=0.5&metacritic=65&pageSize=14&sortBy=Deal%20Rating',
  ];
  const settled = await Promise.allSettled(batches.map(u => getJson(u, { timeoutMs: 9000 })));
  const out = [];
  for (const res of settled) {
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
    for (const d of res.value) {
      if (!d || !d.dealID || !d.title) continue;
      if (!/^[A-Za-z0-9%._-]+$/.test(d.dealID)) continue;
      const pct = Math.round(Number(d.savings) || 0);
      if (pct < 15) continue;
      const mapped = mapCheapSharkStore(d.storeID);
      if (mapped.store === 'steam' || mapped.store === 'gog') continue; // déjà lus en EUR direct
      const price = usdPriceToEur(d.salePrice, d.normalPrice, pct, rate);
      if (!price) continue;
      const appId = Number(d.steamAppID) > 0 ? Number(d.steamAppID) : null;
      const image = appId
        ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`
        : (/^https:\/\//.test(d.thumb || '') ? d.thumb : null);
      out.push({
        id: 'cs:' + d.dealID,
        store: mapped.store,
        shop: mapped.shop,
        kind: 'promo',
        title: clean(d.title),
        image,
        price,
        metacritic: Number(d.metacriticScore) > 0 ? Number(d.metacriticScore) : null,
        app: appId,
        url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
      });
    }
  }
  return out;
}

// Promotions exactes en EUR via IsThereAnyDeal API v2 (facultatif : nécessite la clé de l'utilisateur)
async function itadDeals(apiKey) {
  if (!apiKey) return [];
  const j = await getJson(`https://api.isthereanydeal.com/deals/v2?key=${encodeURIComponent(apiKey)}&country=FR&limit=40&nondeals=false&mature=false`, { timeoutMs: 10000 });
  const list = (j && Array.isArray(j.list)) ? j.list : [];
  const out = [];
  for (const entry of list) {
    const deal = entry && entry.deal;
    if (!entry || !entry.title || !deal || !deal.url) continue;
    if (!/^https:\/\/(itad\.link|isthereanydeal\.com)\//i.test(deal.url)) continue;
    const mapped = mapItadShop(deal.shop);
    const price = formatItadPrice(deal.price, deal.regular, deal.cut);
    if (!price) continue;
    const low = formatHistoryLow(deal.historyLow, price.cents);
    const assets = entry.assets || {};
    const img = assets.banner400 || assets.banner600 || assets.boxart || null;
    out.push({
      id: 'itad:' + entry.id + ':' + (deal.shop && deal.shop.id || mapped.store),
      store: mapped.store,
      shop: mapped.shop,
      kind: price.cents === 0 ? 'free' : 'promo',
      title: clean(entry.title),
      image: /^https:\/\//.test(img || '') ? img : null,
      price,
      historyLow: low,
      until: deal.expiry || null,
      url: deal.url,
      exactEur: true,
    });
  }
  return out;
}

/** Vérifie qu'une clé IsThereAnyDeal personnelle est acceptée par l'API v2. */
async function verifyItadKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (!k || k.length < 16 || /\s/.test(k)) throw new Error('Clé IsThereAnyDeal invalide');
  try {
    const j = await getJson(`https://api.isthereanydeal.com/deals/v2?key=${encodeURIComponent(k)}&country=FR&limit=1`, { timeoutMs: 8000 });
    if (!j || !Array.isArray(j.list)) throw new Error('Réponse IsThereAnyDeal inattendue');
    return true;
  } catch (e) {
    if (/HTTP (401|403)/.test(e.message)) throw new Error('Clé IsThereAnyDeal refusée (vérifiez-la sur isthereanydeal.com)');
    throw new Error('Impossible de vérifier la clé IsThereAnyDeal : ' + e.message);
  }
}

// ---------------------------------------------------------------- cache et rafraîchissement
/** opts.lang : langue de l'interface (fonction) ; opts.itadKey : clé ITAD facultative (fonction) */
function create(dataDir, opts = {}) {
  const curLang = () => (opts.lang ? opts.lang() : 'fr');
  const curItadKey = () => {
    const k = opts.itadKey ? opts.itadKey() : null;
    return typeof k === 'string' && k.trim() ? k.trim() : null;
  };
  const FILE = path.join(dataDir, 'deals.json');
  let cache = null;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (cache && Number.isFinite(cache.fxRate) && cache.fxAt) fxCache = { rate: cache.fxRate, t: cache.fxAt };
  } catch { cache = null; }
  let running = null;

  async function refresh() {
    if (running) return running;
    running = (async () => {
      lang = curLang();
      const itadKey = curItadKey();
      const sourceEntries = [
        ['steam', steam],
        ['epic', epic],
        ['gog', gog],
        ...(itadKey ? [['itad', () => itadDeals(itadKey)]] : []),
        ['gamerpower', gamerpower],
        ['cheapshark', cheapshark],
      ];

      const results = await Promise.allSettled(sourceEntries.map(async ([name, fn]) => [name, await fn()]));
      const items = [], sources = {};
      for (const r of results) {
        if (r.status === 'fulfilled') { const [name, list] = r.value; sources[name] = { ok: true, count: list.length }; items.push(...list); }
      }
      sourceEntries.forEach(([name], i) => {
        if (results[i].status === 'rejected') sources[name] = { ok: false, error: results[i].reason && results[i].reason.message };
      });
      // Un même jeu vu par deux sources sur la même boutique : on garde le premier
      // (ITAD EUR exact avant CheapShark USD estimé, Epic gratuit avant Epic payant, Steam/GOG direct avant tout).
      const seen = new Set();
      const unique = items.filter(x => {
        const shopKey = (x.store === 'reseller' && x.shop) ? key(x.shop) : x.store;
        const k = shopKey + ':' + key(x.title);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      // Rien obtenu (hors ligne) : on garde l'ancienne liste
      if (unique.length || !cache) {
        cache = { t: Date.now(), lang, hasItad: !!itadKey, fxRate: fxCache.rate, fxAt: fxCache.t, items: unique, sources };
        try { fs.writeFileSync(FILE, JSON.stringify(cache)); } catch { /* disque plein ou protégé */ }
      }
      return cache;
    })().finally(() => { running = null; });
    return running;
  }

  /** Liste en cache (même ancienne) ; rafraîchie en arrière-plan quand elle a plus de 4 h. */
  function get({ allowRefresh = true } = {}) {
    const itadOn = !!curItadKey();
    // Au-delà de 4 h, langue changée, ou activation/retrait de la clé ITAD
    const stale = !cache || Date.now() - cache.t > MAX_AGE || (cache.lang || 'fr') !== curLang() || !!cache.hasItad !== itadOn || !(cache.sources && cache.sources.cheapshark);
    if (stale && allowRefresh) refresh().catch(() => {});
    return cache ? { ...cache, stale } : { t: 0, items: [], sources: {}, stale: true, loading: !!running };
  }

  const find = id => (cache ? cache.items.find(x => x.id === id) : null);
  return { get, refresh, find };
}

/**
 * Adresse à ouvrir pour un bon plan : l'application de la boutique si elle est installée (Steam,
 * Epic), sinon sa page web. Seules des adresses construites ici, ou vérifiées à la lecture.
 */
function target(item, installed = {}) {
  if (!item) return null;
  if (item.store === 'steam' && Number.isInteger(item.app)) return installed.steam ? `steam://store/${item.app}` : `https://store.steampowered.com/app/${item.app}/`;
  if (item.store === 'epic' && /^[a-z0-9-]+$/i.test(item.slug || '')) return installed.epic ? `com.epicgames.launcher://store/p/${item.slug}` : `https://store.epicgames.com/${WEB_LANG[lang] || 'fr'}/p/${item.slug}`;
  if (typeof item.url === 'string' && item.url) {
    if (/^https:\/\/www\.gog\.com\//.test(item.url)) return item.url;
    if (/^https:\/\/www\.gamerpower\.com\/open\//.test(item.url)) return item.url;
    if (/^https:\/\/www\.cheapshark\.com\/redirect\?dealID=[A-Za-z0-9%._-]+$/.test(item.url)) return item.url;
    if (/^https:\/\/(itad\.link|isthereanydeal\.com)\//i.test(item.url)) return item.url;
  }
  return null;
}

/** Construit un lien sûr vers un comparateur ou une boutique externe pour un titre donné. */
function externalCompareUrl(site, title, uiLang = 'fr') {
  const q = clean(title).slice(0, 120);
  if (!q) return null;
  const enc = encodeURIComponent(q);
  const fr = uiLang === 'fr';
  switch (String(site || '')) {
    case 'instantgaming':
      return fr ? `https://www.instant-gaming.com/fr/rechercher/?query=${enc}` : `https://www.instant-gaming.com/en/search/?query=${enc}`;
    case 'ggdeals':
      return fr ? `https://gg.deals/fr/games/?title=${enc}` : `https://gg.deals/games/?title=${enc}`;
    case 'itad':
      return `https://isthereanydeal.com/search/?q=${enc}`;
    case 'ea':
      return fr ? `https://www.ea.com/fr-fr/search?q=${enc}` : `https://www.ea.com/search?q=${enc}`;
    case 'xbox':
      return fr ? `https://www.xbox.com/fr-FR/search/results/games?q=${enc}` : `https://www.xbox.com/en-US/search/results/games?q=${enc}`;
    default:
      return null;
  }
}

module.exports = {
  create,
  target,
  externalCompareUrl,
  verifyItadKey,
  getUsdToEurRate,
  mapCheapSharkStore,
  mapItadShop,
  usdPriceToEur,
  formatItadPrice,
  formatHistoryLow,
};
