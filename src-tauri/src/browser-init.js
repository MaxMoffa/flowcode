// Flowcode agent browser control, macOS / Linux: runs at document start in every frame of an in-app browser tab
// (Windows reads the console and answers dialogs through the DevTools protocol instead and never gets this).
// It keeps the latest console lines in a hidden array, in the lines `browser_console` shows, and, only while the
// backend has set the flag (an agent drives the tab), answers alert / confirm / prompt / beforeunload the way the
// Windows backend does: alert and beforeunload accepted, confirm and prompt dismissed, each noted in the console.
// Rust fills in the three names (random per process).
(function () {
  var BUF = "__FC_BUF__", FLAG = "__FC_FLAG__", MARK = "__FC_MARK__";
  if (Object.prototype.hasOwnProperty.call(window, MARK)) return;
  try { Object.defineProperty(window, MARK, { value: 1 }); } catch (e) { return; }
  var top = window;
  try { if (window.top && window.top.document) top = window.top; } catch (e) { /* cross-origin frame: its own buffer */ }
  try {
    if (!Object.prototype.hasOwnProperty.call(top, BUF)) Object.defineProperty(top, BUF, { value: [], configurable: true });
  } catch (e) { return; }
  var buf = top[BUF];
  var MAX = 200;

  function push(kind, text) {
    try {
      buf.push(("[" + kind + "] " + text).slice(0, 500));
      if (buf.length > MAX) buf.splice(0, buf.length - MAX);
    } catch (e) { /* the buffer lives in another document that went away */ }
  }

  function describe(v) {
    try {
      if (typeof v === "string") return v;
      if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return String(v);
      if (typeof v === "bigint") return String(v) + "n";
      if (typeof v === "symbol") return String(v);
      if (typeof v === "function") return "function " + (v.name || "");
      if (v instanceof Error) return String(v.stack || v.name + ": " + v.message).split("\n")[0];
      if (Array.isArray(v)) return "Array(" + v.length + ")";
      return (v.constructor && v.constructor.name) || "Object";
    } catch (e) {
      return "?";
    }
  }

  var KINDS = { log: "log", info: "info", warn: "warning", error: "error", debug: "debug" };
  Object.keys(KINDS).forEach(function (name) {
    var original = console[name];
    if (typeof original !== "function") return;
    console[name] = function () {
      try { push(KINDS[name], Array.prototype.map.call(arguments, describe).join(" ")); } catch (e) { /* never break the page's logging */ }
      return original.apply(this, arguments);
    };
  });

  window.addEventListener("error", function (e) {
    if (!e.message && !e.error) return;
    var text = e.error && e.error.name ? e.error.name + ": " + e.error.message : String(e.message || "error");
    push("exception", text + (e.filename ? " (" + e.filename + ":" + e.lineno + ")" : ""));
  });
  window.addEventListener("unhandledrejection", function (e) {
    push("exception", "Uncaught (in promise) " + describe(e.reason));
  });

  function on() {
    try { return top[FLAG] === true; } catch (e) { return false; }
  }
  function note(kind, message, verdict) {
    push("dialog", kind + ": " + String(message == null ? "" : message).slice(0, 300) + " (" + verdict + ")");
  }
  var nativeAlert = window.alert, nativeConfirm = window.confirm, nativePrompt = window.prompt;
  window.alert = function (message) {
    if (!on()) return nativeAlert.apply(this, arguments);
    note("alert", message, "accepted");
  };
  window.confirm = function (message) {
    if (!on()) return nativeConfirm.apply(this, arguments);
    note("confirm", message, "dismissed");
    return false;
  };
  window.prompt = function (message) {
    if (!on()) return nativePrompt.apply(this, arguments);
    note("prompt", message, "dismissed");
    return null;
  };
  // Registered first, in the capture phase: the page's own beforeunload handlers (the ones that ask "leave
  // site?") never run while an agent drives the tab, so leaving is accepted.
  window.addEventListener("beforeunload", function (e) {
    if (!on()) return;
    e.stopImmediatePropagation();
    note("beforeunload", "", "accepted");
  }, true);
})();
