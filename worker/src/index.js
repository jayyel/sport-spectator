/**
 * Sport Spectator — data Worker
 * Sport Spectator Gol Gala LLC
 *
 * Cron jobs write to KV. The site reads from KV via /api/*.
 * Static assets are served first; anything with no matching file lands here.
 */

const TEAMS = {
  dolphins:   { league: 'nfl',   path: 'football/nfl',              abbr: 'MIA', name: 'Dolphins',    accent: 'dol'  },
  hurricanes: { league: 'ncaaf', path: 'football/college-football', abbr: 'MIA', name: 'Hurricanes',  accent: 'can'  },
  marlins:    { league: 'mlb',   path: 'baseball/mlb',              abbr: 'MIA', name: 'Marlins',     accent: 'mia'  },
  heat:       { league: 'nba',   path: 'basketball/nba',            abbr: 'MIA', name: 'Heat',        accent: 'heat' },
  panthers:   { league: 'nhl',   path: 'hockey/nhl',                abbr: 'FLA', name: 'Panthers',    accent: 'pan'  },
  // espnId: ESPN's soccer endpoints key teams by numeric id, not abbreviation.
  // `teams/mia/schedule` is not a valid soccer path and 403s on every agent.
  intermiami: { league: 'mls',   path: 'soccer/usa.1',              abbr: 'MIA', name: 'Inter Miami', accent: 'imcf', espnId: '20232' },
};

const WIRE_QUERIES = [
  { tag: 'Dolphins',    accent: 'dol',  q: '"Miami Dolphins"' },
  { tag: 'Canes',       accent: 'can',  q: '"Miami Hurricanes" football' },
  { tag: 'Inter Miami', accent: 'imcf', q: '"Inter Miami"' },
  { tag: 'Marlins',     accent: 'mia',  q: '"Miami Marlins"' },
  { tag: 'Heat',        accent: 'heat', q: '"Miami Heat"' },
  { tag: 'Panthers',    accent: 'pan',  q: '"Florida Panthers" NHL' },
  { tag: 'High School', accent: 'cyan', q: 'Miami-Dade high school football OR soccer' },
];

/**
 * ESPN changed its user-agent filter on 2026-08-04 and it runs backwards
 * from the usual one: browser strings and bare custom tokens are refused,
 * while honest client tokens (with a link) and plain curl/requests defaults
 * are allowed. Sending a Chrome string is the one guaranteed 403.
 *
 * We try these in order and cache whichever works, so steady-state is a
 * single request per league.
 */
const AGENTS = [
  'SportSpectator/1.0 (+https://thesportspectator.com)',
  'curl/8.20.0',
  'python-requests/2.32.3',
  'Mozilla/5.0 (compatible; SportSpectator/1.0; +https://thesportspectator.com)',
];

/**
 * The only leagues /api/espn will fetch. Keeping this closed is what stops
 * the route being an open proxy for anything on site.api.espn.com.
 */
const ESPN_PATHS = new Set([
  'football/nfl', 'football/college-football',
  'basketball/nba', 'basketball/mens-college-basketball',
  'hockey/nhl', 'baseball/mlb',
  'soccer/usa.1', 'soccer/eng.1', 'soccer/esp.1', 'soccer/uefa.champions',
]);

async function espnFetch(url, env) {
  const cached = await env.SS.get('espn:ua');
  const order = cached ? [cached, ...AGENTS.filter((a) => a !== cached)] : AGENTS;
  let lastError = 'unknown';

  for (const ua of order) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': ua } });
      if (!res.ok) { lastError = `HTTP ${res.status} (ua: ${ua.slice(0, 24)})`; continue; }

      const ctype = res.headers.get('content-type') || '';
      if (!ctype.includes('json')) {
        lastError = `non-JSON ${ctype} (ua: ${ua.slice(0, 24)})`;
        continue;
      }

      const data = await res.json();
      if (ua !== cached) await env.SS.put('espn:ua', ua);
      return { data, ua };
    } catch (e) {
      lastError = `${e.name}: ${e.message}`.slice(0, 120);
    }
  }
  return { error: lastError };
}

const json = (data, maxAge = 60) =>
  new Response(JSON.stringify(data), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${maxAge}`,
      'access-control-allow-origin': '*',
    },
  });

/* ------------------------------------------------------------------ */
/* Slate — ESPN scoreboards                                            */
/* ------------------------------------------------------------------ */

/**
 * ESPN timestamps are UTC. A 8pm ET kickoff is the next calendar day in
 * UTC, so slicing the ISO string puts games on the wrong date and drops
 * tonight's games out of a UTC-based range. Everything user-facing is
 * therefore computed in America/New_York.
 */
const ET = 'America/New_York';
const etDay = (input) =>
  new Date(input).toLocaleDateString('en-CA', { timeZone: ET });   // YYYY-MM-DD
const etToday = () => etDay(new Date());
const compact = (ymd) => ymd.replace(/-/g, '');
const shiftDays = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function urlsFor(team) {
  // ESPN ignores or mishandles ?dates= ranges on most leagues — NFL returns the
  // current week, MLB a single day, and so on. So the scoreboard is used ONLY
  // for today's live state; the week ahead comes from the season calendar,
  // which uses the per-team schedule endpoint and is reliable.
  return [`https://site.api.espn.com/apis/site/v2/sports/${team.path}/scoreboard`];
}

/**
 * Never throws. Returns { games, error } so a failure is visible
 * in the payload rather than collapsing to a league name.
 */
async function fetchLeague(team, env) {
  let lastError = 'unknown';

  for (const url of urlsFor(team)) {
    const { data, error, ua } = await espnFetch(url, env);
    if (error) { lastError = error; continue; }

    const events = data.events || [];
    const games = events.map((ev) => parseEvent(ev, team)).filter(Boolean);
    // A valid response with no matching games isn't an error — this team
    // simply isn't playing in the window.
    return { games, error: null, sawEvents: events.length, ua };
  }

  return { games: [], error: lastError, sawEvents: 0 };
}

function parseEvent(ev, team) {
  const comp = ev.competitions?.[0];
  if (!comp) return null;

  const cs = comp.competitors || [];
  const home = cs.find((c) => c.homeAway === 'home');
  const away = cs.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;

  // Match on abbreviation, then fall back to name — ESPN is inconsistent
  // about abbreviations in soccer and college feeds.
  const matches = (c) => {
    const t = c.team || {};
    if (t.abbreviation === team.abbr) return true;
    const names = [t.displayName, t.shortDisplayName, t.name, t.location]
      .filter(Boolean).map((s) => s.toLowerCase());
    return names.some((n) => n.includes(team.name.toLowerCase()));
  };
  if (!cs.some(matches)) return null;

  const status = comp.status?.type || {};
  const side = (c) => ({
    abbr:   c.team?.abbreviation || (c.team?.shortDisplayName || '').slice(0, 3).toUpperCase(),
    name:   c.team?.shortDisplayName || c.team?.name || '',
    score:  c.score ?? null,
    record: c.records?.[0]?.summary || '',
    isMine: matches(c),
  });

  return {
    id: ev.id,
    league: team.league,
    leagueLabel: { nfl:'NFL', ncaaf:'NCAA', mlb:'MLB', nba:'NBA', nhl:'NHL', mls:'MLS' }[team.league],
    accent: team.accent,
    start: ev.date,
    day: etDay(ev.date),
    state: status.state,                 // pre | in | post
    statusDetail: status.shortDetail || '',
    network: comp.broadcasts?.[0]?.names?.[0] || '',
    venue: comp.venue?.fullName || '',
    away: side(away),
    home: side(home),
  };
}

/**
 * The row is assembled from two sources, because neither alone is enough:
 *
 *   calendar  — the week's fixtures. Built from ESPN's per-team schedule
 *               endpoint, which reliably returns a whole season.
 *   scoreboard — today only, for live state, scores and records.
 *
 * Calendar entries are the base; anything the scoreboard also knows about
 * gets overlaid on top, so a game in progress shows its real score.
 */
/**
 * Walk the scoreboard one day at a time for a single team.
 *
 * ESPN mishandles ?dates= RANGES, but a single ?dates=YYYYMMDD is honoured,
 * so this is a reliable way to see the week ahead without touching the
 * season endpoint. It costs one request per day, so it only runs for a team
 * the calendar has nothing for in the window — which is exactly the case
 * that used to fail silently: a broken schedule URL, a new season, or a
 * playoff round that isn't on the season endpoint yet.
 */
async function sweepTeam(key, team, days, env) {
  const out = [];
  for (const ymd of days) {
    const url = `https://site.api.espn.com/apis/site/v2/sports/${team.path}`
              + `/scoreboard?dates=${compact(ymd)}`;
    const { data, error } = await espnFetch(url, env);
    if (error) continue;
    for (const ev of data.events || []) {
      const g = parseEvent(ev, team);
      if (g) out.push({ ...g, teamKey: key });
    }
  }
  return out;
}

async function buildSlate(env) {
  const today = etToday();
  const end = shiftDays(today, 6);
  const days = Array.from({ length: 7 }, (_, i) => shiftDays(today, i));
  const inWindow = (g) => g.day >= today && g.day <= end;

  // Schedule for the next seven days, from the calendar.
  let cal = null;
  try { cal = JSON.parse((await env.SS.get('calendar')) || 'null'); } catch {}
  if (!cal || !cal.byMonth || !Object.keys(cal.byMonth).length) cal = await buildCalendar(env);

  const scheduled = Object.values(cal.byMonth || {}).flat().filter(inWindow);

  // Today's scoreboards, for anything live or already final.
  const keys = Object.keys(TEAMS);
  const boards = await Promise.all(keys.map((k) => fetchLeague(TEAMS[k], env)));

  const errors = {};
  const diagnostics = {};
  const live = new Map();

  boards.forEach((b, i) => {
    if (b.error) errors[keys[i]] = b.error;
    for (const g of b.games) live.set(g.id, { ...g, teamKey: keys[i] });
  });

  // Self-heal. A team with nothing on the calendar for this window gets its
  // week swept straight off the scoreboard, so one bad schedule response
  // can no longer erase a team from the site with no error anywhere.
  const swept = new Map();
  const healed = [];
  for (const k of keys) {
    if (scheduled.some((g) => g.teamKey === k)) continue;
    const found = (await sweepTeam(k, TEAMS[k], days, env)).filter(inWindow);
    if (found.length) healed.push(k);
    for (const g of found) swept.set(g.id, g);
  }

  keys.forEach((k, i) => {
    diagnostics[k] = {
      scheduled:    scheduled.filter((g) => g.teamKey === k).length,
      onScoreboard: boards[i].games.length,
      swept:        [...swept.values()].filter((g) => g.teamKey === k).length,
    };
  });

  // Merge. Swept games are the floor; the calendar overwrites them with its
  // richer row; today's scoreboard wins on state and score.
  const merged = new Map();
  for (const g of swept.values()) merged.set(g.id, g);
  for (const g of scheduled) {
    const l = live.get(g.id);
    merged.set(g.id, l ? { ...g, ...l, network: l.network || g.network } : g);
  }
  // Anything the scoreboard knows that nothing else did: a game still running
  // from last night, or one played today the calendar never had.
  for (const [id, g] of live) {
    if (!merged.has(id) && (g.state === 'in' || inWindow(g))) merged.set(id, g);
  }

  const games = [...merged.values()]
    .sort((a, b) => {
      if (a.state === 'in' && b.state !== 'in') return -1;
      if (b.state === 'in' && a.state !== 'in') return 1;
      return new Date(a.start) - new Date(b.start);
    })
    .slice(0, 14);

  const payload = {
    updated: new Date().toISOString(),
    window: [today, end],
    errors,
    calendarErrors: cal.errors || {},  // a broken schedule feed is now visible here
    healed,                            // teams rescued by the scoreboard sweep
    diagnostics,
    games,
  };
  await env.SS.put('slate', JSON.stringify(payload));
  return payload;
}

/* ------------------------------------------------------------------ */
/* Live wire — Google News RSS                                         */
/* ------------------------------------------------------------------ */

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/<[^>]+>/g, '').trim();

async function fetchGoogleNews(entry, env) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(entry.q + ' when:3d')}&hl=en-US&gl=US&ceid=US:en`;
  const { text, error } = await rssFetch(url, env);
  if (error) return { items: [], error };

  const blocks = [...text.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 4);
  if (!blocks.length) return { items: [], error: `no <item> in ${text.length}b response` };

  const items = blocks.map((m) => {
    const b = m[1];
    const raw  = decode((b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
    const link = decode((b.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
    const date = decode((b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
    const cut = raw.lastIndexOf(' - ');
    return {
      tag: entry.tag, accent: entry.accent,
      headline: cut > 20 ? raw.slice(0, cut) : raw,
      source:   cut > 20 ? raw.slice(cut + 3) : '',
      link, date,
    };
  }).filter((i) => i.headline);

  return { items, error: null };
}

/** Same user-agent rotation the ESPN calls use — Google refuses some agents too. */
async function rssFetch(url, env) {
  const cached = await env.SS.get('espn:ua');
  const order = cached ? [cached, ...AGENTS.filter((a) => a !== cached)] : AGENTS;
  let lastError = 'unknown';
  for (const ua of order) {
    try {
      const res = await fetch(url, { headers: { 'user-agent': ua } });
      if (!res.ok) { lastError = `HTTP ${res.status} (ua: ${ua.slice(0, 20)})`; continue; }
      return { text: await res.text(), error: null };
    } catch (e) {
      lastError = `${e.name}: ${e.message}`.slice(0, 100);
    }
  }
  return { text: '', error: lastError };
}

/** ESPN's own news feed, used when Google returns nothing. */
async function fetchEspnNews(key, env) {
  const team = TEAMS[key];
  if (!team) return { items: [], error: 'unknown team' };
  const url = `https://site.api.espn.com/apis/site/v2/sports/${team.path}/news?limit=4`;
  const { data, error } = await espnFetch(url, env);
  if (error) return { items: [], error };

  const items = (data.articles || []).slice(0, 3).map((a) => ({
    tag: team.name,
    accent: team.accent,
    headline: a.headline || a.description || '',
    source: 'ESPN',
    link: a.links?.web?.href || '',
    date: a.published || '',
  })).filter((i) => i.headline && i.link);

  return { items, error: null };
}

async function buildWire(env) {
  const errors = {};
  const lists = [];

  for (const entry of WIRE_QUERIES) {
    const { items, error } = await fetchGoogleNews(entry, env);
    if (error) errors[entry.tag] = error;
    if (items.length) lists.push(items);
  }

  // Nothing from Google at all — fall back to ESPN so the ticker isn't dead.
  if (!lists.length) {
    errors._fallback = 'google returned nothing; used ESPN news';
    for (const key of Object.keys(TEAMS)) {
      const { items, error } = await fetchEspnNews(key, env);
      if (error) errors[`espn:${key}`] = error;
      if (items.length) lists.push(items);
    }
  }

  // Round-robin so one team can't flood the ticker.
  const wire = [];
  for (let i = 0; i < 4; i++) for (const list of lists) if (list[i]) wire.push(list[i]);

  const seen = new Set();
  const items = wire.filter((it) => {
    const k = it.headline.toLowerCase().replace(/[^a-z0-9 ]/g, '').slice(0, 60);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 14);

  const payload = { updated: new Date().toISOString(), errors, items };
  await env.SS.put('wire', JSON.stringify(payload));
  return payload;
}

/* ------------------------------------------------------------------ */
/* Newsletter — beehiiv                                                */
/* ------------------------------------------------------------------ */

async function subscribe(request, env) {
  if (!env.BEEHIIV_API_KEY || !env.BEEHIIV_PUB_ID) {
    return json({ error: 'newsletter not configured' }, 0);
  }
  let email;
  try { ({ email } = await request.json()); } catch { return json({ error: 'bad body' }, 0); }
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return new Response(JSON.stringify({ error: 'invalid email' }), { status: 400 });
  }

  const res = await fetch(`https://api.beehiiv.com/v2/publications/${env.BEEHIIV_PUB_ID}/subscriptions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${env.BEEHIIV_API_KEY}`,
    },
    body: JSON.stringify({
      email,
      reactivate_existing: false,
      send_welcome_email: true,
      utm_source: 'thesportspectator.com',
    }),
  });

  if (!res.ok) return new Response(JSON.stringify({ error: 'upstream' }), { status: 502 });
  return json({ ok: true }, 0);
}


/* ------------------------------------------------------------------ */
/* Calendar — full-season schedules                                    */
/* ------------------------------------------------------------------ */

/**
 * The team schedule endpoint returns a whole season in one request, which
 * is far cheaper than walking the scoreboard day by day. Basketball and
 * hockey seasons straddle two calendar years, so those are fetched twice
 * and merged, then everything is filtered to the current calendar year.
 */
// Derived from the current year rather than written down, so this keeps
// working after New Year without an edit. Basketball and hockey seasons
// straddle two calendar years, so those pull the next season as well.
const seasonsFor = (league) => {
  const y = +etToday().slice(0, 4);
  return ['nba', 'nhl'].includes(league) ? [y, y + 1] : [y];
};

async function fetchSeason(key, team, season, env) {
  const ref = team.espnId || team.abbr.toLowerCase();
  const url = `https://site.api.espn.com/apis/site/v2/sports/${team.path}/teams/`
            + `${ref}/schedule?season=${season}`;
  const { data, error } = await espnFetch(url, env);
  if (error) return { games: [], error };

  const games = (data.events || []).map((ev) => {
    const comp = ev.competitions?.[0];
    if (!comp) return null;
    const cs = comp.competitors || [];
    const home = cs.find((c) => c.homeAway === 'home');
    const away = cs.find((c) => c.homeAway === 'away');
    if (!home || !away) return null;

    const mine = (c) => {
      const t = c.team || {};
      if (t.abbreviation === team.abbr) return true;
      const names = [t.displayName, t.shortDisplayName, t.name, t.location]
        .filter(Boolean).map((s) => s.toLowerCase());
      return names.some((n) => n.includes(team.name.toLowerCase()));
    };
    const side = (c) => ({
      abbr: c.team?.abbreviation || '',
      name: c.team?.shortDisplayName || c.team?.displayName || '',
      score: (typeof c.score === 'object' ? (c.score?.displayValue ?? c.score?.value) : c.score) ?? null,
      record: c.records?.[0]?.summary || c.record?.[0]?.displayValue || '',
      isMine: mine(c),
    });

    const status = comp.status?.type || {};
    return {
      id: ev.id,
      teamKey: key,
      accent: team.accent,
      leagueLabel: { nfl:'NFL', ncaaf:'NCAA', mlb:'MLB', nba:'NBA', nhl:'NHL', mls:'MLS' }[team.league],
      start: ev.date,
      day: etDay(ev.date),
      state: status.state || 'pre',
      statusDetail: status.shortDetail || '',
      network: comp.broadcasts?.[0]?.media?.shortName || comp.broadcasts?.[0]?.names?.[0] || '',
      venue: comp.venue?.fullName || '',
      home: side(home),
      away: side(away),
    };
  }).filter(Boolean);

  return { games, error: null };
}

async function buildCalendar(env) {
  const errors = {};
  let games = [];

  // Sequential rather than parallel: keeps well inside the subrequest cap.
  for (const key of Object.keys(TEAMS)) {
    const team = TEAMS[key];
    for (const season of seasonsFor(team.league)) {
      const { games: g, error } = await fetchSeason(key, team, season, env);
      if (error) errors[`${key}:${season}`] = error;
      games = games.concat(g);
    }
  }

  // Tracks the current year instead of a hardcoded one, so the calendar
  // doesn't empty itself on January 1.
  const year = etToday().slice(0, 4);
  const seen = new Set();
  games = games
    .filter((g) => g.day.startsWith(year))
    .filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)))
    .sort((a, b) => new Date(a.start) - new Date(b.start));

  const byMonth = {};
  for (const g of games) (byMonth[g.day.slice(0, 7)] ||= []).push(g);

  const payload = { updated: new Date().toISOString(), count: games.length, errors, byMonth };
  await env.SS.put('calendar', JSON.stringify(payload));
  return payload;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    const read = async (key, fallback, maxAge) =>
      json(JSON.parse((await env.SS.get(key)) || fallback), maxAge);
    const auth = () => searchParams.get('key') === env.ADMIN_KEY;

    switch (pathname) {
      case '/api/slate':          return read('slate', '{"games":[]}', 45);
      case '/api/wire':           return read('wire', '{"items":[]}', 300);
      case '/api/games-of-week':  return read('gow:current', '{"games":[]}', 900);

      /* Scoreboard relay for the weekly games-of-week job.
         ESPN refuses GitHub's runners outright, but it answers this Worker
         from Cloudflare's network every few minutes. Rather than hand the
         job an API key, the route is open and narrow: one scoreboard, one
         league off the list above, one YYYYMMDD date. It cannot be aimed
         anywhere else, and it returns only the events. */
      case '/api/espn': {
        const path = searchParams.get('path') || '';
        const date = searchParams.get('date') || '';
        if (!ESPN_PATHS.has(path))  return json({ error: 'unknown league path' }, 0);
        if (!/^\d{8}$/.test(date))  return json({ error: 'date must be YYYYMMDD' }, 0);

        const { data, error } = await espnFetch(
          `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${date}`,
          env,
        );
        if (error) return json({ error }, 0);
        return json({ events: data.events || [] }, 900);
      }
      case '/api/calendar':       return read('calendar', '{"byMonth":{}}', 1800);

      case '/api/calendar/refresh': {
        if (!auth()) return new Response('nope', { status: 403 });
        const cal = await buildCalendar(env);
        return json({ ok: true, count: cal.count, errors: cal.errors }, 0);
      }
      case '/api/subscribe':      return subscribe(request, env);

      /**
       * Raw upstream response for one league, so a failure can be read
       * directly instead of inferred. /api/debug?key=...&league=marlins
       */
      case '/api/debug': {
        if (!auth()) return new Response('nope', { status: 403 });
        const key = searchParams.get('league') || 'marlins';
        const team = TEAMS[key];
        if (!team) return json({ error: 'unknown league', valid: Object.keys(TEAMS) }, 0);

        // Both upstream URLs, not just the scoreboard. The calendar is built
        // from the schedule endpoint, so testing only the scoreboard hid a
        // permanently broken schedule URL for weeks.
        const ref = team.espnId || team.abbr.toLowerCase();
        const targets = {
          scoreboard: urlsFor(team)[0],
          schedule: `https://site.api.espn.com/apis/site/v2/sports/${team.path}`
                  + `/teams/${ref}/schedule?season=${etToday().slice(0, 4)}`,
        };

        const out = {};
        for (const [label, url] of Object.entries(targets)) {
          const tried = [];
          for (const ua of AGENTS) {
            try {
              const res = await fetch(url, { headers: { 'user-agent': ua } });
              const ctype = res.headers.get('content-type') || '';
              let events = null;
              if (res.ok && ctype.includes('json')) {
                try { events = ((await res.json()).events || []).length; } catch {}
              }
              tried.push({ ua, status: res.status, contentType: ctype, events });
            } catch (e) {
              tried.push({ ua, threw: `${e.name}: ${e.message}`.slice(0, 100) });
            }
          }
          out[label] = { url, tried };
        }
        return json({ cachedAgent: await env.SS.get('espn:ua'), ...out }, 0);
      }

      case '/api/wire/debug': {
        if (!auth()) return new Response('nope', { status: 403 });
        const entry = WIRE_QUERIES[0];
        const url = `https://news.google.com/rss/search?q=${encodeURIComponent(entry.q + ' when:3d')}&hl=en-US&gl=US&ceid=US:en`;
        const tried = [];
        for (const ua of AGENTS) {
          try {
            const r = await fetch(url, { headers: { 'user-agent': ua } });
            const body = await r.text();
            tried.push({ ua, status: r.status, length: body.length, items: (body.match(/<item>/g) || []).length, preview: body.slice(0, 200) });
          } catch (e) { tried.push({ ua, threw: `${e.name}: ${e.message}`.slice(0, 90) }); }
        }
        return json({ url, tried }, 0);
      }

      case '/api/refresh': {
        if (!auth()) return new Response('nope', { status: 403 });
        const slate = await buildSlate(env);
        const wire = await buildWire(env);
        return json({ ok: true, games: slate.games.length, slateErrors: slate.errors, wireItems: wire.items.length, wireErrors: wire.errors }, 0);
      }

      default:
        return new Response('Sport Spectator API', { status: 404 });
    }
  },

  async scheduled(event, env, ctx) {
    const t = new Date(event.scheduledTime);
    const jobs = [buildSlate(env)];
    if (t.getUTCMinutes() % 15 === 0) jobs.push(buildWire(env));
    // Kickoff times and TV assignments are announced week to week, and the
    // slate is built from this, so refresh it every six hours.
    if (t.getUTCHours() % 6 === 3 && t.getUTCMinutes() === 0) jobs.push(buildCalendar(env));
    ctx.waitUntil(Promise.allSettled(jobs));
  },
};
