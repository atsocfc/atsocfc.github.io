// Checks the Social Sport league pages every few hours (Cloudflare cron) and notifies the team about:
//  - a new ATSOC FC result, - a kick-off time / court / date change, - a new fixture, - a ladder move.
// Uses the same parser as the GitHub updater (scripts/parse.js). Keeps its memory in the D1 `config` table.
import parse from '../scripts/parse.js';

const TEAM = 'ATSOC FC', LEAGUE = 2954, VENUE = 38;
const BASE = 'https://socialsport.leagueup.com';
const APP = 'https://atsocfc.github.io';
const TZ = 'Australia/Melbourne';
const UA = { headers: { 'User-Agent': 'ATSOC FC team app (league check)' } };

const ours = g => g.home === TEAM || g.away === TEAM;
const isBye = g => g.home === 'BYE' || g.away === 'BYE';
const played = g => g.homeScore !== null && g.awayScore !== null;
const ord = n => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
const time = t => (t || '').replace(/^0/, '').replace(' PM', 'pm').replace(' AM', 'am');
const day = iso => iso ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : '';
const isoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const opp = g => g.home === TEAM ? g.away : g.home;

async function getText(url) {
  const r = await fetch(url, UA);
  if (!r.ok) throw new Error(url + ' -> HTTP ' + r.status);
  return r.text();
}
async function getConfig(env, key) {
  const row = await env.DB.prepare('SELECT value FROM config WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
async function setConfig(env, key, val) {
  await env.DB.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').bind(key, JSON.stringify(val)).run();
}

// Compare what the league shows now with what we saw last time. Returns the alerts to send.
export function diff(prev, games, ladder, today) {
  const alerts = [];
  const state = { games: { ...(prev && prev.games) }, pos: prev ? prev.pos : null, P: prev ? prev.P : null, rounds: prev ? prev.rounds : 0, sent: { ...(prev && prev.sent) } };
  const me = ladder.find(r => r.team === TEAM);
  const maxRound = Math.max(0, ...games.map(g => g.round));
  let resultAlert = false;
  for (const g of games.filter(ours)) {
    const key = String(g.round), was = state.games[key];
    const now = { date: g.date, time: g.time, court: g.court, home: g.home, away: g.away, hs: g.homeScore, as: g.awayScore };
    state.games[key] = now;
    if (!prev || isBye(g)) continue;
    if (played(g)) {
      if (!state.sent['result:' + key] && (!was || was.hs === null)) {
        const home = g.home === TEAM, f = home ? g.homeScore : g.awayScore, a = home ? g.awayScore : g.homeScore;
        const r = f > a ? 'W' : f < a ? 'L' : 'D';
        const line = r === 'W' ? 'Victory! 🎉 Great work, boys.' : r === 'D' ? 'A point on the board. We go again next week.' : 'Tough one. Heads up, we go again next week.';
        const lad = me && (me.P !== state.P || me.pos !== state.pos) ? ` We're ${ord(me.pos)} on the ladder.` : '';
        alerts.push({ title: `Full time: ${TEAM} ${f}–${a} ${opp(g)}`, body: line + lad, tag: 'result-' + key, url: APP + '/#home' });
        state.sent['result:' + key] = 1;
        resultAlert = true;
      }
    } else if (was && was.hs === null && g.date && g.date >= today) {
      const changed = was.time !== g.time || was.court !== g.court || was.date !== g.date;
      if (changed && g.time) {
        const before = [was.date !== g.date ? day(was.date) : '', was.time !== g.time ? time(was.time) : '', was.court !== g.court ? was.court : ''].filter(Boolean).join(', ');
        alerts.push({
          title: '⏰ Kick-off change',
          body: `Round ${g.round} vs ${opp(g)} is now ${day(g.date)}, ${time(g.time)}, ${g.court}` + (before ? ` (was ${before}).` : '.'),
          tag: 'change-' + key, url: APP + '/#fixtures'
        });
      }
    } else if (!was && g.round > state.rounds && state.rounds) {
      alerts.push({
        title: '📅 New fixture',
        body: `Round ${g.round}: ${TEAM} vs ${opp(g)}` + (g.date ? `, ${day(g.date)}` : '') + (g.time ? `, ${time(g.time)}` : '') + (g.court ? `, ${g.court}` : ''),
        tag: 'new-' + key, url: APP + '/#fixtures'
      });
    }
  }
  if (prev && me && state.pos && me.pos !== state.pos && !resultAlert) {
    alerts.push({ title: me.pos < state.pos ? '📈 Up the ladder' : '📉 Ladder update', body: `${TEAM} ${me.pos < state.pos ? 'moved up' : 'are now'} to ${ord(me.pos)} on the ladder.`, tag: 'ladder', url: APP + '/#ladder' });
  }
  if (me) { state.pos = me.pos; state.P = me.P; }
  state.rounds = Math.max(state.rounds || 0, maxRound);
  return { alerts, state };
}

// One check: fetch the rounds around now (ours: last week to 3 weeks ahead, plus any new round) and the ladder.
export async function checkLeague(env, sendAll) {
  const now = new Date(), today = isoToday();
  const known = await fetch(APP + '/data.json?t=' + Date.now(), UA).then(r => r.json());
  const prev = await getConfig(env, 'league_state');
  const lo = addDays(today, -8), hi = addDays(today, 21);
  const want = new Set(known.games.filter(g => ours(g) && g.date && g.date >= lo && g.date <= hi).map(g => g.round));
  if (!want.size) want.add(known.rounds);
  const fixUrl = n => `${BASE}/fixtures_results/${LEAGUE}?round_number=${n}&venue_id=${VENUE}`;
  const games = [];
  let rounds = known.rounds;
  for (const n of [...want].sort((a, b) => a - b)) {
    const html = await getText(fixUrl(n));
    rounds = Math.max(rounds, parse.roundCount(html));
    const gs = parse.parseRound(html, n, now);
    if (!gs.length) throw new Error('Round ' + n + ': no games parsed');
    games.push(...gs);
  }
  for (let n = known.rounds + 1; n <= Math.min(rounds, known.rounds + 3); n++) games.push(...parse.parseRound(await getText(fixUrl(n)), n, now));
  const ladder = parse.parseLadder(await getText(`${BASE}/ladders/${LEAGUE}`));
  if (!ladder.length) throw new Error('Ladder: no rows parsed');

  // First run: remember everything from data.json too, so nothing old is announced.
  let base = prev;
  if (!base) base = diff(null, known.games, known.ladder, today).state;
  const { alerts, state } = diff(base, games, ladder, today);
  await setConfig(env, 'league_state', state);
  await setConfig(env, 'live', { checkedAt: now.toISOString(), rounds: [...new Set(games.map(g => g.round))], games, ladder });

  const results = [];
  for (const a of alerts) {
    const row = await env.DB.prepare("INSERT INTO announcements (kind, title, body, author) VALUES ('league', ?, ?, 'League') RETURNING id").bind(a.title, a.body).first();
    const r = await sendAll(env, { ...a, id: row.id });
    await env.DB.prepare('UPDATE announcements SET sent = ? WHERE id = ?').bind(r.sent, row.id).run();
    results.push({ ...a, ...r });
  }
  return { ok: true, fetched: [...new Set(games.map(g => g.round))], alerts: results };
}
