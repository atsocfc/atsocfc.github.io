# atsoc-comments

Comments and likes for the ATSOC FC app. Cloudflare deploys this folder automatically
(Workers Builds, root directory `worker`) whenever it changes on `main`.

- Service: https://atsoc-comments.aljaid-bahtiar.workers.dev
- Database: Cloudflare D1 `atsoc-comments` (binding `DB`)
- Remove a comment: `UPDATE comments SET hidden = 1 WHERE id = <id>;` in the D1 console

## Announcements and notifications

- **Post an announcement:** open https://atsocfc.github.io/#admin and enter the admin code (kept privately by the team admin; only its SHA-256 is stored in the D1 `config` table, key `admin_hash`). To change the code, store the SHA-256 of the new code (upper case) in `config.admin_hash`.
- **Notifications** use Web Push. The private signing key is in D1 `config.vapid_jwk`; the public key is in `index.html` (`VAPID`). Phones' subscriptions are in `push_subs`.
- **League alerts:** a cron trigger (see `wrangler.jsonc`) runs `league.js` every 3 hours and every 30 minutes on Sunday evenings. It notifies about new ATSOC results, kick-off/court/date changes, new fixtures and ladder moves. Last run: `GET /status`.
- Remove an announcement: `UPDATE announcements SET hidden = 1 WHERE id = <id>;`

## Photos from the admin page

- Uploaded on https://atsocfc.github.io/admin.html (resized on the phone: 1600px + 480px square thumbnail).
- Images are stored in the KV namespace `atsoc-photos` (binding `PHOTOS`, keys `photo/<id>/full|thumb`); the list is the D1 table `photos`.
- Deleting a GitHub-gallery photo (photos/full) only hides it in the app (D1 table `photo_hidden`); the file stays in the repo.
- Short videos (max 25 MB) are uploaded raw to `POST /videos/upload` (header `X-Admin-Code`), stored in KV at `video/<id>`, with a poster/thumbnail at `photo/<id>/full|thumb` (`POST /videos/poster`). `GET /video/<id>` supports Range requests (needed by iPhones). Rows in D1 `photos` have `kind = 'video'`.

## Squad and line-ups

- Squad (players, numbers, positions) is in D1 `config.squad` (JSON). Edited on the admin page (Line-up tab → Edit squad).
- Line-ups per round are in the D1 table `lineups` (formation diamond/box/three, `slots` = position → player id, `subs` = player ids). `GET /squad` returns both; `POST /lineup` and `POST /squad` need the admin code.
