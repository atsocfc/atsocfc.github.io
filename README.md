# ATSOC FC scoreboard

A phone-friendly page with ATSOC FC's next match, results, the ladder and upcoming fixtures.

- **Data:** `data.json`, rebuilt from the public Social Sport league pages by `scripts/update.js`.
- **Schedule:** `.github/workflows/update.yml` runs Sunday 9:30, 10:30 and 11:30 PM, and Monday to Wednesday at 10:07 AM and 2:07 PM (Melbourne daylight time); the extra times are backups because GitHub sometimes skips scheduled runs.
- **Update now:** Actions tab → *Update scores* → **Run workflow**.
- **Next season:** change `leagueId`, `venueId` and `leagueName` in `config.json` (they are the numbers in the league page address, e.g. `fixtures_results/2954?venue_id=38`).
- **App updates:** when you change `index.html`, bump `<meta name="app-version">` so phones with the app on their home screen reload the new version.
