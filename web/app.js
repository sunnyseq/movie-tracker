/* Movie & TV Tracker — vanilla JS, no build step.
 * Catalog:  data/titles.json (built by etl/build_catalog.py); falls back to data/sample.json.
 * Upcoming: data/upcoming.json (movies releasing in the next 12 months, from TMDB).
 * User data (my rating, watched + date, watchlist) lives in localStorage, separate from the catalog.
 */
(() => {
  "use strict";

  const USER_KEY = "mt.user.v1";
  const FILTER_KEY = "mt.filters.v1";
  const VIEW_KEY = "mt.views.v1";
  const PREFS_KEY = "mt.prefs.v1";
  const PAGE_SIZE = { list: 40, grid: 60, compact: 100 };
  const POSTER = "https://image.tmdb.org/t/p/";
  const TYPE_LABEL = { movie: "Movie", tvSeries: "Series", tvMiniSeries: "Mini-series" };
  const DAY = 86400000;

  // Age-rating boards by country (for display only).
  const BOARDS = {
    US: "MPA / TV", IN: "CBFC", GB: "BBFC", KR: "KMRB", AU: "ACB", FR: "CNC", ES: "ICAA", DE: "FSK",
    JP: "Eirin", CA: "CHVRS", IE: "IFCO", IT: "AGCOM", NZ: "OFLC", BR: "ClassInd", MX: "RTC",
    HK: "OFNAA", TW: "MOC", SG: "IMDA", NL: "Kijkwijzer", SE: "Statens medieråd", DK: "Medierådet",
    NO: "Medietilsynet", FI: "KAVI", TR: "RTÜK", RU: "MKRF", PH: "MTRCB", TH: "TFC", ID: "LSF",
    MY: "LPF", AR: "INCAA", PT: "CCE", PL: "KRRiT", BE: "CIM", AT: "JMK", CH: "FSK", CN: "—",
  };
  // India split by language into film industries; US = Hollywood.
  const INDIAN = { hi: "Bollywood (Hindi)", te: "Tollywood (Telugu)", ta: "Kollywood (Tamil)",
    ml: "Mollywood (Malayalam)", kn: "Sandalwood (Kannada)", mr: "Marathi cinema", bn: "Bengali cinema", pa: "Punjabi cinema" };

  const regionNames = safeDisplayNames("region");
  const langNames = safeDisplayNames("language");
  function safeDisplayNames(type) {
    try { const d = new Intl.DisplayNames(["en"], { type }); return (c) => { try { return d.of(c) || c; } catch { return c; } }; }
    catch { return (c) => c; }
  }

  // ------------------------------------------------------------------ state
  let catalog = null;       // { meta, titles, genres, certs, overviews?, shards }
  let byId = new Map();
  let upcoming = null;      // { items: [...], from, to } or { missing: true }
  let upById = new Map();
  let user = loadJSON(USER_KEY, {});
  const DEFAULT_FILTERS = () => ({
    q: "", types: [], regions: [], genres: [], genreMode: "any", yearMin: null, yearMax: null,
    ratingMin: 0, votesMin: 0, runtimeMin: null, runtimeMax: null, certs: [],
    watched: "any", mine: "any", sort: "rating", dir: "desc",
  });
  let filters = Object.assign(DEFAULT_FILTERS(), loadJSON(FILTER_KEY, {}));
  // Per-view state for the three non-browse views.
  const DEFAULT_VIEWS = () => ({
    current: "browse",
    upcoming: { q: "", chip: "all", sort: "date", dir: "asc" },
    watchlist: { q: "", chip: "all", sort: "added", dir: "desc" },
    watched: { q: "", chip: "all", sort: "watched", dir: "desc" },
  });
  let views = DEFAULT_VIEWS();
  { const saved = loadJSON(VIEW_KEY, {}); for (const k of Object.keys(views)) if (saved[k] != null) views[k] = typeof views[k] === "object" ? Object.assign(views[k], saved[k]) : saved[k]; }
  let results = [];
  const prefs = Object.assign({ mode: "list" }, loadJSON(PREFS_KEY, {}));
  const pageOf = { browse: 1, upcoming: 1, watchlist: 1, watched: 1 };
  const lastSig = {};
  const wideMQ = matchMedia("(min-width: 1100px)");
  const pageSize = () => PAGE_SIZE[prefs.mode] || 40;
  let openId = null;
  const shardCache = new Map();

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const fmtVotes = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? Math.round(n / 1e3) + "K" : String(n);
  const flag = (cc) => cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : "";
  const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
  const parseDay = (s) => (s ? new Date(s + "T00:00:00") : null);
  const fmtDate = (s, opts = { day: "numeric", month: "short", year: "numeric" }) => { const d = parseDay(s); return d && !isNaN(d) ? d.toLocaleDateString(undefined, opts) : ""; };
  const daysUntil = (s) => Math.round((parseDay(s) - parseDay(today())) / DAY);
  const isSeries = (t) => t.type === "tvSeries" || t.type === "tvMiniSeries";

  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v && typeof v === "object" ? v : fallback; } catch { return fallback; }
  }
  function saveUser() { localStorage.setItem(USER_KEY, JSON.stringify(user)); }
  function saveState() { localStorage.setItem(FILTER_KEY, JSON.stringify(filters)); localStorage.setItem(VIEW_KEY, JSON.stringify(views)); }
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 2600);
  }

  // ------------------------------------------------------------------ data
  function decode(raw) {
    if (!raw || !Array.isArray(raw.rows) || !Array.isArray(raw.fields)) throw new Error("Not a catalog file");
    const f = Object.fromEntries(raw.fields.map((n, i) => [n, i]));
    const certs = (raw.certs || []).map((c) => { const i = c.indexOf(":"); return { cc: c.slice(0, i), value: c.slice(i + 1) }; });
    const titles = raw.rows.map((r) => {
      const num = r[f.id];
      const country = r[f.country] == null ? null : raw.countries[r[f.country]];
      const lang = r[f.lang] == null ? null : raw.langs[r[f.lang]];
      const t = {
        id: "tt" + String(num).padStart(7, "0"), num, type: raw.types[r[f.type]], title: r[f.title], orig: r[f.orig],
        year: r[f.year], end: r[f.end], runtime: r[f.runtime], genres: r[f.genres] || [], rating: r[f.rating], votes: r[f.votes],
        country, lang, cert: r[f.cert], poster: r[f.poster],
      };
      t.region = regionOf(country, lang);
      t.search = fold(t.title + (t.orig ? " " + t.orig : ""));
      return t;
    });
    return { meta: { generated: raw.generated, minVotes: raw.minVotes, sample: !!raw.sample }, titles,
      genres: raw.genres || [], certs, overviews: raw.overviews || null, shards: raw.shards || 64 };
  }

  function decodeUpcoming(raw) {
    const items = (raw.items || []).map((m) => {
      const cert = m.cert ? { cc: m.cert.slice(0, m.cert.indexOf(":")), value: m.cert.slice(m.cert.indexOf(":") + 1) } : null;
      return {
        id: m.imdb || "tm" + m.tmdb, tmdb: m.tmdb, imdb: m.imdb, num: m.tmdb, type: "movie", upcoming: true,
        title: m.title, orig: m.orig, date: m.date, year: Number(String(m.date).slice(0, 4)) || null,
        runtime: m.runtime, genreNames: m.genres || [], country: m.country, lang: m.lang, certObj: cert,
        poster: m.poster, overview: m.overview, pop: m.pop || 0,
        region: regionOf(m.country, m.lang), search: fold(m.title + (m.orig ? " " + m.orig : "")),
      };
    });
    return { items, from: raw.from, to: raw.to, generated: raw.generated };
  }

  function regionOf(cc, lang) {
    if (!cc) return "Unknown";
    if (cc === "US") return "Hollywood (US)";
    if (cc === "IN") return INDIAN[lang] || "India (other)";
    return regionNames(cc);
  }

  async function fetchJSON(url) {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.json();
  }

  async function loadCatalog() {
    try { return decode(await fetchJSON("data/titles.json")); }
    catch (e) { console.info("titles.json not available, using demo data", e.message); }
    return decode(await fetchJSON("data/sample.json"));
  }

  async function loadUpcoming() {
    try { upcoming = decodeUpcoming(await fetchJSON("data/upcoming.json")); }
    catch { upcoming = { missing: true, items: [] }; }
    upById = new Map(upcoming.items.map((u) => [u.id, u]));
    // Watchlist entries saved before TMDB knew the IMDb id: move them to the IMDb key.
    let moved = false;
    for (const u of upcoming.items) {
      const old = "tm" + u.tmdb;
      if (u.imdb && user[old] && !user[u.imdb]) { user[u.imdb] = user[old]; delete user[old]; moved = true; }
    }
    if (moved) saveUser();
    updateCounts();
    if (views.current !== "browse") render();
  }

  function useCatalog(c) {
    catalog = c;
    byId = new Map(c.titles.map((t) => [t.id, t]));
    const b = $("#banner");
    if (c.meta.sample) {
      b.innerHTML = "Showing a small <b>demo catalog</b>. Build the real one with <code>etl/build_catalog.py</code> " +
        "(see README) or <button id='bLoad'>load a titles.json file</button>.";
      b.hidden = false;
      $("#bLoad").onclick = () => $("#fileCatalog").click();
    } else b.hidden = true;
    setView(views.current, true);
  }

  // Anything the user has touched: catalog title, upcoming movie, or the snapshot saved with their data.
  function lookup(id) {
    const t = byId.get(id) || upById.get(id);
    if (t) return t;
    const s = user[id]?.s;
    if (!s) return null;
    return { id, num: Number(String(id).replace(/\D/g, "")) || 0, stub: true, type: s.k || "movie", title: s.t || id,
      year: s.y, date: s.dt, poster: s.p, country: s.c, lang: s.g, region: regionOf(s.c, s.g), genres: [],
      search: fold(s.t || id), upcoming: !!s.dt && s.dt >= today() };
  }

  function snapshot(t) {
    return { t: t.title, y: t.year, k: t.type, p: t.poster || null, c: t.country || null, g: t.lang || null, ...(t.date ? { dt: t.date } : {}) };
  }

  async function overviewFor(t) {
    if (t.upcoming && t.overview != null) return t.overview;
    if (t.stub || !catalog || !byId.has(t.id)) return t.overview || "";
    if (catalog.overviews) return catalog.overviews[t.num] || "";
    const shard = String(t.num % catalog.shards).padStart(2, "0");
    if (!shardCache.has(shard)) {
      shardCache.set(shard, fetch(`data/details/${shard}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
    }
    return (await shardCache.get(shard))[t.num] || "";
  }

  const genresOf = (t) => t.genreNames || (t.genres || []).map((g) => catalog.genres[g]);
  const certOf = (t) => t.certObj || (t.cert != null && catalog ? catalog.certs[t.cert] : null);

  // ------------------------------------------------------------------ views
  const VIEWS = {
    browse: {
      placeholder: "Search titles",
      sorts: [["rating", "IMDb rating"], ["votes", "Votes"], ["year", "Year"], ["my", "My rating"], ["watched", "Watched date"], ["title", "Title"]],
    },
    upcoming: {
      placeholder: "Search upcoming movies",
      sorts: [["date", "Release date"], ["pop", "Popularity"], ["title", "Title"]],
    },
    watchlist: {
      placeholder: "Search my watchlist",
      sorts: [["added", "Date added"], ["rating", "IMDb rating"], ["release", "Release / year"], ["title", "Title"]],
      chips: [["all", "All"], ["movie", "Movies"], ["tv", "Series"], ["upcoming", "Upcoming"], ["out", "Released"]],
    },
    watched: {
      placeholder: "Search watched titles",
      sorts: [["watched", "Watched date"], ["my", "My rating"], ["rating", "IMDb rating"], ["year", "Year"], ["title", "Title"]],
      chips: [["all", "All"], ["movie", "Movies"], ["tv", "Series"], ["rated", "Rated"], ["unrated", "Not rated"]],
    },
  };
  const BROWSE_CHIPS = [["all", "All"], ["movie", "Movies"], ["tv", "Series"], ["unwatched", "Not watched"], ["watched", "Watched"], ["rated", "Rated by me"]];

  const state = () => (views.current === "browse" ? filters : views[views.current]);

  function setView(name, initial) {
    if (!VIEWS[name]) name = "browse";
    if (!initial && name === views.current) { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
    views.current = name;
    $$("#tabs [data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === name));
    $("#q").placeholder = VIEWS[name].placeholder;
    $("#q").value = state().q || "";
    $("#btnFilters").hidden = name !== "browse";
    $("#sort").innerHTML = VIEWS[name].sorts.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
    layout();
    render();
  }

  function chipsHTML() {
    const v = views.current;
    if (v === "browse") return BROWSE_CHIPS.map(([k, l]) => `<button data-quick="${k}" class="chip">${l}</button>`).join("");
    if (v === "upcoming") {
      if (!upcoming?.items.length) return "";
      const counts = new Map();
      for (const u of upcoming.items) counts.set(u.region, (counts.get(u.region) || 0) + 1);
      const regions = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 14);
      const cur = views.upcoming.chip;
      if (cur !== "all" && cur !== "listed" && !counts.has(cur)) views.upcoming.chip = "all";
      return [["all", "All"], ["listed", "🔖 On my watchlist"], ...regions.map(([r]) => [r, r])]
        .map(([k, l]) => `<button data-quick="${esc(k)}" class="chip${views.upcoming.chip === k ? " on" : ""}">${esc(l)}</button>`).join("");
    }
    return VIEWS[v].chips.map(([k, l]) => `<button data-quick="${k}" class="chip${views[v].chip === k ? " on" : ""}">${l}</button>`).join("");
  }

  // ------------------------------------------------------------------ filtering
  function activeFilterCount() {
    const d = DEFAULT_FILTERS(); let n = 0;
    for (const k of ["types", "regions", "genres", "certs"]) if (filters[k].length) n++;
    for (const k of ["yearMin", "yearMax", "runtimeMin", "runtimeMax"]) if (filters[k] != null) n++;
    for (const k of ["ratingMin", "votesMin", "watched", "mine"]) if (filters[k] !== d[k]) n++;
    return n;
  }

  function matches(t) {
    const F = filters, u = user[t.id];
    if (F.types.length && !F.types.includes(t.type)) return false;
    if (F.regions.length && !F.regions.includes(t.region)) return false;
    if (F.genres.length) {
      const ok = F.genreMode === "all" ? F.genres.every((g) => t.genres.includes(g)) : F.genres.some((g) => t.genres.includes(g));
      if (!ok) return false;
    }
    if (F.yearMin != null && !(t.year >= F.yearMin)) return false;
    if (F.yearMax != null && !(t.year <= F.yearMax)) return false;
    if (F.runtimeMin != null && !(t.runtime >= F.runtimeMin)) return false;
    if (F.runtimeMax != null && !(t.runtime <= F.runtimeMax)) return false;
    if (F.ratingMin && !(t.rating >= F.ratingMin)) return false;
    if (F.votesMin && !(t.votes >= F.votesMin)) return false;
    if (F.certs.length && !F.certs.includes(t.cert)) return false;
    if (F.watched === "yes" && !(u && u.w)) return false;
    if (F.watched === "no" && u && u.w) return false;
    if (F.mine === "rated" && !(u && u.r)) return false;
    if (F.mine === "unrated" && u && u.r) return false;
    if (typeof F.mine === "number" && !(u && u.r >= F.mine)) return false;
    return true;
  }

  const searchWords = (q) => fold(q).split(/\s+/).filter(Boolean);
  const hit = (t, words) => !words.length || words.every((w) => t.search.includes(w));

  function compute() {
    const v = views.current, S = state(), words = searchWords(S.q);
    const dir = S.dir === "asc" ? 1 : -1;
    let list, key;
    if (v === "browse") {
      list = catalog.titles.filter((t) => hit(t, words) && matches(t));
      key = {
        rating: (t) => t.rating * 1e8 + Math.min(t.votes, 9999999),
        votes: (t) => t.votes, year: (t) => t.year || 0,
        my: (t) => (user[t.id]?.r || 0) * 100 + t.rating,
        watched: (t) => (user[t.id]?.w ? Date.parse(user[t.id].d || "1970-01-01") || 1 : 0),
      }[S.sort];
    } else if (v === "upcoming") {
      list = (upcoming?.items || []).filter((t) => hit(t, words) &&
        (S.chip === "all" || (S.chip === "listed" ? user[t.id]?.l : t.region === S.chip)));
      key = { date: (t) => Date.parse(t.date) - t.pop / 1e6, pop: (t) => t.pop }[S.sort];
    } else {
      const flagKey = v === "watchlist" ? "l" : "w";
      list = Object.keys(user).filter((id) => user[id][flagKey]).map(lookup).filter(Boolean).filter((t) => {
        if (!hit(t, words)) return false;
        const u = user[t.id];
        switch (S.chip) {
          case "movie": return t.type === "movie";
          case "tv": return isSeries(t);
          case "upcoming": return !!t.upcoming;
          case "out": return !t.upcoming;
          case "rated": return !!u.r;
          case "unrated": return !u.r;
          default: return true;
        }
      });
      key = {
        added: (t) => (user[t.id].la ? Date.parse(user[t.id].la) : 0) + (user[t.id].u || 0) / 1e13,
        watched: (t) => (user[t.id].d ? Date.parse(user[t.id].d) : 0) + (user[t.id].u || 0) / 1e13,
        my: (t) => (user[t.id].r || 0) * 100 + (t.rating || 0),
        rating: (t) => (t.rating || 0) * 1e8 + Math.min(t.votes || 0, 9999999),
        year: (t) => t.year || 0,
        release: (t) => Date.parse(t.date || `${t.year || 1900}-01-01`) || 0,
      }[S.sort];
    }
    if (key) list.sort((a, b) => dir * (key(a) - key(b)) || a.title.localeCompare(b.title));
    else list.sort((a, b) => dir * a.title.localeCompare(b.title));
    return list;
  }

  // opts.keepScroll: re-render in place (e.g. after editing a title) without jumping to the top.
  function render(opts = {}) {
    if (!catalog) return;
    const v = views.current, S = state();
    results = compute();
    // Any change of search / filters / sort / chips starts again at page 1.
    const sig = v + JSON.stringify(S);
    if (lastSig[v] !== sig) { lastSig[v] = sig; pageOf[v] = 1; }
    const pages = Math.max(1, Math.ceil(results.length / pageSize()));
    pageOf[v] = Math.min(Math.max(1, pageOf[v]), pages);

    $("#quick").innerHTML = chipsHTML();
    if (v === "browse") syncQuick();
    renderPage(opts);

    const empty = $("#empty");
    empty.hidden = results.length > 0;
    empty.innerHTML = emptyText();
    const n = activeFilterCount();
    $("#filterCount").hidden = !n || v !== "browse"; $("#filterCount").textContent = n;
    $("#sort").value = S.sort;
    $("#sortDir").textContent = S.dir === "asc" ? "↑" : "↓";
    $$("#modes [data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === prefs.mode));
    saveState();
  }

  function renderPage(opts = {}) {
    const v = views.current, size = pageSize(), page = pageOf[v];
    const pages = Math.max(1, Math.ceil(results.length / size));
    const start = (page - 1) * size, slice = results.slice(start, start + size);
    const months = v === "upcoming" && views.upcoming.sort === "date";
    let html = v === "watched" && results.length && page === 1 ? summaryHTML() : "";
    if (prefs.mode === "compact" && slice.length) html += rowHeadHTML();
    let lastMonth = null;
    for (const t of slice) {
      if (months) {
        const m = String(t.date).slice(0, 7);
        if (m !== lastMonth) { lastMonth = m; html += `<li class="month">${fmtDate(m + "-01", { month: "long", year: "numeric" })}</li>`; }
      }
      html += itemHTML(t);
    }
    const list = $("#list");
    list.className = "list mode-" + prefs.mode;
    list.innerHTML = html;

    const noun = v === "upcoming" ? "movie" : "title";
    $("#resultCount").textContent = results.length
      ? (results.length > size ? `${(start + 1).toLocaleString()}–${(start + slice.length).toLocaleString()} of ${results.length.toLocaleString()}`
        : `${results.length.toLocaleString()} ${noun}${results.length === 1 ? "" : "s"}`) +
        (v === "upcoming" && upcoming?.to ? ` · until ${fmtDate(upcoming.to, { month: "short", year: "numeric" })}` : "")
      : `0 ${noun}s`;
    $("#pager").innerHTML = pagerHTML(page, pages);
    $("#azbar").innerHTML = azHTML();
    $("#azbar").hidden = !$("#azbar").innerHTML;
    if (!opts.keepScroll) window.scrollTo({ top: 0 });
  }

  function pagerHTML(page, pages) {
    if (pages <= 1) return "";
    const nums = new Set([1, pages, page - 1, page, page + 1]);
    if (page <= 3) [2, 3, 4].forEach((n) => nums.add(n));
    if (page >= pages - 2) [pages - 1, pages - 2, pages - 3].forEach((n) => nums.add(n));
    const list = [...nums].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    let html = `<button data-page="${page - 1}" ${page === 1 ? "disabled" : ""} aria-label="Previous page">‹ Prev</button><span class="nums">`;
    let prev = 0;
    for (const n of list) {
      if (n - prev > 1) html += `<span class="gap">…</span>`;
      html += `<button data-page="${n}" class="${n === page ? "on" : ""}">${n.toLocaleString()}</button>`;
      prev = n;
    }
    html += `</span><button data-page="${page + 1}" ${page === pages ? "disabled" : ""} aria-label="Next page">Next ›</button>`;
    if (pages > 7) html += `<label class="jump">Page <input type="number" inputmode="numeric" min="1" max="${pages}" value="${page}" id="pageJump"> of ${pages.toLocaleString()}</label>`;
    return html;
  }

  // A–Z jump bar, shown when the list is sorted by title.
  const letterOf = (t) => { const c = fold(t.title).replace(/^(the|a|an) /, "").charAt(0).toUpperCase(); return /[A-Z]/.test(c) ? c : "#"; };
  function azHTML() {
    if (state().sort !== "title" || results.length <= pageSize()) return "";
    const first = new Map();
    results.forEach((t, i) => { const l = letterOf(t); if (!first.has(l)) first.set(l, i); });
    const letters = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
    if (state().dir === "desc") letters.reverse();
    return letters.map((l) => first.has(l) ? `<button data-az="${first.get(l)}">${l}</button>` : `<span>${l}</span>`).join("");
  }

  function goToPage(n, focusIndex) {
    pageOf[views.current] = n;
    renderPage();
    if (focusIndex != null) {
      const el = $(`#list [data-id="${CSS.escape(results[focusIndex].id)}"]`);
      if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1200); }
    }
  }

  function emptyText() {
    const v = views.current, q = state().q;
    if (q) return "Nothing matches your search.";
    if (v === "watchlist") return "Your watchlist is empty.<br>Open any title (or an upcoming movie) and tap <b>🔖 Add to watchlist</b>.";
    if (v === "watched") return "Nothing marked as watched yet.<br>Open a title and tap <b>Mark as watched</b>, then rate it.";
    if (v === "upcoming") return upcoming?.missing
      ? "Upcoming movies aren't available yet.<br>They are added by the nightly build (needs the TMDB key)."
      : upcoming ? "No upcoming movies match." : "Loading…";
    return "No titles match these filters.";
  }

  function summaryHTML() {
    const watched = Object.values(user).filter((u) => u.w);
    const rated = watched.filter((u) => u.r);
    const avg = rated.length ? (rated.reduce((s, u) => s + u.r, 0) / rated.length).toFixed(1) : "—";
    const year = String(new Date().getFullYear());
    const thisYear = watched.filter((u) => (u.d || "").startsWith(year)).length;
    return `<li class="summary">
      <div class="stat"><b>${watched.length}</b><span>Watched</span></div>
      <div class="stat"><b>${thisYear}</b><span>In ${year}</span></div>
      <div class="stat"><b>${avg}</b><span>My avg rating</span></div></li>`;
  }

  // ------------------------------------------------------------------ rendering
  function posterHTML(t, size) {
    if (t.poster) return `<div class="poster"><img loading="lazy" decoding="async" alt="" src="${POSTER}${size}${esc(t.poster)}" onerror="this.remove()"></div>`;
    const hue = (t.num * 47) % 360;
    const initials = String(t.title).split(/\s+/).filter((w) => /\w/.test(w)).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
    return `<div class="poster" style="background:linear-gradient(150deg,hsl(${hue} 45% 32%),hsl(${(hue + 40) % 360} 45% 18%))">${esc(initials)}</div>`;
  }

  function yearText(t) {
    if (t.upcoming && t.date) return fmtDate(t.date);
    if (t.type === "movie" || !t.year) return t.year || "";
    return t.end ? (t.end === t.year ? `${t.year}` : `${t.year}–${t.end}`) : `${t.year}–`;
  }

  function certText(t) {
    const c = certOf(t);
    return c ? (c.cc !== t.country ? `${c.value} (${c.cc})` : c.value) : "";
  }

  function countdown(t) {
    const n = daysUntil(t.date);
    return n <= 0 ? "Out today" : n === 1 ? "Tomorrow" : n < 60 ? `In ${n} days` : `In ${Math.round(n / 30.4)} months`;
  }

  function cardHTML(t) {
    const u = user[t.id] || {}, v = views.current;
    const meta = [yearText(t), TYPE_LABEL[t.type], t.runtime ? `${t.runtime}m` : "",
      t.country ? `${flag(t.country)} ${t.region}` : ""].filter(Boolean).join(" · ");
    const genres = genresOf(t).slice(0, 3).join(", ");
    const cert = certText(t);
    let extra = "";
    if (v === "watched") extra = `<div class="when">✓ Watched ${u.d ? fmtDate(u.d) : ""}</div>`;
    else if (v === "watchlist" && u.la) extra = `<div class="when">🔖 Added ${fmtDate(u.la)}</div>`;
    const pills = [
      t.upcoming ? `<span class="soon">${countdown(t)}</span>`
        : t.rating != null ? `<span class="imdb">★ ${t.rating.toFixed(1)} <small>${fmtVotes(t.votes)}</small></span>`
        : t.stub ? `<span class="stub">Not in current catalog</span>` : "",
      cert ? `<span class="cert">${esc(cert)}</span>` : "",
      u.r ? `<span class="mine${v === "watched" ? " big" : ""}">${v === "watched" ? "My rating " : "Me "}${u.r}/10</span>`
        : v === "watched" ? `<span class="stub">Not rated</span>` : "",
      u.w && v !== "watched" ? `<span class="seen">✓ Watched</span>` : "",
      u.l && v !== "watchlist" ? `<span class="listed">🔖 Watchlist</span>` : "",
    ].join("");
    return `<li class="card" data-id="${esc(t.id)}">
      ${posterHTML(t, "w154")}
      <div class="info">
        <h3>${esc(t.title)}</h3>
        <div class="meta">${esc(meta)}</div>
        ${genres ? `<div class="meta">${esc(genres)}</div>` : ""}
        ${extra}
        <div class="pills">${pills}</div>
      </div></li>`;
  }

  function itemHTML(t) {
    return prefs.mode === "grid" ? tileHTML(t) : prefs.mode === "compact" ? rowHTML(t) : cardHTML(t);
  }

  function myBadges(t, short) {
    const u = user[t.id] || {};
    return [
      u.r ? `<span class="mine">${short ? "" : "Me "}${u.r}</span>` : "",
      u.w ? `<span class="seen" title="Watched">✓</span>` : "",
      u.l ? `<span class="listed" title="On watchlist">🔖</span>` : "",
    ].join("");
  }

  function tileHTML(t) {
    const score = t.upcoming ? `<span class="tscore soon">${countdown(t)}</span>`
      : t.rating != null ? `<span class="tscore">★ ${t.rating.toFixed(1)}</span>` : "";
    const sub = [t.upcoming ? fmtDate(t.date, { day: "numeric", month: "short" }) : yearText(t), isSeries(t) ? "Series" : ""].filter(Boolean).join(" · ");
    return `<li class="tile" data-id="${esc(t.id)}">
      <div class="tposter">${posterHTML(t, "w342")}${score}<div class="tbadges">${myBadges(t, true)}</div></div>
      <div class="ttitle">${esc(t.title)}</div>
      <div class="tmeta">${esc(sub)}${t.country ? ` · ${flag(t.country)}` : ""}</div></li>`;
  }

  function rowHeadHTML() {
    const up = views.current === "upcoming";
    return `<li class="rowhead"><span>Title</span><span class="r-c">${up ? "Release" : "Year"}</span><span class="r-c">Type</span>
      <span class="r-c">Region</span><span class="r-c">Age</span><span>${up ? "When" : "IMDb"}</span><span class="r-c">${up ? "" : "Votes"}</span><span>Mine</span></li>`;
  }

  function rowHTML(t) {
    const sub = [yearText(t), TYPE_LABEL[t.type], t.country ? `${flag(t.country)} ${t.region}` : ""].filter(Boolean).join(" · ");
    const score = t.upcoming ? `<span class="soon">${countdown(t).replace("In ", "")}</span>`
      : t.rating != null ? `<b class="imdb">★ ${t.rating.toFixed(1)}</b>` : `<span class="stub">—</span>`;
    return `<li class="row" data-id="${esc(t.id)}">
      <div class="r-main"><span class="r-title">${esc(t.title)}</span><span class="r-sub">${esc(sub)}</span></div>
      <span class="r-c">${esc(t.upcoming ? fmtDate(t.date) : yearText(t))}</span>
      <span class="r-c">${TYPE_LABEL[t.type] || ""}</span>
      <span class="r-c r-region">${t.country ? `${flag(t.country)} ${esc(t.region)}` : "—"}</span>
      <span class="r-c">${esc(certText(t)) || "—"}</span>
      <span class="r-score">${score}</span>
      <span class="r-c r-votes">${t.votes ? fmtVotes(t.votes) : ""}</span>
      <span class="r-me">${myBadges(t, true)}</span></li>`;
  }

  function refreshCard(id) {
    const li = $(`#list [data-id="${CSS.escape(id)}"]`);
    const t = lookup(id);
    if (li && t) li.outerHTML = itemHTML(t);
  }

  function updateCounts() {
    const vals = Object.values(user);
    $("#cntWatchlist").textContent = vals.filter((u) => u.l).length || "";
    $("#cntWatched").textContent = vals.filter((u) => u.w).length || "";
  }

  // ------------------------------------------------------------------ sheets + back button
  const stack = [];
  function openSheet(id) {
    const el = $("#" + id);
    if (!el.hidden) return;
    $$(".sheet").forEach((s) => { if (s.id !== id && !s.hidden && !(s.id === "sheetFilters" && docked())) closeSheet(s.id, true); });
    el.hidden = false; $("#scrim").hidden = false;
    document.body.style.overflow = "hidden";
    stack.push(id);
    history.pushState({ sheet: id }, "");
  }
  function closeSheet(id, fromNav) {
    const el = $("#" + id);
    if (el.hidden) return;
    el.hidden = true;
    const i = stack.indexOf(id); if (i >= 0) stack.splice(i, 1);
    if (!stack.length) { $("#scrim").hidden = true; document.body.style.overflow = ""; }
    if (id === "sheetDetail") {
      openId = null;
      // Lists that depend on user data are refreshed once the sheet closes (so cards don't jump while editing).
      if (views.current === "watchlist" || views.current === "watched") render({ keepScroll: true });
    }
    if (id === "sheetFilters" && !docked()) render();
    if (!fromNav && history.state?.sheet === id) history.back();
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { const top = stack[stack.length - 1]; if (top) closeSheet(top); }
    else if (e.key === "/" && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); $("#q").focus(); }
  });
  window.addEventListener("popstate", () => { const top = stack[stack.length - 1]; if (top) closeSheet(top, true); });
  $("#scrim").onclick = () => { const top = stack[stack.length - 1]; if (top) closeSheet(top); };
  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-close]");
    if (c) closeSheet(c.closest(".sheet").id);
  });

  // ------------------------------------------------------------------ filters sheet (browse)
  function counts(fn) {
    const m = new Map();
    for (const t of catalog.titles) for (const k of [].concat(fn(t))) if (k != null) m.set(k, (m.get(k) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }

  function chipList(name, entries, label, limit) {
    const sel = new Set(filters[name]);
    return entries.map(([v, n], i) => {
      const on = sel.has(v), extra = limit && i >= limit && !on;
      return `<button class="chip${on ? " on" : ""}" data-f="${name}" data-v="${esc(v)}" data-num="${typeof v === "number"}"${extra ? ' data-x="1" hidden' : ""}>${esc(label(v))}<small>${n.toLocaleString()}</small></button>`;
    }).join("");
  }

  function buildFilters() {
    const F = filters;
    const regions = counts((t) => t.region);
    const genres = counts((t) => t.genres);
    const certs = counts((t) => t.cert);
    const certLabel = (i) => { const c = catalog.certs[i]; return `${flag(c.cc)} ${c.value}`; };
    const votes = [0, 1000, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000];
    const seg = (name, opts) => `<div class="seg">${opts.map(([v, l]) => `<button data-seg="${name}" data-v="${v}" class="${String(F[name]) === String(v) ? "on" : ""}">${l}</button>`).join("")}</div>`;
    $("#filtersBody").innerHTML = `
      <div class="fgroup"><h4>Type</h4><div class="chips">
        ${chipList("types", counts((t) => t.type), (v) => TYPE_LABEL[v])}</div></div>
      <div class="fgroup"><h4>Industry / country ${regions.length > 14 ? `<button data-more="regions">Show all</button>` : ""}</h4>
        ${regions.length > 14 ? `<input class="filterinput" data-search="regions" placeholder="Find a country…">` : ""}
        <div class="chips" id="chips-regions">${chipList("regions", regions, (v) => v, 14)}</div></div>
      <div class="fgroup"><h4>Genre</h4>
        <div class="chips">${chipList("genres", genres, (v) => catalog.genres[v])}</div>
        <div style="margin-top:8px">${seg("genreMode", [["any", "Match any selected"], ["all", "Match all selected"]])}</div></div>
      <div class="fgroup"><h4>Year</h4><div class="range">
        <input type="number" inputmode="numeric" data-num="yearMin" placeholder="From" value="${F.yearMin ?? ""}">
        <span>–</span><input type="number" inputmode="numeric" data-num="yearMax" placeholder="To" value="${F.yearMax ?? ""}"></div></div>
      <div class="fgroup"><h4>IMDb rating (min)</h4><div class="slider">
        <input type="range" min="0" max="9.5" step="0.5" data-range="ratingMin" value="${F.ratingMin}">
        <output>${F.ratingMin ? F.ratingMin.toFixed(1) + "+" : "Any"}</output></div></div>
      <div class="fgroup"><h4>Minimum votes</h4><div class="chips">
        ${votes.map((v) => `<button class="chip${F.votesMin === v ? " on" : ""}" data-votes="${v}">${v ? fmtVotes(v) + "+" : "Any"}</button>`).join("")}</div></div>
      <div class="fgroup"><h4>Runtime (minutes)</h4><div class="range">
        <input type="number" inputmode="numeric" data-num="runtimeMin" placeholder="Min" value="${F.runtimeMin ?? ""}">
        <span>–</span><input type="number" inputmode="numeric" data-num="runtimeMax" placeholder="Max" value="${F.runtimeMax ?? ""}"></div></div>
      <div class="fgroup"><h4>Age rating (home country) ${certs.length > 24 ? `<button data-more="certs">Show all</button>` : ""}</h4>
        <div class="chips" id="chips-certs">${chipList("certs", certs, certLabel, 24)}</div>
        <p class="note">From each title's home country (CBFC, MPA, BBFC, KMRB…). Falls back to the US rating where the home country has none.</p></div>
      <div class="fgroup"><h4>Watched</h4>${seg("watched", [["any", "Any"], ["no", "Not watched"], ["yes", "Watched"]])}</div>
      <div class="fgroup"><h4>My rating</h4>${seg("mine", [["any", "Any"], ["rated", "Rated"], ["unrated", "Unrated"], [7, "7+"], [9, "9+"]])}</div>`;
  }

  $("#filtersBody").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.f) {
      const name = b.dataset.f, v = b.dataset.num === "true" ? Number(b.dataset.v) : b.dataset.v;
      const arr = filters[name]; const i = arr.indexOf(v);
      i >= 0 ? arr.splice(i, 1) : arr.push(v);
      b.classList.toggle("on", i < 0);
    } else if (b.dataset.seg) {
      const v = b.dataset.v; filters[b.dataset.seg] = /^\d+$/.test(v) ? Number(v) : v;
      $$(`[data-seg="${b.dataset.seg}"]`).forEach((x) => x.classList.toggle("on", x === b));
    } else if (b.dataset.votes) {
      filters.votesMin = Number(b.dataset.votes);
      $$("[data-votes]").forEach((x) => x.classList.toggle("on", x === b));
    } else if (b.dataset.more) {
      const box = $("#chips-" + b.dataset.more), expand = b.textContent === "Show all";
      $$("[data-x]", box).forEach((x) => (x.hidden = !expand && !x.classList.contains("on")));
      b.textContent = expand ? "Show less" : "Show all";
    }
    if (!b.dataset.more) filtersChanged();
  });
  $("#filtersBody").addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset.num) { const v = el.value.trim(); filters[el.dataset.num] = v === "" ? null : Number(v); }
    if (el.dataset.range) {
      filters.ratingMin = Number(el.value);
      el.nextElementSibling.textContent = filters.ratingMin ? filters.ratingMin.toFixed(1) + "+" : "Any";
    }
    if (el.dataset.search) {
      const q = fold(el.value);
      $$("#chips-" + el.dataset.search + " .chip").forEach((c) => (c.hidden = q ? !fold(c.dataset.v).includes(q) : !!c.dataset.x && !c.classList.contains("on")));
      return;
    }
    filtersChanged();
  });
  // Wide screens: the filter panel is a permanent sidebar in Browse, and changes apply immediately.
  const docked = () => wideMQ.matches && views.current === "browse";
  let liveTimer;
  function filtersChanged() {
    if (docked()) { clearTimeout(liveTimer); liveTimer = setTimeout(() => render(), 120); }
    else updateShowButton();
  }
  function layout() {
    document.body.classList.toggle("wide", wideMQ.matches);
    const dock = docked() && !!catalog;
    document.body.classList.toggle("docked", dock);
    const panel = $("#sheetFilters");
    if (dock) {
      if (stack.includes("sheetFilters")) closeSheet("sheetFilters", true);
      buildFilters(); panel.hidden = false;
    } else if (!stack.includes("sheetFilters")) panel.hidden = true;
  }
  wideMQ.addEventListener("change", layout);

  function updateShowButton() {
    const words = searchWords(filters.q);
    let n = 0; for (const t of catalog.titles) if (hit(t, words) && matches(t)) n++;
    $("#btnShow").textContent = `Show ${n.toLocaleString()} result${n === 1 ? "" : "s"}`;
  }
  $("#btnReset").onclick = () => {
    const keep = { q: filters.q, sort: filters.sort, dir: filters.dir };
    filters = Object.assign(DEFAULT_FILTERS(), keep);
    buildFilters(); filtersChanged();
  };
  $("#btnFilters").onclick = () => { if (docked()) return; buildFilters(); updateShowButton(); openSheet("sheetFilters"); };

  // quick chips
  const QUICK = {
    all: () => { filters.types = []; filters.watched = "any"; filters.mine = "any"; },
    movie: () => { filters.types = ["movie"]; },
    tv: () => { filters.types = ["tvSeries", "tvMiniSeries"]; },
    unwatched: () => { filters.watched = "no"; },
    watched: () => { filters.watched = "yes"; },
    rated: () => { filters.mine = "rated"; },
  };
  $("#quick").addEventListener("click", (e) => {
    const b = e.target.closest("[data-quick]"); if (!b) return;
    const k = b.dataset.quick;
    if (views.current !== "browse") {
      const S = state();
      S.chip = S.chip === k ? "all" : k;
    } else if (b.classList.contains("on") && k !== "all") {           // toggle off
      if (k === "movie" || k === "tv") filters.types = [];
      if (k === "watched" || k === "unwatched") filters.watched = "any";
      if (k === "rated") filters.mine = "any";
    } else QUICK[k]();
    render();
  });
  function syncQuick() {
    const ty = filters.types.slice().sort().join();
    const on = {
      movie: ty === "movie", tv: ty === "tvMiniSeries,tvSeries", watched: filters.watched === "yes",
      unwatched: filters.watched === "no", rated: filters.mine === "rated",
    };
    on.all = !ty && filters.watched === "any" && filters.mine === "any";
    $$("#quick [data-quick]").forEach((b) => b.classList.toggle("on", !!on[b.dataset.quick]));
  }

  // ------------------------------------------------------------------ detail sheet
  function openDetail(id) {
    const t = lookup(id); if (!t) return;
    openId = id;
    renderDetail(t);
    openSheet("sheetDetail");
    $("#detailBody").scrollTop = 0;
    fillOverview(t);
  }

  function fillOverview(t) {
    overviewFor(t).then((txt) => {
      if (openId !== t.id) return;
      const o = $("#overview"); if (!o) return;
      o.classList.remove("loading");
      o.textContent = txt || "No overview available.";
    });
  }

  function renderDetail(t) {
    const u = user[t.id] || {};
    const c = certOf(t);
    let certLine = t.upcoming ? "Not rated yet" : "Not available";
    if (c) {
      certLine = `<b>${esc(c.value)}</b> · ${esc(BOARDS[c.cc] || regionNames(c.cc))} (${flag(c.cc)} ${esc(c.cc)})`;
      if (t.country && c.cc !== t.country) certLine += `<br><span>No ${esc(regionNames(t.country))} rating — showing ${esc(regionNames(c.cc))}'s</span>`;
    }
    const genres = genresOf(t).join(", ");
    const facts = [
      [TYPE_LABEL[t.type], [t.upcoming ? "" : yearText(t), t.runtime ? `${t.runtime} min${isSeries(t) ? "/ep" : ""}` : ""].filter(Boolean).join(" · ")],
      t.upcoming ? ["Release", `<b>${esc(fmtDate(t.date, { weekday: "short", day: "numeric", month: "short", year: "numeric" }))}</b> · ${countdown(t)}`]
        : t.rating != null ? ["IMDb", `<b style="color:var(--accent)">★ ${t.rating.toFixed(1)}</b> · ${t.votes.toLocaleString()} votes`]
        : ["IMDb", "Not in the current catalog (fewer votes than the threshold)"],
      ["Region", t.country ? `${flag(t.country)} ${esc(t.region)}${t.region !== regionNames(t.country) ? ` · ${esc(regionNames(t.country))}` : ""}` : "Unknown"],
      ["Language", t.lang ? esc(langNames(t.lang)) : "—"],
      ["Genres", esc(genres) || "—"],
      ["Age rating", certLine],
    ];
    const listBtn = `<button class="listbtn${u.l ? " on" : ""}" id="btnList">${u.l ? "✓ On my watchlist · tap to remove" : "🔖 Add to watchlist"}</button>`;
    let actions;
    if (t.upcoming) {
      actions = `<div class="dsection">${listBtn}
        <p class="note">You can rate it and mark it watched once it's released.</p></div>`;
    } else {
      const stars = Array.from({ length: 10 }, (_, i) => i + 1)
        .map((n) => `<button data-rate="${n}" class="${u.r === n ? "on" : u.r && n < u.r ? "lit" : ""}">${n}</button>`).join("");
      actions = `
      <div class="dsection"><h4>My rating ${u.r ? `<button class="linkbtn" data-rate="0" style="float:right;text-transform:none">Clear</button>` : ""}</h4>
        <div class="stars">${stars}</div></div>
      <div class="dsection"><h4>Watched</h4><div class="watchrow">
        <button class="watchbtn${u.w ? " on" : ""}" id="btnWatched">${u.w ? "✓ Watched" : "Mark as watched"}</button>
        ${u.w ? `<input type="date" id="watchDate" value="${esc(u.d || "")}" max="${today()}" aria-label="Watched on">` : ""}
      </div>${u.w ? "" : listBtn}</div>`;
    }
    const imdbId = t.imdb || (/^tt\d+$/.test(t.id) ? t.id : null);
    const tmdbLink = t.tmdb ? `https://www.themoviedb.org/movie/${t.tmdb}`
      : imdbId ? `https://www.themoviedb.org/redirect?external_source=imdb_id&external_id=${imdbId}` : null;
    $("#detailBody").innerHTML = `
      <div class="dtop">${posterHTML(t, "w342")}
        <div style="min-width:0">
          <h2>${esc(t.title)}</h2>
          ${t.orig ? `<div class="orig">${esc(t.orig)}</div>` : ""}
          <div class="facts">${facts.map(([k, v], i) => `<div>${i === 0 ? `<b>${k}</b>${v ? ` · ${v}` : ""}` : `${k}: ${v}`}</div>`).join("")}</div>
        </div></div>
      <p class="overview loading" id="overview">Loading overview…</p>
      ${actions}
      <div class="links">
        ${imdbId ? `<a href="https://www.imdb.com/title/${imdbId}/" target="_blank" rel="noopener">IMDb ↗</a>` : ""}
        ${tmdbLink ? `<a href="${tmdbLink}" target="_blank" rel="noopener">TMDB ↗</a>` : ""}
      </div>`;
  }

  function setUser(id, patch) {
    const t = lookup(id);
    const cur = Object.assign({}, user[id], patch, { u: Date.now() });
    if (t && !t.stub) cur.s = snapshot(t);
    if (!cur.r) delete cur.r;
    if (!cur.w) { delete cur.w; delete cur.d; }
    if (!cur.l) { delete cur.l; delete cur.la; }
    if (!cur.r && !cur.w && !cur.l) delete user[id]; else user[id] = cur;
    saveUser();
    refreshCard(id);
    updateCounts();
  }

  $("#detailBody").addEventListener("click", (e) => {
    const t = lookup(openId); if (!t) return;
    const r = e.target.closest("[data-rate]");
    if (r) {
      const n = Number(r.dataset.rate);
      setUser(t.id, { r: n && user[t.id]?.r !== n ? n : 0 });
      toast(user[t.id]?.r ? `Rated ${n}/10` : "Rating cleared");
    } else if (e.target.closest("#btnWatched")) {
      const w = !user[t.id]?.w;
      const wasListed = !!user[t.id]?.l;
      setUser(t.id, w ? { w, d: today(), l: false } : { w: false });
      toast(w ? (wasListed ? "Marked as watched · removed from watchlist" : "Marked as watched") : "Marked as not watched");
    } else if (e.target.closest("#btnList")) {
      const l = !user[t.id]?.l;
      setUser(t.id, { l, la: l ? today() : null });
      toast(l ? "Added to watchlist" : "Removed from watchlist");
    } else return;
    const o = $("#overview"), txt = o.textContent, loading = o.classList.contains("loading");
    renderDetail(t);
    if (!loading) { $("#overview").textContent = txt; $("#overview").classList.remove("loading"); }
    else fillOverview(t);
  });
  $("#detailBody").addEventListener("change", (e) => {
    if (e.target.id === "watchDate" && openId) setUser(openId, { w: true, d: e.target.value || null });
  });

  // ------------------------------------------------------------------ menu
  function renderMenu() {
    const vals = Object.values(user);
    const watched = vals.filter((u) => u.w).length, rated = vals.filter((u) => u.r), listed = vals.filter((u) => u.l).length;
    const avg = rated.length ? (rated.reduce((s, u) => s + u.r, 0) / rated.length).toFixed(1) : "—";
    const m = catalog?.meta || {};
    $("#menuBody").innerHTML = `
      <div class="stats">
        <div class="stat"><b>${watched}</b><span>Watched</span></div>
        <div class="stat"><b>${listed}</b><span>Watchlist</span></div>
        <div class="stat"><b>${avg}</b><span>My avg (${rated.length})</span></div>
      </div>
      <p class="note">Ratings, watched flags and your watchlist are stored on this device only. Export a backup regularly, and import it on another device to copy them over.</p>
      <div class="dsection menu-actions">
        <button class="secondary" id="mExport">⬇ Export my data (JSON)</button>
        <button class="secondary" id="mImport">⬆ Import / merge a backup</button>
        <button class="secondary" id="mCatalog">📂 Load a catalog file (titles.json)</button>
      </div>
      <div class="dsection"><h4>Catalog</h4>
        <p class="note">${catalog ? `${catalog.titles.length.toLocaleString()} titles${m.minVotes ? ` with ≥ ${m.minVotes.toLocaleString()} IMDb votes` : ""}${m.generated ? ` · built ${new Date(m.generated).toLocaleString()}` : ""}${m.sample ? " · demo data" : ""}` : "Not loaded"}</p>
        <p class="note">${upcoming && !upcoming.missing ? `${upcoming.items.length.toLocaleString()} upcoming movies (${fmtDate(upcoming.from)} – ${fmtDate(upcoming.to)})` : "Upcoming movies: not available yet"}</p>
        <p class="note">Data: IMDb non-commercial datasets and TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB. Personal, non-commercial use.</p>
      </div>`;
  }
  $("#btnMenu").onclick = () => { renderMenu(); openSheet("sheetMenu"); };
  $("#menuBody").addEventListener("click", (e) => {
    const id = e.target.closest("button")?.id;
    if (id === "mExport") {
      const blob = new Blob([JSON.stringify({ app: "movie-tracker", v: 1, exported: new Date().toISOString(), user }, null, 1)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = `movie-tracker-backup-${today()}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } else if (id === "mImport") $("#fileImport").click();
    else if (id === "mCatalog") $("#fileCatalog").click();
  });

  $("#fileImport").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = ""; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const incoming = data.user || data;
      let n = 0;
      for (const [id, v] of Object.entries(incoming)) {
        if (!/^(tt|tm)\d+$/.test(id) || !v || typeof v !== "object") continue;
        if (!user[id] || (v.u || 0) >= (user[id].u || 0)) { user[id] = v; n++; }  // newest wins
      }
      saveUser(); updateCounts(); render(); renderMenu(); toast(`Imported ${n} entries`);
    } catch (err) { toast("Could not read that backup file"); console.error(err); }
  };
  $("#fileCatalog").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = ""; if (!file) return;
    try { useCatalog(decode(JSON.parse(await file.text()))); closeSheet("sheetMenu"); toast("Catalog loaded"); }
    catch (err) { toast("That file is not a catalog (titles.json)"); console.error(err); }
  };

  // ------------------------------------------------------------------ wiring
  let qTimer;
  $("#q").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state().q = e.target.value; render(); }, 150); });
  $("#sort").onchange = (e) => {
    const S = state();
    S.sort = e.target.value;
    S.dir = ["title", "date"].includes(S.sort) ? "asc" : "desc";
    render();
  };
  $("#sortDir").onclick = () => { const S = state(); S.dir = S.dir === "asc" ? "desc" : "asc"; render(); };
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) setView(b.dataset.view); });
  $("#list").addEventListener("click", (e) => { const c = e.target.closest("[data-id]"); if (c) openDetail(c.dataset.id); });
  $("#pager").addEventListener("click", (e) => { const b = e.target.closest("[data-page]"); if (b && !b.disabled) goToPage(Number(b.dataset.page)); });
  $("#pager").addEventListener("change", (e) => { if (e.target.id === "pageJump") goToPage(Math.round(Number(e.target.value)) || 1); });
  $("#azbar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-az]"); if (!b) return;
    const i = Number(b.dataset.az);
    goToPage(Math.floor(i / pageSize()) + 1, i);
  });
  $("#modes").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]"); if (!b || b.dataset.mode === prefs.mode) return;
    // keep the first visible item on screen when the page size changes
    const firstIndex = (pageOf[views.current] - 1) * pageSize();
    prefs.mode = b.dataset.mode; localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    pageOf[views.current] = Math.floor(firstIndex / pageSize()) + 1;
    render();
  });
  window.addEventListener("storage", (e) => { if (e.key === USER_KEY) { user = loadJSON(USER_KEY, {}); updateCounts(); render(); } });

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
  }

  updateCounts();
  loadCatalog().then((c) => { useCatalog(c); loadUpcoming(); }).catch((e) => {
    console.error(e);
    $("#resultCount").textContent = "No catalog";
    const b = $("#banner");
    b.innerHTML = "No catalog found in <code>data/</code>. <button id='bLoad'>Load a titles.json file</button>.";
    b.hidden = false; $("#bLoad").onclick = () => $("#fileCatalog").click();
  });
})();
