// Shows the toolbar icon as active only on the Web App; everywhere else Chrome draws it greyed out.
// declarativeContent rules are kept by Chrome across restarts; the default "disabled" state is set again on startup.
const WEB_APP = new chrome.declarativeContent.PageStateMatcher({
  pageUrl: { schemes: ["https"], hostEquals: "www.ea.com", pathPrefix: "/ea-sports-fc/ultimate-team/web-app/" },
});

function setUp() {
  chrome.action.disable();
  chrome.declarativeContent.onPageChanged.removeRules(undefined, () => {
    chrome.declarativeContent.onPageChanged.addRules([{ conditions: [WEB_APP], actions: [new chrome.declarativeContent.ShowAction()] }]);
  });
}

chrome.runtime.onInstalled.addListener(setUp);
chrome.runtime.onStartup.addListener(() => chrome.action.disable());

// FUT Gallery sets (gallery.js): the Web App has no Gallery, so the set list comes from fut.gg's public Gallery page,
// which carries every set in its page data, and the bonus tags from its tags page. Fetched here because the Web App
// page cannot read another site. Kept for CATALOGUE_HOURS in chrome.storage.local; a failed fetch falls back to the
// kept copy.
const GALLERY_URL = "https://www.fut.gg/fut-gallery/";
const TAGS_URL = "https://www.fut.gg/fut-gallery/tags/";
const CATALOGUE_KEY = "galleryCatalogue";
const CATALOGUE_HOURS = 12;

const decode = (text) => {
  try {
    return JSON.parse(`"${text}"`);
  } catch (e) {
    return text;
  }
};

// The page data is a serialized JavaScript object, not JSON, so the fields are read with patterns.
function parseCatalogue(html) {
  const categories = [...html.matchAll(/\{id:(\d+),name:"((?:[^"\\]|\\.)*)",slug:"([^"]+)",priority:(\d+),sets:/g)].map((m) => ({
    id: +m[1],
    name: decode(m[2]),
    slug: m[3],
    priority: +m[4],
  }));
  const setPattern =
    /\{id:(\d+),categoryId:(\d+),name:"((?:[^"\\]|\\.)*)",slug:"([^"]+)",description:"((?:[^"\\]|\\.)*)",requiredCards:(\d+),priority:(\d+),startTime:(\d+),grades:\$R\[\d+\]=\[(.*?)\],clubEaId:(null|\d+),clubImagePath:(?:null|"[^"]*"),totalTokens:(\d+)\}/g;
  const sets = [...html.matchAll(setPattern)].map((m) => ({
    id: +m[1],
    categoryId: +m[2],
    name: decode(m[3]),
    slug: m[4],
    description: decode(m[5]),
    requiredCards: +m[6],
    priority: +m[7],
    grades: [...m[9].matchAll(/name:"([A-Z])",threshold:(\d+)/g)].map((g) => ({ name: g[1], threshold: +g[2] })),
    clubEaId: m[10] === "null" ? null : +m[10],
    totalTokens: +m[11],
  }));
  const captured = html.match(/capturedAt:"([^"]+)"/);
  return { capturedAt: captured ? captured[1] : null, categories, sets };
}

// Bonus tags: each pays a tier percentage of the scores of the set's cards that match its rule.
function parseTags(html) {
  const pattern =
    /\{id:(\d+),name:"((?:[^"\\]|\\.)*)",description:"((?:[^"\\]|\\.)*)",priority:\d+,color:"[^"]*",bonusType:"([A-Z_]+)",thresholdType:"([A-Z_]+)",tiers:\$R\[\d+\]=\[(.*?)\],rules:\$R\[\d+\]=\[(.*?)\]\}(?=,\$R|\])/g;
  return [...html.matchAll(pattern)].map((m) => ({
    id: +m[1],
    name: decode(m[2]),
    description: decode(m[3]),
    bonusType: m[4],
    thresholdType: m[5],
    tiers: [...m[6].matchAll(/minItems:(\d+),bonus:(\d+)/g)].map((t) => ({ min: +t[1], bonus: +t[2] })),
    rules: [...m[7].matchAll(/target:"([A-Z_]+)",type:"([A-Z_]+)",attribute:"([A-Z_]+)",values:\$R\[\d+\]=\[([^\]]*)/g)].map((r) => ({
      target: r[1],
      type: r[2],
      attribute: r[3],
      values: [...r[4].matchAll(/"([^"]*)"/g)].map((v) => v[1]),
    })),
  }));
}

// A set page's cheapest lineup per grade: fut.gg's own solver, from market prices and without First Owner.
function parseLineups(html) {
  const pattern =
    /\{grade:"([A-Z])",threshold:(\d+),tokens:(\d+),cost:(null|\d+),peakPrice:(null|\d+),status:"([a-z_]+)",items:\$R\[\d+\]=\[(.*?)\],totalScore:(\d+)/g;
  const number = (v) => (v === "null" ? null : +v);
  return [...html.matchAll(pattern)].map((m) => ({
    grade: m[1],
    threshold: +m[2],
    tokens: +m[3],
    cost: number(m[4]),
    status: m[6],
    total: +m[8],
    items: [...m[7].matchAll(/eaId:(\d+),playerEaId:(\d+),score:(\d+),overall:(\d+),gender:(\d+),clubEaId:(\d+),nationEaId:(\d+),rarityEaId:(\d+),price:(null|\d+)/g)].map((i) => ({
      def: +i[1],
      score: +i[3],
      rating: +i[4],
      gender: +i[5] - 1, // fut.gg 1 = men, 2 = women; EA 0 and 1
      team: +i[6],
      nation: +i[7],
      rare: +i[8],
      price: number(i[9]),
    })),
  }));
}

async function galleryLineups(path) {
  // Only set pages of fut.gg's Gallery are read.
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(path || "")) return { error: "not a Gallery set page" };
  try {
    const tiers = parseLineups(await fetchPage(`${GALLERY_URL}${path}/`));
    if (!tiers.length) throw new Error("no lineups found on the fut.gg set page");
    return { at: Date.now(), tiers };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

async function fetchPage(url) {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`fut.gg answered ${response.status}`);
  return response.text();
}

async function galleryCatalogue(force) {
  const kept = (await chrome.storage.local.get(CATALOGUE_KEY))[CATALOGUE_KEY];
  if (!force && kept && kept.tags && Date.now() - kept.fetchedAt < CATALOGUE_HOURS * 60 * 60 * 1000) return kept;
  try {
    const catalogue = parseCatalogue(await fetchPage(GALLERY_URL));
    if (!catalogue.sets.length) throw new Error("no sets found on the fut.gg page");
    // Without tags the sets still work; the scores then leave out the bonuses.
    try {
      catalogue.tags = parseTags(await fetchPage(TAGS_URL));
      if (!catalogue.tags.length) throw new Error("no tags found on the fut.gg tags page");
    } catch (e) {
      catalogue.tags = (kept && kept.tags) || [];
      catalogue.tagsError = String(e.message || e);
    }
    catalogue.fetchedAt = Date.now();
    await chrome.storage.local.set({ [CATALOGUE_KEY]: catalogue });
    return catalogue;
  } catch (e) {
    if (kept) return { ...kept, error: String(e.message || e) };
    return { error: String(e.message || e) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "gallery:catalogue") galleryCatalogue(!!msg.force).then(sendResponse);
  else if (msg && msg.type === "gallery:lineups") galleryLineups(msg.path).then(sendResponse);
  else return false;
  return true;
});
