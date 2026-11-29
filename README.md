# ATSOC FC scoreboard

A phone-friendly page with ATSOC FC's next match, results, the ladder and upcoming fixtures.

- **Data:** `data.json`, rebuilt from the public Social Sport league pages by `scripts/update.js`.
- **Schedule:** `.github/workflows/update.yml` runs every Sunday 9:30 PM and Monday, Tuesday and Wednesday at 10:00 AM (Melbourne daylight time).
- **Update now:** Actions tab → *Update scores* → **Run workflow**.
- **Next season:** change `leagueId`, `venueId` and `leagueName` in `config.json` (they are the numbers in the league page address, e.g. `fixtures_results/2954?venue_id=38`).
- **App updates:** when you change `index.html`, bump `<meta name="app-version">` so phones with the app on their home screen reload the new version.
