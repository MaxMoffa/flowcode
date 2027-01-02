// Renders the 8-bit release covers to site/assets/releases/<name>.png
// (1600x900, a 160x90 pixel grid scaled 10x).
//   node scripts/release-art/render.mjs            -> every cover
//   node scripts/release-art/render.mjs v0.38.0    -> one cover
// A new release = a new entry in COVERS below, drawn on the shared night pond.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { canvas, curve, frog, rng, savePng, text, W, H } from "./pixel.mjs";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../../site/assets/releases");

const C = {
  sky: ["#0e0a14", "#130e1c", "#1a1325", "#22182d", "#2c1e33"],
  star: "#e8dcc0", starDim: "#7d7090",
  moon: "#f1e3c0", moonShade: "#cdbb8e",
  hill: "#141c18", trees: "#0d140f", treesTop: "#16241a",
  water: ["#0c1418", "#0f1a1f", "#122027"], ripple: "#25404a", rippleHi: "#3c6470", glint: "#d9c999",
  pad: "#3f6b34", padHi: "#5f9148", padDark: "#27461f", padVein: "#335a2b",
  reed: "#24361d", reedHi: "#36502a", cattail: "#6b4a2c",
  fly: "#e6f59a", flyGlow: "#5c6a2c",
  ink: "#e7d8c5", inkDim: "#8a7a66", shadow: "#060407",
  moss: "#9db984", amber: "#e0b45f",
  screen: "#0f1d14", screenEdge: "#5d5a52", screenEdgeDark: "#34322d", prompt: "#9fe07a",
};

const HORIZON = 54;

/** The shared scene: banded night sky with stars and a moon, a treeline, and the pond. */
function nightPond(seed = 7) {
  const c = canvas(W, H, C.sky[0]);
  const r = rng(seed);
  c.bands(0, HORIZON, C.sky);
  for (let i = 0; i < 46; i++) {
    const x = Math.floor(r() * W), y = Math.floor(r() * (HORIZON - 14));
    c.set(x, y, r() < 0.3 ? C.star : C.starDim);
  }
  // a couple of twinkly cross stars
  for (const [x, y] of [[44, 9], [101, 20]]) { c.set(x, y, C.star); c.set(x - 1, y, C.starDim); c.set(x + 1, y, C.starDim); c.set(x, y - 1, C.starDim); c.set(x, y + 1, C.starDim); }
  // moon with a shaded edge and two craters
  c.ellipse(134, 15, 8, 8, (x, y, dx, dy) => (dx + dy > 0.7 ? C.moonShade : C.moon));
  c.set(131, 13, C.moonShade); c.set(132, 13, C.moonShade); c.set(136, 18, C.moonShade);
  // far hills and a jagged treeline
  for (let x = 0; x < W; x++) {
    const hill = HORIZON - 6 - Math.round(3 * Math.sin(x / 17) + 2 * Math.sin(x / 7 + 1));
    for (let y = hill; y < HORIZON; y++) c.set(x, y, C.hill);
    const tree = HORIZON - 3 - Math.round(Math.abs(Math.sin(x * 0.9)) * 4 + (x % 11 < 3 ? 3 : 0));
    for (let y = tree; y < HORIZON; y++) c.set(x, y, y === tree ? C.treesTop : C.trees);
  }
  // water
  c.bands(HORIZON, H, C.water);
  for (let i = 0; i < 26; i++) {
    const y = HORIZON + 2 + Math.floor(r() * (H - HORIZON - 3));
    const x = Math.floor(r() * W), len = 3 + Math.floor(r() * 9);
    c.hline(x, x + len, y, r() < 0.25 ? C.rippleHi : C.ripple);
  }
  // the moon's reflection: broken bright dashes under it
  for (let k = 0; k < 7; k++) {
    const y = HORIZON + 2 + k * 3, half = 5 - Math.floor(k / 2);
    c.hline(134 - half + (k % 2), 134 + half - (k % 3), y, k < 3 ? C.glint : C.rippleHi);
  }
  return c;
}

/** A lily pad (with its notch) at cx,cy. */
function lilyPad(c, cx, cy, rx, ry, notch = 1) {
  c.ellipse(cx, cy + 1, rx, ry, C.padDark);
  c.ellipse(cx, cy, rx, ry, (x, y, dx, dy) => {
    const ang = Math.atan2(dy, dx * notch);
    if (ang > -0.35 && ang < 0.15 && dx > 0) return null; // notch
    if (dy < -0.45) return C.padHi;
    if (Math.abs(dy) < 0.12 && dx < 0) return C.padVein;
    return C.pad;
  });
  // the notch shows the water under it
  for (let x = Math.round(cx); x <= cx + rx; x++) {
    const y = Math.round(cy - (x - cx) * 0.18);
    c.set(x, y, C.water[1]);
  }
}

/** A reed clump with a cattail, rooted at x,y. */
function reeds(c, x, y, h, lean = 1) {
  for (let k = 0; k < 4; k++) {
    const bx = x + k * 2, top = y - h + k * 3;
    for (let yy = y; yy > top; yy--) c.set(bx + Math.round(((y - yy) / h) * lean * (k - 1)), yy, k % 2 ? C.reedHi : C.reed);
  }
  c.rect(x + 2 + lean, y - h - 3, 2, 4, C.cattail);
}

/** A firefly: bright pixel with a dim halo. */
function firefly(c, x, y) { c.set(x - 1, y, C.flyGlow); c.set(x + 1, y, C.flyGlow); c.set(x, y - 1, C.flyGlow); c.set(x, y + 1, C.flyGlow); c.set(x, y, C.fly); }

/** A tiny CRT terminal showing `>_`, bottom-centre at x,y. */
function terminal(c, x, y, lit = true) {
  const w = 11, h = 8, left = x - Math.floor(w / 2), top = y - h;
  c.rect(left, top, w, h, C.screenEdge);
  c.hline(left, left + w - 1, top + h - 1, C.screenEdgeDark);
  c.rect(left + 1, top + 1, w - 2, h - 3, C.screen);
  if (lit) {
    c.set(left + 2, top + 2, C.prompt); c.set(left + 3, top + 3, C.prompt); c.set(left + 2, top + 4, C.prompt);
    c.hline(left + 5, left + 7, top + 4, C.prompt);
  }
  c.rect(x - 1, y, 3, 1, C.screenEdgeDark);
}

function wordmark(c, version) {
  text(c, "FLOWCODE", 8, 8, C.inkDim, { shadow: C.shadow });
  if (version) text(c, version, 8, 18, C.ink, { scale: 2, gap: 1, shadow: C.shadow });
}

const COVERS = {
  /** Releases without their own art: the frog resting on a pad under the moon. */
  generic() {
    const c = nightPond(7);
    wordmark(c, null);
    reeds(c, 10, 80, 18, -1); reeds(c, 18, 84, 13, 1); reeds(c, 141, 82, 16, 1); reeds(c, 148, 86, 12, -1);
    lilyPad(c, 42, 76, 9, 3); lilyPad(c, 118, 70, 7, 2);
    lilyPad(c, 80, 74, 24, 6);
    // ripples around the big pad
    c.hline(52, 58, 82, C.rippleHi); c.hline(101, 109, 81, C.rippleHi); c.hline(60, 98, 84, C.ripple);
    frog(c, 65, 50);
    for (const [x, y] of [[30, 44], [57, 36], [104, 41], [122, 52], [92, 30]]) firefly(c, x, y);
    return c;
  },

  /** 0.38.0 "Agents everywhere, chats in a blink": pads carry terminals linked by
   * delegation dots; the frog leaps from pad to pad. */
  "v0.38.0"() {
    const c = nightPond(38);
    wordmark(c, "0.38");
    reeds(c, 4, 84, 16, 1); reeds(c, 150, 85, 14, -1);
    const pads = [[30, 74, 15, 4], [79, 80, 17, 5], [126, 72, 14, 4], [104, 61, 9, 3], [56, 63, 9, 3]];
    // delegation threads (dotted, moss and amber) between the terminals
    c.dots(curve(30, 64, 40, 50, 56, 55), 2, C.moss);
    c.dots(curve(56, 55, 80, 66, 104, 53), 2, C.amber);
    c.dots(curve(104, 53, 118, 50, 126, 62), 2, C.moss);
    for (const [x, y, rx, ry] of pads) lilyPad(c, x, y, rx, ry);
    terminal(c, 30, 72); terminal(c, 126, 70); terminal(c, 104, 60, false); terminal(c, 56, 62);
    // the leap: dotted arc from the big pad up and over, frog at its top
    c.dots(curve(80, 74, 82, 46, 99, 40), 3, C.ink);
    for (const [x, y, l] of [[93, 28, 5], [92, 32, 7]]) c.hline(x - l, x - 1, y, C.inkDim);
    frog(c, 96, 20, { cols: 26, rows: 21 });
    for (const [x, y] of [[20, 40], [70, 34], [140, 45]]) firefly(c, x, y);
    return c;
  },

  /** 0.39.0 "The browser learns new tricks": a browser window on a big pad, framed by
   * the amber ring of agent control, a pixel cursor clicking its button, a download
   * arrow dropping into the pond; the frog on a side pad holds a compass. */
  "v0.39.0"() {
    const c = nightPond(39);
    wordmark(c, "0.39");
    reeds(c, 4, 85, 15, 1); reeds(c, 150, 86, 13, -1);
    lilyPad(c, 88, 82, 30, 6);
    lilyPad(c, 30, 76, 14, 4);
    lilyPad(c, 138, 70, 8, 3);
    // the browser window (x 62..115, y 36..77), amber agent ring around it
    const L = 62, T = 36, R = 115, B = 77;
    c.rect(L - 2, T - 2, R - L + 5, B - T + 5, C.amber);
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.rect(L, T, R - L + 1, 6, C.screenEdgeDark);
    for (const [k, col] of [[0, "#e07a6a"], [1, C.amber], [2, C.moss]]) c.rect(L + 2 + k * 3, T + 2, 2, 2, col);
    c.rect(L + 13, T + 1, R - L - 15, 4, C.screen); // address bar
    c.hline(L + 15, L + 30, T + 3, C.inkDim);
    // page: heading, text lines, an input and a button
    c.rect(L + 1, T + 7, R - L - 1, B - T - 9, "#e9e2d4");
    c.rect(L + 5, T + 10, 24, 3, "#9a8f7e");
    for (const [y, w] of [[T + 16, 40], [T + 19, 33], [T + 22, 37]]) c.hline(L + 5, L + 5 + w, y, "#c9bfae");
    c.rect(L + 5, T + 26, 30, 5, "#ffffff"); c.hline(L + 5, L + 34, T + 31, "#b5ab9a");
    c.rect(L + 5, T + 33, 14, 5, "#3b6ea8"); // the button the agent clicks
    // agent highlight on the button + click ripple
    c.hline(L + 4, L + 19, T + 32, C.amber); c.hline(L + 4, L + 19, T + 38, C.amber);
    for (let y = T + 32; y <= T + 38; y++) { c.set(L + 4, y, C.amber); c.set(L + 19, y, C.amber); }
    for (const [dx, dy] of [[-3, 0], [3, 0], [0, -3], [0, 3], [-2, -2], [2, 2], [2, -2], [-2, 2]]) c.set(L + 14 + dx, T + 36 + dy, C.ink);
    // pixel cursor (arrow) on the button
    const cx = L + 14, cy = T + 36;
    const arrow = ["X", "XX", "XoX", "XooX", "XoooX", "XooooX", "XoooXX", "XXoX", "X XoX", "   XX"];
    arrow.forEach((row, j) => [...row].forEach((ch, i) => { if (ch === "X") c.set(cx + i, cy + j, C.shadow); else if (ch === "o") c.set(cx + i, cy + j, C.amber); }));
    // downloads: an arrow dropping from the window into the pond, with a ripple
    const dx = R + 9;
    c.dots(curve(R - 2, T + 12, R + 12, T + 14, dx, T + 26), 2, C.moss);
    for (let y = T + 27; y < T + 36; y++) c.rect(dx - 1, y, 3, 1, C.moss);
    for (let k = 0; k < 4; k++) c.hline(dx - 4 + k, dx + 4 - k, T + 36 + k, C.moss);
    c.hline(dx - 6, dx + 6, T + 44, C.rippleHi); c.hline(dx - 9, dx + 9, T + 46, C.ripple);
    // the frog on the side pad, a compass at its feet
    frog(c, 18, 52, { cols: 22, rows: 18 });
    c.ellipse(46, 71, 5, 3, C.screenEdgeDark);
    c.ellipse(46, 70, 5, 3, (x, y, ddx, ddy) => (ddx * ddx + ddy * ddy > 0.55 ? C.amber : C.ink));
    c.set(46, 68, "#e07a6a"); c.set(46, 69, "#e07a6a"); c.set(46, 71, C.inkDim); c.set(46, 72, C.inkDim); c.set(46, 70, C.shadow);
    for (const [x, y] of [[22, 38], [130, 44], [143, 56], [52, 30]]) firefly(c, x, y);
    return c;
  },

  /** 0.39.1 "No more waiting after /clear": a phone on a pad shows a fresh, empty chat
   * with `/clear` sent and a green tick; the frog, done waiting, hops off the screen. */
  "v0.39.1"() {
    const c = nightPond(391);
    wordmark(c, "0.39.1");
    reeds(c, 6, 86, 14, 1); reeds(c, 148, 85, 12, -1);
    lilyPad(c, 95, 84, 24, 5);
    lilyPad(c, 134, 73, 13, 4);
    // the phone (x 82..107, y 38..81), right of the version number
    const L = 82, T = 38, R = 107, B = 81;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdgeDark);
    c.rect(L + 2, T + 4, R - L - 3, B - T - 8, C.screen);
    c.hline(L + 11, L + 16, T + 2, C.screenEdge); // speaker
    c.hline(L + 10, L + 17, B - 2, C.screenEdge); // home bar
    // the sent `/clear` bubble, top right
    c.rect(L + 10, T + 7, 14, 5, "#3b6ea8");
    for (let k = 0; k < 3; k++) c.set(L + 14 - k, T + 8 + k, C.ink); // "/"
    c.hline(L + 16, L + 22, T + 9, C.ink);
    // a fresh, empty conversation: a tick where the old chat was
    const tx = L + 13, ty = T + 26;
    for (const [dx, dy] of [[0, 0], [1, 1], [2, 2], [3, 1], [4, 0], [5, -1], [6, -2], [7, -3]]) c.rect(tx + dx, ty + dy, 2, 2, C.prompt);
    // empty composer at the bottom
    c.rect(L + 4, B - 10, R - L - 7, 4, C.screenEdgeDark);
    c.set(L + 6, B - 9, C.prompt); c.set(L + 6, B - 8, C.prompt);
    // the frog leaps off the phone toward the side pad, a dotted arc behind it
    c.dots(curve(R - 1, T + 18, 116, T - 6, 124, T + 4), 2, C.moss);
    frog(c, 122, 46, { cols: 20, rows: 16 });
    for (const [x, y] of [[24, 44], [60, 40], [150, 50], [66, 64]]) firefly(c, x, y);
    return c;
  },

  /** 0.40.0 "Tidy tabs, quick reconnects": a tabs drawer on a big pad sheds a batch of
   * tab cards into the pond, an amber undo arrow lifts one back; a phone on a side pad
   * sends signal arcs to it; the frog watches from the right. */
  "v0.40.0"() {
    const c = nightPond(40);
    wordmark(c, "0.40");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 101, 84, 26, 5);
    lilyPad(c, 34, 82, 14, 4);
    lilyPad(c, 139, 70, 12, 4);
    // the tabs drawer (x 86..117, y 34..79): header with filter chips, two tabs left
    const L = 86, T = 34, R = 117, B = 79;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.rect(L + 1, T + 1, R - L - 1, B - T - 1, C.screen);
    c.rect(L + 3, T + 3, 7, 3, C.moss); c.rect(L + 12, T + 3, 7, 3, C.screenEdgeDark); c.rect(L + 21, T + 3, 7, 3, C.screenEdgeDark);
    const tab = (x, y, fav) => {
      c.rect(x, y, 26, 6, C.screenEdgeDark);
      c.rect(x + 2, y + 2, 2, 2, fav);
      c.hline(x + 6, x + 20, y + 3, C.inkDim);
    };
    tab(L + 3, T + 10, "#3b6ea8"); tab(L + 3, T + 18, C.amber);
    // empty space where the closed tabs were, dotted outline
    for (let x = L + 3; x <= L + 28; x += 2) { c.set(x, T + 27, C.screenEdgeDark); c.set(x, T + 41, C.screenEdgeDark); }
    // the swept tabs falling into the pond, each one further down and to the left
    for (const [x, y, fav] of [[62, 54, C.moss], [52, 66, "#e07a6a"], [64, 75, "#3b6ea8"]]) {
      c.rect(x - 1, y - 1, 18, 7, C.shadow);
      c.rect(x, y, 16, 5, C.screenEdge);
      c.rect(x + 2, y + 1, 2, 2, fav);
      c.hline(x + 6, x + 13, y + 2, C.screenEdgeDark);
    }
    c.hline(48, 60, 81, C.rippleHi); c.hline(44, 66, 83, C.ripple); c.hline(60, 82, 86, C.ripple);
    // the undo arrow: amber arc from a falling card back up into the drawer
    c.dots(curve(72, 52, 74, 32, L - 3, T + 33), 2, C.amber);
    for (const [dx, dy] of [[0, 0], [-1, -1], [-2, -2], [-1, 1], [-2, 2]]) c.set(L - 2 + dx, T + 33 + dy, C.amber);
    // the phone (x 27..41, y 48..79) with a ghost loader, signal arcs to the drawer
    const pl = 27, pt = 48, pr = 41, pb = 79;
    c.rect(pl - 1, pt - 1, pr - pl + 3, pb - pt + 3, C.shadow);
    c.rect(pl, pt, pr - pl + 1, pb - pt + 1, C.screenEdgeDark);
    c.rect(pl + 2, pt + 3, pr - pl - 3, pb - pt - 6, C.screen);
    for (const [y, w] of [[pt + 6, 8], [pt + 10, 6], [pt + 14, 9], [pt + 18, 5]]) c.hline(pl + 3, pl + 3 + w, y, C.screenEdge);
    c.hline(pl + 4, pl + 10, pb - 2, C.screenEdge);
    for (const [k, col] of [[0, C.moss], [1, C.moss], [2, C.prompt]]) {
      const r = 5 + k * 4;
      c.dots(curve(pr + 2, pt - r + 4, pr + r, pt - r, pr + r + 2, pt + 4), 2, col);
    }
    // the frog on the right pad, looking at the tidy drawer
    frog(c, 128, 52, { cols: 20, rows: 16 });
    for (const [x, y] of [[20, 40], [74, 36], [150, 52], [124, 40]]) firefly(c, x, y);
    return c;
  },

  /** 0.41.0 "Agents talk, computers team up": two pads, each with a terminal (two tabs, or two PCs),
   * a letter hopping between them along a dotted moss arc and the reply coming back on an amber one;
   * the frog sits on the small pad in the middle and watches the mail go by. */
  "v0.41.0"() {
    const c = nightPond(41);
    wordmark(c, "0.41");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 34, 80, 18, 5);
    lilyPad(c, 126, 80, 18, 5);
    lilyPad(c, 80, 84, 11, 3);
    terminal(c, 34, 76); terminal(c, 126, 76);
    // the message: dotted arc from the left terminal to the right one, a letter at its top
    c.dots(curve(38, 64, 80, 30, 122, 64), 2, C.moss);
    const env = (x, y, col) => {
      c.rect(x - 1, y - 1, 13, 9, C.shadow);
      c.rect(x, y, 11, 7, C.ink);
      for (let k = 0; k < 5; k++) { c.set(x + k, y + k, col); c.set(x + 10 - k, y + k, col); }
    };
    env(74, 39, C.inkDim);
    // the reply: a lower amber arc back, a smaller letter on it
    c.dots(curve(120, 69, 80, 52, 40, 69), 2, C.amber);
    c.rect(56, 57, 7, 5, C.shadow); c.rect(57, 58, 5, 3, C.amber);
    // ripples under the pads
    c.hline(18, 30, 87, C.rippleHi); c.hline(110, 124, 87, C.rippleHi); c.hline(66, 94, 88, C.ripple);
    frog(c, 70, 66, { cols: 20, rows: 16 });
    for (const [x, y] of [[20, 44], [104, 34], [150, 50], [56, 36]]) firefly(c, x, y);
    return c;
  },

  /** 0.41.1 "Tidy history, steadier links": the History list on a big pad, one chat row
   * dropping out of it into a pixel trash can on the water; a folder next to the list
   * (show in file manager); the frog on a side pad watches the clean-up. */
  "v0.41.1"() {
    const c = nightPond(411);
    wordmark(c, "0.41.1");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 96, 84, 26, 5);
    lilyPad(c, 34, 82, 14, 4);
    lilyPad(c, 140, 72, 12, 4);
    // the History panel (x 82..111, y 32..79): search bar, rows with agent dots
    const L = 82, T = 32, R = 111, B = 79;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.rect(L + 1, T + 1, R - L - 1, B - T - 1, C.screen);
    c.rect(L + 3, T + 3, R - L - 10, 3, C.screenEdgeDark);
    c.rect(R - 5, T + 3, 3, 3, C.screenEdgeDark); // the ⋯ tools button
    const row = (y, dot) => {
      c.rect(L + 3, y, 2, 2, dot);
      c.hline(L + 7, L + 22, y, C.inkDim);
      c.hline(L + 7, L + 15, y + 2, C.screenEdgeDark);
    };
    row(T + 10, "#d9825b"); row(T + 17, "#c9c2b6");
    // the gap the deleted row left, dotted
    for (let x = L + 3; x <= L + 24; x += 2) c.set(x, T + 25, C.screenEdgeDark);
    row(T + 30, "#7fb0e0"); row(T + 37, C.moss);
    // the menu dots on the gap row, lit
    for (const dx of [0, 2, 4]) c.set(R - 7 + dx, T + 25, C.amber);
    // the deleted row falling out to the left, toward the trash can
    c.dots(curve(L - 2, T + 25, 58, 34, 35, 57), 2, C.amber);
    c.rect(50, 43, 16, 6, C.shadow);
    c.rect(51, 44, 14, 4, C.screenEdge);
    c.rect(52, 45, 2, 2, "#e0a050");
    c.hline(56, 62, 46, C.screenEdgeDark);
    // the trash can on the small left pad
    const tx = 28, ty = 62;
    c.rect(tx - 1, ty - 1, 15, 3, C.shadow);
    c.rect(tx, ty, 13, 2, C.inkDim);
    c.rect(tx + 4, ty - 2, 5, 2, C.inkDim);
    c.rect(tx + 1, ty + 2, 11, 14, C.screenEdge);
    for (const vx of [tx + 3, tx + 6, tx + 9]) for (let y = ty + 4; y < ty + 14; y++) c.set(vx, y, C.screenEdgeDark);
    // a folder next to the panel: "show in file manager"
    const fx = 115, fy = 40;
    c.rect(fx - 1, fy - 1, 14, 11, C.shadow);
    c.rect(fx, fy, 5, 2, C.amber);
    c.rect(fx, fy + 2, 12, 7, C.amber);
    c.hline(fx, fx + 11, fy + 2, "#f0cc7a");
    c.hline(48, 60, 86, C.rippleHi); c.hline(20, 46, 88, C.ripple); c.hline(78, 108, 88, C.ripple);
    frog(c, 130, 56, { cols: 20, rows: 16 });
    for (const [x, y] of [[20, 40], [70, 34], [152, 52], [46, 44]]) firefly(c, x, y);
    return c;
  },

  /** 0.42.0 "One look, any PC": two monitors on two pads show the very same file
   * tree and editor, mirrored; a dotted link joins them over the water and a little
   * dropdown floats over the right one; the frog sits between, watching both. */
  "v0.42.0"() {
    const c = nightPond(42);
    wordmark(c, "0.42");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 32, 84, 22, 5);
    lilyPad(c, 128, 84, 22, 5);
    lilyPad(c, 80, 86, 12, 3);
    // a monitor (x0..x0+33, y0..y0+23) with a file tree on the left and an editor
    const monitor = (x0, y0) => {
      c.rect(x0 - 1, y0 - 1, 36, 26, C.shadow);
      c.rect(x0, y0, 34, 24, C.screenEdge);
      c.hline(x0, x0 + 33, y0 + 23, C.screenEdgeDark);
      c.rect(x0 + 1, y0 + 1, 32, 21, C.screen);
      // tree: folder rows with indents
      const tree = [[0, C.amber], [2, C.inkDim], [2, C.inkDim], [0, C.amber], [2, C.moss]];
      tree.forEach(([ind, col], k) => {
        const y = y0 + 3 + k * 4;
        c.rect(x0 + 3 + ind, y, 2, 2, col);
        c.hline(x0 + 6 + ind, x0 + 11, y, C.screenEdgeDark);
      });
      c.line(x0 + 14, y0 + 2, x0 + 14, y0 + 20, C.screenEdgeDark);
      // editor tab + code lines
      c.rect(x0 + 16, y0 + 2, 8, 2, C.inkDim);
      for (const [k, len, col] of [[0, 12, C.prompt], [1, 8, C.inkDim], [2, 14, C.inkDim], [3, 6, C.amber], [4, 10, C.inkDim]]) {
        c.hline(x0 + 17, x0 + 17 + len - 1, y0 + 7 + k * 3, col);
      }
      // stand
      c.rect(x0 + 15, y0 + 24, 4, 3, C.screenEdgeDark);
      c.rect(x0 + 11, y0 + 27, 12, 1, C.screenEdge);
    };
    monitor(15, 52);
    monitor(111, 52);
    // the link between the two PCs: a dotted arc over the frog
    c.dots(curve(50, 58, 80, 26, 110, 58), 2, C.moss);
    c.rect(78, 40, 5, 4, C.shadow); c.rect(79, 41, 3, 2, C.amber);
    // a dropdown floating over the right monitor, live page behind it
    c.rect(131, 44, 18, 15, C.shadow);
    c.rect(132, 45, 16, 13, C.ink);
    c.hline(134, 144, 47, C.inkDim);
    c.rect(133, 50, 14, 3, C.amber); c.hline(134, 142, 51, C.shadow);
    c.hline(134, 141, 55, C.inkDim);
    c.hline(16, 46, 88, C.ripple); c.hline(112, 144, 88, C.ripple); c.hline(70, 90, 89, C.rippleHi);
    frog(c, 70, 68, { cols: 20, rows: 16 });
    for (const [x, y] of [[24, 40], [60, 30], [100, 34], [150, 36]]) firefly(c, x, y);
    return c;
  },

  /** 0.43.0 "Plug in your tools": a hub with three glowing sockets on the big pad, the frog
   * pushing a plug into the middle one; two connector plugs on side pads send dotted links
   * to it, each lit in its own colour. */
  "v0.43.0"() {
    const c = nightPond(43);
    wordmark(c, "0.43");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 84, 85, 28, 5);
    lilyPad(c, 30, 82, 16, 4);
    lilyPad(c, 134, 80, 15, 4);
    // the hub (x 96..123, y 40..79): three socket rows with LEDs
    const L = 96, T = 40, R = 123, B = 79;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.rect(L + 1, T + 1, R - L - 1, B - T - 1, C.screen);
    c.hline(L, R, B, C.screenEdgeDark);
    const lit = ["#7fb0e0", C.prompt, C.amber];
    lit.forEach((col, k) => {
      const y = T + 4 + k * 12;
      c.rect(L + 1, y - 1, 9, 9, C.shadow); // socket well
      c.rect(L + 2, y, 7, 7, C.screenEdgeDark);
      c.rect(L + 3, y + 2, 5, 3, C.shadow);
      c.hline(L + 13, L + 22, y + 1, C.inkDim); // label
      c.hline(L + 13, L + 18, y + 4, C.screenEdgeDark);
      c.rect(R - 4, y + 1, 2, 2, col); // LED
      c.set(R - 5, y + 2, C.flyGlow);
    });
    // glow on the middle socket the frog is plugging into
    const my = T + 4 + 12;
    for (let x = L - 2; x <= L + 11; x++) { c.set(x, my - 2, C.flyGlow); c.set(x, my + 8, C.flyGlow); }
    // the cable: from the frog's reach to a plug sliding into the socket
    c.dots(curve(70, 76, 80, 80, 86, my + 4), 1, C.ink);
    c.rect(86, my + 1, 8, 6, C.shadow);
    c.rect(87, my + 2, 6, 4, C.amber);
    c.hline(93, 95, my + 3, C.ink); c.hline(93, 95, my + 5, C.ink); // prongs
    // a spark where it connects
    for (const [dx, dy] of [[-2, -1], [-2, 9], [0, -3]]) c.set(L + dx, my + dy, C.fly);
    // connector plugs on the side pads: body + two prongs, lit
    const plug = (x, y, col) => {
      c.rect(x - 1, y - 1, 13, 10, C.shadow);
      c.rect(x, y, 11, 8, C.screenEdge);
      c.rect(x + 2, y + 2, 7, 4, col);
      c.rect(x + 2, y - 3, 2, 3, C.inkDim); c.rect(x + 7, y - 3, 2, 3, C.inkDim);
      c.hline(x, x + 10, y + 7, C.screenEdgeDark);
      for (const [dx, dy] of [[-3, 0], [14, 0], [-3, 7], [14, 7]]) c.set(x + dx, y + dy, C.flyGlow);
    };
    plug(24, 70, "#7fb0e0");
    plug(128, 68, C.prompt);
    // dotted links to the hub
    c.dots(curve(30, 64, 46, 30, 96, 44), 2, C.moss);
    c.dots(curve(134, 62, 128, 40, 123, 46), 2, C.amber);
    c.hline(14, 46, 88, C.ripple); c.hline(122, 148, 88, C.ripple); c.hline(60, 100, 90, C.rippleHi);
    frog(c, 52, 66, { cols: 20, rows: 16 });
    for (const [x, y] of [[20, 44], [70, 34], [90, 28], [150, 50]]) firefly(c, x, y);
    return c;
  },
  /** 0.43.1 "Flowcode in a box": a crate on a pad with a lit terminal inside (the
   * headless host), dotted links to a far PC; the frog sits by it. */
  "v0.43.1"() {
    const c = nightPond(431);
    wordmark(c, "0.43.1");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 84, 84, 38, 5);
    lilyPad(c, 136, 74, 14, 3);
    // the crate (x 90..119, y 52..81): planks, corner posts, a lit terminal in a window
    const L = 90, T = 52, R = 119, B = 81, wood = "#6b4a2c", woodHi = "#8a6238", woodDark = "#3f2a18";
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, wood);
    for (let y = T + 4; y < B; y += 6) c.hline(L, R, y, woodDark);
    c.hline(L, R, T, woodHi);
    c.rect(L, T, 2, B - T + 1, woodDark); c.rect(R - 1, T, 2, B - T + 1, woodDark);
    c.dots(curve(L + 2, B - 1, L + 14, T + 14, R - 2, T + 1), 1, woodDark);
    // window with the terminal
    c.rect(L + 7, T + 6, 16, 13, C.shadow);
    terminal(c, L + 15, T + 17);
    for (const [dx, dy] of [[5, 5], [24, 5], [5, 19], [24, 19]]) c.set(L + dx, T + dy, C.flyGlow);
    // a far PC on the small pad, linked by dots (the remote connection)
    terminal(c, 136, 68);
    c.dots(curve(120, 56, 128, 44, 134, 58), 2, C.moss);
    // a plug on the crate's side: connectors over the wire
    c.rect(L - 6, T + 24, 6, 4, C.amber); c.hline(L - 9, L - 7, T + 25, C.ink); c.hline(L - 9, L - 7, T + 27, C.ink);
    c.hline(30, 60, 88, C.ripple); c.hline(70, 120, 90, C.rippleHi); c.hline(124, 150, 82, C.ripple);
    frog(c, 56, 66, { cols: 20, rows: 16 });
    for (const [x, y] of [[22, 44], [72, 34], [100, 30], [150, 48]]) firefly(c, x, y);
    return c;
  },
  /** 0.43.2 "Travel light": the frog with a tiny bundle (smaller installer), a starred
   * folder on its own pad (favorites), and a steady heartbeat over the water (stall watch). */
  "v0.43.2"() {
    const c = nightPond(432);
    wordmark(c, "0.43.2");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 62, 80, 30, 5);
    lilyPad(c, 118, 74, 18, 4);
    frog(c, 50, 62, { cols: 20, rows: 16 });
    // the small bundle beside the frog: a knotted cloth sack
    const sx = 74, sy = 70, cloth = "#8a6238", clothDark = "#3f2a18";
    c.rect(sx, sy, 8, 7, cloth);
    c.hline(sx, sx + 7, sy + 6, clothDark);
    c.rect(sx + 2, sy - 2, 4, 2, clothDark);
    c.set(sx + 1, sy - 3, cloth); c.set(sx + 6, sy - 3, cloth);
    // a folder on the far pad with a star above it
    const fx = 110, fy = 62;
    c.rect(fx - 1, fy - 1, 18, 12, C.shadow);
    c.rect(fx, fy + 1, 16, 9, C.amber);
    c.rect(fx, fy - 1, 6, 2, C.amber);
    c.hline(fx, fx + 15, fy + 9, "#a8802f");
    const st = [[0, -3], [0, -2], [-1, -1], [0, -1], [1, -1], [-3, 0], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [3, 0], [-1, 1], [0, 1], [1, 1], [-2, 2], [2, 2]];
    for (const [dx, dy] of st) c.set(fx + 8 + dx, fy - 8 + dy, C.star);
    // a steady heartbeat line across the sky edge
    const beat = [[20, 46], [34, 46], [36, 42], [38, 50], [40, 46], [60, 46], [62, 43], [64, 49], [66, 46], [84, 46]];
    for (let k = 0; k + 1 < beat.length; k++) {
      const [x0, y0] = beat[k], [x1, y1] = beat[k + 1];
      const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let s = 0; s <= n; s++) c.set(Math.round(x0 + ((x1 - x0) * s) / n), Math.round(y0 + ((y1 - y0) * s) / n), C.prompt);
    }
    c.hline(28, 52, 88, C.ripple); c.hline(70, 100, 89, C.rippleHi); c.hline(110, 140, 84, C.ripple);
    for (const [x, y] of [[96, 34], [146, 46], [28, 30]]) firefly(c, x, y);
    return c;
  },
  /** 0.43.3 "Frosted": a pane of frosted glass standing on a pad, the lines of text
   * behind it smeared into soft dashes; the frog peeks around its edge. */
  "v0.43.3"() {
    const c = nightPond(433);
    wordmark(c, "0.43.3");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 96, 82, 40, 5);
    // lines of "text" floating behind: crisp outside the pane, smeared inside it
    const L = 84, R = 136, T = 50, B = 78;
    const rows = [[60, 150, 52], [64, 142, 58], [58, 132, 64], [66, 148, 70]];
    for (const [x0, x1, y] of rows) {
      for (let x = x0; x <= x1; x++) {
        const inside = x >= L && x <= R && y >= T && y <= B;
        if (inside) continue;
        if ((x - x0) % 7 < 5) c.set(x, y, C.ink);
      }
    }
    // the pane: translucent fill, soft smears, a thin bright rim
    c.rect(L, T, R - L + 1, B - T + 1, "#3a3640");
    for (const [x0, x1, y] of rows) {
      const a = Math.max(x0, L + 2), b = Math.min(x1, R - 2);
      c.hline(a, b, y, "#5e5866"); c.hline(a + 1, b - 1, y - 1, "#4a4552"); c.hline(a + 1, b - 1, y + 1, "#4a4552");
    }
    c.hline(L, R, T, "#8d8698"); c.hline(L, R, B, "#2a2730");
    for (let y = T; y <= B; y++) { c.set(L, y, "#8d8698"); c.set(R, y, "#6c6676"); }
    c.dots(curve(L + 4, T + 3, L + 14, T + 2, L + 22, T + 3), 1, "#b9b1c4");
    frog(c, 50, 64, { cols: 20, rows: 16 });
    c.hline(28, 60, 88, C.ripple); c.hline(80, 120, 89, C.rippleHi);
    for (const [x, y] of [[96, 34], [148, 46], [24, 32]]) firefly(c, x, y);
    return c;
  },
  /** 0.43.4 "Pings are back": a golden bell ringing on a pad, sound arcs around it,
   * and a small screen whose corner wears the amber badge dot; the frog listens. */
  "v0.43.4"() {
    const c = nightPond(434);
    wordmark(c, "0.43.4");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 60, 80, 30, 5);
    lilyPad(c, 114, 80, 26, 5);
    frog(c, 48, 62, { cols: 20, rows: 16 });
    // the bell: a domed body widening to a lip, a knob on top, a clapper below
    const bx = 114, top = 64, gold = C.amber, goldDark = "#a8802f", goldHi = "#f3d38a";
    const widths = [4, 6, 8, 8, 10, 10, 12, 12, 14, 18];
    widths.forEach((w, i) => c.hline(bx - w / 2, bx + w / 2 - 1, top + i, gold));
    c.hline(bx - 9, bx + 8, top + widths.length, goldDark);
    c.rect(bx - 1, top - 2, 2, 2, goldDark);
    c.rect(bx - 1, top + widths.length + 1, 2, 2, goldDark);
    for (let i = 1; i < 7; i++) c.set(bx - 3, top + i, goldHi);
    // sound arcs on both sides
    for (const r of [12, 16]) {
      for (let dy = -5; dy <= 5; dy++) {
        const dx = r - Math.round((dy * dy) / 12);
        c.set(bx + dx, top + 5 + dy, C.star);
        c.set(bx - 1 - dx, top + 5 + dy, C.star);
      }
    }
    // a little screen on the sky edge with the taskbar badge dot in its corner
    const mx = 132, my = 32;
    c.rect(mx - 1, my - 1, 24, 16, C.shadow);
    c.rect(mx, my, 22, 14, C.screenEdge);
    c.rect(mx + 2, my + 2, 18, 10, C.screen);
    c.hline(mx + 4, mx + 12, my + 5, C.prompt); c.hline(mx + 4, mx + 15, my + 8, C.ripple);
    c.rect(mx + 9, my + 14, 4, 2, C.screenEdgeDark);
    for (const [dx, dy] of [[0, -1], [-1, 0], [0, 0], [1, 0], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) c.set(mx + 21 + dx, my + dy, gold);
    c.hline(28, 52, 88, C.ripple); c.hline(70, 100, 89, C.rippleHi); c.hline(108, 140, 89, C.ripple);
    for (const [x, y] of [[80, 34], [100, 44], [44, 40]]) firefly(c, x, y);
    return c;
  },
  "v0.44.0"() {
    const c = nightPond(440);
    wordmark(c, "0.44.0");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 46, 80, 28, 5);
    lilyPad(c, 104, 82, 22, 4);
    lilyPad(c, 138, 78, 14, 3);
    frog(c, 34, 62, { cols: 20, rows: 16 });
    // an agent awake on the middle pad, one asleep (dark screen) on the far pad
    terminal(c, 104, 78, true);
    terminal(c, 138, 74, false);
    // the sleeping agent's "z z Z" drifting up into the sky
    const z = (x, y, s, col) => {
      c.hline(x, x + s - 1, y, col);
      for (let i = 1; i < s - 1; i++) c.set(x + s - 1 - i, y + i, col);
      c.hline(x, x + s - 1, y + s - 1, col);
    };
    z(140, 58, 4, C.starDim); z(145, 48, 5, C.inkDim); z(151, 37, 6, C.ink);
    // calm water: long, even ripples
    c.hline(20, 70, 88, C.ripple); c.hline(84, 124, 89, C.rippleHi); c.hline(128, 150, 88, C.ripple);
    for (const [x, y] of [[78, 36], [96, 46], [60, 30]]) firefly(c, x, y);
    return c;
  },
  /** 0.45.0 "Every shore": a browser window floats on the pond with a live page
   * (a little moon and pond of its own) and a menu card hovering over it; a small
   * login popup sits beside. */
  "v0.45.0"() {
    const c = nightPond(450);
    wordmark(c, "0.45.0");
    reeds(c, 4, 86, 14, 1); reeds(c, 151, 86, 12, -1);
    lilyPad(c, 36, 82, 26, 5);
    frog(c, 24, 64, { cols: 20, rows: 16 });
    // the browser window: frame, tab bar with three dots, address bar
    const L = 62, T = 34, R = 128, B = 80;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.hline(L, R, B, C.screenEdgeDark);
    for (const [k, col] of [[0, "#d2705f"], [1, C.amber], [2, C.moss]]) c.set(L + 2 + k * 3, T + 2, col);
    c.rect(L + 12, T + 1, 40, 3, C.screenEdgeDark);
    c.hline(L + 14, L + 30, T + 2, C.inkDim);
    // the live page: its own tiny night with a moon and water
    const pT = T + 5;
    const sky = ["#1c1628", "#22192e", "#291e35"];
    for (let y = pT; y < B; y++) c.hline(L + 1, R - 1, y, sky[Math.min(2, Math.floor(((y - pT) * 3) / (B - pT)))]);
    for (const [x, y] of [[L + 8, pT + 4], [L + 40, pT + 3], [L + 52, pT + 12]]) c.set(x, y, C.star);
    for (let x = L + 1; x < R; x++) for (let y = B - 12; y < B; y++) c.set(x, y, (y - B) % 3 ? C.water[1] : C.water[2]);
    c.ellipse(R - 14, pT + 9, 4, 4, C.moon);
    c.hline(L + 6, L + 26, B - 8, C.rippleHi); c.hline(L + 30, L + 50, B - 5, C.ripple);
    c.hline(R - 18, R - 10, B - 10, C.glint);
    // the menu card floating over the live page, with a soft shadow
    const mL = L + 18, mT = pT + 6, mW = 24, mH = 20;
    c.rect(mL + 2, mT + 2, mW, mH, C.shadow);
    c.rect(mL, mT, mW, mH, "#e9dfcc");
    c.hline(mL, mL + mW - 1, mT, "#fff6e3");
    for (let i = 0; i < 4; i++) c.hline(mL + 3, mL + 3 + [16, 12, 18, 10][i], mT + 4 + i * 4, i === 1 ? C.amber : "#6d6152");
    c.rect(mL + 1, mT + 7, mW - 2, 3, "#d7c9ad");
    c.hline(mL + 3, mL + 15, mT + 8, "#3d3428");
    // a small login popup beside it
    const pL = 136, pTp = 46;
    c.rect(pL - 1, pTp - 1, 18, 22, C.shadow);
    c.rect(pL, pTp, 16, 20, C.screenEdge);
    c.rect(pL + 1, pTp + 3, 14, 16, C.screen);
    c.ellipse(pL + 8, pTp + 8, 2, 2, C.ink);
    c.hline(pL + 3, pL + 12, pTp + 13, C.inkDim);
    c.rect(pL + 4, pTp + 15, 8, 2, C.prompt);
    c.dots(curve(R + 2, T + 20, R + 6, T + 14, pL - 2, pTp + 4), 2, C.starDim);
    c.hline(10, 60, 89, C.ripple); c.hline(70, 120, 88, C.rippleHi); c.hline(126, 150, 89, C.ripple);
    for (const [x, y] of [[48, 40], [140, 34], [56, 28]]) firefly(c, x, y);
    return c;
  },
  /** 0.45.1 "Thawed pond": the left of the pond is still a frozen sheet with a
   * cracked edge, chunks of ice drift away, and the frog sits on a lily pad in the
   * open water by a lit terminal, a key cap floating beside it. */
  "v0.45.1"() {
    const c = nightPond(451);
    wordmark(c, "0.45.1");
    const ice = "#9fc3cf", iceHi = "#d6eef2", iceDark = "#5f8a98", crack = "#34596a";
    // the frozen sheet: from the left shore to a jagged melting edge
    for (let y = HORIZON + 1; y < H; y++) {
      const edge = 70 - Math.round((y - HORIZON) * 0.6) + Math.round(3 * Math.sin(y * 1.7)) + (y % 5 === 0 ? -3 : 0);
      for (let x = 0; x <= edge; x++) c.set(x, y, (x + y) % 9 === 0 ? iceHi : ice);
      c.set(edge, y, iceDark); c.set(edge + 1, y, C.rippleHi);
    }
    c.hline(0, 68, HORIZON + 1, iceHi);
    // cracks running to the melting edge
    c.dots(curve(8, 62, 26, 70, 46, 66), 1, crack);
    c.dots(curve(20, 80, 34, 74, 52, 78), 1, crack);
    c.dots(curve(30, 70, 32, 78, 28, 88), 1, crack);
    // ice chunks drifting into open water
    for (const [x, y, w, h] of [[62, 74, 7, 3], [74, 66, 5, 2], [58, 86, 9, 3], [86, 80, 4, 2]]) {
      c.rect(x, y, w, h, ice); c.hline(x, x + w - 1, y, iceHi); c.hline(x, x + w - 1, y + h, C.ripple);
    }
    // the frog, free in the open water
    reeds(c, 151, 86, 12, -1);
    lilyPad(c, 112, 80, 22, 5);
    frog(c, 102, 62, { cols: 20, rows: 16 });
    // a little terminal on the bank, lit again, and a floating key cap
    terminal(c, 126, 60, true);
    c.rect(92, 70, 6, 5, C.screenEdgeDark); c.rect(92, 69, 6, 5, C.screenEdge); c.hline(93, 96, 71, C.ink);
    c.hline(90, 100, 75, C.rippleHi);
    // drips of melt water with ripples around the edge
    c.hline(96, 108, 88, C.ripple); c.hline(124, 146, 89, C.rippleHi);
    for (const [x, y] of [[90, 40], [116, 30], [60, 36]]) firefly(c, x, y);
    return c;
  },
  /** 0.46.0 "Canary watch": a yellow canary keeps watch on a tall reed over the
   * pond, the frog on its lily pad beside a terminal with fresh package boxes
   * bobbing in, and a phone on the right bank showing an allow/deny card. */
  "v0.46.0"() {
    const c = nightPond(460);
    wordmark(c, "0.46.0");
    const yel = "#f2d04e", yelHi = "#fff0a0", yelDark = "#b8902a", beak = "#e8873a";
    // the watch reed, taller than the rest, and the canary perched on top
    reeds(c, 18, 86, 30, 1);
    c.hline(14, 26, 57, C.reedHi);
    c.ellipse(20, 52, 4, 3, yel);
    c.ellipse(24, 48, 3, 3, yel);
    c.hline(18, 22, 50, yelHi); c.hline(21, 25, 46, yelHi);
    c.rect(15, 52, 3, 2, yelDark);
    c.set(25, 47, C.shadow);
    c.set(27, 48, beak); c.set(28, 48, beak);
    c.set(19, 56, beak); c.set(22, 56, beak);
    // its gaze: dotted line to the terminal
    c.dots(curve(30, 48, 52, 40, 70, 52), 3, C.starDim);
    // the frog and its terminal
    lilyPad(c, 58, 82, 24, 5);
    frog(c, 46, 64, { cols: 20, rows: 16 });
    terminal(c, 72, 58, true);
    // package boxes floating in (agent updates), each with a little up arrow
    for (const [x, y] of [[100, 76], [112, 82], [96, 86]]) {
      c.rect(x, y, 7, 5, C.amber); c.hline(x, x + 6, y, "#f3d28f"); c.rect(x + 3, y, 1, 5, "#a77a32");
      c.hline(x, x + 6, y + 5, C.ripple);
    }
    c.set(103, 72, C.prompt); c.hline(102, 104, 73, C.prompt);
    // the phone on the right bank with the consent card
    const pL = 128, pT = 40;
    c.rect(pL - 1, pT - 1, 22, 38, C.shadow);
    c.rect(pL, pT, 20, 36, C.screenEdge);
    c.rect(pL + 2, pT + 3, 16, 30, C.screen);
    c.hline(pL + 7, pL + 12, pT + 1, C.screenEdgeDark);
    c.rect(pL + 3, pT + 14, 14, 12, "#e9dfcc");
    c.hline(pL + 5, pL + 14, pT + 16, "#6d6152");
    c.hline(pL + 5, pL + 11, pT + 18, "#6d6152");
    c.rect(pL + 4, pT + 21, 6, 3, C.prompt);
    c.rect(pL + 11, pT + 21, 5, 3, "#d2705f");
    reeds(c, 152, 86, 12, -1);
    c.hline(10, 40, 89, C.ripple); c.hline(64, 110, 88, C.rippleHi); c.hline(120, 150, 89, C.ripple);
    for (const [x, y] of [[44, 30], [100, 36], [118, 24]]) firefly(c, x, y);
    return c;
  },
  /** 0.47.0 "Relay pond": two frogs on neighbouring lily pads pass a glowing
   * baton (one account handing the chat to the next at its limit), a string of
   * coloured tab flags hangs between two reeds over them (tab colours and
   * groups), and a small server on the right bank glows with a browser window
   * (the Docker host's web UI). */
  "v0.47.0"() {
    const c = nightPond(470);
    wordmark(c, "0.47.0");
    // the bunting: coloured tab flags on a sagging string between two reeds
    reeds(c, 10, 86, 34, 1);
    reeds(c, 100, 86, 34, -1);
    const flags = ["#d2705f", "#e0b45f", "#9fe07a", "#6fb3d9", "#b48ad6", "#e0b45f", "#d2705f"];
    const sag = (x) => 52 + Math.round(6 * Math.sin(((x - 14) / 88) * Math.PI));
    for (let x = 14; x <= 102; x++) c.set(x, sag(x), C.inkDim);
    flags.forEach((col, i) => {
      const fx = 22 + i * 11, fy = sag(fx) + 1;
      // a tab shape: flat top, rounded bottom corners; groups share a colour
      c.rect(fx, fy, 6, 4, col);
      c.hline(fx + 1, fx + 4, fy + 4, col);
      c.hline(fx, fx + 5, fy, "#fff6e3");
    });
    // the tired frog hands over (left), the fresh one takes the baton (right)
    lilyPad(c, 36, 82, 20, 5);
    lilyPad(c, 80, 84, 20, 5);
    frog(c, 26, 64, { cols: 20, rows: 16 });
    frog(c, 70, 66, { cols: 20, rows: 16, flip: true });
    // the baton between them, glowing amber, with a little spark trail
    c.rect(52, 70, 8, 2, C.amber);
    c.hline(52, 59, 69, "#f3d28f");
    c.set(51, 70, C.fly); c.set(60, 71, C.fly);
    // the server on the right bank with a lit browser window
    const sL = 126, sT = 44;
    c.rect(sL - 1, sT - 1, 26, 32, C.shadow);
    c.rect(sL, sT, 24, 30, C.screenEdge);
    for (let i = 0; i < 3; i++) {
      c.rect(sL + 2, sT + 18 + i * 4, 20, 3, C.screenEdgeDark);
      c.set(sL + 19, sT + 19 + i * 4, C.prompt);
    }
    c.rect(sL + 2, sT + 2, 20, 14, C.screen);
    c.hline(sL + 2, sL + 21, sT + 2, "#e9dfcc");
    for (const [x, col] of [[3, "#d2705f"], [5, C.amber], [7, C.prompt]]) c.set(sL + x, sT + 2, col);
    c.hline(sL + 4, sL + 12, sT + 6, C.ink);
    c.hline(sL + 4, sL + 16, sT + 9, C.inkDim);
    c.rect(sL + 4, sT + 12, 6, 2, C.prompt);
    c.dots(curve(104, 70, 114, 62, sL - 2, sT + 10), 3, C.starDim);
    reeds(c, 152, 86, 12, -1);
    c.hline(8, 40, 89, C.ripple); c.hline(58, 104, 88, C.rippleHi); c.hline(116, 150, 89, C.ripple);
    for (const [x, y] of [[60, 34], [112, 28], [34, 40]]) firefly(c, x, y);
    return c;
  },
  /** 0.48.0 "Into the lake": the frog leaps from its lily pad along a dotted
   * arc into a big framed window on the right bank, Flow's home, whose grid of
   * space tiles has one tile that is a tiny pond (Flowcode joining flow-os as a
   * space). A few speed streaks behind the frog stand for faster chat start. */
  "v0.48.0"() {
    const c = nightPond(480);
    wordmark(c, "0.48.0");
    reeds(c, 8, 86, 26, 1); reeds(c, 16, 88, 18, -1);
    // the frog mid-leap from its pad, with speed streaks behind it
    lilyPad(c, 34, 82, 18, 5);
    frog(c, 42, 52, { cols: 20, rows: 16 });
    for (const [y, len] of [[56, 10], [60, 14], [64, 8]]) c.hline(40 - len, 38, y, C.rippleHi);
    c.dots(curve(30, 78, 32, 66, 40, 62), 3, C.moss);
    c.dots(curve(64, 52, 96, 26, 126, 52), 3, C.moss);
    // Flow's home: a framed window with a 3x2 grid of space tiles
    const L = 104, T = 28, Wd = 48, Ht = 40;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, C.screenEdge);
    c.rect(L + 2, T + 5, Wd - 4, Ht - 7, C.screen);
    c.hline(L + 2, L + Wd - 3, T + 2, "#e9dfcc");
    for (const [x, col] of [[3, "#d2705f"], [5, C.amber], [7, C.prompt]]) c.set(L + x, T + 2, col);
    const tiles = ["#6fb3d9", "#b48ad6", "#e0b45f", "#d2705f", null, "#9db984"];
    tiles.forEach((col, i) => {
      const tx = L + 4 + (i % 3) * 14, ty = T + 8 + Math.floor(i / 3) * 14;
      c.rect(tx, ty, 12, 11, C.screenEdgeDark);
      if (col) {
        c.rect(tx + 2, ty + 2, 8, 2, col);
        c.hline(tx + 2, tx + 7, ty + 6, C.inkDim);
      } else {
        // the new tile: a tiny pond with a lily pad, where the frog lands
        c.rect(tx + 1, ty + 1, 10, 9, C.water[2]);
        c.hline(tx + 2, tx + 9, ty + 8, C.rippleHi);
        c.rect(tx + 3, ty + 4, 5, 2, C.padHi);
        c.set(tx + 8, ty + 2, C.fly);
      }
    });
    reeds(c, 152, 86, 14, -1);
    c.hline(8, 40, 89, C.ripple); c.hline(58, 100, 88, C.rippleHi); c.hline(112, 150, 89, C.ripple);
    for (const [x, y] of [[70, 30], [24, 36], [92, 62]]) firefly(c, x, y);
    return c;
  },
  "v0.49.0"() {
    const c = nightPond(490);
    wordmark(c, "0.49.0");
    reeds(c, 6, 86, 24, 1); reeds(c, 154, 86, 20, -1);
    // three frogs, each on its own pad: one host, many people
    for (const [x, y] of [[28, 82], [74, 85], [118, 82]]) lilyPad(c, x, y, 22, 5);
    frog(c, 19, 64, { cols: 18, rows: 14 });
    frog(c, 65, 67, { cols: 18, rows: 14 });
    frog(c, 109, 64, { cols: 18, rows: 14 });
    // a little folder hopping from the first pad to the last: projects move with you
    c.dots(curve(36, 62, 73, 38, 110, 62), 3, C.moss);
    const fx = 67, fy = 40;
    c.rect(fx - 1, fy - 1, 14, 11, C.shadow);
    c.rect(fx, fy, 5, 2, C.amber);
    c.rect(fx, fy + 1, 12, 8, C.amber);
    c.hline(fx + 1, fx + 10, fy + 3, "#f2cf86");
    c.hline(fx + 2, fx + 9, fy + 6, C.inkDim);
    c.hline(10, 44, 90, C.ripple); c.hline(56, 96, 90, C.rippleHi); c.hline(104, 146, 90, C.ripple);
    for (const [x, y] of [[20, 40], [146, 44], [96, 34]]) firefly(c, x, y);
    return c;
  },
  /** 0.49.1 "Window with a view": the frog on its pad looks up at a window split in
   * two, a chat on the left and the new Browser panel on the right showing a page
   * with a little pond on it (artifacts and dev servers in the Docker web UI, and
   * the Flowcode space that finally opens inside Flow). */
  "v0.49.1"() {
    const c = nightPond(491);
    wordmark(c, "0.49.1");
    reeds(c, 6, 86, 22, 1); reeds(c, 154, 86, 18, -1);
    lilyPad(c, 30, 83, 22, 5);
    frog(c, 21, 64, { cols: 18, rows: 14 });
    c.dots(curve(40, 64, 60, 50, 78, 52), 3, C.moss);
    // the window: title bar, chat column, browser panel
    const L = 82, T = 30, Wd = 72, Ht = 46;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, C.screenEdge);
    c.hline(L + 2, L + Wd - 3, T + 2, "#e9dfcc");
    for (const [x, col] of [[3, "#d2705f"], [5, C.amber], [7, C.prompt]]) c.set(L + x, T + 2, col);
    c.rect(L + 2, T + 5, 30, Ht - 7, C.screen);
    for (const [y, w, col] of [[9, 18, C.ink], [13, 22, C.inkDim], [17, 14, C.inkDim], [23, 20, C.prompt], [27, 12, C.inkDim]]) c.hline(L + 5, L + 5 + w, T + y, col);
    const P = L + 34, PW = Wd - 36;
    c.rect(P, T + 5, PW, Ht - 7, "#f3ead6");
    c.rect(P + 2, T + 7, PW - 4, 3, "#d9ccb2");
    c.set(P + 4, T + 8, C.screenEdgeDark); c.set(P + 6, T + 8, C.screenEdgeDark);
    // the page: a tiny pond with a pad and a firefly
    c.rect(P + 4, T + 14, PW - 8, 20, C.water[2]);
    c.hline(P + 6, P + PW - 7, T + 30, C.rippleHi);
    c.rect(P + 10, T + 22, 11, 3, C.padHi);
    c.rect(P + 11, T + 25, 9, 1, C.padDark);
    c.set(P + 26, T + 18, C.fly);
    c.hline(8, 44, 90, C.ripple); c.hline(56, 100, 89, C.rippleHi); c.hline(110, 150, 90, C.ripple);
    for (const [x, y] of [[18, 40], [60, 62], [154, 26]]) firefly(c, x, y);
    return c;
  },
  /** 0.50.0 "Draw it out": the frog on its pad shows a picture of a pond page with a
   * red circle drawn round the lily pad and a yellow arrow pointing at it (drawing on
   * attached images before sending them to the agent). */
  "v0.50.0"() {
    const c = nightPond(500);
    wordmark(c, "0.50.0");
    reeds(c, 6, 86, 22, 1); reeds(c, 154, 86, 18, -1);
    lilyPad(c, 30, 83, 22, 5);
    frog(c, 21, 64, { cols: 18, rows: 14 });
    c.dots(curve(40, 64, 58, 52, 76, 54), 3, C.moss);
    // the picture: a light frame holding a page with a tiny pond
    const L = 80, T = 28, Wd = 72, Ht = 48;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, "#e9dfcc");
    c.rect(L + 3, T + 3, Wd - 6, Ht - 6, "#f3ead6");
    c.rect(L + 6, T + 6, 26, 3, "#d9ccb2");
    c.rect(L + 6, T + 11, 18, 2, "#d9ccb2");
    c.rect(L + 6, T + 18, Wd - 12, 22, C.water[2]);
    c.hline(L + 8, L + Wd - 9, T + 36, C.rippleHi);
    c.rect(L + 40, T + 27, 13, 3, C.padHi);
    c.rect(L + 41, T + 30, 11, 1, C.padDark);
    // the marks: a red circle round the pad, a yellow arrow and a scribble
    for (let a = 0; a < 360; a += 3) {
      const r = (a * Math.PI) / 180;
      for (const k of [0, 1]) c.set(Math.round(L + 46 + (12 - k) * Math.cos(r)), Math.round(T + 28 + (7 - k) * Math.sin(r)), "#ff3b30");
    }
    c.line(L + 14, T + 24, L + 31, T + 27, "#ffd60a");
    c.line(L + 14, T + 25, L + 31, T + 28, "#ffd60a");
    c.line(L + 31, T + 27, L + 27, T + 24, "#ffd60a");
    c.line(L + 31, T + 28, L + 28, T + 31, "#ffd60a");
    c.dots(curve(L + 8, T + 15, L + 20, T + 12, L + 30, T + 16), 1, "#0a84ff");
    // a pencil resting on the frame's corner
    c.line(L + Wd - 2, T + Ht + 3, L + Wd + 6, T + Ht - 5, C.amber);
    c.line(L + Wd - 1, T + Ht + 3, L + Wd + 7, T + Ht - 5, C.amber);
    c.set(L + Wd - 3, T + Ht + 4, C.ink);
    c.hline(8, 44, 90, C.ripple); c.hline(56, 100, 89, C.rippleHi); c.hline(110, 150, 90, C.ripple);
    for (const [x, y] of [[18, 40], [62, 64], [156, 22]]) firefly(c, x, y);
    return c;
  },
  /** 0.51.0 "Pass it on": a green frog on the left pad tosses its chat (a speech bubble
   * full of lines) along a dotted arc to an amber frog on the right pad, who carries on
   * the same conversation (handing a chat over to another agent in one timeline). */
  "v0.51.0"() {
    const c = nightPond(510);
    wordmark(c, "0.51.0");
    reeds(c, 4, 86, 20, 1); reeds(c, 152, 86, 18, -1);
    lilyPad(c, 28, 82, 20, 5);
    lilyPad(c, 132, 82, 20, 5);
    frog(c, 19, 64, { cols: 18, rows: 14 });
    frog(c, 123, 64, { cols: 18, rows: 14, flip: true, cursor: false, pal: { green: "#e0a66b", dark: "#4a2e1e", white: "#ebebeb" } });
    // the arc the chat flies along
    c.dots(curve(38, 62, 86, 28, 122, 62), 3, C.moss);
    // the chat: a speech bubble with message lines, its tail pointing back down
    const L = 72, T = 36, Wd = 32, Ht = 18;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, "#f3ead6");
    c.rect(L + 4, T + Ht, 4, 2, "#f3ead6"); c.set(L + 4, T + Ht + 2, "#f3ead6");
    c.hline(L + 3, L + 20, T + 4, C.screenEdgeDark);
    c.hline(L + 3, L + 26, T + 8, C.inkDim);
    c.hline(L + 10, L + 28, T + 12, "#e0a66b");
    c.hline(L + 3, L + 16, T + 15, C.inkDim);
    // a few sparks trailing behind it
    for (const [x, y] of [[64, 44], [60, 48], [110, 40]]) c.set(x, y, C.amber);
    c.hline(8, 44, 90, C.ripple); c.hline(60, 100, 89, C.rippleHi); c.hline(114, 152, 90, C.ripple);
    for (const [x, y] of [[16, 40], [80, 64], [150, 30]]) firefly(c, x, y);
    return c;
  },
  /** 0.52.0 "Mind your spelling": the frog on its pad looks at a chat box where a
   * misspelled word has a red squiggle, with the right-click menu offering the right
   * spelling (spell checking in the chat). */
  "v0.52.0"() {
    const c = nightPond(520);
    wordmark(c, "0.52.0");
    reeds(c, 4, 86, 20, 1); reeds(c, 152, 86, 18, -1);
    lilyPad(c, 30, 83, 22, 5);
    frog(c, 21, 64, { cols: 18, rows: 14 });
    c.dots(curve(40, 62, 50, 50, 64, 48), 3, C.moss);
    // the chat box with the misspelled word and its squiggle
    const L = 68, T = 37, Wd = 78, Ht = 20;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, "#f3ead6");
    text(c, "RIBITT", L + 5, T + 5, C.screenEdgeDark);
    for (let x = L + 5; x < L + 40; x++) c.set(x, T + 14 + (Math.floor(x / 2) % 2), "#ff3b30");
    c.hline(L + 45, L + 58, T + 11, "#c9bfae");
    c.rect(L + Wd - 11, T + 6, 7, 7, C.moss);
    c.line(L + Wd - 8, T + 7, L + Wd - 8, T + 11, C.shadow);
    for (const k of [1, 2]) { c.set(L + Wd - 8 - k, T + 7 + k, C.shadow); c.set(L + Wd - 8 + k, T + 7 + k, C.shadow); }
    // the menu under it: the correction highlighted, then a dimmer entry
    const mL = 82, mT = 60;
    c.rect(mL - 1, mT - 1, 54, 24, C.shadow);
    c.rect(mL, mT, 52, 22, C.screenEdgeDark);
    c.rect(mL + 1, mT + 1, 50, 12, C.padDark);
    text(c, "RIBBIT", mL + 5, mT + 3, C.prompt);
    c.hline(mL + 5, mL + 30, mT + 17, C.inkDim);
    c.hline(8, 44, 90, C.ripple); c.hline(60, 100, 89, C.rippleHi); c.hline(114, 152, 90, C.ripple);
    for (const [x, y] of [[16, 42], [62, 70], [152, 30]]) firefly(c, x, y);
    return c;
  },
  /** 0.53.0 "The pond next door": two frogs on two pads, each with its own computer. The
   * same page (a sun over a tiny pond) is on both screens, travelling along a dotted
   * line from the amber frog's PC to the green one's (pages of a connected PC). */
  "v0.53.0"() {
    const c = nightPond(530);
    wordmark(c, "0.53.0");
    reeds(c, 3, 86, 18, 1); reeds(c, 156, 86, 16, -1);
    lilyPad(c, 38, 82, 32, 6);
    lilyPad(c, 122, 82, 32, 6);
    frog(c, 10, 64, { cols: 18, rows: 14 });
    frog(c, 132, 64, { cols: 18, rows: 14, flip: true, cursor: false, pal: { green: "#e0a66b", dark: "#4a2e1e", white: "#ebebeb" } });
    // one computer: a screen on a stand, showing the page under an address bar
    const computer = (L, T, chip) => {
      c.rect(L - 1, T - 1, 36, 28, C.shadow);
      c.rect(L, T, 34, 26, C.screenEdge);
      c.rect(L + 2, T + 2, 30, 22, "#f3ead6");
      c.rect(L + 4, T + 4, 26, 3, "#d9ccb2");
      c.rect(L + 5, T + 5, 5, 1, chip);
      c.rect(L + 4, T + 9, 26, 13, C.water[2]);
      c.ellipse(L + 24, T + 13, 2.5, 2.5, C.amber);
      c.rect(L + 8, T + 17, 9, 2, C.padHi);
      c.hline(L + 14, L + 27, T + 20, C.rippleHi);
      c.rect(L + 14, T + 27, 6, 3, C.screenEdgeDark);
      c.rect(L + 9, T + 30, 16, 2, C.screenEdge);
    };
    computer(33, 47, C.amber);
    computer(93, 47, C.moss);
    // the page on its way over
    c.dots(curve(108, 43, 80, 26, 52, 43), 3, C.moss);
    c.rect(88, 34, 11, 9, C.shadow);
    c.rect(89, 35, 9, 7, "#f3ead6");
    c.hline(90, 96, 36, "#d9ccb2");
    c.rect(90, 38, 7, 3, C.water[2]);
    c.set(95, 38, C.amber);
    c.hline(8, 40, 89, C.ripple); c.hline(64, 96, 88, C.rippleHi); c.hline(118, 150, 89, C.ripple);
    for (const [x, y] of [[14, 44], [80, 68], [150, 42]]) firefly(c, x, y);
    return c;
  },
  /** 0.54.0 "The big picture": a giant phone standing on a pad, its whole screen one
   * picture (a sunset pond) with thumbnails under it; the frog looks up at it. */
  "v0.54.0"() {
    const c = nightPond(540);
    wordmark(c, "0.54.0");
    reeds(c, 4, 86, 18, 1); reeds(c, 152, 86, 16, -1);
    lilyPad(c, 34, 82, 24, 5);
    lilyPad(c, 104, 84, 34, 5);
    // the phone (x 82..125, y 10..83)
    const L = 82, T = 10, Wd = 44, Ht = 74;
    c.rect(L - 1, T - 1, Wd + 2, Ht + 2, C.shadow);
    c.rect(L, T, Wd, Ht, C.screenEdge);
    c.rect(L + 1, T + 1, Wd - 2, Ht - 2, C.screenEdgeDark);
    const sL = L + 3, sT = T + 4, sW = Wd - 6, sH = Ht - 8;
    c.rect(sL, sT, sW, sH, C.shadow);
    // the picture: a sunset over the pond
    const pT = sT + 6, pH = 44, sea = pT + 27;
    ["#4a2e4a", "#7d3f55", "#b95a4e", "#e08a4f", "#f0b765"].forEach((col, k) => c.rect(sL, pT + k * 6, sW, Math.min(6, sea - pT - k * 6), col));
    c.ellipse(sL + 19, sea - 4, 8, 8, "#ffe9a8");
    c.rect(sL, sea, sW, pT + pH - sea, "#2a3d55");
    for (const [y, h] of [[1, 8], [4, 6], [7, 7], [10, 4]]) c.hline(sL + 19 - h, sL + 19 + h, sea + y, "#f0b765");
    c.hline(sL + 2, sL + 8, sea + 6, "#47617d"); c.hline(sL + 29, sL + 35, sea + 4, "#47617d"); c.hline(sL + 27, sL + 33, sea + 13, "#47617d");
    c.ellipse(sL + 8, sea + 12, 6, 2, C.padHi);
    // close button above, thumbnails under it, the first one selected
    for (const k of [0, 1, 2]) { c.set(sL + 2 + k, sT + 2 + k, C.ink); c.set(sL + 4 - k, sT + 2 + k, C.ink); }
    const thumbs = ["#e08a4f", "#5f9148", "#3b6ea8"];
    c.rect(sL + 5, sT + 53, 9, 9, C.ink);
    thumbs.forEach((col, k) => {
      c.rect(sL + 6 + k * 10, sT + 54, 7, 7, col);
      c.rect(sL + 6 + k * 10, sT + 58, 7, 3, C.water[2]);
    });
    // the glow of the screen on the water, and the frog looking up
    c.hline(84, 124, 88, C.glint);
    frog(c, 20, 58, { cols: 26, rows: 21 });
    c.hline(10, 52, 88, C.ripple); c.hline(56, 74, 86, C.rippleHi); c.hline(130, 150, 88, C.ripple);
    for (const [x, y] of [[14, 44], [62, 48], [70, 66], [146, 50]]) firefly(c, x, y);
    return c;
  },
  /** 0.55.0 "The short way home": two frogs joined by a straight row of stepping stones (the
   * direct link), while the long way round goes up to a lighthouse on the far shore (your own relay). */
  "v0.55.0"() {
    const c = nightPond(550);
    wordmark(c, "0.55.0");
    reeds(c, 3, 86, 16, 1); reeds(c, 154, 86, 14, -1);
    // the lighthouse on its rock, lamp lit, its beam clear of the version number
    const X = 92, B = 56;
    for (let k = 1; k <= 24; k++) {
      const h = Math.floor(k / 6);
      c.rect(X + 4 + k, B - 32 - h, 1, 2 * h + 1, k < 9 ? "#8a7440" : k < 17 ? "#5f5138" : "#3d3436");
    }
    c.ellipse(X, B + 1, 14, 4, C.screenEdgeDark);
    c.ellipse(X, B, 12, 3, C.screenEdge);
    for (let y = 0; y < 28; y++) {
      const half = 3 + Math.floor(y / 9);
      c.hline(X - half - 1, X + half + 1, B - 28 + y, C.shadow);
      c.hline(X - half, X + half, B - 28 + y, Math.floor(y / 6) % 2 ? "#d2705f" : "#f3ead6");
    }
    c.rect(X - 1, B - 4, 3, 5, C.shadow);
    c.rect(X - 5, B - 29, 11, 1, C.screenEdge);
    c.rect(X - 3, B - 35, 7, 6, C.amber);
    c.rect(X - 1, B - 34, 3, 4, "#fff6d8");
    c.rect(X - 4, B - 36, 9, 1, C.screenEdgeDark);
    c.rect(X - 2, B - 38, 5, 2, "#d2705f");
    // the long way: up to the lighthouse and down again
    c.dots(curve(34, 62, 52, 40, X - 14, B - 6), 4, C.starDim);
    c.dots(curve(X + 14, B - 6, 122, 46, 128, 62), 4, C.starDim);
    // the short way: stepping stones, each with a lit edge
    lilyPad(c, 28, 82, 24, 5);
    lilyPad(c, 134, 82, 24, 5);
    for (let k = 0; k < 5; k++) {
      const x = 59 + k * 11;
      c.ellipse(x, 80, 4, 2, C.shadow);
      c.ellipse(x, 79, 4, 2, C.moss);
      c.hline(x - 2, x + 2, 78, C.prompt);
    }
    frog(c, 15, 60, { cols: 24, rows: 19 });
    frog(c, 123, 60, { cols: 24, rows: 19, flip: true, cursor: false, pal: { green: "#e0a66b", dark: "#4a2e1e", white: "#ebebeb" } });
    c.hline(8, 44, 89, C.ripple); c.hline(60, 100, 86, C.rippleHi); c.hline(116, 150, 89, C.ripple);
    for (const [x, y] of [[14, 46], [52, 66], [148, 44]]) firefly(c, x, y);
    return c;
  },
  /** 0.55.1 "Unstuck": the frog has sprung the padlock that held the phone's chain; the links lie open on the water. */
  "v0.55.1"() {
    const c = nightPond(551);
    wordmark(c, "0.55.1");
    reeds(c, 3, 86, 16, 1); reeds(c, 154, 86, 14, -1);
    lilyPad(c, 30, 82, 26, 5);
    lilyPad(c, 84, 82, 20, 5);
    lilyPad(c, 134, 82, 20, 5);
    // the padlock, its shackle swung open
    c.rect(75, 60, 19, 18, C.shadow);
    c.rect(76, 61, 17, 16, C.amber);
    c.rect(76, 74, 17, 3, "#8a7440");
    c.rect(77, 62, 15, 1, "#fff6d8");
    c.rect(83, 66, 3, 3, C.shadow); c.rect(84, 69, 1, 4, C.shadow);
    c.rect(77, 47, 3, 14, C.inkDim); c.rect(77, 45, 14, 3, C.inkDim); c.rect(88, 47, 3, 7, C.inkDim);
    c.rect(77, 45, 13, 1, C.ink);
    // sparks where it sprang
    for (const [x, y] of [[96, 55], [99, 51], [94, 50], [100, 58]]) c.set(x, y, C.fly);
    // the broken chain, a few links left on each side
    for (const x of [58, 65, 102, 109]) {
      c.rect(x, 83, 6, 4, C.inkDim); c.rect(x + 1, 84, 4, 2, C.shadow); c.hline(x + 1, x + 4, 83, C.ink);
    }
    // the phone, filled again: the chat list is back
    c.rect(125, 50, 19, 31, C.shadow);
    c.rect(126, 51, 17, 29, C.screenEdge);
    c.rect(127, 53, 15, 25, C.screen);
    for (let k = 0; k < 4; k++) { c.rect(129, 56 + k * 5, 2, 2, C.prompt); c.rect(132, 56 + k * 5, k % 2 ? 6 : 8, 2, C.moss); }
    frog(c, 17, 60, { cols: 24, rows: 19 });
    c.hline(8, 46, 89, C.ripple); c.hline(66, 104, 90, C.rippleHi); c.hline(116, 150, 89, C.ripple);
    for (const [x, y] of [[14, 46], [54, 62], [112, 48]]) firefly(c, x, y);
    return c;
  },
  /** 0.56.0 "Scribbles on the go": a big phone shows a picture of the pond; the frog, crayon in hand, has circled the
   * sun in it and drawn an arrow; spare crayons lie on a pad. */
  "v0.56.0"() {
    const c = nightPond(560);
    wordmark(c, "0.56");
    reeds(c, 3, 86, 16, 1); reeds(c, 154, 86, 14, -1);
    lilyPad(c, 34, 82, 24, 5);
    lilyPad(c, 92, 84, 28, 5);
    lilyPad(c, 138, 80, 14, 4);
    // the phone, held sideways: a daylight picture fills the screen
    const L = 66, T = 38, R = 117, B = 80;
    c.rect(L - 1, T - 1, R - L + 3, B - T + 3, C.shadow);
    c.rect(L, T, R - L + 1, B - T + 1, C.screenEdge);
    c.rect(L + 4, T + 2, R - L - 7, 22, "#5f8fae");
    c.rect(L + 4, T + 24, R - L - 7, B - T - 25, "#3f6f5a");
    c.rect(L + 1, T + 18, 1, 6, C.screenEdgeDark);
    for (let x = L + 4; x <= R - 4; x++) { const y = T + 22 - Math.round(3 * Math.abs(Math.sin(x / 6))); c.rect(x, y, 1, T + 25 - y, "#3a5f43"); }
    c.ellipse(103, 48, 4, 4, "#ffe9a8");
    // the scribbles: a wobbly ring round the sun, an arrow to it, a wavy underline
    const red = "#e2645c";
    for (let a = 0; a < 64; a++) { const t = (a / 64) * Math.PI * 2; const w = 8 + Math.sin(t * 3); c.rect(Math.round(103 + Math.cos(t) * w), Math.round(48 + Math.sin(t) * (w - 1)), 2, 1, red); }
    for (let k = 0; k < 15; k++) c.rect(79 + k, 68 - Math.round(k * 0.8), 2, 2, C.amber);
    c.rect(88, 56, 7, 2, C.amber); c.rect(93, 56, 2, 7, C.amber);
    for (let x = 76; x < 108; x++) c.rect(x, 73 + Math.round(Math.sin(x / 2)), 1, 2, C.ink);
    // the frog with its crayon, the tip on the underline's start
    frog(c, 20, 59, { cols: 25, rows: 20 });
    for (let k = 0; k < 20; k++) c.rect(49 + k, 65 + Math.round(k * 0.4), 2, 3, k > 16 ? C.ink : k < 3 ? "#9c3f39" : red);
    // spare crayons on the small pad
    for (const [x, y, col] of [[129, 76, C.moss], [133, 79, C.amber], [128, 82, "#6f9bcf"]]) { c.rect(x, y, 13, 2, col); c.rect(x + 13, y, 2, 1, C.ink); c.rect(x + 3, y, 1, 2, C.shadow); }
    c.hline(8, 50, 89, C.ripple); c.hline(66, 116, 89, C.rippleHi); c.hline(124, 152, 87, C.ripple);
    for (const [x, y] of [[14, 46], [54, 48], [146, 50]]) firefly(c, x, y);
    return c;
  },
};

const only = process.argv[2];
for (const [name, draw] of Object.entries(COVERS)) {
  if (only && only !== name) continue;
  savePng(draw(), join(OUT, `${name}.png`));
  console.log(`wrote site/assets/releases/${name}.png`);
}
