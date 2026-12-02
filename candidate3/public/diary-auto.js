/*
 * Automatic provider refresh for signed-in diary pages.
 *
 * The server owns the schedule (hourly, lesson ends and its own worker), so the browser only
 * asks it to queue a refresh on open/foreground/online and polls the lightweight status while
 * visible. A page rendered by the server carries data-rendered-at: the DOM must never be
 * reloaded for data older than that, and it must never be reloaded while the person is editing.
 *
 * Chrome 83-safe: no Array.prototype.at, String.replaceAll or Element.replaceChildren.
 */
(function () {
  "use strict";
  var body = document.body;
  if (!body) return;
  var viewer = body.getAttribute("data-viewer") || "";
  if (!viewer) return; // welcome/auth pages have no viewer
  var csrf = body.getAttribute("data-csrf") || "";
  var renderedAt = parseInt(body.getAttribute("data-rendered-at") || "0", 10);
  if (!(renderedAt > 0)) renderedAt = Date.now();

  var IDLE_MS = 30000;   // quiet foreground poll
  var ACTIVE_MS = 2000;  // while the server reports syncing/queued, or a DOM reload is pending
  var EDIT_IDLE_MS = 1200; // let focus settle between fields before a deferred reload

  var baseline = renderedAt; // newest provider data the visible DOM is known to contain
  var pending = false;       // server has data newer than this DOM; reload when safe
  var refreshing = false;    // POST in flight; duplicate triggers coalesce into it
  var polling = false;
  var timer = null;
  var editTimer = null;
  var stopped = false;
  // Values as rendered. A JS-prefilled control is stable until the person actually changes it.
  var initial = new WeakMap();

  function visible() {
    return !stopped && document.visibilityState === "visible";
  }

  function request(path, method) {
    var options = {
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Accept": "application/json" }
    };
    if (method) {
      options.method = method;
      options.headers["Content-Type"] = "application/json";
      if (csrf) options.headers["X-CSRF-Token"] = csrf;
      options.body = "{}";
    }
    return fetch(path, options);
  }

  function snapshot(control) {
    var tag = control.tagName;
    if (tag === "SELECT") {
      var selected = [];
      for (var i = 0; i < control.options.length; i++) selected.push(control.options[i].selected);
      initial.set(control, { selected: selected });
    } else if (control.type === "checkbox" || control.type === "radio") {
      initial.set(control, { checked: control.checked });
    } else {
      initial.set(control, { value: control.value });
    }
  }

  function rememberControls() {
    var list = document.querySelectorAll("input,textarea,select");
    for (var i = 0; i < list.length; i++) snapshot(list[i]);
  }

  function isEditable(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.isContentEditable) return true;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)
      && !/^(hidden|button|submit|reset|image|file)$/.test(node.type || "");
  }

  // A control is changed when it differs from what the server rendered, not merely from its
  // HTML default (plenty of fields are prefilled by script). Stable prefilled data is ignored.
  function changed(control) {
    var tag = control.tagName;
    var type = (control.type || "").toLowerCase();
    if (tag === "BUTTON") return false;
    if (tag === "INPUT" && /^(hidden|button|submit|reset|image|file)$/.test(type)) return false;
    var base = initial.get(control);
    if (tag === "SELECT") {
      for (var i = 0; i < control.options.length; i++) {
        var was = base ? base.selected[i] : control.options[i].defaultSelected;
        if (control.options[i].selected !== was) return true;
      }
      return false;
    }
    if (type === "checkbox" || type === "radio") {
      return control.checked !== (base ? base.checked : control.defaultChecked);
    }
    return control.value !== (base ? base.value : control.defaultValue);
  }

  function anyChangedControl() {
    var list = document.querySelectorAll("input,textarea,select");
    for (var i = 0; i < list.length; i++) if (changed(list[i])) return true;
    return false;
  }

  function queueHasRows(key) {
    try {
      var rows = JSON.parse(localStorage.getItem(key) || "[]");
      return !!(rows && rows.length);
    } catch (e) {
      return true; // an unreadable queue is not a reason to reload either
    }
  }

  // A reload must not remove a draft, the caret, an open editor or an unsent sentence.
  function safeToReload() {
    if (isEditable(document.activeElement)) return false;
    if (document.querySelector("[data-pending-attachments]")) return false;
    if (document.querySelector("[aria-busy='true']")) return false;
    if (document.querySelector("#timetable-editor:not([hidden])")) return false;
    if (document.querySelector("details.more[open] textarea, details.more[open] input:not([type=hidden])")) return false;
    if (document.querySelector("[data-dirty='1'],[data-dirty='true'],.is-dirty,.dirty")) return false;
    if (anyChangedControl()) return false;
    if (queueHasRows("td3.outbox")) return false;
    // The desktop homework editor has its own per-viewer queue; it is not the shared outbox.
    if (queueHasRows("td3.homeworkQueue." + (viewer || "guest"))) return false;
    return true;
  }

  function scheduleEditCheck() {
    if (!pending || editTimer) return;
    editTimer = setTimeout(function () {
      editTimer = null;
      maybeReload();
    }, EDIT_IDLE_MS);
  }

  function maybeReload() {
    if (!pending || !visible()) return;
    if (navigator.onLine === false) return;
    if (!safeToReload()) {
      scheduleEditCheck();
      return;
    }
    pending = false;
    stopped = true; // one navigation only; guard against a second timer racing the unload
    clearTimer();
    location.reload();
  }

  function observe(status) {
    if (!status) return;
    var at = Number(status.updatedAt);
    if (isFinite(at) && at > baseline) pending = true;
    if (pending) maybeReload();
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function poll() {
    timer = null;
    if (!visible() || polling) return;
    if (navigator.onLine === false) {
      schedule(IDLE_MS);
      return;
    }
    polling = true;
    request("/api/diary/refresh").then(function (r) {
      if (!r || !r.ok) return null;
      return r.json().catch(function () { return null; });
    }).then(function (status) {
      polling = false;
      if (!visible()) return;
      if (!status) {
        schedule(IDLE_MS);
        return;
      }
      observe(status);
      if (!stopped) schedule(status.syncing || status.queued || pending ? ACTIVE_MS : IDLE_MS);
    }).catch(function () {
      polling = false;
      if (!visible()) return;
      schedule(IDLE_MS);
    });
  }

  function schedule(ms) {
    clearTimer();
    if (!visible()) return;
    timer = setTimeout(poll, ms);
  }

  function autoRefresh() {
    if (!visible() || refreshing) return; // duplicate open/foreground/online triggers coalesce
    if (navigator.onLine === false) {
      schedule(IDLE_MS);
      return;
    }
    refreshing = true;
    request("/api/diary/refresh", "POST").then(function (r) {
      if (!r || !r.ok) return null;
      return r.json().catch(function () { return null; });
    }).then(function (status) {
      refreshing = false;
      if (!visible()) return;
      if (status) observe(status);
      if (!stopped) schedule(status && (status.syncing || status.queued) ? ACTIVE_MS : IDLE_MS);
    }).catch(function () {
      refreshing = false;
      if (!visible()) return;
      // Offline or a transient failure: keep the page and its edits untouched.
      schedule(IDLE_MS);
    });
  }

  function foreground() {
    if (!visible()) {
      clearTimer();
      if (editTimer) {
        clearTimeout(editTimer);
        editTimer = null;
      }
      return;
    }
    autoRefresh();
    if (pending) maybeReload();
  }

  document.addEventListener("visibilitychange", foreground);
  window.addEventListener("online", foreground);
  window.addEventListener("offline", function () {
    clearTimer();
  });
  window.addEventListener("pagehide", function () {
    stopped = true;
    clearTimer();
  });
  // Back/forward cache restores the same document; automatic refresh must resume, not stay dead.
  window.addEventListener("pageshow", function (event) {
    if (!event.persisted) return;
    stopped = false;
    foreground();
  });
  document.addEventListener("focusout", function () { if (pending) scheduleEditCheck(); }, true);
  document.addEventListener("click", function () { if (pending) scheduleEditCheck(); }, true);
  document.addEventListener("input", function () { if (pending) scheduleEditCheck(); }, true);
  document.addEventListener("change", function () { if (pending) scheduleEditCheck(); }, true);

  // Ask once on load; the server debounces new opens, the baseline keeps this page stable.
  rememberControls();
  autoRefresh();
})();
