// Club > Players (the list club-list.js marks with fc27-club-players): the SBC score (gem value, sbsScore) of the
// whole club and of its regular gold cards (EA's isGoldRating, rated 75 or more, and not special), in the list
// header before Sort by BIN. Counted from every club player, whatever the list's own filter shows, and counted
// again when the list opens or a player leaves it. These are club requests, not market searches.
// Runs in the page world.
(() => {
  const BOX_CLASS = "fc27-club-gems";
  let totals = null; // { all, gold, players, goldPlayers }
  let run = 0; // the latest count; an older one that finishes later is dropped

  const fmt = (n) => n.toLocaleString("en-US");

  const clubSearch = (offset) =>
    new Promise((resolve) => {
      const criteria = Object.assign(new UTSearchCriteriaDTO(), { type: SearchType.PLAYER, count: 91, offset });
      const scope = {};
      services.Club.search(criteria).observe(scope, (observable, response) => {
        observable.unobserve(scope);
        resolve(response.success ? response.response || response.data : null);
      });
    });

  // The club service answers with every player loaded so far; the next batch is asked for until retrievedAll.
  async function allPlayers() {
    let body = null;
    for (let offset = 0; offset <= 900; offset += 90) {
      body = await clubSearch(offset);
      if (!body || body.retrievedAll || body.items.length < offset + 91) break;
    }
    return body ? body.items : null;
  }

  async function count() {
    const mine = ++run;
    const players = await allPlayers();
    if (mine !== run || !players) return;
    const score = (list) => list.reduce((sum, i) => sum + (i.sbsScore > 0 ? i.sbsScore : 0), 0);
    const gold = players.filter((i) => typeof i.isGoldRating === "function" && i.isGoldRating() && !(typeof i.isSpecial === "function" && i.isSpecial()));
    totals = { all: score(players), gold: score(gold), players: players.length, goldPlayers: gold.length };
    render();
  }

  let pending = null;
  const countSoon = () => {
    clearTimeout(pending);
    pending = setTimeout(count, 800);
  };

  function pill(label, value, title) {
    const el = document.createElement("span");
    el.className = "fc27-club-gems-pill";
    el.title = title;
    const name = document.createElement("span");
    name.className = "fc27-club-gems-label";
    name.textContent = label;
    const number = document.createElement("span");
    number.textContent = value;
    el.append(name, number);
    return el;
  }

  function render() {
    for (const list of document.querySelectorAll(".fc27-club-players")) {
      const actions = list.querySelector(".ut-list-header-action");
      if (!actions) continue;
      let box = actions.querySelector(`:scope > .${BOX_CLASS}`);
      if (!box) {
        box = document.createElement("div");
        box.className = BOX_CLASS;
        actions.prepend(box);
      }
      const key = totals ? `${totals.all}/${totals.gold}` : "";
      if (box.dataset.key === key) continue;
      box.dataset.key = key;
      box.replaceChildren(
        totals
          ? pill("All", fmt(totals.all), `SBC score of all ${fmt(totals.players)} club players`)
          : pill("All", "…", "Counting the SBC score of the club"),
        totals
          ? pill("Gold", fmt(totals.gold), `SBC score of the ${fmt(totals.goldPlayers)} regular gold players (no special cards, Icons or Heroes)`)
          : pill("Gold", "…", "Counting the SBC score of the club")
      );
    }
  }

  const ready = setInterval(() => {
    if (typeof UTClubSearchResultsViewController !== "function" || typeof UTClubViewModel !== "function") return;
    clearInterval(ready);

    const viewDidAppear = UTClubSearchResultsViewController.prototype.viewDidAppear;
    UTClubSearchResultsViewController.prototype.viewDidAppear = function () {
      const result = viewDidAppear.apply(this, arguments);
      if (this.searchCriteria && this.searchCriteria.type === SearchType.PLAYER) countSoon();
      return result;
    };

    // A player leaving the club list (quick sold, listed, sent to an SBC) changes the totals.
    let owner = UTClubViewModel.prototype;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, "removeItemsById")) owner = Object.getPrototypeOf(owner);
    if (owner) {
      const removeItemsById = owner.removeItemsById;
      owner.removeItemsById = function () {
        const result = removeItemsById.apply(this, arguments);
        if (document.querySelector(".fc27-club-players")) countSoon();
        return result;
      };
    }
  }, 200);

  new MutationObserver(render).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
})();
