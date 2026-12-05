// Flowcode agent browser control: the script injected (on demand, idempotent) into a controlled page.
// It builds the accessibility-style snapshot, resolves element refs to rects, does the few actions that are
// plain DOM work, draws the highlight and records real user input. Trusted input (clicks, keys, text) is sent
// by Rust through the DevTools protocol. It is one statement: Rust wraps it in `if (!window.__fcCtl) { ... }`.
window.__fcCtl = (function () {
  var REF = "data-fc-ref";
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, BR: 1, WBR: 1 };
  var refs = new Map();
  // Refs start from a random base per document, so a ref from an earlier document does not hit another element.
  var counter = Math.floor(Math.random() * 90000) * 100;

  // ---- user input watch: real input while the agent is not acting
  window.__fcAgentActing = false;
  window.__fcAgentUntil = 0;
  window.__fcUserAt = window.__fcUserAt || 0;
  var seen = function (e) {
    if (!e.isTrusted || window.__fcAgentActing || Date.now() < window.__fcAgentUntil) return;
    window.__fcUserAt = Date.now();
  };
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (name) {
    window.addEventListener(name, seen, { capture: true, passive: true });
  });

  function visible(el) {
    if (typeof el.checkVisibility === "function") {
      try {
        return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
      } catch (e) { /* fall through */ }
    }
    var cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && el.getClientRects().length > 0;
  }

  function clip(text, max) {
    text = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  function roleOf(el) {
    var explicit = (el.getAttribute("role") || "").split(" ")[0].toLowerCase();
    if (explicit) return explicit;
    var tag = el.tagName;
    switch (tag) {
      case "A": return el.hasAttribute("href") ? "link" : "";
      case "BUTTON": return "button";
      case "SELECT": return el.multiple ? "listbox" : "combobox";
      case "TEXTAREA": return "textbox";
      case "SUMMARY": return "button";
      case "OPTION": return "option";
      case "INPUT": {
        var t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "hidden") return "";
        if (t === "checkbox" || t === "radio") return t;
        if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
        if (t === "range") return "slider";
        if (t === "number") return "spinbutton";
        if (t === "search") return "searchbox";
        if (t === "file") return "filepicker";
        return "textbox";
      }
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6": return "heading";
      case "NAV": return "navigation";
      case "MAIN": return "main";
      case "HEADER": return "banner";
      case "FOOTER": return "contentinfo";
      case "ASIDE": return "complementary";
      case "FORM": return "form";
      case "DIALOG": return "dialog";
      case "UL": case "OL": return "list";
      case "LI": return "listitem";
      case "TABLE": return "table";
      case "TR": return "row";
      case "TD": return "cell";
      case "TH": return "columnheader";
      case "IMG": return "img";
      case "IFRAME": return "iframe";
      case "P": return "paragraph";
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
    return "";
  }

  var INTERACTIVE = {
    link: 1, button: 1, checkbox: 1, radio: 1, textbox: 1, searchbox: 1, combobox: 1, listbox: 1, option: 1,
    slider: 1, spinbutton: 1, switch: 1, tab: 1, menuitem: 1, menuitemcheckbox: 1, menuitemradio: 1, filepicker: 1,
    treeitem: 1
  };
  var LANDMARK = { navigation: 1, main: 1, banner: 1, contentinfo: 1, complementary: 1, form: 1, dialog: 1, list: 1, table: 1, region: 1, alertdialog: 1, tablist: 1, menu: 1, toolbar: 1 };

  function nameOf(el, role) {
    var v = el.getAttribute("aria-label");
    if (v && v.trim()) return clip(v, 100);
    var by = el.getAttribute("aria-labelledby");
    if (by) {
      var parts = by.split(/\s+/).map(function (id) {
        var n = document.getElementById(id);
        return n ? n.textContent : "";
      });
      var joined = clip(parts.join(" "), 100);
      if (joined) return joined;
    }
    if (el.labels && el.labels.length) {
      var l = clip(Array.prototype.map.call(el.labels, function (x) { return x.textContent; }).join(" "), 100);
      if (l) return l;
    }
    if (el.tagName === "IMG") return clip(el.getAttribute("alt") || "", 100);
    if (el.tagName === "INPUT") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") return clip(el.value || t, 100);
      return clip(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "", 100);
    }
    if (role === "textbox" || role === "searchbox" || role === "combobox") {
      var ph = el.getAttribute("placeholder") || el.getAttribute("title");
      if (ph) return clip(ph, 100);
      if (el.tagName !== "SELECT") return "";
    }
    var text = clip(el.innerText || el.textContent || "", 100);
    return text || clip(el.getAttribute("title") || "", 100);
  }

  function refOf(el) {
    var r = el.getAttribute(REF);
    if (!r || refs.get(r) !== el) {
      r = "e" + (++counter);
      el.setAttribute(REF, r);
      refs.set(r, el);
    }
    return r;
  }

  function states(el, role) {
    var out = [];
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.push("disabled");
    if (el.checked === true || el.getAttribute("aria-checked") === "true") out.push("checked");
    if (el.getAttribute("aria-expanded")) out.push("expanded=" + el.getAttribute("aria-expanded"));
    if (el.getAttribute("aria-selected") === "true" || el.selected === true) out.push("selected");
    if (el.getAttribute("aria-pressed") === "true") out.push("pressed");
    if (el.required) out.push("required");
    if (el.readOnly) out.push("readonly");
    if (document.activeElement === el) out.push("focused");
    if (role === "link" && el.href) {
      try { out.push("href=" + clip(new URL(el.href, location.href).href, 160)); } catch (e) { /* ignore */ }
    }
    return out;
  }

  function valueOf(el) {
    if (el.tagName === "INPUT") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "password") return "[password]";
      if (t === "checkbox" || t === "radio" || t === "button" || t === "submit" || t === "reset" || t === "image" || t === "file") return null;
      return el.value ? clip(el.value, 120) : null;
    }
    if (el.tagName === "TEXTAREA") return el.value ? clip(el.value, 200) : null;
    if (el.tagName === "SELECT") {
      return clip(Array.prototype.map.call(el.selectedOptions || [], function (o) { return o.text; }).join(", "), 120);
    }
    if (el.isContentEditable && el.getAttribute("contenteditable") !== null) return clip(el.textContent, 200) || null;
    return null;
  }

  function hasInteractiveChild(el) {
    return !!el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[contenteditable]");
  }

  function snapshot(opts) {
    // Elements that left the page are not kept alive by their refs.
    refs.forEach(function (el, key) { if (!el.isConnected) refs.delete(key); });
    var max = (opts && opts.maxChars) || 30000;
    var lines = [];
    var size = 0;
    var truncated = false;
    function push(depth, text) {
      if (truncated) return;
      var line = new Array(depth + 1).join("  ") + text;
      if (size + line.length > max) { truncated = true; return; }
      size += line.length + 1;
      lines.push(line);
    }
    function walk(el, depth) {
      if (truncated || SKIP[el.tagName]) return;
      if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) return;
      if (!visible(el)) return;
      var role = roleOf(el);
      var next = depth;
      if (INTERACTIVE[role]) {
        var line = "- " + role;
        var name = nameOf(el, role);
        if (name) line += ' "' + name.replace(/"/g, "'") + '"';
        line += " [ref=" + refOf(el) + "]";
        var st = states(el, role);
        var val = valueOf(el);
        if (val !== null) st.push('value="' + String(val).replace(/"/g, "'") + '"');
        if (st.length) line += " (" + st.join(", ") + ")";
        push(depth, line);
        if (role !== "button" && role !== "link" && role !== "option" && role !== "tab" && role !== "menuitem" && !(role === "textbox" && el.tagName !== "DIV") && el.tagName !== "SELECT" && hasInteractiveChild(el)) {
          next = depth + 1;
        } else {
          return;
        }
      } else if (role === "heading") {
        var h = clip(el.innerText || el.textContent, 160);
        if (h) push(depth, "- heading \"" + h.replace(/"/g, "'") + "\" [level=" + el.tagName.slice(1) + "]");
        return;
      } else if (role === "img") {
        var alt = clip(el.getAttribute("alt") || el.getAttribute("aria-label") || "", 100);
        if (alt) push(depth, '- img "' + alt.replace(/"/g, "'") + '"');
        return;
      } else if (role === "iframe") {
        var src = "";
        try { src = new URL(el.src, location.href).origin; } catch (e) { /* ignore */ }
        push(depth, '- iframe "' + clip(el.title || "", 60) + '"' + (src ? " (" + src + ", content not readable)" : ""));
        return;
      } else if (LANDMARK[role]) {
        var label = clip(el.getAttribute("aria-label") || "", 80);
        push(depth, "- " + role + (label ? ' "' + label.replace(/"/g, "'") + '"' : "") + ":");
        next = depth + 1;
      }
      var kids = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
      var run = "";
      var flush = function () {
        var t = clip(run, 240);
        if (t) push(next, "- text: " + t);
        run = "";
      };
      for (var i = 0; i < kids.length && !truncated; i++) {
        var c = kids[i];
        if (c.nodeType === 3) {
          run += " " + c.nodeValue;
        } else if (c.nodeType === 1) {
          var crole = roleOf(c);
          if (!INTERACTIVE[crole] && !LANDMARK[crole] && crole !== "heading" && crole !== "img" && crole !== "iframe" && !hasBlock(c)) {
            // Inline text-only element: join into the running text.
            if (!SKIP[c.tagName] && visible(c) && c.getAttribute("aria-hidden") !== "true") run += " " + (c.innerText || c.textContent || "");
            continue;
          }
          flush();
          walk(c, next);
        }
      }
      flush();
    }
    function hasBlock(c) {
      if (!c.firstElementChild) return false;
      return !!c.querySelector("a[href],button,input,select,textarea,h1,h2,h3,h4,h5,h6,img,iframe,ul,ol,table,nav,form,[role],[contenteditable],p,div,section,article,li");
    }
    var root = document.body || document.documentElement;
    push(0, "Page: " + clip(document.title, 160));
    push(0, "URL: " + location.href);
    push(0, "Viewport: " + innerWidth + "x" + innerHeight + ", scroll " + Math.round(scrollX) + "," + Math.round(scrollY) + " of " + Math.round(document.documentElement.scrollWidth) + "x" + Math.round(document.documentElement.scrollHeight));
    walk(root, 0);
    if (truncated) lines.push("[snapshot truncated at about " + max + " characters: scroll, or act on what is listed and snapshot again]");
    return { text: lines.join("\n"), truncated: truncated };
  }

  function find(ref) {
    var el = refs.get(ref);
    if (!el || !el.isConnected) return null;
    return el;
  }

  function describe(el) {
    var role = roleOf(el) || el.tagName.toLowerCase();
    var name = nameOf(el, role);
    return role + (name ? ' "' + name + '"' : "");
  }

  function highlight(r) {
    try {
      var box = document.createElement("div");
      var s = box.style;
      s.cssText = "position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:2px solid #f5a623;border-radius:4px;background:rgba(245,166,35,.14);transition:opacity .3s;";
      s.left = r.x - 3 + "px";
      s.top = r.y - 3 + "px";
      s.width = r.w + 6 + "px";
      s.height = r.h + 6 + "px";
      (document.body || document.documentElement).appendChild(box);
      setTimeout(function () { s.opacity = "0"; }, 1200);
      setTimeout(function () { box.remove(); }, 1500);
    } catch (e) { /* cosmetic */ }
  }

  // Scrolls the element into view and gives its centre in viewport px.
  function locate(a) {
    var el = find(a.ref);
    if (!el) return { error: "element " + a.ref + " is gone: take a new browser_snapshot" };
    try { el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (e) { el.scrollIntoView(); }
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !visible(el)) return { error: "element " + a.ref + " is not visible: take a new browser_snapshot" };
    var x = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
    var y = Math.min(Math.max(rect.top + rect.height / 2, 1), innerHeight - 1);
    var top = document.elementFromPoint(x, y);
    var covered = null;
    if (top && top !== el && !el.contains(top) && !top.contains(el)) covered = describe(top);
    var out = {
      x: x, y: y, w: rect.width, h: rect.height,
      pageX: rect.left + scrollX, pageY: rect.top + scrollY,
      desc: describe(el), tag: el.tagName.toLowerCase(),
      type: (el.getAttribute("type") || "").toLowerCase(),
      disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
      covered: covered
    };
    if (a.highlight) highlight({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
    return out;
  }

  function isEditable(el) {
    return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || (el.isContentEditable && el.getAttribute("contenteditable") !== null);
  }

  function focusEl(a) {
    var el = find(a.ref);
    if (!el) return { error: "element " + a.ref + " is gone: take a new browser_snapshot" };
    var info = locate({ ref: a.ref, highlight: a.highlight });
    if (info.error) return info;
    if (el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "password") {
      return { password: true, desc: info.desc };
    }
    if (!isEditable(el)) return { notEditable: true, desc: info.desc };
    if (el.disabled || el.readOnly) return { error: "element " + a.ref + " is disabled or read-only" };
    el.focus();
    if (a.clear) {
      if (typeof el.select === "function" && el.tagName !== "DIV") {
        try { el.select(); } catch (e) { /* some input types cannot select */ }
      } else {
        var range = document.createRange();
        range.selectNodeContents(el);
        var sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else if (typeof el.setSelectionRange === "function") {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* ignore */ }
    }
    return { ok: true, desc: info.desc };
  }

  function select(a) {
    var el = find(a.ref);
    if (!el) return { error: "element " + a.ref + " is gone: take a new browser_snapshot" };
    if (el.tagName !== "SELECT") return { error: "element " + a.ref + " is not a <select>" };
    var info = locate({ ref: a.ref, highlight: a.highlight });
    if (info.error) return info;
    var wanted = (a.values || []).map(String);
    var chosen = [];
    Array.prototype.forEach.call(el.options, function (o) {
      var hit = wanted.indexOf(o.value) >= 0 || wanted.indexOf(o.text.trim()) >= 0;
      if (hit && (el.multiple || chosen.length === 0)) { o.selected = true; chosen.push(o.text.trim()); }
      else if (el.multiple) o.selected = false;
    });
    if (!chosen.length) return { error: "no option of " + a.ref + " matches " + JSON.stringify(wanted) };
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, chosen: chosen, desc: info.desc };
  }

  function scroll(a) {
    var dx = Number(a.dx) || 0;
    var dy = Number(a.dy) || 0;
    if (a.ref) {
      var el = find(a.ref);
      if (!el) return { error: "element " + a.ref + " is gone: take a new browser_snapshot" };
      if (!dx && !dy) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return { ok: true, desc: describe(el) };
      }
      el.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return { ok: true, desc: describe(el) };
    }
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
    var d = document.documentElement;
    return { ok: true, desc: "page", x: Math.round(scrollX), y: Math.round(scrollY), maxY: Math.round(d.scrollHeight - innerHeight) };
  }

  function check(a) {
    var found = true;
    if (a.ref) {
      var el = find(a.ref);
      found = !!el && visible(el);
    }
    if (found && a.text) {
      var body = document.body ? document.body.innerText : "";
      found = body.toLowerCase().indexOf(String(a.text).toLowerCase()) >= 0;
    }
    return { met: a.gone ? !found : found };
  }

  function active() {
    var el = document.activeElement;
    return { password: !!el && el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "password" };
  }

  // ---- synthetic input: macOS / Linux have no trusted input path, so the page is handed the same events a
  // user would cause (isTrusted=false) plus the default actions the browser would then have taken itself.
  // Windows never calls these (it sends real input through the DevTools protocol).
  var hovered = null;
  var FOCUSABLE = "a[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[tabindex],[contenteditable=''],[contenteditable='true']";
  var CLICK_MASK = { 0: 1, 1: 4, 2: 2 };

  function mouseEvent(type, x, y, button, buttons, detail, target) {
    var init = {
      bubbles: type !== "mouseenter" && type !== "mouseleave" && type !== "pointerenter" && type !== "pointerleave",
      cancelable: type !== "mouseenter" && type !== "mouseleave" && type !== "pointerenter" && type !== "pointerleave" && type !== "pointercancel",
      composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y,
      button: button, buttons: buttons, detail: detail || 0
    };
    if (type.indexOf("pointer") === 0 && typeof PointerEvent === "function") {
      init.pointerId = 1; init.pointerType = "mouse"; init.isPrimary = true; init.width = 1; init.height = 1;
      init.pressure = buttons ? 0.5 : 0;
      return new PointerEvent(type, init);
    }
    return new MouseEvent(type, init);
  }

  function fire(el, type, x, y, button, buttons, detail) {
    return el.dispatchEvent(mouseEvent(type, x, y, button, buttons, detail, el));
  }

  // The pointer arrives at `el`: leave the old element and enter the new one (and every ancestor that is new).
  function moveTo(el, x, y) {
    if (hovered && hovered.isConnected && hovered !== el) {
      fire(hovered, "pointerout", x, y, -1, 0, 0);
      fire(hovered, "mouseout", x, y, 0, 0, 0);
      for (var o = hovered; o && o !== document && !o.contains(el); o = o.parentNode) {
        fire(o, "pointerleave", x, y, -1, 0, 0);
        fire(o, "mouseleave", x, y, 0, 0, 0);
      }
    }
    if (hovered !== el) {
      fire(el, "pointerover", x, y, -1, 0, 0);
      fire(el, "mouseover", x, y, 0, 0, 0);
      var chain = [];
      for (var n = el; n && n !== document; n = n.parentNode) {
        if (hovered && hovered.isConnected && n.contains(hovered)) break;
        chain.unshift(n);
      }
      chain.forEach(function (n2) {
        fire(n2, "pointerenter", x, y, -1, 0, 0);
        fire(n2, "mouseenter", x, y, 0, 0, 0);
      });
      hovered = el;
    }
    fire(el, "pointermove", x, y, -1, 0, 0);
    fire(el, "mousemove", x, y, 0, 0, 0);
  }

  function synthMove(a) {
    var el = document.elementFromPoint(a.x, a.y);
    if (!el) return { error: "nothing at " + Math.round(a.x) + "," + Math.round(a.y) };
    moveTo(el, a.x, a.y);
    return { ok: true, synthetic: true };
  }

  function synthClick(a) {
    var x = a.x, y = a.y;
    var el = document.elementFromPoint(x, y);
    if (!el) return { error: "nothing at " + Math.round(x) + "," + Math.round(y) };
    var button = a.button === "right" ? 2 : a.button === "middle" ? 1 : 0;
    var mask = CLICK_MASK[button];
    var count = Math.max(1, Number(a.clickCount) || 1);
    moveTo(el, x, y);
    fire(el, "pointerdown", x, y, button, mask, count);
    var down = fire(el, "mousedown", x, y, button, mask, count);
    if (down) {
      var target = el.closest ? el.closest(FOCUSABLE) : null;
      if (target && typeof target.focus === "function") {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      } else if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === "function") {
        document.activeElement.blur();
      }
    }
    fire(el, "pointerup", x, y, button, 0, count);
    fire(el, "mouseup", x, y, button, 0, count);
    if (button === 0) {
      fire(el, "click", x, y, 0, 0, count);
      if (count >= 2) fire(el, "dblclick", x, y, 0, 0, count);
    } else if (button === 2) {
      fire(el, "contextmenu", x, y, 2, 0, 0);
    } else {
      fire(el, "auxclick", x, y, button, 0, count);
    }
    return { ok: true, synthetic: true, target: describe(el) };
  }

  function isTextField(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName !== "INPUT") return false;
    var t = (el.getAttribute("type") || "text").toLowerCase();
    return ["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color", "hidden"].indexOf(t) < 0;
  }

  function isRichEdit(el) {
    return !!el && el.isContentEditable && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA";
  }

  function setValue(el, value) {
    var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    // The native setter, not the instance's: frameworks (React) wrap the property to track changes.
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
  }

  function caret(el) {
    var s = null, e = null;
    try { s = el.selectionStart; e = el.selectionEnd; } catch (x) { /* number / email inputs have no selection */ }
    if (s == null || e == null) { s = e = el.value.length; }
    return [s, e];
  }

  // Replaces [start, end) of a field's value with `insert`, as an input event of `inputType` would.
  function editField(el, start, end, insert, inputType) {
    var data = insert || null;
    var before = new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: inputType, data: data });
    if (!el.dispatchEvent(before)) return false;
    var v = el.value;
    var next = v.slice(0, start) + insert + v.slice(end);
    if (el.maxLength > 0 && next.length > el.maxLength) {
      insert = insert.slice(0, Math.max(0, el.maxLength - (v.length - (end - start))));
      next = v.slice(0, start) + insert + v.slice(end);
    }
    setValue(el, next);
    var pos = start + insert.length;
    try { el.setSelectionRange(pos, pos); } catch (x) { /* ignore */ }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: inputType, data: data }));
    return true;
  }

  function insertInto(el, text) {
    if (isTextField(el)) {
      if (el.readOnly || el.disabled) return false;
      var chunks = Array.from(text);
      var step = 40;
      for (var i = 0; i < chunks.length; i += step) {
        var piece = chunks.slice(i, i + step).join("");
        var sel = caret(el);
        if (!editField(el, sel[0], sel[1], piece, piece === "\n" ? "insertLineBreak" : "insertText")) return true;
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    if (isRichEdit(el)) {
      if (document.execCommand("insertText", false, text)) return true;
      var s = getSelection();
      if (!s || !s.rangeCount) return false;
      var range = s.getRangeAt(0);
      range.deleteContents();
      var node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      s.removeAllRanges();
      s.addRange(range);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      return true;
    }
    return false;
  }

  function synthType(a) {
    var el = document.activeElement;
    if (!el || el === document.body) return { error: "no focused element to type into: click or focus a text field first" };
    if (el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "password") return { password: true };
    if (!insertInto(el, String(a.text == null ? "" : a.text))) return { error: "the focused element does not take text" };
    return { ok: true, synthetic: true };
  }

  function focusables(from) {
    var list = Array.prototype.filter.call(document.querySelectorAll(FOCUSABLE), function (el) {
      if (el.disabled || el.tabIndex < 0 || !visible(el)) return false;
      if (el.tagName === "IFRAME") return false;
      return !el.closest("[inert]");
    });
    var positive = list.filter(function (el) { return el.tabIndex > 0; }).sort(function (p, q) { return p.tabIndex - q.tabIndex; });
    var natural = list.filter(function (el) { return el.tabIndex === 0; });
    return positive.concat(natural);
  }

  function moveFocus(from, back) {
    var list = focusables();
    if (!list.length) return false;
    var at = list.indexOf(from);
    var next = at < 0 ? (back ? list[list.length - 1] : list[0]) : list[(at + (back ? -1 : 1) + list.length) % list.length];
    try { next.focus(); } catch (e) { return false; }
    if (typeof next.select === "function" && isTextField(next)) { try { next.select(); } catch (e2) { /* ignore */ } }
    return true;
  }

  function defaultButton(form) {
    var buttons = form.querySelectorAll("button, input[type=submit], input[type=image]");
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      var t = (b.getAttribute("type") || (b.tagName === "BUTTON" ? "submit" : "")).toLowerCase();
      if ((t === "submit" || t === "image") && !b.disabled) return b;
    }
    return null;
  }

  function submitForm(form) {
    var btn = defaultButton(form);
    if (btn) { btn.click(); return true; }
    var fields = Array.prototype.filter.call(form.elements, function (f) { return isTextField(f) && f.tagName === "INPUT"; });
    if (fields.length > 1) return false;
    if (typeof form.requestSubmit === "function") { form.requestSubmit(); return true; }
    if (form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))) form.submit();
    return true;
  }

  function wordStart(text, pos) {
    var i = pos;
    while (i > 0 && /\s/.test(text.charAt(i - 1))) i--;
    while (i > 0 && !/\s/.test(text.charAt(i - 1))) i--;
    return i;
  }

  function scrollKey(key) {
    var h = innerHeight;
    var d = document.documentElement;
    var by = { ArrowDown: [0, 40], ArrowUp: [0, -40], PageDown: [0, h * 0.9], PageUp: [0, -h * 0.9], " ": [0, h * 0.9] }[key];
    if (by) { window.scrollBy({ left: by[0], top: by[1], behavior: "instant" }); return; }
    if (key === "Home") window.scrollTo({ left: 0, top: 0, behavior: "instant" });
    else if (key === "End") window.scrollTo({ left: 0, top: d.scrollHeight, behavior: "instant" });
    else if (key === "ArrowLeft") window.scrollBy({ left: -40, top: 0, behavior: "instant" });
    else if (key === "ArrowRight") window.scrollBy({ left: 40, top: 0, behavior: "instant" });
  }

  // What the browser does for a key nothing cancelled. Only what a script can reproduce.
  function keyDefault(el, a) {
    var key = a.key;
    var plain = !a.ctrl && !a.alt && !a.meta;
    var field = isTextField(el);
    var rich = isRichEdit(el);
    var tag = el.tagName;
    if ((a.ctrl || a.meta) && !a.alt && String(key).toLowerCase() === "a") {
      if (field) el.select(); else document.execCommand("selectAll");
      return;
    }
    if (key === "F5" || ((a.ctrl || a.meta) && String(key).toLowerCase() === "r")) { location.reload(); return; }
    if (a.alt && key === "ArrowLeft") { history.back(); return; }
    if (a.alt && key === "ArrowRight") { history.forward(); return; }
    if (key === "Tab") { moveFocus(el, !!a.shift); return; }
    if (key === "Escape") {
      var dlg = el.closest ? el.closest("dialog[open]") : null;
      dlg = dlg || document.querySelector("dialog[open]");
      if (dlg && dlg.dispatchEvent(new Event("cancel", { cancelable: true }))) dlg.close();
      return;
    }
    if (key === "Enter") {
      if (rich) { document.execCommand("insertParagraph"); return; }
      if (tag === "TEXTAREA") { insertInto(el, "\n"); return; }
      if (field) { if (el.form) submitForm(el.form); return; }
      if (tag === "BUTTON" || tag === "SUMMARY" || (tag === "A" && el.hasAttribute("href")) || (tag === "INPUT" && /^(button|submit|reset|image|checkbox|radio)$/i.test(el.getAttribute("type") || "")) || el.getAttribute("role") === "button") el.click();
      return;
    }
    if (key === " " && plain) {
      if (tag === "BUTTON" || tag === "SUMMARY" || (tag === "INPUT" && /^(button|submit|reset|image|checkbox|radio)$/i.test(el.getAttribute("type") || "")) || el.getAttribute("role") === "button") { el.click(); return; }
      if (field || rich) { insertInto(el, " "); return; }
      if (tag === "BODY" || el === document.documentElement) scrollKey(" ");
      return;
    }
    if (key === "Backspace" || key === "Delete") {
      if (field) {
        if (el.readOnly || el.disabled) return;
        var sel = caret(el);
        var s = sel[0], e = sel[1];
        if (s === e) {
          if (key === "Backspace") s = a.ctrl || a.alt ? wordStart(el.value, e) : Math.max(0, e - 1);
          else e = Math.min(el.value.length, e + 1);
        }
        if (s !== e) editField(el, s, e, "", key === "Backspace" ? "deleteContentBackward" : "deleteContentForward");
      } else if (rich) {
        document.execCommand(key === "Backspace" ? "delete" : "forwardDelete");
      }
      return;
    }
    if (tag === "SELECT" && (key === "ArrowDown" || key === "ArrowUp")) {
      var i = el.selectedIndex + (key === "ArrowDown" ? 1 : -1);
      while (i >= 0 && i < el.options.length && el.options[i].disabled) i += key === "ArrowDown" ? 1 : -1;
      if (i >= 0 && i < el.options.length) {
        el.selectedIndex = i;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return;
    }
    if (field && (key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End")) {
      var c = caret(el);
      var len = el.value.length;
      var pos = key === "Home" ? 0 : key === "End" ? len : key === "ArrowLeft" ? Math.max(0, c[0] === c[1] ? c[0] - 1 : c[0]) : Math.min(len, c[0] === c[1] ? c[1] + 1 : c[1]);
      try { el.setSelectionRange(pos, pos); } catch (x) { /* ignore */ }
      return;
    }
    if ((tag === "BODY" || el === document.documentElement) && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"].indexOf(key) >= 0) {
      scrollKey(key);
      return;
    }
    // A printable character (the key text comes with it only when no command modifier is held).
    if (a.text && a.text !== "\r" && plain && (field || rich)) insertInto(el, a.text);
  }

  function synthKey(a) {
    var el = document.activeElement || document.body;
    var init = {
      key: a.key, code: a.code || "", keyCode: a.keyCode || 0, which: a.keyCode || 0,
      shiftKey: !!a.shift, ctrlKey: !!a.ctrl, altKey: !!a.alt, metaKey: !!a.meta,
      bubbles: true, cancelable: true, composed: true, view: window
    };
    var proceed = el.dispatchEvent(new KeyboardEvent("keydown", init));
    var typed = a.text && !a.ctrl && !a.alt && !a.meta;
    if (proceed && typed) {
      var code = String(a.text).charCodeAt(0);
      var press = { key: a.key, code: a.code || "", keyCode: code, which: code, charCode: code, shiftKey: !!a.shift, bubbles: true, cancelable: true, composed: true, view: window };
      proceed = el.dispatchEvent(new KeyboardEvent("keypress", press));
    }
    if (proceed) keyDefault(el, a);
    // The key goes up where the focus is now (Tab moved it).
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keyup", init));
    return { ok: true, synthetic: true, prevented: !proceed };
  }

  function run(op, a) {
    a = a || {};
    switch (op) {
      case "synthMove": return synthMove(a);
      case "synthClick": return synthClick(a);
      case "synthType": return synthType(a);
      case "synthKey": return synthKey(a);
      case "snapshot": return snapshot(a);
      case "locate": return locate(a);
      case "focus": return focusEl(a);
      case "select": return select(a);
      case "scroll": return scroll(a);
      case "check": return check(a);
      case "active": return active();
      case "begin": window.__fcAgentActing = true; return { ok: true };
      case "end": window.__fcAgentActing = false; window.__fcAgentUntil = Date.now() + 400; return { ok: true };
      case "userAt": return { at: window.__fcUserAt || 0 };
      case "ready": return { state: document.readyState, url: location.href, title: document.title, origin: performance.timeOrigin };
    }
    return { error: "unknown op " + op };
  }

  return { run: run };
})();
