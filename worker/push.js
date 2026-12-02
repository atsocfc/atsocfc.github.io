// Web Push (notifications to phones) using only the built-in WebCrypto API.
// VAPID signing (RFC 8292) and message encryption "aes128gcm" (RFC 8291 / RFC 8188).
// The private signing key lives in the D1 table `config` (key 'vapid_jwk'), not in this public code.

const enc = new TextEncoder();
export const b64u = buf => {
  let s = ''; const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const ub64u = str => {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

// Encrypt `payload` (string) for one subscription. Returns the request body bytes.
export async function encryptPayload(payload, p256dhB64, authB64) {
  const uaPublic = ub64u(p256dhB64), authSecret = ub64u(authB64);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plain = concat(enc.encode(payload), new Uint8Array([2])); // 0x02 = last (only) record
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

const keyCache = {};
async function vapidKey(env) {
  if (keyCache.k) return keyCache.k;
  const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'vapid_jwk'").first();
  const jwk = JSON.parse(row.value);
  const priv = await crypto.subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const pub = b64u(concat(new Uint8Array([4]), ub64u(jwk.x), ub64u(jwk.y)));
  return (keyCache.k = { priv, pub });
}
export async function vapidHeader(env, endpoint) {
  const { priv, pub } = await vapidKey(env);
  const aud = new URL(endpoint).origin;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:atsocfc@users.noreply.github.com' })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${pub}`;
}

// Only real browser push services may be stored as subscriptions.
export function allowedEndpoint(ep) {
  try {
    const u = new URL(ep);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname;
    return h === 'fcm.googleapis.com' || h.endsWith('.push.apple.com') || h.endsWith('.push.services.mozilla.com')
      || h === 'push.services.mozilla.com' || h.endsWith('.notify.windows.com');
  } catch (e) { return false; }
}

export async function sendOne(env, sub, message) {
  const body = await encryptPayload(JSON.stringify(message), sub.p256dh, sub.auth);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': await vapidHeader(env, sub.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
      'Urgency': 'high'
    },
    body
  });
  return r.status;
}

// Send to every subscribed phone. Removes phones that have turned notifications off.
export async function sendAll(env, message) {
  const subs = (await env.DB.prepare('SELECT endpoint, p256dh, auth, fails, device, name FROM push_subs').all()).results || [];
  let sent = 0, failed = 0;
  await Promise.all(subs.map(async s => {
    let status = 0;
    // Each phone's copy carries its own phone id (dv), so the phone can report "received" / "opened" / answers.
    try { status = await sendOne(env, s, { ...message, dv: s.device || '' }); } catch (e) { status = 0; }
    if (status >= 200 && status < 300) {
      sent++;
      if (message.id && s.device) await env.DB.prepare("INSERT OR IGNORE INTO ann_events (ann_id, device, kind, name) VALUES (?, ?, 'sent', ?)").bind(message.id, s.device, s.name).run();
      if (s.fails) await env.DB.prepare('UPDATE push_subs SET fails = 0 WHERE endpoint = ?').bind(s.endpoint).run();
    } else {
      failed++;
      if (status === 404 || status === 410 || s.fails >= 4) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint).run();
      else await env.DB.prepare('UPDATE push_subs SET fails = fails + 1 WHERE endpoint = ?').bind(s.endpoint).run();
    }
  }));
  return { sent, failed, total: subs.length };
}
