// ATSOC FC app – service worker. Only shows notifications; it does not cache anything,
// so the app always loads fresh scores.
var API = 'https://atsoc-comments.aljaid-bahtiar.workers.dev';
self.addEventListener('install', function(){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });

function post(path, body){
  return fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(function(r){ return r.json(); }).catch(function(){ return {}; });
}

self.addEventListener('push', function(e){
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch(err){ d = { body: e.data ? e.data.text() : '' }; }
  var opts = {
    body: d.body || '',
    icon: 'icon-crest-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || './', id: d.id || 0, dv: d.dv || '', rsvp: !!d.rsvp }
  };
  // Answer buttons on the notification (Android/desktop; iPhone shows none and opens the app instead).
  if (d.rsvp) opts.actions = [{ action: 'yes', title: "✅ I'm in" }, { action: 'no', title: "❌ Can't make it" }];
  var jobs = [self.registration.showNotification(d.title || 'ATSOC FC', opts)];
  if (d.id && d.dv) jobs.push(post('/ann/event', { id: d.id, device: d.dv, kind: 'received' }));
  e.waitUntil(Promise.all(jobs));
});

function openApp(url){
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list){
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.url.indexOf(self.registration.scope) === 0 && c.url.indexOf('admin.html') < 0 && 'focus' in c) {
        c.postMessage({ url: url });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  });
}

self.addEventListener('notificationclick', function(e){
  var n = e.notification, d = n.data || {};
  var url = new URL(d.url || './', self.registration.scope).href;
  n.close();
  if ((e.action === 'yes' || e.action === 'no') && d.id && d.dv) {
    // Answer straight from the notification. If the phone has no name yet, open the app to ask for it.
    e.waitUntil(post('/rsvp', { id: d.id, device: d.dv, answer: e.action }).then(function(r){
      if (r && r.ok) return self.registration.showNotification(e.action === 'yes' ? "✅ You're in" : '❌ Got it, you can’t make it', {
        body: 'Thanks! You can change your answer in the app.', icon: 'icon-crest-192.png', tag: n.tag || undefined, data: d
      });
      return openApp(url);
    }));
    return;
  }
  var jobs = [openApp(url)];
  if (d.id && d.dv) jobs.push(post('/ann/event', { id: d.id, device: d.dv, kind: 'opened' }));
  e.waitUntil(Promise.all(jobs));
});
