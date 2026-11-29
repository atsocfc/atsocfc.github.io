// ATSOC FC app – comments and likes service (Cloudflare Worker + D1 database "atsoc-comments").
// Deployed by hand in the Cloudflare dashboard as the Worker "atsoc-comments"; binding name: DB.
// Teammates comment with just a name; likes are one per phone (a random id the app keeps).

const ORIGINS = ['https://atsocfc.github.io'];
const ITEM = /^(match|photo):[A-Za-z0-9_.:-]{1,80}$/;
const DEVICE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_NAME = 30, MAX_BODY = 500;
const RATE_WINDOW = 10 * 60, RATE_MAX = 6; // at most 6 comments per 10 minutes per connection

function corsHeaders(req) {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
function json(req, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(req) }
  });
}
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').replace(/\s+\n/g, '\n').trim().slice(0, max);
}
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
async function likeInfo(env, item, device) {
  const rows = await env.DB.prepare('SELECT device, name FROM likes WHERE item = ? ORDER BY created_at ASC LIMIT 500').bind(item).all();
  const list = rows.results || [];
  return {
    likes: list.length,
    liked: !!device && list.some(r => r.device === device),
    likers: list.map(r => r.name || 'Someone')
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(req) });
    if (req.method === 'POST' && !ORIGINS.includes(req.headers.get('Origin'))) return json(req, { error: 'Not allowed' }, 403);

    try {
      // Summary for several items: likes, whether this phone liked it, and comment count.
      if (req.method === 'GET' && url.pathname === '/summary') {
        const ids = (url.searchParams.get('items') || '').split(',').filter(i => ITEM.test(i)).slice(0, 200);
        const device = DEVICE.test(url.searchParams.get('device') || '') ? url.searchParams.get('device') : '';
        const out = {};
        ids.forEach(i => { out[i] = { likes: 0, liked: false, comments: 0 }; });
        if (ids.length) {
          const q = ids.map(() => '?').join(',');
          const likes = await env.DB.prepare(`SELECT item, COUNT(*) AS n, SUM(device = ?) AS mine FROM likes WHERE item IN (${q}) GROUP BY item`).bind(device, ...ids).all();
          likes.results.forEach(r => { out[r.item].likes = r.n; out[r.item].liked = !!r.mine; });
          const cs = await env.DB.prepare(`SELECT item, COUNT(*) AS n FROM comments WHERE hidden = 0 AND item IN (${q}) GROUP BY item`).bind(...ids).all();
          cs.results.forEach(r => { out[r.item].comments = r.n; });
        }
        return json(req, { items: out });
      }

      // All comments for one item.
      if (req.method === 'GET' && url.pathname === '/comments') {
        const item = url.searchParams.get('item') || '';
        if (!ITEM.test(item)) return json(req, { error: 'Bad item' }, 400);
        const device = DEVICE.test(url.searchParams.get('device') || '') ? url.searchParams.get('device') : '';
        const rows = await env.DB.prepare('SELECT id, name, body, created_at FROM comments WHERE item = ? AND hidden = 0 ORDER BY created_at ASC, id ASC LIMIT 300').bind(item).all();
        return json(req, { comments: rows.results, ...(await likeInfo(env, item, device)) });
      }

      // Add a comment.
      if (req.method === 'POST' && url.pathname === '/comments') {
        const d = await req.json().catch(() => ({}));
        if (d.website) return json(req, { ok: true }); // hidden spam-trap field
        const item = String(d.item || ''), name = clean(d.name, MAX_NAME), body = clean(d.body, MAX_BODY);
        if (!ITEM.test(item)) return json(req, { error: 'Bad item' }, 400);
        if (!name) return json(req, { error: 'Please add your name' }, 400);
        if (!body) return json(req, { error: 'Please write a comment' }, 400);
        const ipHash = await sha((req.headers.get('CF-Connecting-IP') || '') + '|atsoc-salt');
        const now = Math.floor(Date.now() / 1000);
        const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate WHERE ip_hash = ? AND at > ?').bind(ipHash, now - RATE_WINDOW).first();
        if (recent && recent.n >= RATE_MAX) return json(req, { error: 'Slow down a little – try again in a few minutes' }, 429);
        await env.DB.batch([
          env.DB.prepare('INSERT INTO rate (ip_hash, at) VALUES (?, ?)').bind(ipHash, now),
          env.DB.prepare('DELETE FROM rate WHERE at < ?').bind(now - 86400)
        ]);
        const row = await env.DB.prepare('INSERT INTO comments (item, name, body, ip_hash) VALUES (?, ?, ?, ?) RETURNING id, name, body, created_at').bind(item, name, body, ipHash).first();
        return json(req, { comment: row });
      }

      // Like or unlike (one per phone). A like records the person's name so others can see who liked it.
      if (req.method === 'POST' && url.pathname === '/like') {
        const d = await req.json().catch(() => ({}));
        const item = String(d.item || ''), device = String(d.device || ''), name = clean(d.name, MAX_NAME);
        if (!ITEM.test(item) || !DEVICE.test(device)) return json(req, { error: 'Bad request' }, 400);
        const mine = await env.DB.prepare('SELECT 1 AS x FROM likes WHERE item = ? AND device = ?').bind(item, device).first();
        if (mine) await env.DB.prepare('DELETE FROM likes WHERE item = ? AND device = ?').bind(item, device).run();
        else {
          if (!name) return json(req, { error: 'Please add your name' }, 400);
          await env.DB.prepare('INSERT OR IGNORE INTO likes (item, device, name) VALUES (?, ?, ?)').bind(item, device, name).run();
        }
        return json(req, await likeInfo(env, item, device));
      }

      if (url.pathname === '/') return json(req, { ok: true, service: 'atsoc-comments' });
      return json(req, { error: 'Not found' }, 404);
    } catch (e) {
      return json(req, { error: 'Something went wrong' }, 500);
    }
  }
};
