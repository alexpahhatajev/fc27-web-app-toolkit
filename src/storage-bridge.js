// Runs in the extension's isolated world and gives the page scripts access to chrome.storage.local.
// Messages: { source: "fc27-page", id, type: "history:get" | "history:merge", personaId, records }
//        -> { source: "fc27-ext", id, history };
//           { source: "fc27-page", id, type: "shortcuts:get" | "shortcuts:set", shortcuts }
//        -> { source: "fc27-ext", id, shortcuts } (key bindings, { [shortcut id]: event.code }).
//           { source: "fc27-page", id, type: "paid:get" | "paid:merge", paid }
//        -> { source: "fc27-ext", id, paid } (price paid per item id, { [item id]: coins }).
//           { source: "fc27-page", id, type: "offmarket:get" | "offmarket:merge", offMarket }
//        -> { source: "fc27-ext", id, offMarket } (players without any listing, { [player id]: time seen }).
//           { source: "fc27-page", id, type: "locks:get" | "locks:set", locks }
//        -> { source: "fc27-ext", id, locks } (cards kept out of SBC Auto fill, { [item id]: { name, rating } }).
//           { source: "fc27-page", id, type: "gallery:catalogue", force }
//        -> { source: "fc27-ext", id, catalogue } (FUT Gallery sets from fut.gg, fetched by background.js).
//           { source: "fc27-page", id, type: "gallery:get" | "gallery:merge", personaId, scans }
//        -> { source: "fc27-ext", id, scans } (Gallery scan results per query, { [query key]: { at, items } }).
//           { source: "fc27-page", id, type: "gallery:lineups", path: "laliga/sevilla-fc" }
//        -> { source: "fc27-ext", id, lineups } (fut.gg's cheapest lineup per grade for one set, from background.js).
//           { source: "fc27-page", id, type: "gallery:owners", personaId, owners }
//        -> { source: "fc27-ext", id, owners } (First Owner per card definition, { [definitionId]: 1 | 0 }; 1 stays 1).
(() => {
  const HISTORY_KEY = "matchHistory";
  const SHORTCUTS_KEY = "shortcuts";
  const PAID_KEY = "paidPrices";
  const PAID_LIMIT = 1000;
  const OFF_MARKET_KEY = "offMarket";
  const OFF_MARKET_DAYS = 7;
  const LOCKS_KEY = "lockedPlayers";
  const GALLERY_KEY = "galleryScans";
  const OWNERS_KEY = "galleryOwners";

  async function history(msg) {
    const stored = (await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] || {};
    const persona = stored[msg.personaId] || { since: Date.now(), rivals: {}, champs: {}, battles: {} };
    if (msg.type === "history:merge") {
      for (const { mode, key, value } of msg.records || []) {
        persona[mode][key] = { ...value, updated: Date.now() };
      }
      stored[msg.personaId] = persona;
      await chrome.storage.local.set({ [HISTORY_KEY]: stored });
    }
    return { history: persona };
  }

  async function shortcuts(msg) {
    if (msg.type === "shortcuts:set") await chrome.storage.local.set({ [SHORTCUTS_KEY]: msg.shortcuts || {} });
    return { shortcuts: (await chrome.storage.local.get(SHORTCUTS_KEY))[SHORTCUTS_KEY] || {} };
  }

  // Prices paid, kept for the newest PAID_LIMIT items (object keys keep insertion order).
  async function paid(msg) {
    let stored = (await chrome.storage.local.get(PAID_KEY))[PAID_KEY] || {};
    if (msg.type === "paid:merge") {
      for (const [id, price] of Object.entries(msg.paid || {})) {
        delete stored[id];
        stored[id] = price;
      }
      stored = Object.fromEntries(Object.entries(stored).slice(-PAID_LIMIT));
      await chrome.storage.local.set({ [PAID_KEY]: stored });
    }
    return { paid: stored };
  }

  // Players seen without any listing; entries older than OFF_MARKET_DAYS are dropped.
  async function offMarket(msg) {
    const stored = (await chrome.storage.local.get(OFF_MARKET_KEY))[OFF_MARKET_KEY] || {};
    const since = Date.now() - OFF_MARKET_DAYS * 24 * 60 * 60 * 1000;
    const kept = Object.fromEntries(Object.entries({ ...stored, ...(msg.offMarket || {}) }).filter(([, seen]) => seen > since));
    if (msg.type === "offmarket:merge" || Object.keys(kept).length !== Object.keys(stored).length) {
      await chrome.storage.local.set({ [OFF_MARKET_KEY]: kept });
    }
    return { offMarket: kept };
  }

  async function locks(msg) {
    if (msg.type === "locks:set") await chrome.storage.local.set({ [LOCKS_KEY]: msg.locks || {} });
    return { locks: (await chrome.storage.local.get(LOCKS_KEY))[LOCKS_KEY] || {} };
  }

  async function galleryCatalogue(msg) {
    return { catalogue: await chrome.runtime.sendMessage({ type: "gallery:catalogue", force: !!msg.force }) };
  }

  // Scan results per persona; a merge replaces the queries it names and keeps the others.
  async function galleryScans(msg) {
    const stored = (await chrome.storage.local.get(GALLERY_KEY))[GALLERY_KEY] || {};
    const scans = stored[msg.personaId] || {};
    if (msg.type === "gallery:merge") {
      Object.assign(scans, msg.scans || {});
      stored[msg.personaId] = scans;
      await chrome.storage.local.set({ [GALLERY_KEY]: stored });
    }
    return { scans };
  }

  async function galleryLineups(msg) {
    return { lineups: await chrome.runtime.sendMessage({ type: "gallery:lineups", path: msg.path }) };
  }

  // First Owner per card definition and persona: a card once seen as First Owner stays First Owner.
  async function galleryOwners(msg) {
    const stored = (await chrome.storage.local.get(OWNERS_KEY))[OWNERS_KEY] || {};
    const owners = stored[msg.personaId] || {};
    const changes = Object.entries(msg.owners || {}).filter(([def, fo]) => owners[def] !== 1 && owners[def] !== fo);
    if (changes.length) {
      for (const [def, fo] of changes) owners[def] = fo;
      stored[msg.personaId] = owners;
      await chrome.storage.local.set({ [OWNERS_KEY]: stored });
    }
    return { owners };
  }

  const handlers = {
    "history:get": history,
    "history:merge": history,
    "shortcuts:get": shortcuts,
    "shortcuts:set": shortcuts,
    "paid:get": paid,
    "paid:merge": paid,
    "offmarket:get": offMarket,
    "offmarket:merge": offMarket,
    "locks:get": locks,
    "locks:set": locks,
    "gallery:catalogue": galleryCatalogue,
    "gallery:get": galleryScans,
    "gallery:merge": galleryScans,
    "gallery:owners": galleryOwners,
    "gallery:lineups": galleryLineups,
  };

  window.addEventListener("message", async (event) => {
    const msg = event.data;
    if (event.source !== window || !msg || msg.source !== "fc27-page" || !handlers[msg.type]) return;
    const reply = await handlers[msg.type](msg);
    window.postMessage({ source: "fc27-ext", id: msg.id, ...reply }, location.origin);
  });
})();
