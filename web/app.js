/* Movie & TV Tracker — vanilla JS, no build step.
 * Catalog: data/titles.json (built by etl/build_catalog.py); falls back to data/sample.json.
 * User data (my rating, watched, watched date) lives in localStorage, separate from the catalog.
 */
(() => {
  "use strict";

  const USER_KEY = "mt.user.v1";
  const FILTER_KEY = "mt.filters.v1";
  const PAGE = 50;
  const POSTER = "https://image.tmdb.org/t/p/";
  const TYPE_LABEL = { movie: "Movie", tvSeries: "Series", tvMiniSeries: "Mini-series" };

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
  let catalog = null;       // { meta, titles: [...], genres, certs, overviews?, shards }
  let byId = new Map();
  let user = loadJSON(USER_KEY, {});
  const DEFAULT_FILTERS = () => ({
    q: "", types: [], regions: [], genres: [], genreMode: "any", yearMin: null, yearMax: null,
    ratingMin: 0, votesMin: 0, runtimeMin: null, runtimeMax: null, certs: [],
    watched: "any", mine: "any", sort: "rating", dir: "desc",
  });
  let filters = Object.assign(DEFAULT_FILTERS(), loadJSON(FILTER_KEY, {}));
  let results = [];
  let shown = 0;
  let openId = null;
  const shardCache = new Map();

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const fmtVotes = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? Math.round(n / 1e3) + "K" : String(n);
  const flag = (cc) => cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : "";
  const today = () => new Date().toISOString().slice(0, 10);

  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v && typeof v === "object" ? v : fallback; } catch { return fallback; }
  }
  function saveUser() { localStorage.setItem(USER_KEY, JSON.stringify(user)); }
  function saveFilters() { localStorage.setItem(FILTER_KEY, JSON.stringify(filters)); }
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 2600);
  }

  // ------------------------------------------------------------------ catalog
  function decode(raw) {
    if (!raw || !Array.isArray(raw.rows) || !Array.isArray(raw.fields)) throw new Error("Not a catalog file");
    const f = Object.fromEntries(raw.fields.map((n, i) => [n, i]));
    const certs = (raw.certs || []).map((c) => { const i = c.indexOf(":"); return { cc: c.slice(0, i), value: c.slice(i + 1), key: c }; });
    const titles = raw.rows.map((r) => {
      const num = r[f.id];
      const id = "tt" + String(num).padStart(7, "0");
      const country = r[f.country] == null ? null : raw.countries[r[f.country]];
      const lang = r[f.lang] == null ? null : raw.langs[r[f.lang]];
      const t = {
        id, num, type: raw.types[r[f.type]], title: r[f.title], orig: r[f.orig], year: r[f.year], end: r[f.end],
        runtime: r[f.runtime], genres: r[f.genres] || [], rating: r[f.rating], votes: r[f.votes],
        country, lang, cert: r[f.cert], poster: r[f.poster],
      };
      t.region = regionOf(country, lang);
      t.search = fold(t.title + (t.orig ? " " + t.orig : ""));
      return t;
    });
    return { meta: { generated: raw.generated, minVotes: raw.minVotes, sample: !!raw.sample }, titles,
      genres: raw.genres || [], certs, overviews: raw.overviews || null, shards: raw.shards || 64 };
  }

  function regionOf(cc, lang) {
    if (!cc) return "Unknown";
    if (cc === "US") return "Hollywood (US)";
    if (cc === "IN") return INDIAN[lang] || "India (other)";
    return regionNames(cc);
  }

  async function loadCatalog() {
    for (const url of ["data/titles.json", "data/sample.json"]) {
      try {
        const res = await fetch(url, { cache: "no-cache" });
        if (!res.ok) continue;
        return decode(await res.json());
      } catch (e) { console.warn("catalog", url, e); }
    }
    throw new Error("No catalog found");
  }

  function useCatalog(c) {
    catalog = c;
    byId = new Map(c.titles.map((t) => [t.id, t]));
    buildFilters();
    apply();
    const b = $("#banner");
    if (c.meta.sample) {
      b.innerHTML = "Showing a small <b>demo catalog</b>. Build the real one with <code>etl/build_catalog.py</code> " +
        "(see README) or <button id='bLoad'>load a titles.json file</button>.";
      b.hidden = false;
      $("#bLoad").onclick = () => $("#fileCatalog").click();
    } else b.hidden = true;
  }

  async function overviewFor(t) {
    if (catalog.overviews) return catalog.overviews[t.num] || "";
    const shard = String(t.num % catalog.shards).padStart(2, "0");
    if (!shardCache.has(shard)) {
      shardCache.set(shard, fetch(`data/details/${shard}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
    }
    return (await shardCache.get(shard))[t.num] || "";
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

  function apply() {
    if (!catalog) return;
    const words = fold(filters.q).split(/\s+/).filter(Boolean);
    results = catalog.titles.filter((t) => (!words.length || words.every((w) => t.search.includes(w))) && matches(t));
    const dir = filters.dir === "asc" ? 1 : -1;
    const key = {
      rating: (t) => t.rating * 1e8 + Math.min(t.votes, 9999999), // rating, then votes
      votes: (t) => t.votes,
      year: (t) => t.year || 0,
      my: (t) => (user[t.id]?.r || 0) * 100 + t.rating,
      watched: (t) => (user[t.id]?.w ? Date.parse(user[t.id].d || "1970-01-01") || 1 : 0),
    }[filters.sort];
    if (key) results.sort((a, b) => dir * (key(a) - key(b)));
    else results.sort((a, b) => dir * a.title.localeCompare(b.title));
    shown = 0;
    $("#list").innerHTML = "";
    renderMore();
    $("#empty").hidden = results.length > 0;
    $("#resultCount").textContent = `${results.length.toLocaleString()} title${results.length === 1 ? "" : "s"}`;
    const n = activeFilterCount();
    $("#filterCount").hidden = !n; $("#filterCount").textContent = n;
    $("#sort").value = filters.sort;
    $("#sortDir").textContent = filters.dir === "asc" ? "↑" : "↓";
    syncQuick();
    saveFilters();
  }

  // ------------------------------------------------------------------ rendering
  function posterHTML(t, size) {
    if (t.poster) return `<div class="poster"><img loading="lazy" decoding="async" alt="" src="${POSTER}${size}${esc(t.poster)}" onerror="this.remove()"></div>`;
    const hue = (t.num * 47) % 360;
    const initials = t.title.split(/\s+/).filter((w) => /\w/.test(w)).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
    return `<div class="poster" style="background:linear-gradient(150deg,hsl(${hue} 45% 32%),hsl(${(hue + 40) % 360} 45% 18%))">${esc(initials)}</div>`;
  }

  function yearText(t) {
    if (t.type === "movie" || !t.year) return t.year || "";
    return t.end ? (t.end === t.year ? `${t.year}` : `${t.year}–${t.end}`) : `${t.year}–`;
  }

  function certText(t) {
    if (t.cert == null) return "";
    const c = catalog.certs[t.cert];
    return c ? (c.cc !== t.country ? `${c.value} (${c.cc})` : c.value) : "";
  }

  function cardHTML(t) {
    const u = user[t.id] || {};
    const meta = [yearText(t), TYPE_LABEL[t.type], t.runtime ? `${t.runtime}m` : "",
      t.country ? `${flag(t.country)} ${t.region}` : ""].filter(Boolean).join(" · ");
    const genres = t.genres.slice(0, 3).map((g) => catalog.genres[g]).join(", ");
    const cert = certText(t);
    return `<li class="card" data-id="${t.id}">
      ${posterHTML(t, "w154")}
      <div class="info">
        <h3>${esc(t.title)}</h3>
        <div class="meta">${esc(meta)}</div>
        <div class="meta">${esc(genres)}</div>
        <div class="pills">
          <span class="imdb">★ ${t.rating.toFixed(1)} <small>${fmtVotes(t.votes)}</small></span>
          ${cert ? `<span class="cert">${esc(cert)}</span>` : ""}
          ${u.r ? `<span class="mine">Me ${u.r}</span>` : ""}
          ${u.w ? `<span class="seen">✓ Watched</span>` : ""}
        </div>
      </div></li>`;
  }

  function renderMore() {
    if (shown >= results.length) return;
    const next = results.slice(shown, shown + PAGE);
    $("#list").insertAdjacentHTML("beforeend", next.map(cardHTML).join(""));
    shown += next.length;
  }

  function refreshCard(id) {
    const li = $(`.card[data-id="${id}"]`);
    if (li) li.outerHTML = cardHTML(byId.get(id));
  }

  // ------------------------------------------------------------------ sheets + back button
  const stack = [];
  function openSheet(id) {
    const el = $("#" + id);
    if (!el.hidden) return;
    $$(".sheet").forEach((s) => { if (s.id !== id && !s.hidden) closeSheet(s.id, true); });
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
    if (id === "sheetDetail") openId = null;
    if (id === "sheetFilters") apply();
    if (!fromNav && history.state?.sheet === id) history.back();
  }
  window.addEventListener("popstate", () => { const top = stack[stack.length - 1]; if (top) closeSheet(top, true); });
  $("#scrim").onclick = () => { const top = stack[stack.length - 1]; if (top) closeSheet(top); };
  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-close]");
    if (c) closeSheet(c.closest(".sheet").id);
  });

  // ------------------------------------------------------------------ filters sheet
  function counts(fn) {
    const m = new Map();
    for (const t of catalog.titles) for (const k of [].concat(fn(t))) if (k != null) m.set(k, (m.get(k) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }

  function chipList(name, entries, label, limit) {
    const sel = new Set(filters[name]);
    const all = entries.map(([v, n]) => `<button class="chip${sel.has(v) ? " on" : ""}" data-f="${name}" data-v="${esc(v)}" data-num="${typeof v === "number"}">${esc(label(v))}<small>${n.toLocaleString()}</small></button>`);
    if (!limit || all.length <= limit) return all.join("");
    // keep selected chips visible even when collapsed
    const visible = entries.map(([v], i) => i < limit || sel.has(v));
    return all.map((h, i) => (visible[i] ? h : h.replace('class="chip', 'class="chip extra" hidden data-x="1'))).join("");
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
    updateShowButton();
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
    updateShowButton();
  });
  function updateShowButton() {
    const words = fold(filters.q).split(/\s+/).filter(Boolean);
    let n = 0; for (const t of catalog.titles) if ((!words.length || words.every((w) => t.search.includes(w))) && matches(t)) n++;
    $("#btnShow").textContent = `Show ${n.toLocaleString()} result${n === 1 ? "" : "s"}`;
  }
  $("#btnReset").onclick = () => {
    const keep = { q: filters.q, sort: filters.sort, dir: filters.dir };
    filters = Object.assign(DEFAULT_FILTERS(), keep);
    buildFilters(); updateShowButton();
  };
  $("#btnFilters").onclick = () => { buildFilters(); updateShowButton(); openSheet("sheetFilters"); };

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
    if (b.classList.contains("on") && k !== "all") {           // toggle off
      if (k === "movie" || k === "tv") filters.types = [];
      if (k === "watched" || k === "unwatched") filters.watched = "any";
      if (k === "rated") filters.mine = "any";
    } else QUICK[k]();
    apply(); window.scrollTo({ top: 0 });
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
    const t = byId.get(id); if (!t) return;
    openId = id;
    renderDetail(t);
    openSheet("sheetDetail");
    $("#detailBody").scrollTop = 0;
    overviewFor(t).then((txt) => {
      if (openId !== id) return;
      const o = $("#overview"); o.classList.remove("loading");
      o.textContent = txt || "No overview available.";
    });
  }

  function renderDetail(t) {
    const u = user[t.id] || {};
    const c = t.cert != null ? catalog.certs[t.cert] : null;
    let certLine = "Not available";
    if (c) {
      certLine = `<b>${esc(c.value)}</b> · ${esc(BOARDS[c.cc] || regionNames(c.cc))} (${flag(c.cc)} ${esc(c.cc)})`;
      if (t.country && c.cc !== t.country) certLine += `<br><span>No ${esc(regionNames(t.country))} rating — showing ${esc(regionNames(c.cc))}'s</span>`;
    }
    const genres = t.genres.map((g) => catalog.genres[g]).join(", ");
    const facts = [
      [TYPE_LABEL[t.type], [yearText(t), t.runtime ? `${t.runtime} min${t.type !== "movie" ? "/ep" : ""}` : ""].filter(Boolean).join(" · ")],
      ["IMDb", `<b style="color:var(--accent)">★ ${t.rating.toFixed(1)}</b> · ${t.votes.toLocaleString()} votes`],
      ["Region", t.country ? `${flag(t.country)} ${esc(t.region)}${t.region !== regionNames(t.country) ? ` · ${esc(regionNames(t.country))}` : ""}` : "Unknown"],
      ["Language", t.lang ? esc(langNames(t.lang)) : "—"],
      ["Genres", esc(genres) || "—"],
      ["Age rating", certLine],
    ];
    const stars = Array.from({ length: 10 }, (_, i) => i + 1)
      .map((n) => `<button data-rate="${n}" class="${u.r === n ? "on" : u.r && n < u.r ? "lit" : ""}">${n}</button>`).join("");
    $("#detailBody").innerHTML = `
      <div class="dtop">${posterHTML(t, "w342")}
        <div style="min-width:0">
          <h2>${esc(t.title)}</h2>
          ${t.orig ? `<div class="orig">${esc(t.orig)}</div>` : ""}
          <div class="facts">${facts.map(([k, v]) => `<div>${k === TYPE_LABEL[t.type] ? `<b>${k}</b> · ${v}` : `${k}: ${v}`}</div>`).join("")}</div>
        </div></div>
      <p class="overview loading" id="overview">Loading overview…</p>
      <div class="dsection"><h4>My rating ${u.r ? `<button class="linkbtn" data-rate="0" style="float:right;text-transform:none">Clear</button>` : ""}</h4>
        <div class="stars">${stars}</div></div>
      <div class="dsection"><h4>Watched</h4><div class="watchrow">
        <button class="watchbtn${u.w ? " on" : ""}" id="btnWatched">${u.w ? "✓ Watched" : "Mark as watched"}</button>
        ${u.w ? `<input type="date" id="watchDate" value="${esc(u.d || "")}" max="${today()}" aria-label="Watched on">` : ""}
      </div></div>
      <div class="links">
        <a href="https://www.imdb.com/title/${t.id}/" target="_blank" rel="noopener">IMDb ↗</a>
        <a href="https://www.themoviedb.org/redirect?external_source=imdb_id&external_id=${t.id}" target="_blank" rel="noopener">TMDB ↗</a>
      </div>`;
  }

  function setUser(id, patch) {
    const cur = Object.assign({}, user[id], patch, { u: Date.now() });
    if (!cur.r) delete cur.r;
    if (!cur.w) { delete cur.w; delete cur.d; }
    if (!cur.r && !cur.w) delete user[id]; else user[id] = cur;
    saveUser();
    refreshCard(id);
  }

  $("#detailBody").addEventListener("click", (e) => {
    const t = byId.get(openId); if (!t) return;
    const r = e.target.closest("[data-rate]");
    if (r) {
      const n = Number(r.dataset.rate);
      setUser(t.id, { r: n && user[t.id]?.r !== n ? n : 0 });
      toast(n && user[t.id]?.r ? `Rated ${n}/10` : "Rating cleared");
    } else if (e.target.closest("#btnWatched")) {
      const w = !user[t.id]?.w;
      setUser(t.id, { w, d: w ? today() : null });
      toast(w ? "Marked as watched" : "Marked as not watched");
    } else return;
    const o = $("#overview").textContent, loading = $("#overview").classList.contains("loading");
    renderDetail(t);
    if (!loading) { $("#overview").textContent = o; $("#overview").classList.remove("loading"); }
    else overviewFor(t).then((txt) => { if (openId === t.id) { $("#overview").textContent = txt || "No overview available."; $("#overview").classList.remove("loading"); } });
  });
  $("#detailBody").addEventListener("change", (e) => {
    if (e.target.id === "watchDate" && openId) setUser(openId, { w: true, d: e.target.value || null });
  });

  // ------------------------------------------------------------------ menu
  function renderMenu() {
    const vals = Object.values(user);
    const watched = vals.filter((u) => u.w).length, rated = vals.filter((u) => u.r);
    const avg = rated.length ? (rated.reduce((s, u) => s + u.r, 0) / rated.length).toFixed(1) : "—";
    const m = catalog?.meta || {};
    $("#menuBody").innerHTML = `
      <div class="stats">
        <div class="stat"><b>${watched}</b><span>Watched</span></div>
        <div class="stat"><b>${rated.length}</b><span>Rated</span></div>
        <div class="stat"><b>${avg}</b><span>My avg</span></div>
      </div>
      <p class="note">Ratings and watched flags are stored on this device only. Export a backup regularly, and import it on another device to copy them over.</p>
      <div class="dsection menu-actions">
        <button class="secondary" id="mExport">⬇ Export my data (JSON)</button>
        <button class="secondary" id="mImport">⬆ Import / merge a backup</button>
        <button class="secondary" id="mCatalog">📂 Load a catalog file (titles.json)</button>
      </div>
      <div class="dsection"><h4>Catalog</h4>
        <p class="note">${catalog ? `${catalog.titles.length.toLocaleString()} titles${m.minVotes ? ` with ≥ ${m.minVotes.toLocaleString()} IMDb votes` : ""}${m.generated ? ` · built ${new Date(m.generated).toLocaleString()}` : ""}${m.sample ? " · demo data" : ""}` : "Not loaded"}</p>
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
        if (!/^tt\d+$/.test(id) || typeof v !== "object") continue;
        if (!user[id] || (v.u || 0) >= (user[id].u || 0)) { user[id] = v; n++; }  // newest wins
      }
      saveUser(); apply(); renderMenu(); toast(`Imported ${n} entries`);
    } catch (err) { toast("Could not read that backup file"); console.error(err); }
  };
  $("#fileCatalog").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = ""; if (!file) return;
    try { useCatalog(decode(JSON.parse(await file.text()))); closeSheet("sheetMenu"); toast("Catalog loaded"); }
    catch (err) { toast("That file is not a catalog (titles.json)"); console.error(err); }
  };

  // ------------------------------------------------------------------ wiring
  let qTimer;
  $("#q").value = filters.q;
  $("#q").addEventListener("input", (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { filters.q = e.target.value; apply(); }, 150); });
  $("#sort").onchange = (e) => {
    filters.sort = e.target.value;
    filters.dir = e.target.value === "title" ? "asc" : "desc";
    apply(); window.scrollTo({ top: 0 });
  };
  $("#sortDir").onclick = () => { filters.dir = filters.dir === "asc" ? "desc" : "asc"; apply(); };
  $("#list").addEventListener("click", (e) => { const c = e.target.closest(".card"); if (c) openDetail(c.dataset.id); });
  new IntersectionObserver((es) => { if (es[0].isIntersecting) renderMore(); }, { rootMargin: "800px" }).observe($("#sentinel"));
  window.addEventListener("storage", (e) => { if (e.key === USER_KEY) { user = loadJSON(USER_KEY, {}); apply(); } });

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW", e));
  }

  loadCatalog().then(useCatalog).catch((e) => {
    console.error(e);
    $("#resultCount").textContent = "No catalog";
    const b = $("#banner");
    b.innerHTML = "No catalog found in <code>data/</code>. <button id='bLoad'>Load a titles.json file</button>.";
    b.hidden = false; $("#bLoad").onclick = () => $("#fileCatalog").click();
  });
})();
