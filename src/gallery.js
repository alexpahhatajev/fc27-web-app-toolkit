// FUT Gallery: a "Gallery" entry in the left menu opens a window with every Gallery set, how many of its players are
// collected, and the score of the best collected players (base plus bonus tags) against the set's grades. The header shows the Gallery
// Token balance next to the coins and points.
// Buying runs only on a click in a set: Price checks one missing card's lowest Buy Now (price-check.js), Buy buys
// the cheapest listing of that exact card at or under the checked price and sends it to the club. Find cheapest
// prices the lowest-score missing cards until the open slots are covered; Buy plan buys those cards.
// The Web App has no Gallery. The sets (rule, players needed, grade thresholds, tokens) and the bonus tags come from
// fut.gg through background.js. Whether a card is collected and its Gallery score come from EA: the server sends isCollected and
// gradingScore with every player item, also in concept searches, which list every card of a club, league or rarity
// without a market search. A scan runs those concept searches; results are kept per persona through storage-bridge.js.
// First Owner comes from the club: a card with one owner. It is remembered per persona, because EA does not send it
// for cards that have left the club.
// Runs in the page world.
(() => {
  const TAB_CLASS = "fc27-gallery-tab";
  const WINDOW_ID = "fc27-gallery";
  const PAGE_WAIT_MS = 900; // between concept search pages
  const MAX_PAGES = 40; // per query
  const FRESH_MS = 60 * 60 * 1000; // Scan all skips queries scanned within the last hour
  const ICONS_LEAGUE = 2118;
  const LEAGUES_CATEGORY = "leagues";
  const RARITIES_CATEGORY = "rarities";
  const TOKEN_CLASS = "fc27-gallery-token";
  // Market: after EA answers "too many requests" (521 or 429), market actions wait COOLDOWN_MIN minutes. The end
  // time is shared with sbc-helper.js through localStorage.
  const SLOW_DOWN = [429, 521];
  const COOLDOWN_KEY = "fc27-market-cooldown";
  const COOLDOWN_MIN = 60;
  const PRICE_MS = 5 * 60 * 1000; // a checked price is used for buying this long
  const MARKET_PAUSE_MS = 1500; // between cards
  const PLAN_EXTRA = 4; // cards priced beyond the open slots, for cards nobody lists
  const PLAN_MAX = 20;
  // Buy plan: a card whose listing sells first is priced again once and bought if it costs at most this much more.
  const RETRY_RAISE = 0.2;
  // After buying: "club" keeps the card in the club; "relist" sends it to the club first (a card counts in the
  // Gallery once it has been in the club) and then lists it again at the price paid, for an hour.
  const AFTER_KEY = "fc27-gallery-after-buy";
  const LIST_DURATION = 3600;
  const TAX = 0.05;

  // EA's answers per card definition, from every server response that carries them: collected (c), score (s), and
  // what the bonus tags read: nation (n), possible positions (p), skill moves (k, 4 = five stars), weak foot (w) and
  // Holographic (h). A card once collected stays collected.
  const flags = new Map();

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (/\/ut\/game\//.test(String(url))) this.addEventListener("load", readFlags);
    return originalOpen.apply(this, arguments);
  };

  function readFlags() {
    let body;
    try {
      if (this.responseType && this.responseType !== "text") return;
      const text = this.responseText;
      if (!text || text.indexOf('"gradingScore"') < 0) return;
      body = JSON.parse(text);
    } catch (e) {
      return;
    }
    const take = (raw) => {
      if (!raw || raw.itemType !== "player" || !raw.resourceId) return;
      const before = flags.get(raw.resourceId);
      flags.set(raw.resourceId, {
        c: raw.isCollected === true || !!(before && before.c),
        s: raw.gradingScore || (before ? before.s : 0),
        n: raw.nation,
        p: (raw.possiblePositions || []).join(","),
        k: raw.skillmoves,
        w: raw.weakfootabilitytypecode,
        h: raw.hyperCosmetics && Object.keys(raw.hyperCosmetics).length ? 1 : 0,
      });
    };
    (body.itemData || []).forEach(take);
    (body.auctionInfo || []).forEach((auction) => take(auction && auction.itemData));
    renderSoon();
  }

  const fmt = (n) => Math.round(n).toLocaleString("en-US");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const norm = (text) =>
    String(text || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[’']/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const ago = (time) => {
    const minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
  };

  const call = (observable) =>
    new Promise((resolve) => {
      const scope = {};
      const timer = setTimeout(() => resolve({ success: false, status: "timeout" }), 20000);
      observable.observe(scope, (o, result) => {
        o.unobserve(scope);
        clearTimeout(timer);
        resolve(result);
      });
    });

  const bridge = (type, extra) =>
    new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        window.removeEventListener("message", onReply);
        resolve(null);
      }, 30000);
      const onReply = (event) => {
        if (event.source !== window || !event.data || event.data.source !== "fc27-ext" || event.data.id !== id) return;
        window.removeEventListener("message", onReply);
        clearTimeout(timer);
        resolve(event.data);
      };
      window.addEventListener("message", onReply);
      window.postMessage({ source: "fc27-page", id, type, ...extra }, location.origin);
    });

  const personaId = () => services.User.getUser().selectedPersona;

  // ---- State -------------------------------------------------------------------------------------------------

  let catalogue = null; // { capturedAt, fetchedAt, categories, sets, error }
  let scans = {}; // { [query key]: { at, items: [row] } }, row fields in R
  let owners = {}; // { [definitionId]: 1 | 0 }: First Owner, remembered from the club (storage-bridge.js)
  let clubItems = []; // the same rows for the cards in the club now
  let loaded = false;
  let loading = null;
  let scan = { active: false, stop: false, done: 0, total: 0, message: "" };
  let view = { category: 0, search: "", setId: null, lineupGrade: {} };
  const prices = new Map(); // def -> { price, partial, at } | { none, at } | { error, at }
  const bought = new Map(); // def -> price paid on this page load
  let market = { busy: false, stop: false, def: null, message: "", plan: null };
  const lineups = new Map(); // set id -> { at, tiers: [{ grade, threshold, tokens, cost, total, items }] } | { error } | { loading }
  let afterBuy = "club";
  try {
    if (localStorage.getItem(AFTER_KEY) === "relist") afterBuy = "relist";
  } catch (e) {
    // Without storage the choice lasts until the page reloads.
  } // plan: { setId, rows: [{ r, price }], total }

  const row = (item) => {
    const f = flags.get(item.definitionId);
    return [
      item.definitionId,
      item._staticData ? item._staticData.name : String(item.definitionId),
      item.rating,
      item.rareflag,
      item.teamId,
      item.leagueId,
      item.gender,
      f && f.s ? f.s : item.sbsScore || 0,
      f && f.c ? 1 : 0,
      f ? f.n : item.nationId,
      f ? f.p : null,
      f ? f.k : null,
      f ? f.w : null,
      f ? f.h : null,
    ];
  };
  const R = { def: 0, name: 1, rating: 2, rare: 3, team: 4, league: 5, gender: 6, score: 7, collected: 8, nation: 9, positions: 10, skill: 11, weak: 12, holo: 13 };
  // Rows saved before the tag fields existed are shorter; their tag bonuses need a rescan.
  const ROW_LENGTH = 14;
  const firstOwner = (r) => (owners[r[R.def]] === 1 ? 1 : owners[r[R.def]] === 0 ? 0 : null);
  const isCollected = (r) => r[R.collected] === 1 || !!(flags.get(r[R.def]) || {}).c;

  // ---- EA lookups: teams, leagues, rarities ---------------------------------------------------------------------

  let lookups = null;
  function getLookups() {
    if (lookups) return lookups;
    const dp = factories.DataProvider;
    const L = services.Localization;
    const leagues = (dp.getLeagueDP() || []).filter((l) => l.id > 0);
    const teams = new Map(); // team id -> { label, league }
    for (const league of leagues) {
      for (const team of dp.getTeamDP(league.id) || []) if (team.id > 0 && !teams.has(team.id)) teams.set(team.id, { label: team.label, league: league.id });
    }
    const leagueNames = leagues.map((l) => ({
      id: l.id,
      names: [norm(l.label.replace(/\s*\([^)]*\)\s*$/, "")), norm(L.localize(`global.leagueFull.${APP_YEAR}.league${l.id}`))],
    }));
    const rarities = [];
    for (let id = 0; id < 400; id++) {
      const name = L.localize(`item.raretype${id}`);
      if (name && name[0] !== "*" && name !== "Special Item") rarities.push({ id, name, key: norm(name) });
    }
    lookups = { teams, leagueNames, rarities };
    return lookups;
  }

  // ---- Set rules: which EA cards a set takes, and the concept searches that list them -------------------------------

  const rules = new Map();
  function ruleFor(set) {
    if (rules.has(set.id)) return rules.get(set.id);
    const { teams, leagueNames, rarities } = getLookups();
    const category = (catalogue.categories.find((c) => c.id === set.categoryId) || {}).slug;
    let rule = { unsupported: "This set's rule is not tracked yet." };

    if (set.clubEaId) {
      const d = set.description;
      const gender = /Men or Women players/.test(d) ? null : /Women'?s? players/.test(d) ? 1 : /\bMen players/.test(d) ? 0 : null;
      const ids = new Set([set.clubEaId]);
      const own = teams.get(set.clubEaId);
      // Women's teams are separate EA teams with the same name as the men's team.
      if (own && gender !== 0) for (const [id, team] of teams) if (team.label === own.label) ids.add(id);
      rule = {
        queries: [...ids].map((id) => ({ key: `club:${id}`, criteria: { club: id }, team: id, league: (teams.get(id) || {}).league })),
        match: (r) => ids.has(r[R.team]) && (gender === null || r[R.gender] === gender),
      };
    } else if (category === LEAGUES_CATEGORY) {
      const wanted = [norm(set.name), norm((set.description.match(/Requires \d+ (.+) players/) || [])[1])];
      const league = leagueNames.find((l) => l.names.some((n) => n && wanted.includes(n)));
      if (league) rule = { queries: [{ key: `league:${league.id}`, criteria: { league: league.id } }], match: (r) => r[R.league] === league.id };
    } else if (category === RARITIES_CATEGORY) {
      const list = (set.description.match(/Requires (.+?) (?:Player Items|players) to complete/) || [])[1] || "";
      const names = list.split(/,\s*|\s+or\s+/).map((n) => n.trim()).filter(Boolean);
      const ids = new Set();
      let icons = false;
      let open = false;
      for (const name of names) {
        const key = norm(name);
        if (/^icons?$/.test(key)) icons = true;
        else if (/^heroes?$/.test(key)) rarities.filter((r) => /\bhero\b/.test(r.key)).forEach((r) => ids.add(r.id));
        else if (key === "totw" || key === "team of the week") rarities.filter((r) => r.key === "team of the week").forEach((r) => ids.add(r.id));
        else {
          const found = rarities.filter((r) => r.key === key || r.key.includes(key));
          if (!found.length || /^(bronze|silver|gold|holographic)$/.test(key)) open = true;
          found.forEach((r) => ids.add(r.id));
        }
      }
      if (!open && (ids.size || icons)) {
        const queries = [...ids].map((id) => ({ key: `rarity:${id}`, criteria: { rarities: [id] } }));
        if (icons) queries.push({ key: `league:${ICONS_LEAGUE}`, criteria: { league: ICONS_LEAGUE } });
        rule = { queries, match: (r) => ids.has(r[R.rare]) || (icons && r[R.league] === ICONS_LEAGUE) };
      }
    }
    rules.set(set.id, rule);
    return rule;
  }

  // A club's cards can be read from a scan of its whole league, whichever of the two is newer.
  function scanFor(query) {
    let best = scans[query.key];
    const league = query.team && query.league && scans[`league:${query.league}`];
    if (league && (!best || league.at > best.at)) best = { at: league.at, items: league.items.filter((r) => r[R.team] === query.team) };
    return best || null;
  }

  // ---- Score: base plus bonus tags -------------------------------------------------------------------------------
  // A set's score is the sum of its placed cards' scores plus, for each tag whose card count reaches a tier, that
  // tier's percentage of the matching cards' scores, rounded down per tag (fut.gg's tags page). Which cards are placed
  // is chosen in the game; the window picks the selection with the highest total it can find.

  const level = (rating) => (rating >= 75 ? "gold" : rating >= 65 ? "silver" : "bronze");
  function attribute(r, name) {
    switch (name) {
      case "NATION":
        return r[R.nation];
      case "CLUB":
        return r[R.team];
      case "LEAGUEID":
        return r[R.league];
      case "LEVEL":
        return level(r[R.rating]);
      case "RARE":
        return r[R.rare];
      case "FIRST_OWNED":
        return firstOwner(r) === 1 ? 1 : 0;
      case "POSSIBLE_POSITIONS":
        return r[R.positions] ? r[R.positions].split(",") : null;
      case "HYPER_COSMETIC_TYPE":
        return r[R.holo];
      case "WEAK_FOOT":
        return r[R.weak];
      case "SKILL_MOVES":
        return r[R.skill];
      case "BASE_DEF_ID":
        return r[R.def] % 16777216; // special versions share the base player's id in the low 24 bits
      default:
        return null;
    }
  }

  // Whether one card matches a tag on its own (COUNT, COUNT_ANY, MIN_COUNT); group tags are read from the selection.
  const CARD_RULES = ["COUNT", "COUNT_ANY", "MIN_COUNT"];
  function cardMatches(rule, r) {
    const value = attribute(r, rule.attribute);
    if (value == null) return false;
    if (rule.type === "COUNT") return rule.values.includes(String(value));
    if (rule.type === "COUNT_ANY") return rule.attribute === "HYPER_COSMETIC_TYPE" ? value === 1 : value.some((v) => rule.values.includes(v));
    if (rule.type === "MIN_COUNT") return Number(value) >= Number(rule.values[0]);
    return false;
  }

  // The cards of a selection that a tag counts.
  function matched(rule, rows) {
    if (rule.type === "MAX_COUNT_ALL_SAME" || rule.type === "COUNT_DIFF") {
      const groups = new Map();
      for (const r of rows) {
        const value = attribute(r, rule.attribute);
        if (value == null) continue;
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push(r);
      }
      if (rule.type === "COUNT_DIFF") return [...groups.values()].map((g) => g.reduce((a, b) => (b[R.score] > a[R.score] ? b : a)));
      let best = [];
      for (const g of groups.values()) if (g.length > best.length || (g.length === best.length && sum(g) > sum(best))) best = g;
      return best;
    }
    return rows.filter((r) => cardMatches(rule, r));
  }
  const sum = (rows) => rows.reduce((total, r) => total + r[R.score], 0);

  function scoreOf(rows) {
    const base = sum(rows);
    const tags = [];
    for (const tag of (catalogue && catalogue.tags) || []) {
      if (tag.bonusType !== "ITEM_SCORE_PERCENTAGE" || !tag.rules.length) continue;
      const cards = matched(tag.rules[0], rows);
      const tier = tag.tiers.filter((t) => cards.length >= t.min).pop();
      if (tier) tags.push({ name: tag.name, count: cards.length, percent: tier.bonus, bonus: Math.floor((sum(cards) * tier.bonus) / 100) });
    }
    const bonus = tags.reduce((total, t) => total + t.bonus, 0);
    return { base, bonus, total: base + bonus, tags: tags.sort((a, b) => b.bonus - a.bonus) };
  }

  // The best selection of `slots` cards: the cards are ranked by score weighted with the tier percentages of up to
  // two card tags (First Owner and one other), for every reachable tier, and the highest total wins.
  function bestSelection(cards, slots) {
    const byScore = (rows) => [...rows].sort((a, b) => b[R.score] - a[R.score]);
    if (cards.length <= slots) return { rows: byScore(cards), ...scoreOf(cards) };
    const boosts = [];
    for (const tag of (catalogue && catalogue.tags) || []) {
      const rule = tag.rules[0];
      if (!rule || !CARD_RULES.includes(rule.type)) continue;
      const fits = cards.filter((r) => cardMatches(rule, r));
      for (const tier of tag.tiers) if (fits.length >= tier.min) boosts.push({ first: rule.attribute === "FIRST_OWNED", fits: new Set(fits), percent: tier.bonus });
    }
    const variants = [[]];
    for (const b of boosts) variants.push([b]);
    for (const fo of boosts.filter((b) => b.first)) for (const b of boosts.filter((x) => !x.first)) variants.push([fo, b]);
    let best = null;
    for (const variant of variants) {
      const weight = (r) => r[R.score] * (1 + variant.reduce((w, b) => w + (b.fits.has(r) ? b.percent / 100 : 0), 0));
      const rows = [...cards].sort((a, b) => weight(b) - weight(a)).slice(0, slots);
      const score = scoreOf(rows);
      if (!best || score.total > best.total) best = { rows: byScore(rows), ...score };
    }
    return best;
  }

  const progressCache = new Map(); // cleared on every render
  function progress(set) {
    if (progressCache.has(set.id)) return progressCache.get(set.id);
    const rule = ruleFor(set);
    if (!rule.queries) return { unsupported: rule.unsupported };
    const pool = new Map();
    let scannedAt = Infinity;
    let partly = false;
    for (const query of rule.queries) {
      const found = scanFor(query);
      if (!found) scannedAt = 0;
      else {
        scannedAt = Math.min(scannedAt, found.at);
        partly = true;
      }
      if (found) for (const r of found.items) if (rule.match(r)) pool.set(r[R.def], r);
    }
    for (const r of clubItems) if (rule.match(r) && (!pool.has(r[R.def]) || isCollected(r))) pool.set(r[R.def], r);
    const all = [...pool.values()];
    const collected = all.filter(isCollected).sort((a, b) => b[R.score] - a[R.score]);
    const pick = bestSelection(collected, set.requiredCards);
    const complete = collected.length >= set.requiredCards;
    const reached = complete ? set.grades.filter((g) => pick.total >= g.threshold).pop() : null;
    const next = set.grades.find((g) => g.threshold > pick.total && (!reached || g.threshold > reached.threshold));
    scannedAt = scannedAt === Infinity ? 0 : scannedAt;
    const result = {
      all,
      collected,
      selected: new Set(pick.rows.map((r) => r[R.def])),
      base: pick.base,
      bonus: pick.bonus,
      total: pick.total,
      tags: pick.tags,
      firstOwned: collected.filter((r) => firstOwner(r) === 1).length,
      ownerUnknown: collected.filter((r) => firstOwner(r) === null).length,
      stale: collected.some((r) => r.length < ROW_LENGTH || r[R.positions] == null),
      complete,
      reached,
      next,
      scannedAt,
      partly: partly && !scannedAt,
    };
    progressCache.set(set.id, result);
    return result;
  }

  // ---- Loading and scanning ---------------------------------------------------------------------------------------

  async function load(force) {
    if (loading) return loading;
    loading = (async () => {
      const [cat, saved, known] = await Promise.all([
        bridge("gallery:catalogue", { force: !!force }),
        bridge("gallery:get", { personaId: personaId() }),
        bridge("gallery:owners", { personaId: personaId(), owners: {} }),
      ]);
      owners = (known && known.owners) || {};
      catalogue = cat && cat.catalogue && cat.catalogue.sets ? cat.catalogue : { error: (cat && cat.catalogue && cat.catalogue.error) || "No answer from the extension." };
      scans = (saved && saved.scans) || {};
      rules.clear();
      loaded = true;
      render();
      await loadClub();
    })();
    try {
      await loading;
    } finally {
      loading = null;
    }
  }

  // Every player in the club now, so sets show what the club holds before any scan.
  async function loadClub() {
    let items = [];
    for (let offset = 0; offset <= 900; offset += 90) {
      const criteria = Object.assign(new UTSearchCriteriaDTO(), { type: SearchType.PLAYER, count: 91, offset });
      const result = await call(services.Club.search(criteria));
      const body = result.success ? result.response || result.data : null;
      if (!body) break;
      items = body.items;
      if (body.retrievedAll || body.items.length < offset + 91) break;
    }
    await sleep(100);
    const own = items.filter((i) => !(i.loans > 0) && !i.concept);
    clubItems = own.map(row);
    // First Owner: a club card with one owner (you) came from a pack, SBC, objective or reward, not the market.
    // A card seen once as First Owner stays so; a card seen only as bought stays not First Owner.
    const seen = {};
    for (const i of own) if (seen[i.definitionId] !== 1) seen[i.definitionId] = i.owners === 1 ? 1 : 0;
    const changes = Object.fromEntries(Object.entries(seen).filter(([def, fo]) => owners[def] !== 1 && owners[def] !== fo));
    if (Object.keys(changes).length) {
      const saved = await bridge("gallery:owners", { personaId: personaId(), owners: changes });
      owners = (saved && saved.owners) || { ...owners, ...changes };
    }
    render();
  }

  async function runQuery(query) {
    const found = new Map();
    for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
      if (scan.stop) return { stopped: true };
      const criteria = Object.assign(new UTSearchCriteriaDTO(), { type: SearchType.PLAYER, count: 91, offset }, query.criteria);
      const result = await call(services.Item.searchConceptItems(criteria));
      if (!result.success) return { error: `EA answered ${result.status || "nothing"}` };
      const list = (result.response && result.response.items) || [];
      let added = 0;
      for (const item of list) {
        if (!found.has(item.definitionId)) {
          found.set(item.definitionId, item);
          added++;
        }
      }
      scan.message = `${query.label}: ${found.size} cards`;
      render();
      if (!list.length || !added) break;
      offset += list.length;
      await sleep(PAGE_WAIT_MS);
    }
    // Rows are built after the pages, and a moment later: the raw answers (and their collected flags) are read in the
    // request's load event, which can come after the app has already handed over the page.
    await sleep(100);
    const entry = { at: Date.now(), items: [...found.values()].map(row) };
    scans[query.key] = entry;
    await bridge("gallery:merge", { personaId: personaId(), scans: { [query.key]: entry } });
    return {};
  }

  async function runScan(sets, force) {
    if (scan.active) return;
    const queries = new Map();
    for (const set of sets) {
      const rule = ruleFor(set);
      for (const query of rule.queries || []) {
        const found = scanFor(query);
        if (!force && found && Date.now() - found.at < FRESH_MS) continue;
        if (!queries.has(query.key)) queries.set(query.key, { ...query, label: set.name });
      }
    }
    scan = { active: true, stop: false, done: 0, total: queries.size, message: queries.size ? "Starting..." : "Everything was scanned within the last hour." };
    render();
    let ending = queries.size ? "Scan finished." : scan.message;
    for (const query of queries.values()) {
      // A league scanned earlier in this run already covers its clubs.
      if (!force && query.team && scanFor(query) && Date.now() - scanFor(query).at < FRESH_MS) {
        scan.done++;
        continue;
      }
      const result = await runQuery(query);
      if (result.stopped) {
        ending = "Scan stopped.";
        break;
      }
      if (result.error) {
        ending = `Scan stopped: ${result.error}.`;
        break;
      }
      scan.done++;
      render();
      await sleep(PAGE_WAIT_MS);
    }
    scan = { active: false, stop: false, done: 0, total: 0, message: ending };
    render();
  }

  // Leagues first: their scans also cover the club sets of those leagues.
  function scanAll() {
    const order = (set) => {
      const slug = (catalogue.categories.find((c) => c.id === set.categoryId) || {}).slug;
      return slug === LEAGUES_CATEGORY ? 0 : slug === RARITIES_CATEGORY ? 2 : 1;
    };
    runScan([...catalogue.sets].sort((a, b) => order(a) - order(b)), false);
  }

  // ---- Collected refresh: a scan can be hours old, so cards are checked again before they are shown or bought --------
  // EA's concept search takes a list of card definitions (one request for up to REFRESH_BATCH cards, no market search);
  // its answers update the collected flags through the request hook, and changed scan rows are saved.
  const REFRESH_BATCH = 30;
  const REFRESH_MS = 2 * 60 * 1000;
  const refreshedAt = new Map(); // set id -> time of the last refresh when the set opened

  // Also fills the tag fields (nation, positions, ...) of rows scanned before those were read.
  async function refreshCollected(defs) {
    const list = [...new Set(defs)].filter((def) => {
      const f = flags.get(def);
      return !f || !f.c || f.p == null;
    });
    for (let i = 0; i < list.length; i += REFRESH_BATCH) {
      if (i) await sleep(PAGE_WAIT_MS);
      const criteria = Object.assign(new UTSearchCriteriaDTO(), { type: SearchType.PLAYER, count: 91, offset: 0, defId: list.slice(i, i + REFRESH_BATCH) });
      const result = await call(services.Item.searchConceptItems(criteria));
      if (!result.success) return false;
    }
    await sleep(100); // the raw answers are read in the request's load event
    const changes = {};
    for (const [key, entry] of Object.entries(scans)) {
      let changed = false;
      for (const r of entry.items) {
        const f = flags.get(r[R.def]);
        if (!f) continue;
        if (!r[R.collected] && f.c) {
          r[R.collected] = 1;
          changed = true;
        }
        if ((r.length < ROW_LENGTH || r[R.positions] == null) && f.p != null) {
          [r[R.nation], r[R.positions], r[R.skill], r[R.weak], r[R.holo]] = [f.n, f.p, f.k, f.w, f.h];
          changed = true;
        }
      }
      if (changed) changes[key] = entry;
    }
    if (Object.keys(changes).length) await bridge("gallery:merge", { personaId: personaId(), scans: changes });
    return true;
  }

  // The cards a set shows as not collected (the top 60, plans and lineups), checked again when the set opens.
  async function refreshSet(set) {
    const last = refreshedAt.get(set.id);
    if (scan.active || (last && Date.now() - last < REFRESH_MS)) return;
    refreshedAt.set(set.id, Date.now());
    const p = progress(set);
    if (p.unsupported) return;
    const defs = p.all
      .filter((r) => !isCollected(r))
      .sort((a, b) => b[R.score] - a[R.score])
      .slice(0, 60)
      .map((r) => r[R.def]);
    // Collected cards scanned before the tag fields were read, so their bonuses count.
    for (const r of p.collected) if (r.length < ROW_LENGTH || r[R.positions] == null) defs.push(r[R.def]);
    const data = lineups.get(set.id);
    if (data && data.tiers) for (const t of data.tiers) for (const item of t.items) defs.push(item.def);
    if (market.plan && market.plan.setId === set.id) for (const x of market.plan.rows) defs.push(x.r[R.def]);
    if (defs.length && (await refreshCollected(defs))) render();
  }

  // ---- Market: price and buy missing cards ----------------------------------------------------------------------

  const cooldownUntil = () => {
    try {
      return Number(JSON.parse(localStorage.getItem(COOLDOWN_KEY) || "0")) || 0;
    } catch (e) {
      return 0;
    }
  };
  const untilText = () => new Date(cooldownUntil()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const startCooldown = () => {
    try {
      localStorage.setItem(COOLDOWN_KEY, JSON.stringify(Date.now() + COOLDOWN_MIN * 60 * 1000));
    } catch (e) {
      // Without storage the pause is not kept.
    }
  };
  const failure = (what, r) => `${what} failed (status ${r.status || "none"}${r.error && r.error.code ? ", code " + r.error.code : ""})`;
  const freshPrice = (def) => {
    const p = prices.get(def);
    return p && Date.now() - p.at < PRICE_MS ? p : null;
  };

  // The lowest Buy Now of one card. A "slow down" answer is thrown so the run stops.
  async function priceOne(r) {
    if (!window.fc27FindLowest) throw new Error("the Lowest BIN check (price-check.js) is not loaded");
    const def = r[R.def];
    await refreshCollected([def]);
    if (isCollected(r)) return { collected: true };
    market.def = def;
    const card = { definitionId: def, getSearchType: () => SearchType.PLAYER, _marketAverage: 0 };
    const result = await window.fc27FindLowest(card, (text) => {
      market.message = `${r[R.name]}: ${text}`;
      render();
    });
    market.def = null;
    if (result.error && SLOW_DOWN.some((code) => result.error.includes(`status ${code}`))) throw new Error(result.error);
    const entry = result.lowest ? { price: result.lowest, partial: !!result.partial } : result.none ? { none: true } : { error: result.error };
    prices.set(def, { ...entry, at: Date.now() });
    return entry;
  }

  // Buys the cheapest listing of this exact card at or under maxPrice and sends it to the club.
  // Resolves null when no listing is left at that price.
  async function buyOne(r, maxPrice) {
    const def = r[R.def];
    await refreshCollected([def]);
    if (isCollected(r)) return { collected: true };
    const criteria = Object.assign(new UTSearchCriteriaDTO(), { type: SearchType.PLAYER, defId: [def], maxBuy: maxPrice });
    services.Item.clearTransferMarketCache();
    const found = await call(services.Item.searchTransferMarket(criteria, 1));
    if (!found.success) throw new Error(failure("Search", found));
    const listings = ((found.data && found.data.items) || [])
      .filter((i) => {
        const a = i.getAuctionData();
        return i.definitionId === def && !a.tradeOwner && a.buyNowPrice > 0 && a.buyNowPrice <= maxPrice;
      })
      .sort((a, b) => a.getAuctionData().buyNowPrice - b.getAuctionData().buyNowPrice);
    for (const listing of listings) {
      const price = listing.getAuctionData().buyNowPrice;
      const bid = await call(services.Item.bid(listing, price));
      const code = bid.error && Number(bid.error.code);
      if (bid.success) {
        bought.set(def, price);
        // A bought card is never First Owner; kept so a card that leaves the club at once does not show "?".
        if (owners[def] !== 1) {
          owners[def] = 0;
          bridge("gallery:owners", { personaId: personaId(), owners: { [def]: 0 } });
        }
        const moved = await call(services.Item.move(listing, ItemPile.CLUB));
        const result = { price, moved: !!moved.success, listed: false, notes: moved.success ? [] : [failure("Send to club", moved)] };
        if (afterBuy === "relist") {
          await sleep(MARKET_PAUSE_MS);
          const listed = await call(services.Item.list(listing, UTCurrencyInputControl.getIncrementBelowVal(price), price, LIST_DURATION));
          result.listed = !!listed.success;
          if (!listed.success) result.notes.push(failure("Listing", listed));
        }
        return result;
      }
      // 461: already sold; 426: refused for that listing. Anything else stops the run.
      if (code !== 461 && code !== 426) throw new Error(failure("Buy", bid));
      await sleep(MARKET_PAUSE_MS);
    }
    prices.delete(def);
    return null;
  }

  // Where a bought card went, for the messages.
  const outcome = (result) =>
    (result.listed
      ? `sent to your club and listed again at ${fmt(result.price)} (${fmt(Math.floor(result.price * (1 - TAX)))} after EA's 5% tax if it sells)`
      : result.moved
        ? "sent to your club"
        : "left in Unassigned") + (result.notes.length ? `; ${result.notes.join("; ")}` : "");

  async function marketRun(start, work) {
    if (market.busy) return;
    if (cooldownUntil() > Date.now()) {
      market.message = `EA asked to slow down; market actions are paused until ${untilText()}.`;
      return render();
    }
    Object.assign(market, { busy: true, stop: false, message: start });
    render();
    try {
      market.message = await work();
    } catch (e) {
      const text = String(e.message || e);
      if (SLOW_DOWN.some((code) => text.includes(`status ${code}`))) {
        startCooldown();
        market.message = `Stopped: EA asked to slow down (${text}). Market actions are paused until ${untilText()}.`;
      } else market.message = `Stopped: ${text}.`;
    } finally {
      Object.assign(market, { busy: false, stop: false, def: null });
      render();
    }
  }

  function priceRow(r) {
    marketRun(`Checking ${r[R.name]}...`, async () => {
      const p = await priceOne(r);
      if (p.collected) return `${r[R.name]} is already collected (EA says so); nothing to buy.`;
      if (p.price) return `${r[R.name]}: lowest Buy Now ${fmt(p.price)}${p.partial ? " or less" : ""}.`;
      return p.none ? `${r[R.name]}: nobody lists this card.` : `${r[R.name]}: ${p.error}.`;
    });
  }

  function buyRow(r) {
    const p = freshPrice(r[R.def]);
    if (!p || !p.price) return;
    marketRun(`Buying ${r[R.name]} for ${fmt(p.price)} or less...`, async () => {
      const result = await buyOne(r, p.price);
      if (!result) return `${r[R.name]}: no listing left at ${fmt(p.price)} or less. Check the price again.`;
      if (result.collected) return `${r[R.name]} is already collected (EA says so); nothing bought.`;
      loadClub();
      return `Bought ${r[R.name]} for ${fmt(result.price)}, ${outcome(result)}.`;
    });
  }

  // Prices the lowest-score missing cards (usually the cheapest) and keeps the cheapest that cover the open slots.
  function findCheapest(set) {
    market.plan = null;
    marketRun("Finding the cheapest cards...", async () => {
      // Collected marks first, so no collected card is priced or planned.
      const missing = () => progress(set).all.filter((r) => !isCollected(r) && !bought.has(r[R.def]));
      const byScore = () => missing().sort((a, b) => a[R.score] - b[R.score] || a[R.rating] - b[R.rating]);
      await refreshCollected(byScore().slice(0, 60).map((r) => r[R.def]));
      progressCache.clear();
      const open = set.requiredCards - progress(set).collected.length;
      const candidates = byScore().slice(0, Math.min(open + PLAN_EXTRA, PLAN_MAX));
      let checked = 0;
      for (const r of candidates) {
        if (market.stop) break;
        if (freshPrice(r[R.def])) continue;
        if (checked++) await sleep(MARKET_PAUSE_MS);
        await priceOne(r);
      }
      const rows = candidates
        .map((r) => ({ r, price: (freshPrice(r[R.def]) || {}).price }))
        .filter((x) => x.price)
        .sort((a, b) => a.price - b.price)
        .slice(0, open);
      const total = rows.reduce((sum, x) => sum + x.price, 0);
      if (rows.length) market.plan = { setId: set.id, rows, total };
      const short = rows.length < open ? ` Only ${rows.length} of the ${open} open slots have listings among the ${candidates.length} cards priced.` : "";
      return `${market.stop ? "Stopped. " : ""}Plan: ${rows.length} cards for ${fmt(total)} coins, from the ${candidates.length} lowest-score missing cards.${short} Bought cards are not First Owner: they fill slots but add no First Owner bonus.`;
    });
  }

  function buyPlan() {
    const plan = market.plan;
    if (!plan) return;
    marketRun("Buying the plan...", async () => {
      let count = 0;
      let spent = 0;
      let listed = 0;
      const gone = [];
      const notMoved = [];
      const problems = [];
      const already = [];
      for (const { r, price } of plan.rows) {
        if (market.stop) break;
        if (bought.has(r[R.def])) continue;
        if (count + gone.length) await sleep(MARKET_PAUSE_MS);
        market.message = `Buying ${count + gone.length + 1} of ${plan.rows.length}: ${r[R.name]} for ${fmt(price)} or less...`;
        render();
        let result = await buyOne(r, price);
        if (!result && !market.stop) {
          // The listing sold first: price again once, and buy if it is at most RETRY_RAISE more.
          await sleep(MARKET_PAUSE_MS);
          const again = await priceOne(r);
          if (again.collected) result = again;
          else if (again.price && again.price <= Math.floor(price * (1 + RETRY_RAISE))) {
            await sleep(MARKET_PAUSE_MS);
            market.message = `Buying ${r[R.name]} again for ${fmt(again.price)} or less...`;
            render();
            result = await buyOne(r, again.price);
          }
        }
        if (!result) gone.push(r[R.name]);
        else if (result.collected) already.push(r[R.name]);
        else {
          count++;
          spent += result.price;
          if (!result.moved) notMoved.push(r[R.name]);
          if (result.listed) listed++;
          problems.push(...result.notes.map((n) => `${r[R.name]}: ${n}`));
        }
      }
      market.plan = null;
      loadClub();
      return (
        `${market.stop ? "Stopped. " : ""}Bought ${count} of ${plan.rows.length} for ${fmt(spent)} coins` +
        (notMoved.length ? `; not sent to the club: ${notMoved.join(", ")} (they wait in Unassigned)` : ", sent to your club") +
        (listed ? `; ${listed} listed again at the price paid` : "") +
        "." +
        (problems.length ? ` Problems: ${problems.join("; ")}.` : "") +
        (gone.length ? ` Not bought (sold first, and the next listing cost more than ${Math.round(RETRY_RAISE * 100)}% extra or none was left): ${gone.join(", ")}.` : "") +
        (already.length ? ` Already collected, not bought: ${already.join(", ")}.` : "")
      );
    });
  }

  // ---- fut.gg lineups: the cheapest cards per grade from fut.gg's set page -----------------------------------------

  async function loadLineups(set) {
    const category = catalogue.categories.find((c) => c.id === set.categoryId);
    if (!category) return;
    lineups.set(set.id, { loading: true });
    render();
    const answer = await bridge("gallery:lineups", { path: `${category.slug}/${set.slug}` });
    const data = (answer && answer.lineups) || { error: "No answer from the extension." };
    lineups.set(set.id, data);
    render();
    if (data.tiers) {
      await refreshCollected(data.tiers.flatMap((t) => t.items.map((item) => item.def)));
      render();
    }
  }

  // A lineup card as a row: the scanned row when the set's pool has it, otherwise one built from fut.gg's data.
  function lineupRow(item, p) {
    const found = p.all.find((r) => r[R.def] === item.def) || clubItems.find((r) => r[R.def] === item.def);
    if (found) return found;
    const team = getLookups().teams.get(item.team);
    const f = flags.get(item.def);
    return [item.def, `Player ${item.def}`, item.rating, item.rare, item.team, team ? team.league : 0, item.gender, item.score, f && f.c ? 1 : 0, item.nation, null, null, null, null];
  }

  function chosenTier(set, data) {
    const wanted = view.lineupGrade[set.id];
    const tiers = data.tiers.filter((t) => t.items.length);
    // The top grade unless another was picked.
    return tiers.find((t) => t.grade === wanted) || tiers[tiers.length - 1];
  }

  // Prices the lineup cards not collected yet and plans them for Buy plan.
  function planLineup(set, tier, rows) {
    market.plan = null;
    marketRun(`Pricing the missing cards of the grade ${tier.grade} lineup...`, async () => {
      await refreshCollected(rows.map((r) => r[R.def]));
      const missing = rows.filter((r) => !isCollected(r) && !bought.has(r[R.def]));
      let checked = 0;
      for (const r of missing) {
        if (market.stop) break;
        if (freshPrice(r[R.def])) continue;
        if (checked++) await sleep(MARKET_PAUSE_MS);
        await priceOne(r);
      }
      const planned = missing.map((r) => ({ r, price: (freshPrice(r[R.def]) || {}).price })).filter((x) => x.price);
      const unlisted = missing.filter((r) => !(freshPrice(r[R.def]) || {}).price).map((r) => r[R.name]);
      const total = planned.reduce((sum, x) => sum + x.price, 0);
      if (planned.length) market.plan = { setId: set.id, rows: planned, total, grade: tier.grade };
      return (
        `${market.stop ? "Stopped. " : ""}Grade ${tier.grade} lineup: ${missing.length} cards to buy; ${planned.length} listed for ${fmt(total)} coins in all.` +
        (planned.length ? ` Confirm to buy them.` : "") +
        (unlisted.length ? ` Not listed now: ${unlisted.join(", ")}; the grade may need another card.` : "") +
        " Bought cards are not First Owner."
      );
    });
  }

  function lineupPanel(set, p) {
    const box = el("div", "fc27-gallery-lineup");
    const data = lineups.get(set.id);
    if (!data || data.loading || data.error) {
      if (data && data.error) box.append(el("div", "fc27-gallery-error", `fut.gg lineups could not be read: ${data.error}.`));
      if (data && data.loading) box.append(el("div", "fc27-gallery-note", "Reading fut.gg's lineups..."));
      return box;
    }
    const tier = chosenTier(set, data);
    const bar = el("div", "fc27-gallery-lineup-bar");
    bar.append(el("span", "fc27-gallery-lineup-label", "fut.gg cheapest lineup for grade"));
    for (const t of data.tiers.filter((x) => x.items.length)) {
      const chip = button(`${t.grade} · ${t.cost == null ? "?" : fmt(t.cost)}`, "fc27-gallery-chip", () => {
        view.lineupGrade[set.id] = t.grade;
        render();
      });
      chip.title = `Cheapest lineup that reaches grade ${t.grade} (${fmt(t.threshold)}): score ${fmt(t.total)}, ${t.cost == null ? "unknown" : fmt(t.cost)} coins at fut.gg prices.`;
      chip.setAttribute("aria-pressed", String(t === tier));
      bar.append(chip);
    }
    box.append(bar);
    if (!tier) return box;
    const rows = tier.items.map((item) => lineupRow(item, p));
    const prices = new Map(tier.items.map((item) => [item.def, item.price]));
    const have = rows.filter(isCollected);
    const need = rows.filter((r) => !isCollected(r));
    const needCost = need.reduce((sum, r) => sum + (prices.get(r[R.def]) || 0), 0);
    const line = el("div", "fc27-gallery-lineup-summary");
    line.append(
      el(
        "span",
        null,
        `fut.gg score ${fmt(tier.total)} without First Owner. You have ${have.length} of ${rows.length}; the other ${need.length} cost about ${fmt(needCost)} at fut.gg prices (read ${ago(data.at)}).` +
          (rows.some((r) => /^Player \d+$/.test(r[R.name])) ? " Scan this set to see every name and collected mark." : "")
      )
    );
    // Buy all missing: prices every missing card first, then one confirmation for the total buys them all.
    const ready = market.plan && market.plan.setId === set.id && market.plan.grade === tier.grade ? market.plan : null;
    if (need.length && !market.busy && !scan.active) {
      if (ready) {
        const confirm = button(`Confirm: buy ${ready.rows.length} for ${fmt(ready.total)}`, "fc27-gallery-primary", buyPlan);
        confirm.title = `Buys each card at its checked price. A card whose listing sells first is priced again and bought if it costs at most ${Math.round(RETRY_RAISE * 100)}% more.`;
        const cancel = button("Cancel", "fc27-gallery-secondary", () => {
          market.plan = null;
          market.message = "";
          render();
        });
        line.append(confirm, cancel);
      } else {
        const all = button("Buy all missing", "fc27-gallery-primary", () => planLineup(set, tier, rows));
        all.title = "Checks the lowest Buy Now of every missing card in this lineup (market searches), then asks once to confirm the total.";
        line.append(all);
      }
    }
    box.append(line);
    box.append(table(`Grade ${tier.grade} lineup (${rows.length})`, rows, null, new Set(), prices));
    return box;
  }

  // After buying: keep the card in the club, or list it again at the price paid.
  function afterBuyLine() {
    const line = el("div", "fc27-gallery-after");
    line.append(el("span", null, "After buying:"));
    for (const [value, text, title] of [
      ["club", "Keep in club", "The bought card stays in your club."],
      [
        "relist",
        "Relist at price paid",
        "The bought card goes to your club first (it counts in the Gallery once it has been in your club), then is listed again for an hour at the price paid. EA keeps 5% when it sells.",
      ],
    ]) {
      const chip = button(text, "fc27-gallery-chip", () => {
        afterBuy = value;
        try {
          localStorage.setItem(AFTER_KEY, value);
        } catch (e) {
          // Kept until the page reloads.
        }
        render();
      });
      chip.title = title;
      chip.setAttribute("aria-pressed", String(afterBuy === value));
      line.append(chip);
    }
    return line;
  }

  // ---- Window -----------------------------------------------------------------------------------------------------

  let pending = 0;
  function renderSoon() {
    if (!document.getElementById(WINDOW_ID) || pending) return;
    pending = setTimeout(() => {
      pending = 0;
      render();
    }, 300);
  }

  function openWindow() {
    if (document.getElementById(WINDOW_ID)) return;
    const backdrop = el("div", "fc27-gallery-backdrop");
    backdrop.id = WINDOW_ID;
    const dialog = el("div", "fc27-gallery-dialog");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", "FUT Gallery");
    backdrop.append(dialog);
    backdrop.addEventListener("mousedown", (event) => {
      if (event.target === backdrop) closeWindow();
    });
    document.body.append(backdrop);
    render();
    if (!loaded) load(false);
    else loadClub();
  }

  function closeWindow() {
    if (scan.active) scan.stop = true;
    if (market.busy) market.stop = true;
    document.getElementById(WINDOW_ID)?.remove();
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !document.getElementById(WINDOW_ID)) return;
      if (event.target && /^(INPUT|TEXTAREA)$/.test(event.target.tagName) && event.target.value) return;
      event.preventDefault();
      event.stopPropagation();
      if (view.setId) {
        view.setId = null;
        render();
      } else closeWindow();
    },
    true
  );

  function button(text, className, onClick) {
    const b = el("button", className, text);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  function header(dialog) {
    const head = el("div", "fc27-gallery-head");
    const titles = el("div", "fc27-gallery-titles");
    titles.append(el("div", "fc27-gallery-title", "FUT Gallery"));
    const source = catalogue && catalogue.capturedAt ? new Date(catalogue.capturedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : null;
    titles.append(el("div", "fc27-gallery-where", `Sets from fut.gg${source ? ` (${source})` : ""}. Bonus tags from fut.gg. Collected cards, scores and First Owner from EA.`));
    const actions = el("div", "fc27-gallery-actions");
    if (catalogue && catalogue.sets) {
      const b = scan.active
        ? button("Stop scan", "fc27-gallery-secondary", () => {
            scan.stop = true;
          })
        : button("Scan all", "fc27-gallery-primary", scanAll);
      b.disabled = market.busy;
      actions.append(b);
    }
    actions.append(button("Close", "fc27-gallery-secondary", closeWindow));
    head.append(titles, actions);
    dialog.append(head);
  }

  function status(dialog) {
    const line = el("div", "fc27-gallery-status");
    if (scan.active) {
      const bar = el("div", "fc27-gallery-scanbar");
      const fill = el("div");
      fill.style.width = `${scan.total ? Math.round((scan.done / scan.total) * 100) : 0}%`;
      bar.append(fill);
      line.append(el("span", null, `Scanning ${scan.done + 1} of ${scan.total} · ${scan.message}`), bar);
    } else if (scan.message) line.textContent = scan.message;
    if (market.message) line.append(el("div", "fc27-gallery-market", market.message));
    if (catalogue && catalogue.error) line.append(el("span", "fc27-gallery-error", ` fut.gg: ${catalogue.error}`));
    dialog.append(line);
  }

  function gradeBadge(p) {
    const badge = el("span", "fc27-gallery-grade", p.reached ? p.reached.name : "–");
    if (p.reached) badge.dataset.grade = p.reached.name;
    badge.title = p.reached ? `Grade ${p.reached.name} with base score and bonus tags` : "Not complete";
    return badge;
  }

  function setCard(set, p) {
    const card = el("button", "fc27-gallery-set");
    card.type = "button";
    card.addEventListener("click", () => {
      view.setId = set.id;
      render();
      refreshSet(set);
    });
    const top = el("div", "fc27-gallery-set-top");
    top.append(el("span", "fc27-gallery-set-name", set.name));
    if (!p.unsupported) top.append(gradeBadge(p));
    card.append(top);
    if (p.unsupported) {
      card.append(el("div", "fc27-gallery-set-note", p.unsupported));
    } else {
      const count = Math.min(p.collected.length, set.requiredCards);
      const meter = el("div", "fc27-gallery-meter");
      const fill = el("div");
      fill.style.width = `${Math.round((count / set.requiredCards) * 100)}%`;
      if (p.complete) fill.className = "is-complete";
      meter.append(fill);
      card.append(el("div", "fc27-gallery-set-count", `${count} / ${set.requiredCards} collected`), meter);
      const score = `Score ${fmt(p.total)}${p.bonus ? ` (bonus ${fmt(p.bonus)})` : ""}`;
      card.append(el("div", "fc27-gallery-set-score", p.next ? `${score} · ${p.next.name} needs ${fmt(p.next.threshold)}` : `${score} · top grade`));
    }
    const foot = el("div", "fc27-gallery-set-foot");
    foot.append(el("span", null, `${set.totalTokens} tokens`));
    foot.append(el("span", "fc27-gallery-set-scan", p.unsupported ? "" : p.scannedAt ? `Scanned ${ago(p.scannedAt)}` : p.partly ? "Partly scanned" : "Club only, not scanned"));
    card.append(foot);
    return card;
  }

  function listView(dialog) {
    const bar = el("div", "fc27-gallery-filters");
    const chips = el("div", "fc27-gallery-chips");
    const categories = [{ id: 0, name: "All" }, ...[...catalogue.categories].sort((a, b) => a.priority - b.priority)];
    for (const c of categories) {
      const chip = button(c.name.split(" / ")[0], "fc27-gallery-chip", () => {
        view.category = c.id;
        render();
      });
      chip.setAttribute("aria-pressed", String(view.category === c.id));
      chips.append(chip);
    }
    const search = el("input", "fc27-gallery-search");
    search.type = "search";
    search.placeholder = "Search sets";
    search.value = view.search;
    search.addEventListener("input", () => {
      view.search = search.value;
      renderGrid(dialog);
    });
    bar.append(chips, search);
    dialog.append(bar);
    const grid = el("div", "fc27-gallery-grid");
    dialog.append(grid);
    renderGrid(dialog);
  }

  function renderGrid(dialog) {
    const grid = dialog.querySelector(".fc27-gallery-grid");
    if (!grid) return;
    const query = norm(view.search);
    const sets = catalogue.sets
      .filter((s) => !view.category || s.categoryId === view.category)
      .filter((s) => !query || norm(s.name).includes(query))
      .map((s) => ({ set: s, p: progress(s) }))
      .sort((a, b) => {
        const ra = a.p.unsupported ? 0 : Math.min(a.p.collected.length / a.set.requiredCards, 1);
        const rb = b.p.unsupported ? 0 : Math.min(b.p.collected.length / b.set.requiredCards, 1);
        return rb - ra || b.set.totalTokens - a.set.totalTokens;
      });
    const summary = dialog.querySelector(".fc27-gallery-summary");
    if (summary) {
      const all = catalogue.sets.map(progress);
      const complete = all.filter((p) => p.complete).length;
      const scanned = all.filter((p) => p.scannedAt).length;
      summary.textContent = `${complete} of ${catalogue.sets.length} sets complete · ${scanned} scanned · ${clubItems.length} club players read`;
    }
    grid.replaceChildren(...sets.map(({ set, p }) => setCard(set, p)));
    if (!sets.length) grid.append(el("div", "fc27-gallery-empty", "No set matches."));
  }

  function detailView(dialog, set) {
    const p = progress(set);
    const top = el("div", "fc27-gallery-detail-head");
    top.append(
      button("‹ All sets", "fc27-gallery-secondary", () => {
        view.setId = null;
        render();
      })
    );
    const names = el("div", "fc27-gallery-titles");
    names.append(el("div", "fc27-gallery-detail-name", set.name), el("div", "fc27-gallery-where", set.description));
    top.append(names);
    const missing = p.unsupported ? [] : p.all.filter((r) => !isCollected(r)).sort((a, b) => b[R.score] - a[R.score]);
    const plan = market.plan && market.plan.setId === set.id ? market.plan : null;
    if (market.busy) top.append(button("Stop", "fc27-gallery-secondary", () => (market.stop = true)));
    else if (!p.unsupported && !scan.active) {
      if (plan) top.append(button(`Buy plan · ${fmt(plan.total)}`, "fc27-gallery-primary", buyPlan));
      if (!p.complete && missing.length) {
        const find = button("Find cheapest", "fc27-gallery-secondary", () => findCheapest(set));
        find.title = "Checks the lowest Buy Now of the lowest-score missing cards (market searches) and plans the cheapest ones for the open slots. Bought cards are not First Owner.";
        top.append(find);
      }
    }
    if (!p.unsupported && !(lineups.get(set.id) || {}).loading) {
      const fut = button(lineups.get(set.id) ? "Reload fut.gg lineup" : "fut.gg lineup", "fc27-gallery-secondary", () => loadLineups(set));
      fut.title = "Reads fut.gg's cheapest lineup for each grade of this set and shows which of its cards you already have.";
      top.append(fut);
    }
    if (!p.unsupported && !scan.active && !market.busy) top.append(button(p.scannedAt ? "Rescan" : "Scan this set", plan ? "fc27-gallery-secondary" : "fc27-gallery-primary", () => runScan([set], true)));
    dialog.append(top);

    const grades = el("div", "fc27-gallery-grades");
    for (const g of set.grades) {
      const cell = el("div", "fc27-gallery-grade-cell");
      if (p.reached && g.threshold <= p.reached.threshold) cell.classList.add("is-reached");
      cell.append(el("span", "fc27-gallery-grade", g.name), el("span", null, fmt(g.threshold)));
      grades.append(cell);
    }
    dialog.append(grades);
    if (p.unsupported) {
      dialog.append(el("div", "fc27-gallery-empty", p.unsupported));
      return;
    }
    dialog.append(
      el(
        "div",
        "fc27-gallery-summary",
        `${Math.min(p.collected.length, set.requiredCards)} of ${set.requiredCards} slots filled · score ${fmt(p.total)} (base ${fmt(p.base)} + bonus ${fmt(p.bonus)}) · ${set.totalTokens} tokens for all grades · ` +
          (p.scannedAt
            ? `scanned ${ago(p.scannedAt)}`
            : p.partly
              ? "partly scanned, scan this set for the rest"
              : "club only, scan to see sold cards and the full pool")
      )
    );
    dialog.append(tagLine(p));
    dialog.append(afterBuyLine());
    const columns = el("div", "fc27-gallery-columns");
    if (lineups.has(set.id)) {
      const panel = lineupPanel(set, p);
      panel.classList.add("fc27-gallery-span");
      columns.append(panel);
    }
    // The cards the best selection places first, then the rest by score.
    const collected = [...p.collected.filter((r) => p.selected.has(r[R.def])), ...p.collected.filter((r) => !p.selected.has(r[R.def]))];
    columns.append(table(`Collected (${p.collected.length}) · highlighted: best ${Math.min(p.collected.length, set.requiredCards)} to place`, collected, p.selected));
    // Planned cards first, cheapest first; then the rest by score.
    const planned = new Set(plan ? plan.rows.map((x) => x.r[R.def]) : []);
    const ordered = [...(plan ? plan.rows.map((x) => x.r) : []), ...missing.filter((r) => !planned.has(r[R.def]))];
    const shown = missing.length > 60 ? ", top 60 by score" : "";
    const missingTitle = p.scannedAt
      ? `Not collected (${missing.length}${shown})`
      : p.partly
        ? `Not collected (${missing.length} so far${shown})`
        : "Not collected (scan to list)";
    columns.append(table(missingTitle, ordered.slice(0, Math.max(60, planned.size)), 0, planned));
    dialog.append(columns);
  }

  // Name cell; collected cards carry a First Owner mark (1) or a question mark when it is not known.
  // align: an empty mark on cards without one, so names line up in tables that mix both (lineups).
  function ownerName(r, collected, align) {
    const cell = el("span", "fc27-gallery-name");
    if (!collected && align) cell.append(el("span", "fc27-gallery-fo"));
    if (collected) {
      const fo = firstOwner(r);
      const mark = el("span", "fc27-gallery-fo", fo === 1 ? "1" : fo === 0 ? "" : "?");
      mark.dataset.fo = fo === 1 ? "yes" : fo === 0 ? "no" : "unknown";
      mark.title = fo === 1 ? "First Owner" : fo === 0 ? "Not First Owner (bought)" : "First Owner not known: the card left your club before the extension saw it";
      cell.append(mark);
    }
    cell.append(r[R.name]);
    return cell;
  }

  // The action cell of a missing card: Price, then Buy at the checked price. Collected cards (lineups) show so.
  function action(r) {
    const def = r[R.def];
    const cell = el("span", "fc27-gallery-action");
    if (isCollected(r)) {
      cell.append(el("span", "fc27-gallery-bought", "Collected"));
      return cell;
    }
    if (bought.has(def)) {
      cell.append(el("span", "fc27-gallery-bought", `Bought ${fmt(bought.get(def))}`));
      return cell;
    }
    if (market.def === def) {
      cell.append(el("span", null, "Checking..."));
      return cell;
    }
    const p = freshPrice(def);
    let b;
    if (p && p.price) {
      b = button(`Buy ${fmt(p.price)}`, "fc27-gallery-buy", () => buyRow(r));
      b.title = `Buys the cheapest listing at ${fmt(p.price)} or less and sends it to your club${p.partial ? ". Cheaper listings may exist" : ""}. A bought card is not First Owner.`;
    } else {
      b = button(p && p.none ? "None listed" : "Price", "fc27-gallery-buy is-secondary", () => priceRow(r));
      b.title = p && p.error ? p.error : "Checks the lowest Buy Now (market searches)";
    }
    b.disabled = market.busy || scan.active;
    cell.append(b);
    return cell;
  }

  // Bonus tags the best selection reaches, and what the First Owner count rests on.
  function tagLine(p) {
    const line = el("div", "fc27-gallery-tags");
    for (const t of p.tags) {
      const chip = el("span", "fc27-gallery-tag");
      chip.append(el("b", null, t.name), ` ${t.count} cards · +${t.percent}% · +${fmt(t.bonus)}`);
      line.append(chip);
    }
    if (!p.tags.length) line.append(el("span", "fc27-gallery-note", "No bonus tag reached yet."));
    const notes = [];
    notes.push(`${p.firstOwned} collected cards are First Owner (5 give +150%, 10 give +300%, 20 give +500% of their scores).`);
    if (p.ownerUnknown) notes.push(`First Owner is unknown for ${p.ownerUnknown} cards that left your club before the extension saw them; they count as not First Owner.`);
    if (p.stale) notes.push("Rescan this set for exact tag bonuses: some cards were scanned before tags were read.");
    line.append(el("div", "fc27-gallery-note", notes.join(" ")));
    return line;
  }

  // planned: missing-card mode with Price/Buy; futPrices: lineup mode, rows of both kinds with fut.gg prices.
  function table(title, rows, counted, planned, futPrices) {
    const box = el("div", "fc27-gallery-table");
    box.append(el("div", "fc27-gallery-table-title", title));
    const L = services.Localization;
    rows.forEach((r, index) => {
      const line = el("div", "fc27-gallery-row");
      if (counted && counted.has(r[R.def])) line.classList.add("is-counted");
      if (planned && planned.has(r[R.def])) line.classList.add("is-planned");
      const rarity = L.localize(`item.raretype${r[R.rare]}`).replace(/^\*.*/, "");
      const collected = futPrices ? isCollected(r) : !planned;
      let rarityText = rarity;
      if (futPrices && !collected) {
        const price = futPrices.get(r[R.def]);
        rarityText = `${rarity} · ${price == null ? "not on the market" : `fut.gg ${fmt(price)}`}`;
      }
      line.append(
        el("span", "fc27-gallery-rating", String(r[R.rating])),
        ownerName(r, collected, !!futPrices),
        el("span", "fc27-gallery-rarity", rarityText),
        el("span", "fc27-gallery-score", fmt(r[R.score]))
      );
      if (planned) {
        line.classList.add("has-action");
        line.append(action(r));
      }
      box.append(line);
    });
    if (!rows.length) box.append(el("div", "fc27-gallery-empty", "None"));
    return box;
  }

  function render() {
    const dialog = document.querySelector(`#${WINDOW_ID} .fc27-gallery-dialog`);
    if (!dialog) return;
    progressCache.clear();
    const scroller = dialog.querySelector(".fc27-gallery-grid, .fc27-gallery-columns");
    const scrollTop = scroller ? scroller.scrollTop : 0;
    const focused = document.activeElement && document.activeElement.classList.contains("fc27-gallery-search");
    dialog.replaceChildren();
    header(dialog);
    status(dialog);
    if (!catalogue) {
      dialog.append(el("div", "fc27-gallery-empty", "Loading the Gallery sets..."));
      return;
    }
    if (!catalogue.sets) {
      dialog.append(el("div", "fc27-gallery-empty", `The Gallery sets could not be loaded: ${catalogue.error}`));
      return;
    }
    const set = view.setId && catalogue.sets.find((s) => s.id === view.setId);
    if (set) detailView(dialog, set);
    else {
      dialog.append(el("div", "fc27-gallery-summary"));
      listView(dialog);
    }
    const after = dialog.querySelector(".fc27-gallery-grid, .fc27-gallery-columns");
    if (after) after.scrollTop = scrollTop;
    if (focused) {
      const search = dialog.querySelector(".fc27-gallery-search");
      search.focus();
      search.setSelectionRange(search.value.length, search.value.length);
    }
  }

  // The menu can be re-rendered, so the entry is put back before "Shortcuts" (or "Settings") whenever it is missing.
  function ensureTab() {
    const bar = document.querySelector(".ut-tab-bar");
    if (!bar || bar.querySelector(`.${TAB_CLASS}`)) return;
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = `ut-tab-bar-item ${TAB_CLASS}`;
    tab.append(el("span", null, "Gallery"));
    tab.addEventListener("click", (event) => {
      event.stopPropagation();
      openWindow();
    });
    bar.insertBefore(tab, bar.querySelector(".fc27-shortcuts-tab") || bar.querySelector(".icon-settings"));
  }

  // ---- Gallery Token balance in the header ------------------------------------------------------------------------
  // EA keeps every event token's balance in services.EventToken; the header shows only the primary one. The Gallery
  // Token is the definition named "Gallery" (EVENT_TOKEN_1 in FC 27).
  let tokenName = null;
  function galleryToken() {
    const tokens = services.EventToken;
    if (!tokens || !tokens.areDefinitionsLoaded()) return null;
    if (!tokenName) {
      for (let i = 1; i <= 30 && !tokenName; i++) {
        try {
          const d = tokens.getDefinition(`EVENT_TOKEN_${i}`);
          if (d && /galler/i.test(d.displayName || "")) tokenName = d.currencyName;
        } catch (e) {
          // No definition with this number.
        }
      }
      if (!tokenName) return null;
    }
    return { definition: tokens.getDefinition(tokenName), balance: tokens.getBalance(tokenName) };
  }

  function ensureToken() {
    const bar = document.querySelector(".view-navbar-currency");
    if (!bar) return;
    let token = null;
    try {
      token = galleryToken();
    } catch (e) {
      return;
    }
    if (!token || token.balance == null) return;
    let box = bar.querySelector(`.${TOKEN_CLASS}`);
    if (!box) {
      box = el("div", TOKEN_CLASS);
      box.title = `${token.definition.displayName || "Gallery Token"}s. Click to open the Gallery.`;
      box.addEventListener("click", openWindow);
      box.append(el("span", `${TOKEN_CLASS}-value`));
      // The icon sits next to the primary token's icon, under the token's asset id.
      const primary = document.querySelector("img[src*='/fut/eventtokens/']");
      if (primary && token.definition.assetId) {
        const icon = el("img", `${TOKEN_CLASS}-icon`);
        icon.alt = "";
        icon.src = primary.src.replace(/[^/]+_s\.png$/, `${token.definition.assetId}_s.png`);
        box.append(icon);
      } else box.append(el("span", `${TOKEN_CLASS}-label`, "GT"));
      const after = bar.querySelector(".view-navbar-currency-event-token") || bar.querySelector(".view-navbar-currency-points");
      if (after) after.after(box);
      else bar.append(box);
    }
    const value = box.querySelector(`.${TOKEN_CLASS}-value`);
    const text = fmt(token.balance);
    if (value.textContent !== text) value.textContent = text;
  }

  new MutationObserver(() => {
    ensureTab();
    ensureToken();
  }).observe(document.body, { childList: true, subtree: true });
  ensureTab();
  ensureToken();
})();
