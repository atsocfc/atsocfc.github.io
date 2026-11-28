// Fetches the league's public fixture and ladder pages and writes data.json.
// Run by GitHub Actions on a schedule (see .github/workflows/update.yml).
const fs = require('fs');
const path = require('path');
const { roundCount, parseRound, parseLadder } = require('./parse.js');
const CONFIG = require('../config.json');

const BASE = 'https://socialsport.leagueup.com';
const get = async url => {
  const r = await fetch(BASE + url, { headers: { 'User-Agent': 'ATSOC FC team scoreboard (weekly update)' } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.text();
};

(async () => {
  const now = new Date();
  const fixUrl = n => `/fixtures_results/${CONFIG.leagueId}?round_number=${n}&venue_id=${CONFIG.venueId}`;
  const first = await get(fixUrl(1));
  const rounds = roundCount(first);
  if (!rounds) throw new Error('Could not find the rounds on the fixture page');
  const games = parseRound(first, 1, now);
  for (let n = 2; n <= rounds; n++) games.push(...parseRound(await get(fixUrl(n)), n, now));
  const ladder = parseLadder(await get(`/ladders/${CONFIG.leagueId}`));
  if (!games.length || !ladder.length) throw new Error('Parsed no games or no ladder rows - the site layout may have changed');

  const data = {
    team: CONFIG.team, league: CONFIG.leagueName, venue: CONFIG.venueName,
    source: BASE + fixUrl(1).replace('round_number=1&', ''),
    checkedAt: now.toISOString(), rounds, games, ladder
  };
  fs.writeFileSync(path.join(__dirname, '..', 'data.json'), JSON.stringify(data, null, 1) + '\n');
  console.log(`OK: ${games.length} games over ${rounds} rounds, ${ladder.length} ladder rows`);
})().catch(e => { console.error(e); process.exit(1); });
