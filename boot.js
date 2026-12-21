// Runs first, before any of the app's code, so it works even when the app itself is what gets stuck.
//  - Boot guard: every visit marks itself "starting", then "running" with a heartbeat (app.js), and "ok" when the page is
//    left normally. If the last visit never left normally (it froze, or the phone killed it), this visit starts in the
//    plain view (app.js reads window.__bootBad), however long ago that was: reopening never lands on the screen that froze.
//  - Two failed visits in a row: the service worker is asked for a newer copy and the page reloads once. The saved copy
//    is never thrown away by itself (only by the Reset button, and only when the site answers), so a half-down site can
//    never leave a phone with nothing to start offline.
//  - The loading screen offers the plain view after 15 s, and a full reset of the saved app after 30 s.
//  - A start-up file that would not download (__bootLoadFailed, called by the starter in index.html) reloads the page,
//    twice at most, and never counts as a failed visit or puts settings aside.
(function () {
  var now = Date.now(), last = null, fails = 0, win = "";
  try { last = JSON.parse(localStorage.getItem("t.boot") || "null"); } catch (e) {}
  // Each page (tab, window or installed app, and each load of it) has its own id and holds a Web Lock named after it for
  // as long as it is open. The marker is shared by every page of the site, so a marker left by a page whose lock is still
  // held and that answers a roll call is that page at work (the site open in a tab while the installed app starts, quick
  // relaunches, a background tab, a window opened from another), not a failed visit. A closed or killed page has let go
  // of its lock, so its marker counts; so does a page that holds it but stays silent through two roll calls (frozen).
  // The id is made per load, never kept in sessionStorage: a window opened from another copies that (review 12-20).
  // Without Web Locks: a marker under 25 s (starting) or 12 s (running) old counts as another page at work.
  win = now.toString(36) + Math.random().toString(36).slice(2, 8);
  window.__win = win;
  var locks = null; try { locks = navigator.locks && navigator.locks.query ? navigator.locks : null; if (locks && win) locks.request("t.win." + win, function () { return new Promise(function () {}); }).catch(function () {}); } catch (e) { locks = null; }
  var stopped = !!last && (last.state === "starting" || last.state === "running") && now - (last.at || 0) < 7 * 864e5;
  var elsewhere = stopped && !!last.win;
  var reset = false; try { reset = sessionStorage.getItem("t.reset") === "1"; } catch (e) {}
  function decide(bad) {
    fails = bad ? (last.fails || 0) + 1 : 0;
    window.__bootBad = bad ? { fails: fails, where: last.where || "", at: last.at || 0 } : null;
    if (bad || !elsewhere) try { localStorage.setItem("t.boot", JSON.stringify({ state: "starting", at: now, fails: fails, win: win })); } catch (e) {}
    // Two failed visits in a row: ask for a newer copy of the app and load once more, never throwing the saved copy away
    // (a newer copy only takes over once every file it needs has downloaded and checked out, sw.js). Deleting it here
    // left nothing to start from when the site was half down (review 12-20). The Reset button still clears it by hand.
    if (fails >= 2 && !reset) {
      try { sessionStorage.setItem("t.reset", "1"); } catch (e) {}
      renew(function () { location.reload(); });
    }
  }
  // Every window answers a roll call from its own main thread, so a frozen window holding its lock stays silent.
  var bc = null; try { bc = new BroadcastChannel("t.alive"); bc.onmessage = function (e) { if (e.data && e.data.q === win) bc.postMessage({ a: win }); }; } catch (e) { bc = null; }
  if (elsewhere && locks) { // app.js waits on this (under 2.5 s) before it reads __bootBad
    var call = function (ms) { return new Promise(function (r) { // does the page that left the marker answer within ms?
      var t = setTimeout(function () { bc.removeEventListener("message", h); r(false); }, ms);
      var h = function (e) { if (e.data && e.data.a === last.win) { clearTimeout(t); bc.removeEventListener("message", h); r(true); } };
      bc.addEventListener("message", h); bc.postMessage({ q: last.win });
    }); };
    window.__bootCheck = Promise.race([new Promise(function (r) { setTimeout(function () { r(true); }, 2500); }), locks.query().then(function (q) {
      if (!(q.held || []).some(function (l) { return l.name === "t.win." + last.win; })) return false; // closed or killed
      if (!bc) return true; // open, and no way to ask: never a crash
      return call(600).then(function (ok) { return ok || call(900); }); // a page busy for a moment answers the second call
    })]).then(function (alive) { decide(!alive); }, function () { decide(false); }); // no answer at all: never a crash
  } else decide(stopped && !(elsewhere && now - (last.at || 0) < (last.state === "starting" ? 25e3 : 12e3)));
  // Ask the service worker for a newer copy (it takes over only when complete), then go on; at most 4 s.
  function renew(then) {
    var done = false, go = function () { if (!done) { done = true; then(); } };
    try { if (navigator.serviceWorker && navigator.onLine !== false) navigator.serviceWorker.getRegistration().then(function (r) { return r && r.update(); }).then(go, go); else go(); } catch (e) { go(); }
    setTimeout(go, 4000);
  }
  function resetApp(then) {
    // The saved app copy is thrown away only when the site answers right now, so a new one can be fetched: offline, or
    // with the site unreachable while the browser says online, it is the only copy and is kept, whoever asks.
    if (navigator.onLine === false) { then(); return; }
    var ac = window.AbortController ? new AbortController() : null, to = setTimeout(function () { if (ac) ac.abort(); }, 4000);
    fetch("version.json?reset=" + Date.now(), { cache: "no-store", signal: ac ? ac.signal : undefined }).then(function (r) { clearTimeout(to); if (r.ok) wipe(then); else then(); }, function () { clearTimeout(to); then(); });
  }
  function wipe(then) {
    var jobs = [];
    try { if (navigator.serviceWorker) jobs.push(navigator.serviceWorker.getRegistration().then(function (r) { return r && r.scope === new URL("./", location.href).href && r.unregister(); })); } catch (e) {}
    try { if (window.caches) jobs.push(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return /^t-v\d+|^dt-fixed/.test(k); }).map(function (k) { return caches.delete(k); })); })); } catch (e) {}
    var done = false, go = function () { if (!done) { done = true; then(); } };
    Promise.all(jobs).then(go, go); setTimeout(go, 4000); // never wait on a stuck storage call
  }
  // Start-up check. app.js says when it has run (__appRan), when it is waiting on the network (__bootWait, around every
  // wait before the first screen) and when the first screen is drawn (__started). Run, not waiting and not drawn means
  // its code stopped on an error, most often over something saved on this device: a setting it can no longer read, or a
  // saved copy of the app that no longer matches. Leaving such a page is not a failed visit to the guard above (a quick
  // exit is normal), so it would stop the same way on every visit. It is healed here, once per tab: every t.* setting is
  // put aside (t.safe.*, "Restore my layers" brings them back), the saved brief is dropped (it loads again), the saved
  // copy of the app is thrown away, and the page reloads into the plain view with a note. If it stops again after that,
  // a message with the error and a reset button is shown instead, so it never reloads in a loop.
  var err = "";
  var note = function (e) { if (window.__started || err) return; try { var x = e.reason !== undefined ? e.reason : e.error || e.message; err = String((x && x.message) || x || "").slice(0, 200); } catch (z) {} };
  addEventListener("error", note); addEventListener("unhandledrejection", note);
  function heal() {
    window.__healing = true; // app.js then leaves the state below as it is when the page goes
    var off = navigator.onLine === false;
    try {
      var ks = []; for (var i = 0; i < localStorage.length; i++) ks.push(localStorage.key(i));
      ks.forEach(function (k) {
        if (!k || k.indexOf("t.") !== 0 || k.indexOf("t.safe.") === 0 || k === "t.boot" || k === "t.healed") return;
        if (k === "t.brief" || k === "t.brief.sig") return; // the saved brief is checked by app.js before use (realBrief): kept
        try { var v = localStorage.getItem(k); localStorage.removeItem(k); if (v != null) localStorage.setItem("t.safe." + k.slice(2), v); } catch (e) {}
      });
      localStorage.setItem("t.boot", JSON.stringify({ state: "starting", at: Date.now(), fails: 0, where: "start-up", win: win }));
    } catch (e) {}
    if (off) location.reload(); else renew(function () { location.reload(); });
  }
  function stuck() {
    if (document.querySelector(".boot-fail")) return;
    var n = document.createElement("div"); n.className = "safe-note boot-fail"; n.setAttribute("role", "alert"); n.style.zIndex = "9999"; // above the loading screen
    n.appendChild(document.createTextNode("The terminal couldn't finish starting on this device, even with your settings put aside. Resetting clears the saved copy of the app and loads it again. Your saved maps and data are kept. "));
    var rb2 = document.createElement("button"); rb2.type = "button"; rb2.textContent = "Reset the app on this device";
    rb2.onclick = function () { rb2.disabled = true; resetApp(function () { location.reload(); }); };
    n.appendChild(rb2);
    var hl = document.createElement("a"); hl.href = "help.html"; hl.textContent = "Help"; hl.style.marginLeft = "12px"; n.appendChild(hl);
    if (err) { var d = document.createElement("div"); d.className = "dim"; d.textContent = "What stopped it: " + err; n.appendChild(d); }
    document.body.appendChild(n);
  }
  // A file the start needs did not download, even after the starter's three retries (index.html). Nothing on this device
  // is wrong, so nothing is put aside and the next visit is not counted as a failed one: the loading screen says so and
  // the page loads again by itself, at most twice per tab, then waits for a tap. (2026-12-19: GitHub Pages answered 503
  // for Cesium.js; the app started without it, stopped on its first line, and the heal above put every setting aside.)
  window.__bootLoadFailed = function (file) {
    if (window.__bootLoadFail) return;
    window.__bootLoadFail = file || "?";
    try { localStorage.setItem("t.boot", JSON.stringify({ state: "ok", at: Date.now(), fails: 0 })); } catch (e) {}
    var n = 9; try { n = +sessionStorage.getItem("t.loadTry") || 0; sessionStorage.setItem("t.loadTry", String(n + 1)); if (sessionStorage.getItem("t.loadTry") !== String(n + 1)) n = 9; } catch (e) {}
    var bx = document.getElementById("boot"), tx = document.getElementById("bootTxt");
    // Survival is saved separately and opens offline, so it is offered from the first failure (review 12-20)
    var kit = function (el, gap) { if (!el || el.querySelector && el.querySelector(".boot-kit")) return; var a = document.createElement("a"); a.className = "boot-kit"; a.href = "survival.html"; a.textContent = "Open Survival"; var to = el.parentNode && el.tagName !== "DIV" ? el.parentNode : el; a.style.cssText = "display:inline-block;min-height:44px;line-height:44px;padding:0 10px;color:#0a84ff;font-size:16px;text-decoration:none;margin-left:" + (to.id === "boot" ? "0" : gap); to.appendChild(a);
      // offered offline only when Survival's page and script are saved on this device (review rc6: never a dead end)
      if (navigator.onLine === false) try { Promise.all([caches.match("survival.html"), caches.match("survival.js")]).then(function (h) { if (!h[0] || !h[1]) a.remove(); }, function () { a.remove(); }); } catch (e) { a.remove(); } };
    if (n < 2) {
      if (tx) tx.textContent = "Part of the app didn't download. Trying again in 5 s (try " + (n + 2) + " of 3).";
      kit(tx, "10px");
      setTimeout(function () { location.reload(); }, 5000);
      return;
    }
    if (bx) bx.className = "slow";
    if (tx) tx.textContent = "Part of the app didn't download.";
    var m = document.createElement("div"); m.className = "safe-note boot-load"; m.setAttribute("role", "alert"); m.style.zIndex = "9999"; m.style.maxWidth = "calc(100vw - 16px)"; m.style.boxSizing = "border-box"; m.style.whiteSpace = "normal"; m.style.overflowWrap = "anywhere"; // fits a 320 px phone (review rc5: 550 px wide)
    m.appendChild(document.createTextNode("Part of the app didn't download, after several tries. The site's server or this connection is having trouble right now. Nothing on this device was changed. "));
    var tb = document.createElement("button"); tb.type = "button"; tb.textContent = "Try again";
    tb.onclick = function () { tb.disabled = true; location.reload(); };
    m.appendChild(tb);
    var hl2 = document.createElement("a"); hl2.href = "help.html"; hl2.textContent = "Help"; hl2.style.cssText = "display:inline-block;min-height:44px;line-height:44px;padding:0 10px;margin-left:12px"; m.appendChild(hl2);
    kit(m, "12px");
    document.body.appendChild(m);
  };
  var dead = 0, poll = setInterval(function () {
    if (window.__started) { clearInterval(poll); try { sessionStorage.removeItem("t.loadTry"); } catch (e) {} return; }
    if (!window.__appRan || window.__bootWait) { dead = 0; return; }
    if (++dead < 2) return; // seen twice, 1.5 s apart
    clearInterval(poll);
    var once = false; try { once = sessionStorage.getItem("t.startHeal") === "1"; } catch (e) {}
    if (!once) { try { sessionStorage.setItem("t.startHeal", "1"); once = sessionStorage.getItem("t.startHeal") !== "1"; } catch (e) { once = true; } } // no tab memory: never reload
    if (once) stuck(); else heal();
  }, 1500);
  var b = document.getElementById("boot"), t = document.getElementById("bootTxt");
  if (!b) return;
  setTimeout(function () { if (!b.isConnected || window.__bootLoadFail) return; b.className = "slow"; t.textContent = "Still loading. The connection or this device is slow right now."; }, 15000);
  setTimeout(function () { if (!b.isConnected) return; var r = document.getElementById("bootReset"); if (r) r.hidden = false; }, 30000);
  var plain = function () { try { localStorage.setItem("t.boot", JSON.stringify({ state: "starting", at: Date.now(), fails: 1 })); } catch (e) {} };
  document.getElementById("bootSafe").onclick = function () { plain(); location.reload(); };
  var rb = document.getElementById("bootReset");
  if (rb) rb.onclick = function () { plain(); try { sessionStorage.setItem("t.reset", "1"); } catch (e) {} resetApp(function () { location.reload(); }); };
})();
