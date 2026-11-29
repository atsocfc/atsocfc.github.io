# atsoc-comments

Comments and likes for the ATSOC FC app. Cloudflare deploys this folder automatically
(Workers Builds, root directory `worker`) whenever it changes on `main`.

- Service: https://atsoc-comments.aljaid-bahtiar.workers.dev
- Database: Cloudflare D1 `atsoc-comments` (binding `DB`)
- Remove a comment: `UPDATE comments SET hidden = 1 WHERE id = <id>;` in the D1 console
