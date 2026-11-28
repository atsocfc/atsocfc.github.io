// Parses Social Sport (LeagueUp) public pages. Plain JS, no dependencies,
// so it runs both in Node (the updater) and in a browser.
(function (root) {
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const clean = s => s.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
  const grab = (re, s) => { const m = s.match(re); return m ? clean(m[1]) : ''; };

  function roundCount(html) {
    const nums = [...html.matchAll(/round_number=(\d+)/g)].map(m => +m[1]);
    return nums.length ? Math.max(...nums) : 0;
  }

  function seasonYear(monthIdx, now) {
    const start = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
    return monthIdx >= 6 ? start : start + 1;
  }

  function parseRound(html, round, now) {
    const games = [];
    let date = '';
    for (const chunk of html.split('<li class="List-row').slice(1)) {
      const a = grab(/List-col--teamA">([\s\S]*?)<\/span>/, chunk);
      const b = grab(/List-col--teamB">([\s\S]*?)<\/span>/, chunk);
      if (!a || !b) continue;
      const dateCol = (chunk.split('List-col--date">')[1] || '').split('d-block u-w-100')[0];
      const d = grab(/d-block d-lg-none">([^<]*)</, dateCol);
      if (d) date = d;
      const cells = [...chunk.matchAll(/List-col d-none d-lg-table-cell">([\s\S]*?)<\/span>/g)].map(m => clean(m[1]));
      const vsBlock = grab(/List-col--vs">([\s\S]*?)\bvs\b/, chunk);
      const sc = vsBlock.match(/^(\d+)\s*-?\s*(\d+)$/);
      let iso = null;
      const md = date.match(/([A-Za-z]+)\s+(\d{1,2})$/);
      if (md && MONTHS.indexOf(md[1]) >= 0) {
        const mi = MONTHS.indexOf(md[1]);
        const y = seasonYear(mi, now);
        iso = `${y}-${String(mi + 1).padStart(2, '0')}-${String(+md[2]).padStart(2, '0')}`;
      }
      games.push({
        round, date: iso, time: cells[0] || '', court: cells[1] || '',
        home: a, away: b,
        homeScore: sc ? +sc[1] : null, awayScore: sc ? +sc[2] : null
      });
    }
    return games;
  }

  function parseLadder(html) {
    const rows = [];
    for (const chunk of html.split('<li class="List-row').slice(1)) {
      const cols = [...chunk.matchAll(/<span class="List-col[^"]*">\s*([^<\s][^<]*?)\s*<\/span>/g)].map(m => clean(m[1]));
      if (cols.length < 11 || !/^\d+$/.test(cols[0])) continue;
      const [pos, team, P, W, L, D, B, F, A, SD, PTS] = cols;
      rows.push({ pos: +pos, team, P: +P, W: +W, L: +L, D: +D, B: +B, F: +F, A: +A, SD: +SD.replace('+', ''), PTS: +PTS });
    }
    return rows;
  }

  const api = { roundCount, parseRound, parseLadder };
  if (typeof module !== 'undefined') module.exports = api; else root.LeagueParse = api;
})(this);
