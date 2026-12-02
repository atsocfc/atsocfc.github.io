// ATSOC FC app – comments, likes, announcements and notifications (Cloudflare Worker + D1 database "atsoc-comments").
// Deployed automatically by Cloudflare Workers Builds from this folder; binding name: DB.
// Photos uploaded from the admin page are stored in KV (binding PHOTOS).
// Teammates comment with just a name; likes are one per phone (a random id the app keeps).
// Announcements need the team admin code (only its SHA-256 is stored, in the D1 `config` table).
import { sendAll, sendOne, allowedEndpoint } from './push.js';
import { checkLeague } from './league.js';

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
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Code',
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
const MAX_ANN = 500;
async function adminOk(env, code) {
  const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'admin_hash'").first();
  if (!row || !code) return false;
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(code).trim().toUpperCase()));
  const h = [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  return h === row.value;
}
// Limit wrong admin-code guesses: 10 per hour per connection.
async function adminGate(req, env, code) {
  const ipHash = 'adm:' + await sha((req.headers.get('CF-Connecting-IP') || '') + '|atsoc-salt');
  const now = Math.floor(Date.now() / 1000);
  const bad = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate WHERE ip_hash = ? AND at > ?').bind(ipHash, now - 3600).first();
  if (bad && bad.n >= 10) return 'wait';
  if (await adminOk(env, code)) return 'ok';
  await env.DB.prepare('INSERT INTO rate (ip_hash, at) VALUES (?, ?)').bind(ipHash, now).run();
  return 'bad';
}
async function runCheck(env) {
  try {
    const r = await checkLeague(env, sendAll);
    await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('league_check', ?)").bind(JSON.stringify({ at: new Date().toISOString(), ok: true, fetched: r.fetched, alerts: r.alerts.length })).run();
    return r;
  } catch (e) {
    await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('league_check', ?)").bind(JSON.stringify({ at: new Date().toISOString(), ok: false, error: String(e && e.message || e).slice(0, 300) })).run();
    return { ok: false };
  }
}

// ---- Announcement replies ("Who's coming?") and who received / read each announcement ----
const ANSWERS = ['yes', 'maybe', 'no'];
const EVENTS = ['received', 'opened', 'seen'];
async function nameForDevice(env, device) {
  const r = await env.DB.prepare(`SELECT name FROM (
      SELECT name, 1 AS p FROM push_subs WHERE device = ?1 AND name IS NOT NULL
      UNION ALL SELECT name, 2 FROM rsvps WHERE device = ?1 AND name IS NOT NULL
      UNION ALL SELECT name, 3 FROM ann_events WHERE device = ?1 AND name IS NOT NULL
      UNION ALL SELECT name, 4 FROM likes WHERE device = ?1 AND name IS NOT NULL) ORDER BY p LIMIT 1`).bind(device).first();
  return r ? r.name : null;
}
async function rsvpSummary(env, id, device) {
  const rows = (await env.DB.prepare('SELECT device, name, answer FROM rsvps WHERE ann_id = ? ORDER BY at ASC').bind(id).all()).results || [];
  const out = { yes: [], maybe: [], no: [], mine: null };
  for (const r of rows) {
    if (out[r.answer]) out[r.answer].push(r.name || 'Unnamed phone');
    if (device && r.device === device) out.mine = r.answer;
  }
  return out;
}
async function annRow(env, id) {
  return env.DB.prepare('SELECT id, rsvp FROM announcements WHERE id = ? AND hidden = 0').bind(id).first();
}
// For the admin page: per announcement, who it went to, who received it, who read it, and replies.
async function adminStats(env) {
  const anns = (await env.DB.prepare("SELECT id, rsvp FROM announcements WHERE hidden = 0 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days')").all()).results || [];
  if (!anns.length) return {};
  const ids = anns.map(a => a.id), qs = ids.map(() => '?').join(',');
  const ev = (await env.DB.prepare(`SELECT ann_id, device, kind, name FROM ann_events WHERE ann_id IN (${qs})`).bind(...ids).all()).results || [];
  const rs = (await env.DB.prepare(`SELECT ann_id, device, name, answer FROM rsvps WHERE ann_id IN (${qs})`).bind(...ids).all()).results || [];
  // Best-known name for each phone.
  const names = {};
  const known = (await env.DB.prepare(`SELECT device, name FROM likes WHERE name IS NOT NULL UNION ALL SELECT device, name FROM ann_events WHERE name IS NOT NULL
      UNION ALL SELECT device, name FROM rsvps WHERE name IS NOT NULL UNION ALL SELECT device, name FROM push_subs WHERE name IS NOT NULL AND device IS NOT NULL`).all()).results || [];
  for (const k of known) names[k.device] = k.name; // later sources (phones' own saved name) win
  const nm = d => names[d] || 'Unnamed phone';
  const out = {};
  for (const a of anns) {
    const e = ev.filter(x => x.ann_id === a.id), r = rs.filter(x => x.ann_id === a.id);
    const set = kinds => [...new Set(e.filter(x => kinds.includes(x.kind)).map(x => x.device))];
    const sentTo = set(['sent']), received = set(['received', 'opened', 'seen']), read = set(['opened', 'seen']);
    const answered = {};
    for (const x of r) answered[x.device] = x.answer;
    const devices = [...new Set([...sentTo, ...received, ...Object.keys(answered)])];
    out[a.id] = {
      sent: sentTo.length, received: received.length, read: read.length,
      readBy: read.map(nm).sort(),
      notRead: devices.filter(d => !read.includes(d) && !answered[d]).map(d => nm(d) + (received.includes(d) ? '' : ' (not received)')).sort(),
      rsvp: a.rsvp ? { yes: r.filter(x => x.answer === 'yes').map(x => x.name || nm(x.device)), maybe: r.filter(x => x.answer === 'maybe').map(x => x.name || nm(x.device)), no: r.filter(x => x.answer === 'no').map(x => x.name || nm(x.device)) } : null
    };
  }
  return out;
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
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env));
  },
  async fetch(req, env, ctx) {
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

      // A phone turns notifications on: store its push subscription and send a welcome notification.
      if (req.method === 'POST' && url.pathname === '/push/subscribe') {
        const d = await req.json().catch(() => ({}));
        const sub = d.sub || {}, keys = sub.keys || {};
        const device = DEVICE.test(String(d.device || '')) ? d.device : null, name = clean(d.name, MAX_NAME) || null;
        if (!allowedEndpoint(sub.endpoint) || !/^[A-Za-z0-9_-]{40,120}$/.test(keys.p256dh || '') || !/^[A-Za-z0-9_-]{10,40}$/.test(keys.auth || ''))
          return json(req, { error: 'Bad subscription' }, 400);
        const existed = await env.DB.prepare('SELECT 1 AS x FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).first();
        await env.DB.prepare('INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, device, name, fails) VALUES (?, ?, ?, ?, ?, 0)')
          .bind(sub.endpoint, keys.p256dh, keys.auth, device, name).run();
        if (!existed || d.welcome) {
          const status = await sendOne(env, { endpoint: sub.endpoint, p256dh: keys.p256dh, auth: keys.auth },
            { title: "🔔 You're in!", body: 'ATSOC FC notifications are on: team announcements, full-time results and kick-off changes.', tag: 'welcome', url: 'https://atsocfc.github.io/#home' }).catch(() => 0);
          return json(req, { ok: true, test: status });
        }
        return json(req, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/push/unsubscribe') {
        const d = await req.json().catch(() => ({}));
        if (typeof d.endpoint === 'string') await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(d.endpoint).run();
        return json(req, { ok: true });
      }

      // Recent announcements for the Home screen.
      if (req.method === 'GET' && url.pathname === '/announcements') {
        const device = DEVICE.test(url.searchParams.get('device') || '') ? url.searchParams.get('device') : null;
        const rows = (await env.DB.prepare("SELECT id, kind, title, body, author, created_at, rsvp FROM announcements WHERE hidden = 0 AND created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days') ORDER BY id DESC LIMIT 10").all()).results || [];
        for (const r of rows) if (r.rsvp) r.replies = await rsvpSummary(env, r.id, device);
        // Views = different phones that opened or saw it in the app (or answered it).
        if (rows.length) {
          const ids = rows.map(r => r.id), qs = ids.map(() => '?').join(',');
          const v = (await env.DB.prepare(`SELECT ann_id, COUNT(DISTINCT device) AS n FROM (
              SELECT ann_id, device FROM ann_events WHERE kind IN ('opened', 'seen') AND ann_id IN (${qs})
              UNION SELECT ann_id, device FROM rsvps WHERE ann_id IN (${qs})) GROUP BY ann_id`).bind(...ids, ...ids).all()).results || [];
          const views = {}; for (const x of v) views[x.ann_id] = x.n;
          for (const r of rows) r.views = views[r.id] || 0;
        }
        return json(req, { items: rows });
      }

      // A phone reports it received / opened / saw an announcement.
      if (req.method === 'POST' && url.pathname === '/ann/event') {
        const d = await req.json().catch(() => ({}));
        const id = parseInt(d.id, 10), name = clean(d.name, MAX_NAME) || null;
        if (!id || !DEVICE.test(String(d.device || '')) || !EVENTS.includes(d.kind)) return json(req, { error: 'Bad request' }, 400);
        if (!(await annRow(env, id))) return json(req, { ok: true });
        await env.DB.prepare('INSERT OR IGNORE INTO ann_events (ann_id, device, kind, name) VALUES (?, ?, ?, ?)').bind(id, d.device, d.kind, name).run();
        if (name) await env.DB.prepare('UPDATE push_subs SET name = ? WHERE device = ? AND name IS NULL').bind(name, d.device).run();
        return json(req, { ok: true });
      }

      // "Who's coming?" answer: yes / maybe / no. One answer per phone; it can be changed.
      if (req.method === 'POST' && url.pathname === '/rsvp') {
        const d = await req.json().catch(() => ({}));
        const id = parseInt(d.id, 10);
        if (!id || !DEVICE.test(String(d.device || '')) || !(ANSWERS.includes(d.answer) || d.answer === 'none')) return json(req, { error: 'Bad request' }, 400);
        const ann = await annRow(env, id);
        if (!ann || !ann.rsvp) return json(req, { error: 'This announcement does not take replies' }, 400);
        if (d.answer === 'none') { // tapped their answer again: clear it
          await env.DB.prepare('DELETE FROM rsvps WHERE ann_id = ? AND device = ?').bind(id, d.device).run();
          return json(req, { ok: true, replies: await rsvpSummary(env, id, d.device) });
        }
        const name = clean(d.name, MAX_NAME) || await nameForDevice(env, d.device);
        if (!name) return json(req, { error: 'Please add your name' }, 400);
        await env.DB.prepare('INSERT OR REPLACE INTO rsvps (ann_id, device, name, answer) VALUES (?, ?, ?, ?)').bind(id, d.device, name, d.answer).run();
        await env.DB.prepare("INSERT OR IGNORE INTO ann_events (ann_id, device, kind, name) VALUES (?, ?, 'seen', ?)").bind(id, d.device, name).run();
        return json(req, { ok: true, replies: await rsvpSummary(env, id, d.device) });
      }

      // Admin: check the code, or post a team announcement (also sent as a notification).
      if (req.method === 'POST' && (url.pathname === '/admin/check' || url.pathname === '/announce' || url.pathname === '/announce/hide' || url.pathname === '/admin/stats')) {
        const d = await req.json().catch(() => ({}));
        const gate = await adminGate(req, env, d.code);
        if (gate === 'wait') return json(req, { error: 'Too many tries. Wait an hour and try again.' }, 429);
        if (gate !== 'ok') return json(req, { error: 'That code is not right' }, 403);
        if (url.pathname === '/admin/check') {
          const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first();
          return json(req, { ok: true, phones: n ? n.n : 0 });
        }
        if (url.pathname === '/admin/stats') return json(req, { stats: await adminStats(env) });
        if (url.pathname === '/announce/hide') {
          const id = parseInt(d.id, 10);
          if (!id) return json(req, { error: 'Bad request' }, 400);
          await env.DB.prepare('UPDATE announcements SET hidden = 1 WHERE id = ?').bind(id).run();
          return json(req, { ok: true });
        }
        const author = clean(d.author, MAX_NAME), body = clean(d.body, MAX_ANN);
        if (!author) return json(req, { error: 'Please add your name' }, 400);
        if (!body) return json(req, { error: 'Please write the announcement' }, 400);
        const rsvp = d.rsvp ? 1 : 0;
        const row = await env.DB.prepare("INSERT INTO announcements (kind, title, body, author, rsvp) VALUES ('team', ?, ?, ?, ?) RETURNING id, kind, title, body, author, created_at, rsvp")
          .bind('📣 ' + author, body, author, rsvp).first();
        const r = await sendAll(env, {
          id: row.id, rsvp,
          title: rsvp ? '📣 ' + author + ": Who's coming?" : '📣 Announcement from ' + author,
          body: rsvp ? body + '\nTap to say if you can make it.' : body,
          tag: 'ann-' + row.id, url: 'https://atsocfc.github.io/#home'
        });
        await env.DB.prepare('UPDATE announcements SET sent = ? WHERE id = ?').bind(r.sent, row.id).run();
        return json(req, { ok: true, item: row, ...r });
      }

      // Latest league check (scores, times, ladder) so the app can show changes before data.json catches up.
      if (req.method === 'GET' && url.pathname === '/recent') {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'live'").first();
        return json(req, row ? JSON.parse(row.value) : {});
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'league_check'").first();
        return json(req, { leagueCheck: row ? JSON.parse(row.value) : null });
      }

      // ---- Photos uploaded from the admin page. Images live in KV (binding PHOTOS), the list in D1 `photos`.
      // Photos from the GitHub gallery can't be deleted from here, so "delete" hides them (D1 `photo_hidden`).
      const pm = url.pathname.match(/^\/photo\/(\d+)\/(full|thumb)$/);
      if (req.method === 'GET' && pm) {
        const img = await env.PHOTOS.get(`photo/${pm[1]}/${pm[2]}`, { type: 'stream', cacheTtl: 86400 });
        if (!img) return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
        return new Response(img, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' } });
      }
      // Short videos: the file is in KV at video/<id>; poster + thumbnail images at photo/<id>/full|thumb.
      // Phones (iPhone especially) ask for videos in pieces ("Range" requests), so serve the asked-for bytes.
      const vm = url.pathname.match(/^\/video\/(\d+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && vm) {
        const got = await env.PHOTOS.getWithMetadata(`video/${vm[1]}`, { type: 'arrayBuffer', cacheTtl: 86400 });
        const buf = got && got.value;
        const vh = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length', 'Content-Type': (got && got.metadata && got.metadata.type) || 'video/mp4' };
        if (!buf) return new Response('Not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
        const size = buf.byteLength, rg = (req.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
        if (rg && (rg[1] || rg[2])) {
          let start, end;
          if (rg[1] === '') { start = Math.max(0, size - parseInt(rg[2], 10)); end = size - 1; }
          else { start = parseInt(rg[1], 10); end = rg[2] ? Math.min(parseInt(rg[2], 10), size - 1) : size - 1; }
          if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...vh, 'Content-Range': `bytes */${size}` } });
          return new Response(req.method === 'HEAD' ? null : new Uint8Array(buf, start, end - start + 1),
            { status: 206, headers: { ...vh, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
        }
        return new Response(req.method === 'HEAD' ? null : buf, { headers: { ...vh, 'Content-Length': String(size) } });
      }
      // A video was watched (2+ seconds). Counted once per phone per 30 minutes.
      if (req.method === 'POST' && url.pathname === '/play') {
        const d = await req.json().catch(() => ({}));
        const item = String(d.item || ''), m = item.match(/^photo:u(\d+)$/);
        if (!m || !DEVICE.test(String(d.device || ''))) return json(req, { error: 'Bad request' }, 400);
        const v = await env.DB.prepare("SELECT id FROM photos WHERE id = ? AND kind = 'video' AND hidden = 0").bind(+m[1]).first();
        if (!v) return json(req, { error: 'Not found' }, 404);
        const now = Math.floor(Date.now() / 1000);
        const seen = await env.DB.prepare('SELECT at FROM play_seen WHERE item = ? AND device = ?').bind(item, d.device).first();
        if (!seen || seen.at < now - 1800) {
          await env.DB.prepare('INSERT OR REPLACE INTO play_seen (item, device, at) VALUES (?, ?, ?)').bind(item, d.device, now).run();
          await env.DB.prepare('INSERT INTO video_plays (item, n) VALUES (?, 1) ON CONFLICT(item) DO UPDATE SET n = n + 1').bind(item).run();
        }
        const row = await env.DB.prepare('SELECT n FROM video_plays WHERE item = ?').bind(item).first();
        return json(req, { ok: true, n: row ? row.n : 0 });
      }
      // Upload step 1 (admin): the video file itself as the request body, streamed straight into storage.
      if (req.method === 'POST' && url.pathname === '/videos/upload') {
        const gate = await adminGate(req, env, req.headers.get('X-Admin-Code'));
        if (gate === 'wait') return json(req, { error: 'Too many tries. Wait an hour and try again.' }, 429);
        if (gate !== 'ok') return json(req, { error: 'That code is not right' }, 403);
        const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        const len = parseInt(req.headers.get('Content-Length') || '0', 10);
        if (!/^video\/(mp4|quicktime|webm|x-m4v|3gpp)$/.test(type)) return json(req, { error: 'Only MP4, MOV or WebM videos can be uploaded' }, 400);
        if (!len) return json(req, { error: 'No video received' }, 400);
        if (len > 25 * 1024 * 1024) return json(req, { error: 'Video is too big (max 25 MB)' }, 413);
        const w = parseInt(url.searchParams.get('w'), 10) || 0, h = parseInt(url.searchParams.get('h'), 10) || 0;
        const dur = Math.round((parseFloat(url.searchParams.get('dur')) || 0) * 10) / 10, author = clean(url.searchParams.get('author'), MAX_NAME) || null;
        const row = await env.DB.prepare("INSERT INTO photos (w, h, author, hidden, kind, mime, dur, bytes) VALUES (?, ?, ?, 1, 'video', ?, ?, ?) RETURNING id").bind(w, h, author, type, dur, len).first();
        try {
          await env.PHOTOS.put(`video/${row.id}`, req.body, { metadata: { type } });
        } catch (e) {
          await env.DB.prepare('DELETE FROM photos WHERE id = ?').bind(row.id).run();
          return json(req, { error: 'Upload failed. Try again.' }, 500);
        }
        return json(req, { ok: true, id: row.id });
      }
      if (req.method === 'GET' && url.pathname === '/photos') {
        const rows = (await env.DB.prepare('SELECT id, w, h, author, created_at, kind, dur FROM photos WHERE hidden = 0 ORDER BY id DESC').all()).results || [];
        const hid = (await env.DB.prepare('SELECT item FROM photo_hidden').all()).results || [];
        const caps = (await env.DB.prepare('SELECT item, text FROM captions').all()).results || [];
        const plays = (await env.DB.prepare('SELECT item, n FROM video_plays').all()).results || [];
        const base = url.origin;
        return json(req, {
          photos: rows.map(r => ({ id: 'u' + r.id, src: `${base}/photo/${r.id}/full`, thumb: `${base}/photo/${r.id}/thumb`, w: r.w, h: r.h, author: r.author, date: r.created_at,
            ...(r.kind === 'video' ? { kind: 'video', video: `${base}/video/${r.id}`, dur: r.dur } : {}) })),
          hidden: hid.map(x => x.item),
          captions: Object.fromEntries(caps.map(x => [x.item, x.text])),
          plays: Object.fromEntries(plays.map(x => [x.item, x.n]))
        });
      }
      if (req.method === 'POST' && ['/photos/upload', '/photos/delete', '/photos/notify', '/videos/poster', '/photos/caption'].includes(url.pathname)) {
        const multipart = (req.headers.get('Content-Type') || '').startsWith('multipart/form-data');
        const form = multipart ? await req.formData() : null;
        const d = multipart ? {} : await req.json().catch(() => ({}));
        const gate = await adminGate(req, env, multipart ? form.get('code') : d.code);
        if (gate === 'wait') return json(req, { error: 'Too many tries. Wait an hour and try again.' }, 429);
        if (gate !== 'ok') return json(req, { error: 'That code is not right' }, 403);
        if (url.pathname === '/photos/upload') {
          if (!form) return json(req, { error: 'Bad request' }, 400);
          const full = form.get('full'), thumb = form.get('thumb');
          const w = parseInt(form.get('w'), 10) || 0, h = parseInt(form.get('h'), 10) || 0, author = clean(form.get('author'), MAX_NAME) || null;
          if (!full || !thumb || typeof full === 'string' || typeof thumb === 'string') return json(req, { error: 'No photo received' }, 400);
          if (full.size > 3e6 || thumb.size > 5e5) return json(req, { error: 'Photo is too big' }, 413);
          const fb = new Uint8Array(await full.arrayBuffer()), tb = new Uint8Array(await thumb.arrayBuffer());
          const jpeg = b => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
          if (!jpeg(fb) || !jpeg(tb)) return json(req, { error: 'Only photos (JPEG) can be uploaded' }, 400);
          const row = await env.DB.prepare('INSERT INTO photos (w, h, author, hidden) VALUES (?, ?, ?, 1) RETURNING id').bind(w, h, author).first();
          await env.PHOTOS.put(`photo/${row.id}/full`, fb);
          await env.PHOTOS.put(`photo/${row.id}/thumb`, tb);
          await env.DB.prepare('UPDATE photos SET hidden = 0 WHERE id = ?').bind(row.id).run();
          return json(req, { ok: true, id: 'u' + row.id });
        }
        // Upload step 2 (admin): poster + thumbnail made on the phone; this also makes the video visible.
        if (url.pathname === '/videos/poster') {
          if (!form) return json(req, { error: 'Bad request' }, 400);
          const id = parseInt(form.get('id'), 10), full = form.get('full'), thumb = form.get('thumb');
          const row = id ? await env.DB.prepare("SELECT id FROM photos WHERE id = ? AND kind = 'video'").bind(id).first() : null;
          if (!row || !full || !thumb || typeof full === 'string' || typeof thumb === 'string' || full.size > 3e6 || thumb.size > 5e5) return json(req, { error: 'Bad request' }, 400);
          await env.PHOTOS.put(`photo/${id}/full`, await full.arrayBuffer());
          await env.PHOTOS.put(`photo/${id}/thumb`, await thumb.arrayBuffer());
          await env.DB.prepare('UPDATE photos SET hidden = 0 WHERE id = ?').bind(id).run();
          return json(req, { ok: true, id: 'u' + id });
        }
        // Description for a photo or video (any gallery item). Empty text removes it.
        if (url.pathname === '/photos/caption') {
          const item = String(d.item || ''), text = clean(d.text, 300);
          if (!ITEM.test(item) || !item.startsWith('photo:')) return json(req, { error: 'Bad request' }, 400);
          if (text) await env.DB.prepare('INSERT OR REPLACE INTO captions (item, text) VALUES (?, ?)').bind(item, text).run();
          else await env.DB.prepare('DELETE FROM captions WHERE item = ?').bind(item).run();
          return json(req, { ok: true, text });
        }
        if (url.pathname === '/photos/delete') {
          const item = String(d.item || '');
          const up = item.match(/^photo:u(\d+)$/);
          if (up) {
            await env.DB.prepare('UPDATE photos SET hidden = 1 WHERE id = ?').bind(+up[1]).run();
            await env.PHOTOS.delete(`photo/${up[1]}/full`);
            await env.PHOTOS.delete(`photo/${up[1]}/thumb`);
            await env.PHOTOS.delete(`video/${up[1]}`);
          } else if (ITEM.test(item) && item.startsWith('photo:')) {
            await env.DB.prepare('INSERT OR IGNORE INTO photo_hidden (item) VALUES (?)').bind(item).run();
          } else return json(req, { error: 'Bad request' }, 400);
          return json(req, { ok: true });
        }
        const n = Math.max(1, Math.min(50, parseInt(d.count, 10) || 1)), who = clean(d.author, MAX_NAME) || 'The admin';
        const vid = d.kind === 'video';
        const r = await sendAll(env, vid
          ? { title: '🎬 New video', body: `${who} added ${n === 1 ? 'a new video' : n + ' new videos'} to the gallery.`, tag: 'photos', url: 'https://atsocfc.github.io/#photos' }
          : { title: '📸 New photos', body: `${who} added ${n} new photo${n === 1 ? '' : 's'} to the gallery.`, tag: 'photos', url: 'https://atsocfc.github.io/#photos' });
        return json(req, { ok: true, ...r });
      }

      // ---- Squad (players, numbers, positions) and match line-ups, set on the admin page ----
      if (req.method === 'GET' && url.pathname === '/squad') {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'squad'").first();
        // Only posted line-ups are public; drafts are for the admin page (POST /admin/lineups).
        const lu = (await env.DB.prepare('SELECT round, formation, slots, subs, captain, at FROM lineups WHERE posted = 1').all()).results || [];
        return json(req, {
          players: row ? JSON.parse(row.value) : [],
          lineups: Object.fromEntries(lu.map(r => [r.round, { round: r.round, formation: r.formation, slots: JSON.parse(r.slots), subs: JSON.parse(r.subs), captain: r.captain || null, at: r.at }]))
        });
      }
      if (req.method === 'POST' && ['/squad', '/lineup', '/admin/lineups'].includes(url.pathname)) {
        const d = await req.json().catch(() => ({}));
        const gate = await adminGate(req, env, d.code);
        if (gate === 'wait') return json(req, { error: 'Too many tries. Wait an hour and try again.' }, 429);
        if (gate !== 'ok') return json(req, { error: 'That code is not right' }, 403);
        const POS = ['GK', 'DEF', 'WING', 'PIV'];
        if (url.pathname === '/squad') {
          if (!Array.isArray(d.players) || d.players.length > 40) return json(req, { error: 'Bad request' }, 400);
          const players = d.players.map(x => ({ id: /^p\d{1,4}$/.test(x.id) ? x.id : null, name: clean(x.name, 24), num: Math.max(0, Math.min(99, parseInt(x.num, 10) || 0)), pos: POS.includes(x.pos) ? x.pos : 'WING' }))
            .filter(x => x.id && x.name);
          await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('squad', ?)").bind(JSON.stringify(players)).run();
          return json(req, { ok: true, players });
        }
        if (url.pathname === '/admin/lineups') {
          const all = (await env.DB.prepare('SELECT round, formation, slots, subs, captain, posted, at FROM lineups').all()).results || [];
          return json(req, { lineups: Object.fromEntries(all.map(r => [r.round, { round: r.round, formation: r.formation, slots: JSON.parse(r.slots), subs: JSON.parse(r.subs), captain: r.captain || null, posted: !!r.posted, at: r.at }])) });
        }
        const round = parseInt(d.round, 10);
        if (!round || round > 99) return json(req, { error: 'Bad request' }, 400);
        if (d.clear) { await env.DB.prepare('DELETE FROM lineups WHERE round = ?').bind(round).run(); return json(req, { ok: true }); }
        // action: 'draft' (save, keep hidden), 'post' (save and show in the app), 'hold' (hide again), 'save' (save, keep current state)
        const action = ['draft', 'post', 'hold', 'save'].includes(d.action) ? d.action : 'save';
        const prev = await env.DB.prepare('SELECT posted FROM lineups WHERE round = ?').bind(round).first();
        const posted = action === 'post' ? 1 : action === 'save' ? (prev ? prev.posted : 0) : 0;
        const formation = ['diamond', 'box', 'three', 'two11'].includes(d.formation) ? d.formation : 'diamond';
        const slots = {}, ids = /^p\d{1,4}$/;
        for (const [k, v] of Object.entries(d.slots || {})) if (/^[a-z]{1,3}$/.test(k) && ids.test(v)) slots[k] = v;
        const subs = (Array.isArray(d.subs) ? d.subs : []).filter(v => ids.test(v)).slice(0, 20);
        const captain = ids.test(d.captain || '') && (Object.values(slots).includes(d.captain) || subs.includes(d.captain)) ? d.captain : null;
        await env.DB.prepare('INSERT OR REPLACE INTO lineups (round, formation, slots, subs, posted, captain) VALUES (?, ?, ?, ?, ?, ?)').bind(round, formation, JSON.stringify(slots), JSON.stringify(subs), posted, captain).run();
        let sent = null;
        if (d.notify && action === 'post') {
          const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'squad'").first();
          const sq = row ? JSON.parse(row.value) : [], nm = id => (sq.find(p => p.id === id) || {}).name || '?';
          const start = Object.values(slots).map(nm).join(', ');
          sent = await sendAll(env, { title: '📋 Line-up is out: ' + (clean(d.label, 80) || 'Round ' + round), body: (captain ? 'Captain: ' + nm(captain) + '. ' : '') + 'Starting: ' + start + (subs.length ? '. Subs: ' + subs.map(nm).join(', ') : '') + '.', tag: 'lineup-' + round, url: 'https://atsocfc.github.io/#home' });
        }
        return json(req, { ok: true, sent, posted: !!posted });
      }

      // Reminder pop-up (e.g. "Payment to Matt $10") shown after the result pop-up. Edited on the admin page.
      if (req.method === 'GET' && url.pathname === '/reminder') {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'reminder'").first();
        return json(req, row ? JSON.parse(row.value) : { show: false });
      }
      if (req.method === 'POST' && url.pathname === '/reminder') {
        const d = await req.json().catch(() => ({}));
        const gate = await adminGate(req, env, d.code);
        if (gate === 'wait') return json(req, { error: 'Too many tries. Wait an hour and try again.' }, 429);
        if (gate !== 'ok') return json(req, { error: 'That code is not right' }, 403);
        const r = { show: !!d.show, title: clean(d.title, 40), big: clean(d.big, 14), note: clean(d.note, 160) };
        if (r.show && !r.title) return json(req, { error: 'Add a heading for the reminder' }, 400);
        await env.DB.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('reminder', ?)").bind(JSON.stringify(r)).run();
        return json(req, { ok: true, reminder: r });
      }

      if (url.pathname === '/') return json(req, { ok: true, service: 'atsoc-comments' });
      return json(req, { error: 'Not found' }, 404);
    } catch (e) {
      return json(req, { error: 'Something went wrong' }, 500);
    }
  }
};
