// Live scores proxy for Gridline Sports Hub (Vercel serverless function at /api/scoreboard).
// GET /api/scoreboard?sport=cricket   -> live/upcoming INTERNATIONAL cricket matches
// GET /api/scoreboard?sport=football  -> live/today's football matches across top leagues
// GET /api/scoreboard?sport=f1        -> current F1 race weekend (sessions + live running order)
// GET /api/scoreboard?sport=cricket&view=recent -> finished international matches from the last 7 days
// GET /api/scoreboard?sport=f1&view=header -> ESPN's F1 header feed (second source for live positions)
// GET /api/scoreboard?sport=cricket&view=commentary&league=<seriesId>&event=<matchId> -> recent ball-by-ball plays

const FOOTBALL_LEAGUES = {
  "eng.1": "Premier League",
  "uefa.champions": "Champions League",
  "uefa.europa": "Europa League",
  "esp.1": "La Liga",
  "ger.1": "Bundesliga",
  "ita.1": "Serie A",
  "fra.1": "Ligue 1",
  "usa.1": "MLS"
};

// Domestic / non-full-international cricket is filtered out by name.
const DOMESTIC_PATTERN = new RegExp([
  "ranji", "irani", "duleep", "vijay hazare", "syed mushtaq", "deodhar", "buchi babu",
  "indian premier", "\\bipl\\b", "\\bwpl\\b", "women'?s premier league",
  "big bash", "\\bbbl\\b", "\\bwbbl\\b", "sheffield", "marsh (one-day )?cup",
  "county championship", "county cricket", "vitality blast", "t20 blast", "royal london (one-day )?cup", "the hundred", "metro bank one-day cup",
  "\\bpsl\\b", "pakistan super league", "quaid", "national t20", "president'?s",
  "\\bbpl\\b", "bangladesh premier", "\\bcpl\\b", "caribbean premier",
  "\\bsa20\\b", "\\bilt20\\b", "\\bmlc\\b", "major league cricket", "lanka premier",
  "super smash", "plunket", "ford trophy", "csa (4|t20|one)", "momentum (one[- ]day )?cup",
  "super50", "super 50", "pro50", "nepal premier", "global t20", "abu dhabi t10", "\\bt10\\b",
  "\\bu-?19\\b", "under[- ]?19", "emerging", "franchise", "inter-?provincial",
  "\\b(india|australia|england|pakistan|sri lanka|bangladesh|south africa|new zealand|west indies|afghanistan|ireland|zimbabwe) a\\b"
].join("|"), "i");

const FALLBACK_SERIES = ["8039", "8037", "8040", "21507", "24469"]; // only used if discovery fails
const SERIES_CACHE_MS = 10 * 60 * 1000;
const MAX_SERIES = 25;
let seriesCache = { at: 0, ids: [] };

const isInternational = (...names) => !DOMESTIC_PATTERN.test(names.filter(Boolean).join(" "));

async function fetchJson(url, timeoutMs = 6000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: ctl.signal });
    if (!response.ok) throw new Error(`Score provider returned HTTP ${response.status}`);
    return await response.json();
  } finally { clearTimeout(timer); }
}

// ESPN cricket series IDs change every season, so find the active ones each time.
async function discoverCricketSeries() {
  if (Date.now() - seriesCache.at < SERIES_CACHE_MS && seriesCache.ids.length) return seriesCache.ids;
  try {
    const data = await fetchJson("https://site.api.espn.com/apis/personalized/v2/scoreboard/header?sport=cricket&region=in&tz=UTC");
    const ids = new Map();
    for (const sport of data.sports || []) {
      for (const league of sport.leagues || []) {
        const id = String(league.id || "");
        if (/^\d+$/.test(id) && isInternational(league.name, league.shortName)) ids.set(id, true);
      }
    }
    const list = [...ids.keys()].slice(0, MAX_SERIES);
    if (list.length) { seriesCache = { at: Date.now(), ids: list }; return list; }
  } catch (e) { /* fall through */ }
  return seriesCache.ids.length ? seriesCache.ids : FALLBACK_SERIES;
}

function collect(results, tagger) {
  const events = new Map();
  for (const result of results) {
    if (result.status !== "fulfilled") continue;
    const { key, data } = result.value;
    const tag = tagger(key, data);
    if (!tag) continue;
    for (const event of data.events || []) {
      if (event && event.id) events.set(`${key}:${event.id}`, { ...event, ...tag(event) });
    }
  }
  return [...events.values()].sort((a, b) => new Date(a.date) - new Date(b.date));
}

async function cricket() {
  const ids = await discoverCricketSeries();
  const results = await Promise.allSettled(ids.map(async id => ({
    key: id,
    data: await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/cricket/${id}/scoreboard?limit=100`)
  })));
  if (results.every(r => r.status === "rejected")) throw new Error(results[0].reason?.message || "Score provider unavailable");
  return collect(results, (key, data) => {
    const league = data.leagues?.[0]?.name;
    if (!isInternational(league)) return null;
    return event => isInternational(event.name, event.shortName, event.competitions?.[0]?.series?.summary)
      ? { _league: league || "International cricket", _leagueId: key }
      : { _skip: true };
  }).filter(e => !e._skip);
}


// Finished international matches from the last few days (used by the My Sports "last match" cards).
async function cricketRecent(days = 7) {
  const ids = (await discoverCricketSeries()).slice(0, 8);
  const dates = Array.from({ length: days }, (_, i) => {
    const d = new Date(); d.setUTCDate(d.getUTCDate() - i);
    return d.toISOString().slice(0, 10).replaceAll("-", "");
  });
  const deadline = new Promise(resolve => setTimeout(() => resolve(null), 7500));
  const jobs = ids.flatMap(id => dates.map(date => ({ id, date })));
  const settled = await Promise.all(jobs.map(job => Promise.race([
    fetchJson(`https://site.api.espn.com/apis/site/v2/sports/cricket/${job.id}/scoreboard?dates=${job.date}&limit=100`)
      .then(data => ({ key: job.id, data })).catch(() => null),
    deadline
  ])));
  const results = settled.filter(Boolean).map(value => ({ status: "fulfilled", value }));
  if (!results.length) throw new Error("Score provider unavailable");
  return collect(results, (key, data) => {
    const league = data.leagues?.[0]?.name;
    if (!isInternational(league)) return null;
    return event => isInternational(event.name, event.shortName, event.competitions?.[0]?.series?.summary)
      ? { _league: league || "International cricket", _leagueId: key } : { _skip: true };
  }).filter(e => !e._skip && e.competitions?.[0]?.status?.type?.state === "post");
}

async function football() {
  const slugs = Object.keys(FOOTBALL_LEAGUES);
  const results = await Promise.allSettled(slugs.map(async slug => ({
    key: slug,
    data: await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?limit=100`)
  })));
  if (results.every(r => r.status === "rejected")) throw new Error(results[0].reason?.message || "Score provider unavailable");
  return collect(results, key => () => ({ _league: FOOTBALL_LEAGUES[key] }));
}

// F1: ESPN's racing scoreboard (race weekends with sessions and, when live, running order)
async function f1() {
  const data = await fetchJson("https://site.api.espn.com/apis/site/v2/sports/racing/f1/scoreboard");
  return data.events || [];
}


async function getJson(url, headers = {}, timeoutMs = 6000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: ctl.signal });
    let json = null;
    try { json = await r.json(); } catch (e) { /* not JSON */ }
    return { ok: r.ok, status: r.status, json };
  } finally { clearTimeout(timer); }
}

// ESPN's play-by-play feed exposes deliveries by innings and paginates oldest-first.
// Fetch the final page for long innings so the UI gets recent overs without downloading the full match.
async function espnInningsPlays(league, event, inn, attempts) {
  const loadPage = async page => {
    const url = `https://site.api.espn.com/apis/site/v2/sports/cricket/${league}/playbyplay?event=${event}&period=${inn}&limit=100&page=${page}`;
    const name = `ESPN play-by-play, innings ${inn}${page > 1 ? ` (page ${page})` : ""}`;
    try {
      const response = await getJson(url, {}, 4500);
      attempts.push({ name, url, status: response.status });
      if (!response.ok) return null;
      return response.json?.commentary || {};
    } catch (error) {
      attempts.push({ name, url, status: 0, note: error.name === "AbortError" ? "timed out" : error.message });
      return null;
    }
  };

  const first = await loadPage(1);
  if (!first) return { items: [], reachable: false, partial: false };
  const pageCount = Number(first.pageCount) || 1;
  if (pageCount <= 1) return { items: first.items || [], reachable: true, partial: false };

  // Pages are oldest-first. Take the whole innings when it is short enough, otherwise the newest 8 pages.
  const MAX_PAGES = 8;
  const fromPage = pageCount <= MAX_PAGES ? 2 : pageCount - MAX_PAGES + 1;
  const wanted = [];
  for (let page = fromPage; page <= pageCount; page++) wanted.push(page);
  const pages = await Promise.all(wanted.map(loadPage));
  const items = (pageCount <= MAX_PAGES ? (first.items || []) : []).concat(...pages.map(pg => (pg && pg.items) || []));
  return { items, reachable: true, partial: pageCount > MAX_PAGES || pages.some(pg => !pg) };
}

async function cricketPlays(league, event) {
  const attempts = [];
  const innings = await Promise.all([1, 2, 3, 4].map(inn => espnInningsPlays(league, event, inn, attempts)));
  if (!innings.some(result => result.reachable)) {
    const err = new Error("ESPN didn’t answer the play-by-play request");
    err.attempts = attempts;
    throw err;
  }
  const seen = new Set();
  const items = innings.flatMap(result => result.items).filter(play => {
    const key = `${play.period ?? ""}-${play.sequence ?? play.id ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { items, count: items.length, source: "espn", partial: innings.some(result => result.partial), attempts };
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const { sport, view, league, event } = req.query;
  if (sport !== "cricket" && sport !== "football" && sport !== "f1") {
    return res.status(400).json({ error: "Unsupported sport" });
  }
  if (sport === "cricket" && view === "recent") {
    try {
      const events = await cricketRecent();
      res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=1200");
      return res.status(200).json({ events });
    } catch (error) {
      return res.status(502).json({ error: error.message || "Unable to reach the score provider" });
    }
  }
  if (sport === "f1" && view === "header") {
    // ESPN's "header" feed is a second place F1 live positions can show up.
    try {
      const data = await fetchJson("https://site.web.api.espn.com/apis/personalized/v2/scoreboard/header?sport=racing&league=f1");
      res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=30");
      return res.status(200).json(data);
    } catch (error) {
      return res.status(502).json({ error: error.message || "Unable to reach the score provider" });
    }
  }
  if (view === "commentary") {
    if (sport !== "cricket" || !/^[A-Za-z0-9._-]+$/.test(league || "") || !/^\d+$/.test(event || "")) {
      return res.status(400).json({ error: "Invalid commentary request" });
    }
    try {
      const data = await cricketPlays(league, event);
      res.setHeader("Cache-Control", "public, s-maxage=5, stale-while-revalidate=10");
      return res.status(200).json(data);
    } catch (error) {
      return res.status(502).json({ error: error.message || "Unable to reach the score provider", attempts: error.attempts || [] });
    }
  }
  try {
    const events = sport === "cricket" ? await cricket() : sport === "f1" ? await f1() : await football();
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=20");
    return res.status(200).json({ events });
  } catch (error) {
    return res.status(502).json({ error: error.message || "Unable to reach the score provider" });
  }
};
