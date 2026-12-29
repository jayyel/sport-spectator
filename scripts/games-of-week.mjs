/**
 * Games of the week.
 *
 * Runs weekly. Pulls every nationally televised or ranked fixture in the
 * current Mon–Sun window straight from ESPN, hands that factual list to
 * Claude, and asks only for a ranking and the prose.
 *
 * The split matters: kickoff times, networks, venues and matchups come from
 * ESPN and are assembled by this script. The model never supplies them, so it
 * cannot put a game on the wrong day or invent a broadcaster — the failure
 * mode that made this a manual job in the first place. All it returns is an
 * id, a competition label and a sentence.
 *
 * Writes public/games-of-week.json, which the homepage fetches. Astro copies
 * public/ verbatim, so committing the file is the whole deploy.
 *
 * Env:
 *   ANTHROPIC_API_KEY  required
 *   GOW_OUT            output path (default public/games-of-week.json)
 *   GOW_FIXTURE        serve scoreboards from this JSON instead of ESPN (tests)
 *   GOW_PICKS          use these picks instead of calling the API (tests)
 *   GOW_DRY            print candidates and exit, no API call
 */
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const KEY = process.env.ANTHROPIC_API_KEY;
const OUT = process.env.GOW_OUT || 'public/games-of-week.json';
const FIXTURE = process.env.GOW_FIXTURE;
const DRY = process.env.GOW_DRY === 'true';

/* ── dates, all in America/New_York ──────────────────────────────── */

const ET = 'America/New_York';
const etDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: ET });
const compact = (ymd) => ymd.replace(/-/g, '');
const shift = (ymd, n) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** Monday of the ET week containing `ymd`. */
const mondayOf = (ymd) => {
  const dow = new Date(`${ymd}T12:00:00Z`).getUTCDay();   // 0 Sun … 6 Sat
  return shift(ymd, dow === 0 ? -6 : 1 - dow);
};
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const pretty = (ymd) => `${MONTHS[+ymd.slice(5, 7) - 1]} ${+ymd.slice(8, 10)}`;

const today = etDay(new Date());
const weekStart = mondayOf(today);
const weekEnd = shift(weekStart, 6);
// The note spans the whole week, the way the desk has always written it, but
// a game already played is not a game of the week — scan from today forward.
const scanDays = [];
for (let d = today > weekStart ? today : weekStart; d <= weekEnd; d = shift(d, 1)) scanDays.push(d);

/* ── ESPN ────────────────────────────────────────────────────────── */

const LEAGUES = [
  { path: 'football/nfl',                     label: 'NFL' },
  { path: 'football/college-football',        label: 'NCAA Football' },
  { path: 'basketball/nba',                   label: 'NBA' },
  { path: 'basketball/mens-college-basketball', label: 'NCAA Basketball' },
  { path: 'hockey/nhl',                       label: 'NHL' },
  { path: 'baseball/mlb',                     label: 'MLB' },
  { path: 'soccer/usa.1',                     label: 'MLS' },
  { path: 'soccer/eng.1',                     label: 'Premier League' },
  { path: 'soccer/esp.1',                     label: 'La Liga' },
  { path: 'soccer/uefa.champions',            label: 'Champions League' },
];

/**
 * ESPN refuses browser user-agent strings and bare tokens with a 403, but
 * allows an honest client token with a link. Learned the hard way.
 */
const UA = 'SportSpectator/1.0 (+https://thesportspectator.com)';

/** A national broadcast is the league's own signal that a game is a big one. */
const NATIONAL = [
  'abc', 'cbs', 'nbc', 'fox', 'espn', 'espn2', 'espnu', 'espn+', 'tnt', 'tbs',
  'trutv', 'netflix', 'peacock', 'prime video', 'amazon', 'apple tv', 'usa network',
  'paramount+', 'fs1', 'fs2', 'nfl network', 'nba tv', 'mlb network', 'nhl network',
  'cw', 'btn', 'sec network', 'acc network',
];
const isNational = (net) => {
  const n = (net || '').toLowerCase();
  return !!n && NATIONAL.some((x) => n.includes(x));
};

/** Miami and South Florida — this is a Miami outlet, so these always qualify. */
const HOME = ['miami', 'inter miami', 'florida panthers'];

/** Keyed "<path> <YYYY-MM-DD>" so a test can serve the same shapes ESPN does. */
const fixture = FIXTURE ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : null;

/**
 * Our own Worker relays scoreboards. ESPN refuses GitHub's runners, but it
 * answers the Worker from Cloudflare's network, which is where the rest of
 * the site already gets its scores.
 */
const PROXY = process.env.GOW_PROXY || 'https://thesportspectator.com/api/espn';
let viaProxy = false;

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('json')) throw new Error(`non-JSON ${ctype}`);
  const data = await res.json();
  if (data && data.error) throw new Error(String(data.error).slice(0, 90));
  return data;
}

async function scoreboard(path, ymd) {
  if (fixture) {
    const hit = fixture[`${path} ${ymd}`];
    if (!hit) throw new Error('not in fixture');
    return hit;
  }

  const relay = `${PROXY}?path=${encodeURIComponent(path)}&date=${compact(ymd)}`;
  if (viaProxy) return getJSON(relay);

  try {
    return await getJSON(
      `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${compact(ymd)}`);
  } catch (e) {
    // One direct failure is enough to know. Switch for the rest of the run
    // instead of waiting out 59 more refusals.
    viaProxy = true;
    console.error(`direct ESPN failed (${e.message}) — relaying through ${PROXY}`);
    return getJSON(relay);
  }
}

function parse(ev, label) {
  const comp = ev.competitions?.[0];
  if (!comp) return null;
  const cs = comp.competitors || [];
  const home = cs.find((c) => c.homeAway === 'home');
  const away = cs.find((c) => c.homeAway === 'away');
  if (!home || !away) return null;

  // Only games still to come.
  const state = comp.status?.type?.state;
  if (state && state !== 'pre') return null;

  const name = (c) => c.team?.shortDisplayName || c.team?.displayName || c.team?.name || '';
  const rank = (c) => {
    const r = c.curatedRank?.current ?? c.rank;
    return r && r > 0 && r <= 25 ? r : null;
  };
  const rec = (c) => c.records?.[0]?.summary || '';
  const network = comp.broadcasts?.[0]?.names?.[0] || comp.geoBroadcasts?.[0]?.media?.shortName || '';
  const neutral = !!comp.neutralSite;

  const day = etDay(ev.date);
  const time = new Date(ev.date).toLocaleString('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: ET,
  });
  const dow = new Date(ev.date).toLocaleString('en-US', { weekday: 'short', timeZone: ET });

  const label_ = (c) => (rank(c) ? `No. ${rank(c)} ${name(c)}` : name(c));
  // Road team first with "at"; neutral sites read "vs".
  const matchup = neutral
    ? `${label_(away)} vs ${label_(home)}`
    : `${label_(away)} at ${label_(home)}`;

  const isHome = cs.some((c) => {
    const t = (c.team?.displayName || '').toLowerCase();
    return HOME.some((h) => t.includes(h));
  });

  return {
    league: label,
    day,
    start: ev.date,
    when: network ? `${dow} ${time} · ${network}` : `${dow} ${time}`,
    matchup,
    network,
    venue: comp.venue?.fullName || '',
    neutral,
    ranked: !!(rank(home) || rank(away)),
    national: isNational(network),
    miami: isHome,
    teams: [
      { name: name(away), rank: rank(away), record: rec(away), side: 'away' },
      { name: name(home), rank: rank(home), record: rec(home), side: 'home' },
    ],
    note: ev.season?.slug || '',
  };
}

async function collect() {
  const out = [];
  const errors = [];
  for (const lg of LEAGUES) {
    for (const day of scanDays) {
      try {
        const data = await scoreboard(lg.path, day);
        for (const ev of data.events || []) {
          const g = parse(ev, lg.label);
          // Worth showing the desk: nationally televised, involves a ranked
          // team, or is one of ours.
          if (g && (g.national || g.ranked || g.miami)) out.push(g);
        }
      } catch (e) {
        errors.push(`${lg.path} ${day}: ${e.message}`);
      }
    }
  }
  const attempted = LEAGUES.length * scanDays.length;
  if (errors.length) {
    // Say plainly which kind of failure this is. "Every single request
    // failed" means ESPN is refusing us, not that it was a quiet week.
    const total = errors.length === attempted
      ? `ALL ${attempted} upstream requests failed — neither ESPN directly nor the `
        + `relay at ${PROXY} answered. Check that the Worker is deployed.`
      : `${errors.length} of ${attempted} upstream requests failed`;
    console.error(`${total}:\n  ` + errors.slice(0, 8).join('\n  '));
  }
  return out;
}

/* ── the model picks and writes, nothing more ────────────────────── */

const SYSTEM = `You are the desk editor at Sport Spectator, an independent Miami sports outlet.

Each week you choose the three games most worth a reader's time from a list of
real, already-verified fixtures, and write one sentence on each.

How to rank:
- National significance first: what is at stake, what the records say, whether
  the teams are ranked or near the top of a table.
- A Miami team (Dolphins, Hurricanes, Heat, Marlins, Panthers, Inter Miami)
  gets a real thumb on the scale. This is a Miami outlet. A genuinely big
  Miami game outranks a merely good national one.
- Spread the three across different sports or competitions when the slate
  allows it. Three games from one league reads thin.
- Rank 1 is the best game, not the earliest.

Writing the "why":
- One sentence, 95 to 125 characters. Plain and specific.
- Lead with the fact that makes it matter — a record, a place in the table, a
  streak, what the loser forfeits.
- Have a view. Say which thing actually matters.
- No hype adjectives, no rhetorical questions, never any betting or odds.
- Write real characters, never HTML entities: use · and – and ' directly.
  An "&middot;" would print literally on the page.

Writing the "comp" label:
- "League · Occasion" — e.g. "NBA · Christmas Day", "Premier League · Boxing Day",
  "NCAA Football · Iron Bowl", "NFL · Week 16".
- Use the league exactly as the candidate gives it. Keep the whole label under
  34 characters or it wraps badly.

Call submit_games exactly once. Do not reply with a normal message.`;

const SUBMIT = {
  name: 'submit_games',
  description: 'Submit the three ranked games. Call exactly once.',
  input_schema: {
    type: 'object',
    properties: {
      games: {
        type: 'array',
        minItems: 3,
        maxItems: 3,
        description: 'Exactly three, best first.',
        items: {
          type: 'object',
          properties: {
            id:   { type: 'integer', description: 'The candidate id, copied exactly.' },
            comp: { type: 'string', description: '"League · Occasion", under 34 characters.' },
            why:  { type: 'string', description: 'One sentence, 95-125 characters, real characters not HTML entities.' },
          },
          required: ['id', 'comp', 'why'],
        },
      },
    },
    required: ['games'],
  },
};

async function pick(candidates) {
  if (process.env.GOW_PICKS) return JSON.parse(process.env.GOW_PICKS);

  const list = candidates.map((g, i) => {
    const teams = g.teams.map((t) =>
      `${t.rank ? `No. ${t.rank} ` : ''}${t.name}${t.record ? ` (${t.record})` : ''}`).join(' vs ');
    return `[${i}] ${g.league} — ${g.matchup}\n`
         + `    ${g.when}${g.venue ? ` · ${g.venue}` : ''}\n`
         + `    ${teams}${g.miami ? ' · MIAMI TEAM' : ''}`;
  }).join('\n');

  let messages = [{
    role: 'user',
    content: `Week of ${pretty(weekStart)} – ${pretty(weekEnd)}. Today is ${today}.\n\n`
           + `${candidates.length} candidate fixtures, all verified. Pick the three best and `
           + `submit them with the tool. Copy each id exactly.\n\n${list}`,
  }];

  for (let turn = 1; turn <= 4; turn++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 2000,
        system: SYSTEM,
        tools: [SUBMIT],
        messages,
      }),
    });
    if (!r.ok) throw new Error(`API ${r.status}: ${(await r.text()).slice(0, 400)}`);
    const data = await r.json();

    for (const b of data.content || []) {
      if (b.type === 'tool_use' && b.name === 'submit_games') return b.input.games;
    }
    console.error(`turn ${turn}: stop_reason=${data.stop_reason}, no tool call`);

    messages = [...messages, { role: 'assistant', content: data.content }];
    if (data.stop_reason === 'pause_turn') continue;
    messages = [...messages, {
      role: 'user',
      content: 'Call submit_games with your three picks. Do not reply with a message.',
    }];
  }
  throw new Error('no submit_games call after 4 turns');
}

/* ── run ─────────────────────────────────────────────────────────── */

const candidates = await collect();
candidates.sort((a, b) => new Date(a.start) - new Date(b.start));

console.log(`${candidates.length} candidates, ${scanDays[0]} → ${weekEnd}`);
if (DRY) {
  for (const [i, g] of candidates.entries()) console.log(`[${i}] ${g.league} — ${g.matchup} — ${g.when}`);
  process.exit(0);
}
if (candidates.length < 3) {
  console.error(`Only ${candidates.length} candidates; leaving the current file alone.`);
  process.exit(1);
}
if (!KEY && !process.env.GOW_PICKS) { console.error('ANTHROPIC_API_KEY missing'); process.exit(1); }

const picks = await pick(candidates);

const games = picks.map((p) => {
  const src = candidates[p.id];
  if (!src) throw new Error(`model returned id ${p.id}, which is not a candidate`);
  // comp and why from the model; everything factual from ESPN.
  return { comp: p.comp, when: src.when, matchup: src.matchup, why: p.why };
});

if (games.length !== 3) throw new Error(`expected 3 games, got ${games.length}`);
for (const g of games) {
  if (/&[a-z]+;|&#\d+;/i.test(g.why + g.comp)) {
    throw new Error(`HTML entity in copy, which would print literally: ${g.comp} / ${g.why}`);
  }
}

const payload = {
  generated: new Date().toISOString(),
  window: [weekStart, weekEnd],
  note: `Ranked by our desk · ${pretty(weekStart)} – ${pretty(weekEnd)}`,
  games,
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
console.log(`Wrote ${OUT}\n` + games.map((g, i) => `  ${i + 1}. ${g.matchup} — ${g.when}`).join('\n'));
