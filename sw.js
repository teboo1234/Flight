// CheckDeck service worker — one worker for every page in this folder.
//
// Why one worker: all the apps share the same folder (scope "./"), and a folder
// can only have one service worker. Previously Flight/IFR registered sw.js and
// Briefing registered briefing-sw.js, so whichever registered last replaced the
// other, and any page that wasn't cached fell back to the Flight app.
//
// Strategy
//  - Install: pre-cache EVERY page, manifest and icon, so all tiles on the home
//    page work offline even if they've never been opened.
//  - Pages and files in this folder: network-first (an upload always wins when
//    online), falling back to the cached copy of THAT page. Only if a page has
//    never been cached does it fall back to the home page — never to Flight.
//  - Google Fonts / cdnjs: served from cache when available, refreshed in the
//    background when online.
//
// Bump CACHE_NAME when the file list changes.
const CACHE_NAME = 'checkdeck-cache-v4';
// Smallest first, so most tiles are ready within a second or two; the big
// regulation readers (Part-NCO, SERA) come last.
const PAGES = [
  './home.html',
  './SRG2128.html',
  './emergencies.html',
  './ppl.html',
  './ref.html',
  './plan.html',
  './brief.html',
  './index.html',
  './ifr.html',
  './nco.html',
  './sera.html'
];
const ASSETS = [
  './app.webmanifest', './manifest.json', './ifr-manifest.json', './briefing-manifest.json',
  './icon-180.png', './icon-192.png', './icon-512.png',
  './ifr-icon-180.png', './ifr-icon-192.png', './ifr-icon-512.png',
  './briefing-icon-180.png', './briefing-icon-192.png', './briefing-icon-512.png'
];
const PRECACHE = PAGES.concat(ASSETS);
const EXTERNAL_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdnjs.cloudflare.com'];

// Download a list of files into the cache, 3 at a time.
// cache:'no-cache' makes the browser ask the server "has this changed?" — an
// unchanged file comes back as a tiny 304 instead of being downloaded again.
function cacheAll(list, onProgress){
  var i = 0, done = 0;
  return caches.open(CACHE_NAME).then(function(cache){
    function next(){
      if(i >= list.length) return Promise.resolve();
      var url = list[i++];
      return fetch(new Request(url, { cache: 'no-cache' })).then(function(res){
        if(res && res.ok) return cache.put(url, res);
      }).catch(function(){ /* offline or missing — keep any older copy */ })
        .then(function(){ done++; if(onProgress) onProgress(done, list.length); return next(); });
    }
    return Promise.all([next(), next(), next()]);
  });
}
function missingFrom(list){
  return caches.open(CACHE_NAME).then(function(cache){
    return Promise.all(list.map(function(u){ return cache.match(u).then(function(r){ return r ? null : u; }); }));
  }).then(function(r){ return r.filter(Boolean); });
}

// Install quickly (home page only); the home page then fills in the rest with progress.
self.addEventListener('install', function(event){
  event.waitUntil(cacheAll(['./home.html']));
  self.skipWaiting();
});

// Carry saved copies over from older cache versions so nothing is downloaded twice.
self.addEventListener('activate', function(event){
  event.waitUntil(
    caches.keys().then(function(keys){
      var old = keys.filter(function(k){ return k !== CACHE_NAME && /^checkdeck-/.test(k); });
      return caches.open(CACHE_NAME).then(function(cache){
        return Promise.all(old.map(function(k){
          return caches.open(k).then(function(oc){
            return oc.keys().then(function(reqs){
              return Promise.all(reqs.map(function(r){
                return cache.match(r).then(function(have){
                  if(have) return;
                  return oc.match(r).then(function(res){ if(res) return cache.put(r, res); });
                });
              }));
            });
          }).then(function(){ return caches.delete(k); });
        }));
      });
    }).then(function(){ return self.clients.claim(); })
  );
});

// The home page asks: what's missing? then (missing first) refresh everything.
self.addEventListener('message', function(event){
  var src = event.source, d = event.data || {};
  function say(m){ try{ if(src) src.postMessage(m); }catch(e){} }
  if(d.type === 'offline-status'){
    event.waitUntil(missingFrom(PRECACHE).then(function(miss){ say({ type:'offline-status', missing: miss.length, total: PRECACHE.length }); }));
  }
  if(d.type === 'precache-all'){
    event.waitUntil(missingFrom(PRECACHE).then(function(miss){
      var rest = d.missingOnly ? [] : PRECACHE.filter(function(u){ return miss.indexOf(u) === -1; });
      var list = miss.concat(rest);
      return cacheAll(list, function(n, t){ say({ type:'precache-progress', done:n, total:t }); });
    }).then(function(){ say({ type:'precache-done' }); }));
  }
});

// Network-first, but don't wait forever on a weak signal: after 3 s use the saved copy.
function networkFirst(req){
  return new Promise(function(resolve){
    var settled = false;
    function fromCache(){
      return caches.match(req, { ignoreSearch: true }).then(function(cached){
        if(cached) return cached;
        if(req.mode === 'navigate') return caches.match('./home.html');
        return null;
      });
    }
    var timer = setTimeout(function(){
      fromCache().then(function(c){ if(c && !settled){ settled = true; resolve(c); } });
    }, 3000);
    fetch(req).then(function(res){
      if(res && res.ok){
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function(cache){ cache.put(req, copy); });
      }
      if(!settled){ settled = true; clearTimeout(timer); resolve(res); }
    }).catch(function(){
      clearTimeout(timer);
      fromCache().then(function(c){
        if(!settled){ settled = true; resolve(c || new Response('', { status: 504, statusText: 'Offline' })); }
      });
    });
  });
}

self.addEventListener('fetch', function(event){
  var req = event.request;
  if(req.method !== 'GET') return;
  var url = new URL(req.url);

  // Fonts and library CDNs: cache-first, refresh in the background.
  if(url.origin !== self.location.origin){
    if(EXTERNAL_HOSTS.indexOf(url.hostname) === -1) return;
    event.respondWith(caches.open(CACHE_NAME).then(function(cache){
      return cache.match(req).then(function(cached){
        var net = fetch(req).then(function(res){
          if(res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
          return res;
        }).catch(function(){ return cached; });
        return cached || net;
      });
    }));
    return;
  }

  // Same folder: network-first (3 s limit), then the cached copy of this exact file.
  event.respondWith(networkFirst(req));
});
