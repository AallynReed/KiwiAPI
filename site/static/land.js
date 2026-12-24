/* ===========================================================================
   land.js - the strip of voxel Trove behind every inner page's title, and the
   snow, leaves or petals on it that a pointer can push around.

   <html data-vx-land> names the scene and data-vx-tod the light. The page never
   waits for this: land.css paints the sky, everything here is decoration, and no
   listener ever holds up a scroll or a click.

   Two grids share one isometric plane (a = across, b = into the screen, both in
   tiles): the land's cells, and a grid twice as fine that carries the snow.
   Four canvases, back to front: aurora, sky, ground, air. The ground is redrawn
   only in the vertical slices where the snow changed.
   =========================================================================== */
(function () {
  "use strict";

  var V = window.BTTVoxel, root = document.documentElement, band = document.getElementById("vx-land");
  if (!V || !band || !band.querySelector) return;
  var ground = band.querySelector(".vx-land-ground"), air = band.querySelector(".vx-land-air");
  if (!ground || !air || !ground.getContext) return;
  var glow = document.createElement("canvas"), sky = document.createElement("canvas");
  band.insertBefore(sky, ground);
  band.insertBefore(glow, sky);
  var nc = glow.getContext("2d"), sc = sky.getContext("2d"), gc = ground.getContext("2d"), ac = air.getContext("2d");
  var hex = V.hex, mix = V.mix, css = V.css, floor = Math.floor, min = Math.min, max = Math.max, round = Math.round, abs = Math.abs;
  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  function hx(l) { return l.map(hex); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  /* ── Scenes ──────────────────────────────────────────────────────────── */
  // Ground: top tiles, first step down, deeper steps, the slab's face, far hills.
  var LOOK = {
    snow: [["#b4cfe0", "#bed6e5", "#acc9dc"], "#a3c0d4", "#8dacc3", "#7288a2", "#b7cfe0"],
    grass: [["#86bd74", "#92c87e", "#7cb36b"], "#6fa55f", "#9b7f60", "#83684e", "#a8cdb4"],
    clover: [["#69b083", "#76bc8f", "#5fa579"], "#559a6f", "#8f7b63", "#786550", "#a5cfbf"],
    sage: [["#a5ab7e", "#aeb488", "#9ba274"], "#8f9268", "#8a6a4c", "#74573e", "#c9c7ab"],
    amber: [["#c99e66", "#d2a970", "#bf935c"], "#b08350", "#8a6a4c", "#74573e", "#dcbf9f"],
    beach: [["#efdeb8", "#f3e4c2", "#ead7ad"], "#dcc398", "#c7ab7d", "#ae9268", "#a9d3d6"],
    stone: [["#a9b0a2", "#b3baab", "#9fa798"], "#8f978b", "#7f7d78", "#6a6865", "#c3c9cc"],
    ember: [["#6b4c50", "#745458", "#614448"], "#53383d", "#432c31", "#342226", "#b5969c"],
    vale: [["#9d92ab", "#a69cb3", "#968aa4"], "#877b98", "#766a86", "#5f5470", "#b9b0c6"],
  };
  // trees and bits: [model, weight, smallest, largest]. marks: [model, size, where
  // it stands from 0 (the title's end) to 1 (the page's right edge), row, flip].
  var SCENE = {
    winter: { look: "snow", fall: "snow", rate: 1, aurora: 1, clump: 1, trees: [["spruce", 1, .8, 1.35]], bits: [["snowrock", 3, .7, 1.1], ["snowbush", 3, .8, 1.1], ["stump", 1, .8, 1], ["log", 1, .8, 1]],
      marks: [["cabin", 1.3, .62, 3], ["lamp", 1, .47, 5]], every: ["lamp", 26] },
    snowfest: { look: "snow", fall: "snow", rate: 1.7, aurora: 1, clump: .8, trees: [["spruce", 1, .8, 1.3]], bits: [["gift", 4, .8, 1.05], ["snowbush", 2, .8, 1], ["snowrock", 1, .7, 1], ["cane", 2, .9, 1.1]],
      marks: [["bigtree", 1.12, .63, 3], ["snowman", 2.1, .43, 3, 0, .1], ["cabin", 1.2, .9, 3], ["gift", 1.2, .54, 5], ["gift", 1, .58, 6], ["gift", 1.15, .7, 6]], army: [.2, 3], string: "bulbs", every: ["lamp", 25], also: ["snowman", 19, 1.15] },
    renewus: { look: "snow", fall: "snow", rate: 1, aurora: .8, clump: .8, trees: [["spruce", 1, .8, 1.3]], bits: [["snowbush", 2, .8, 1], ["crate", 3, .9, 1.1], ["snowrock", 1, .7, 1]],
      marks: [["cabin", 1.25, .7, 3], ["crate", 1.2, .55, 6], ["crate", 1, .5, 5]], string: "flags", flags: ["#4a7fa8", "#f2ead9", "#c4503f", "#e2b35e"], rockets: 1, every: ["lamp", 28] },
    spring: { look: "grass", fall: "petals", clump: .9, trees: [["blossom", 3, .8, 1.3], ["oakling", 1, .8, 1.2]], bits: [["flower", 6, .8, 1.1], ["bush", 2, .8, 1.1], ["reeds", 2, .8, 1], ["rock", 1, .7, 1]],
      marks: [["mill", 1.25, .66, 3], ["well", .9, .4, 5]], every: ["lantern", 24] },
    summer: { look: "beach", water: 1, clump: .6, trees: [["palmtree", 1, .8, 1.25]], bits: [["shell", 3, .9, 1.2], ["rock", 2, .7, 1]],
      marks: [["boat", 1.15, .62, 6], ["parasol", 1, .3, 3], ["towel", 1, .26, 4]], every: ["torch", 17] },
    autumn: { look: "sage", fall: "leaves", clump: 1, trees: [["maple", 1, .8, 1.35]], bits: [["fallbush", 3, .8, 1.1], ["mushroom", 3, .8, 1.1], ["log", 2, .8, 1.1], ["rock", 1, .7, 1], ["stump", 1, .8, 1]],
      marks: [["maple", 2.3, .7, 3], ["well", 1, .45, 4]], every: ["lantern", 22] },
    lunar: { look: "stone", fall: "petals", clump: .7, trees: [["plum", 3, .8, 1.2], ["bamboo", 2, .8, 1.1]], bits: [["rock", 3, .7, 1.1], ["bush", 1, .8, 1]],
      marks: [["gate", 1, .68, 3], ["dragon", 1, .26, 4]], string: "lanterns", every: ["redlantern", 17] },
    hearts: { look: "ember", fall: "hearts", lava: 1, clump: .6, trees: [["spire", 3, .8, 1.25], ["charred", 2, .85, 1.2]], gap: .85, bits: [["heckbug", 1, .62, .8], ["lavarock", 2, .8, 1.15]],
      marks: [["burrow", 1.3, .83, 3], ["heckpair", 1.4, .48, 4, 0, .1], ["heckbug", 1.5, .2, 5, 1, .99]], every: ["heckpole", 23] },
    qubeslick: { look: "clover", clump: .6, rainbow: 1, trees: [["oakling", 1, .8, 1.25]], gap: .5, bits: [["cloverpatch", 12, 1, 1.8], ["flower", 2, .9, 1.1], ["rock", 1, .7, 1.1], ["mushroom", 1, .8, 1]],
      marks: [["stones", 1.35, .6, 4]], every: ["lantern", 25] },
    bunfest: { look: "grass", clump: .6, gap: .55, trees: [["blossom", 1, .8, 1.2], ["oakling", 2, .8, 1.2]], bits: [["egg", 6, .8, 1.2], ["tulip", 5, .9, 1.2], ["bunny", 2, .9, 1.1], ["bush", 1, .8, 1]],
      marks: [["egg", 3.6, .7, 3], ["basket", 1.4, .52, 5], ["bunny", 1.5, .42, 5]], every: ["lantern", 26] },
    splendid: { look: "beach", water: 1, clump: .5, trees: [["palmtree", 1, .8, 1.25]], bits: [["shell", 2, .9, 1.2], ["beachball", 2, .9, 1.1], ["rock", 1, .7, 1]],
      marks: [["boat", 1.15, .7, 6], ["parasol", 1, .3, 3], ["towel", 1, .35, 4]], string: "flags", flags: ["#d9645a", "#e8924e", "#efc95f", "#5fae7c", "#4f8fc0", "#8d6cc0"], every: ["torch", 16] },
    sunfest: { look: "beach", water: 1, clump: .4, trees: [["palmtree", 1, .8, 1.2]], bits: [["shell", 1, .9, 1.2], ["beachball", 2, .9, 1.1], ["towel", 2, .8, 1]],
      marks: [["cake", 1.25, .68, 3], ["sandcastle", 1, .46, 4], ["parasol", 1.05, .32, 3, 1], ["parasol", 1, .9, 3]], string: "bulbs", every: ["torch", 18], also: ["parasol", 24] },
    shadowseve: { look: "vale", fall: "leaves", clump: .7, dim: 1, trees: [["deadtree", 1, .9, 1.35]], bits: [["jack", 4, .8, 1.15], ["grave", 4, .8, 1.1], ["fence", 3, .9, 1.1]],
      marks: [["bigdead", 1.35, .66, 3], ["jack", 1.7, .54, 5], ["jack", 1.1, .8, 6]], every: ["jack", 15] },
    turkeytopia: { look: "amber", fall: "leaves", clump: .7, trees: [["maple", 1, .8, 1.3]], bits: [["pumpkin", 5, .8, 1.15], ["hay", 3, .8, 1], ["fallbush", 2, .8, 1]],
      marks: [["pies", 1.15, .5, 5], ["haystack", 1.3, .74, 3], ["turkey", 1.3, .34, 5], ["turkey", 1.1, .9, 5]], every: ["lantern", 20] },
  };
  // What gathers on the ground: q is one step's height in tiles of height, start
  // and cap are steps.
  var STUFF = {
    snow: { q: .15, cap: 5, start: 2.6, pile: 13, grip: 1, cols: hx(["#f8fbfd", "#dce7ef"]), side: hex("#cbdae6"), n: .055, v: 26, size: 3 },
    leaves: { q: .12, cap: 1.4, start: 1, pile: 8, grip: .55, cols: hx(["#b8452f", "#cf6a35", "#dd9145", "#a23a30"]), n: .014, v: 21, size: 5 },
    hearts: { q: .1, cap: 1, few: .3, start: .5, pile: 7, grip: .5, cols: hx(["#f58ac9", "#ffb5dd", "#e86bb4"]), n: .012, v: 17, size: 7 },
    petals: { q: .1, cap: 1.2, start: .8, pile: 7, grip: .5, cols: hx(["#f0b4c8", "#f8d3df", "#e59ab4"]), n: .014, v: 17, size: 4 },
  };
  // How far a lit model throws its light: [tiles, strength, colour].
  var LIGHT = { lamp: [5.5, .85, "#ffb45e"], lantern: [5, .62, "#ffc4a0"], torch: [5, .85, "#ffa04c"], cabin: [5, .6, "#ffb45e"], bigtree: [7, .62, "#ffb87a"], mill: [4, .4, "#ffb45e"], jack: [3.4, .75, "#ff9a3c"], redlantern: [4.6, .75, "#ff6a48"], gate: [3.5, .3, "#ffb45e"], cake: [4, .4, "#ffc070"], burrow: [5, .7, "#ff8a3c"], heckpole: [4.4, .75, "#ff9a48"], heckpair: [6, .95, "#ff86c8"], heckbug: [2.6, .6, "#ff9a9a"], lava: [2.4, .34, "#ff7430"], bulb: [3.4, .42, "#ffb87a"], paper: [3, .45, "#ff6a48"] };
  // Half width of a model's footprint in tiles; anything unlisted takes .5.
  var FOOT = { cabin: 1.1, bigtree: 1.3, mill: .7, igloo: .9, boat: .95, cake: 1.25, gate: 1.7, dragon: 1.9, pies: 1.1, haystack: 1, stones: .9, sandcastle: .7, burrow: .95, heckbug: .6, heckpair: 1.6, bigdead: .6, parasol: .5 };

  // Room kept over a model for the heart that hangs there, in tiles.
  var OVERHEAD = { heckpair: 1 };
  var LAVA = hx(["#e8622a", "#f5953a", "#ffc65a", "#a8361a"]);
  var HEART = [" ## ## ", "#######", "#######", " ##### ", "  ###  ", "   #   "], BADGE = [" ###   ### ", "#ooo# #ooo#", "#oooo#oooo#", "#ooooooooo#", "#ooooooooo#", " #ooooooo# ", "  #ooooo#  ", "   #ooo#   ", "    #o#    ", "     #     "];

  function sceneName() {
    var n = root.getAttribute("data-vx-land");
    if (SCENE.hasOwnProperty(n)) return n;
    var m = new Date(Date.now() - 11 * 3600e3).getUTCMonth();
    return ["winter", "spring", "summer", "autumn"][floor((m + 1) % 12 / 3)];
  }

  /* ── Measures ────────────────────────────────────────────────────────── */
  var W = 0, H = 0, R = 1, strip = 0, navH = 0, title = null, zone = 0, extra = 0;
  var u = 12, zu = 14.4, oy = 0, S = 9, T = .95, OVER = 46;
  var name, scene, look, stuff, env, pageBg = "#0c1120";

  function measure() {
    var b = band.getBoundingClientRect(), h1 = document.querySelector("main h1");
    var fixed = getComputedStyle(document.body).getPropertyValue("--land-fixed").trim();
    var o = { W: round(b.width), strip: parseFloat(getComputedStyle(band).paddingBottom) || 112, t: null };
    var nav = document.querySelector("header.navbar");
    o.nav = nav ? nav.offsetHeight : 71;
    if (h1 && h1.getClientRects().length) {
      var g = document.createRange(); g.selectNodeContents(h1);
      var r = g.getBoundingClientRect(), hb = h1.getBoundingClientRect();
      if (r.width) o.t = { l: r.left - b.left, r: r.right - b.left, t: r.top - b.top, b: hb.bottom - b.top };
    }
    if (fixed || !o.t) { band.style.height = ""; o.H = round(band.getBoundingClientRect().height); }
    else { o.H = round(o.t.b + o.strip); band.style.height = o.H + "px"; }
    if (o.t && o.t.t > o.H) o.t = null;
    return o;
  }
  function yTop(s, z) { return oy + s * u / 2 - z * zu; }
  // The highest anything may reach at x: under the title it stays inside the strip.
  function roof(x) { return H - strip + 7 - extra * clamp((x - zone) / 70, 0, 1); }

  /* ── The land ────────────────────────────────────────────────────────── */
  var cells, props, lights, puffers, lovers, DN, FR, FC, sn, gh, cp, lk, tile, open, rnd;
  function cell(d, s) { return s < 0 || s >= S || d < -4 || d > DN ? null : cells[s][(d + 4 - (s & 1)) >> 1] || null; }
  function fi(ss, dd) { var j = (dd + 10 - (ss & 1)) >> 1; return ss < 0 || ss >= FR || j < 0 || j >= FC ? -1 : ss * FC + j; }

  function build() {
    var seed = V.hash([name, new Date(Date.now() - 11 * 3600e3).toISOString().slice(0, 10), location.pathname].join("|"));
    rnd = V.rng(seed);
    var g = [], i, s, d, k;
    for (i = 0; i < 512; i++) g.push(rnd());
    function n2(x, y) {
      var xi = floor(x), yi = floor(y), p = x - xi, q = y - yi;
      function v(a, b) { return g[(a * 57 + b * 131 & 511)]; }
      p = p * p * (3 - 2 * p); q = q * q * (3 - 2 * q);
      return (v(xi, yi) * (1 - p) + v(xi + 1, yi) * p) * (1 - q) + (v(xi, yi + 1) * (1 - p) + v(xi + 1, yi + 1) * p) * q;
    }
    function near(l, h) { return l + (h - l) * rnd(); }
    var A = W / u, za = min(zone / u, A);
    DN = Math.ceil(A) + 4;
    cells = []; props = []; felled = []; lights = []; puffers = []; lovers = [];

    // Low rises under the title, one proper hill beside it.
    var hills = [], a = near(-4, 6);
    while (a < A + 4) { hills.push([a, near(4, 8), rnd() < .3 ? 2 : 1.25, near(0, 2.4), near(2.6, 4.4)]); a += near(9, 21); }
    if (A - za > 16) hills.push([za + (A - za) * .84, 9, extra > 40 ? 3.4 : 2.2, .4, 4.6], [za + (A - za) * .3, 7, 2.3, .2, 3.6]);
    var c, h, q;
    for (s = 0; s < S; s++) {
      cells.push([]); props.push([]);
      for (d = -4 + (s & 1); d <= DN; d += 2) {
        h = n2(d / 5 + 9, s / 3) * .8 - .1;
        hills.forEach(function (l) {
          q = 1 - (d - l[0]) * (d - l[0]) / (l[1] * l[1]) - (s - l[3]) * (s - l[3]) / (l[4] * l[4]);
          if (q > 0) h = max(h, l[2] * Math.sqrt(q) + (n2(d / 2, s) - .5) * .5);
        });
        h = s > S - 3 ? 0 : max(round(h), s > 1 && n2(d / 4 + 90, s / 2.6 + 5) > .66 ? 1 : 0);
        while (h > 0 && yTop(s, h) < roof(d * u) + (d * u < zone ? 10 : 0)) h--;
        c = { d: d, s: s, h: h, j: .975 + rnd() * .05, tone: n2(d / 1.7 + 31, s / 1.3 + 8), t: look[0][floor(n2(d * .7 + 3, s * .9) * 2.99)], gl: null, wet: false, busy: false };
        if (!h && s < floor(n2(d / 6 + 40, 2) * 3.1)) c = null;
        if (s === S - 1 && n2(d / 3.4 + 70, 7) > .6) c = null;
        if (scene.water && c) {
          var shore = S - 3 - n2(d / 7 + 20, 4) * 2 - 1.6 * clamp((d - za - 8) / 12, 0, 1) * clamp(n2(d / 13 + 5, 9) * 3 - .9, 0, 1);
          if (s > shore) { c.wet = true; c.h = 0; c.deep = s > shore + 2.2; c.foam = s < shore + 1.1; }
          else if (s < 2.4 || h) { c.t = mix(c.t, hex("#8ccf8a"), n2(d / 3, s / 2 + 3) > .34 ? 1 : 0); }
        }
        if (scene.lava && c && !h && s > 1 && s < S - 1 && (q = n2(d / 5.5 + 60, s / 2.1 + 12)) > .7) { c.wet = true; c.tone = clamp((q - .7) * 6, 0, 1); lights.push([d, s + 1, LIGHT.lava, 1]); }
        cells[s].push(c);
      }
    }

    // One model on the land, shrunk until it fits under the roof, or left out.
    function put(m, a, s, k, flip, o) {
      o = o || {};
      s = clamp(round(s), 0, S - 1);
      d = round(a); if ((d ^ s) & 1) d++;
      var c = cell(d, s), f = (FOOT[m] || .5) * k, r = rnd(), i, e, box, y;
      if (!c || c.busy || c.wet !== !!o.wet) return null;
      // Nothing crowds a landmark or stands right in front of one; only trees may bunch up.
      if ([[0, -2], [-1, -1], [1, -1], [0, 2], [-1, 1], [1, 1]].some(function (k, i) { var n = cell(d + k[0], s + k[1]); return n && (n.keep || (!o.wood && n.prop)) && (i < 3 || !o.wood); })) return null;
      var under = [], big = f > .62;
      for (i = -4; i <= 4; i++) for (e = -4; e <= 4; e++) if (abs(i) <= f + .2 && abs(e) <= f + .2) {
        var n = cell(d + i - e, s + i + e);
        if (n && n.busy) return null;
        if (n) under.push(n); else if (big && s + i + e >= S) return null;
      }
      var hh = c.h;
      while (true) {
        box = V.model(m, 0, 0, 0, k, flip, o.r === undefined ? r : o.r);
        y = yTop(s + 1, hh) - (box.tall + (OVERHEAD[m] || 0) * k) * zu;
        if (y >= min(roof((d - f) * u), roof((d + f) * u))) break;
        if (hh > 0 && big) { hh--; continue; }
        k *= .9; f *= .9;
        if (k < (o.least || .62)) return null;
      }
      under.forEach(function (n) { if (big && !n.wet) n.h = hh; n.busy = n.prop = true; n.keep = !!o.keep; });
      var x = (s + d) / 2 + .5, yy = (s - d) / 2 + .5, z = (c.wet ? -.35 : hh) + (stuff && !c.wet ? .06 : 0), x0 = 1e9, x1 = -1e9;
      box.forEach(function (b) { b.x += x; b.y += yy; b.z += z; x0 = min(x0, b.x - b.y - b.d); x1 = max(x1, b.x + b.w - b.y); });
      var p = { b: box, x0: x0 * u - 1, x1: x1 * u + 1, h: hh + box.tall, c: c, s: min(S - 1, s + (big ? round(f * 1.4) : 0)) };
      props[p.s].push(p);
      if (m === "snowman" && !big) c.man = p;
      if (LIGHT[m]) lights.push([d, s + 1, LIGHT[m], k]);
      if (m === "heckbug" || m === "heckpair") lovers.push([d * u, yTop(s + 1, hh) - box.tall * zu, k]);
      if (OVERHEAD[m]) p.heart = [d * u, y, k];
      if (m === "cabin") puffers.push([(d - .1 * k * (flip ? -1 : 1)) * u, y + 2]);
      return p;
    }
    function pickOf(l) { var t = 0; l.forEach(function (e) { t += e[1]; }); t *= rnd(); for (var i = 0; i < l.length; i++) if ((t -= l[i][1]) < 0) return l[i]; return l[0]; }

    var wide = A - za > 16, from = wide ? za + 2 : A * .3, span = A - from - 1;
    scene.marks.forEach(function (m, i) {
      if (!wide && i > 1) return;
      var at = from + span * m[2], ok = null, j;
      for (j = 0; j < 14 && !ok; j++) ok = put(m[0], at + (j % 2 ? 1 : -1) * j, clamp(m[3], 0, S - 2) + (m[0] === "boat" ? j % 2 : 0), m[1], !!m[4], { least: .4, keep: 1, r: m[5], wet: m[0] === "boat" });
    });
    if (scene.army) {
      var cols = clamp(floor(A / 30), 2, 5), at = wide ? from + span * scene.army[0] : A * .24;
      for (i = 0; i < (wide ? scene.army[1] : 2); i++) for (k = 0; k < cols; k++) put("snowman", at + (k - cols / 2) * 4 + i * 2, S - 2 - i * 2.4, 1.12, false, { r: .1, keep: 1 });
    }
    if (scene.string) strings(wide ? from : A * .1, wide ? A : A * .95, near);
    [scene.every, scene.also].forEach(function (e, n) { if (e) for (a = near(5, 10) + n * 7; a < A; a += e[1] * near(.75, 1.25)) put(e[0], a, near(2, S - 2), e[2] || 1, rnd() < .5, { keep: 1 }); });

    // Woods: clumps with clearings between, thick at the back and thin in front.
    for (a = near(-2, 3); a < A + 2; a += near(7, 15) / scene.clump) {
      var t = pickOf(scene.trees), many = 2 + floor(rnd() * 6);
      for (i = 0; i < many; i++) {
        var row = abs(rnd() + rnd() - 1) * 6.2;
        put(t[0], a + (rnd() + rnd() - 1) * (2.6 + many * .7), row, near(t[2], t[3]) * (row < 2 ? 1 : .94), rnd() < .5, { least: .72, wood: 1 });
        if (rnd() < .2) t = pickOf(scene.trees);
      }
    }
    for (a = near(0, 3); a < A; a += near(1.6, 6.5) * (scene.gap || 1)) { t = pickOf(scene.bits); put(t[0], a, 2 + rnd() * (S - 3), near(t[2], t[3]), rnd() < .5); }

    lights.forEach(function (l) {
      var c3 = hex(l[2][2]), rad = l[2][0] * (.5 + l[3] * .5);
      cells.forEach(function (row) { row.forEach(function (c) {
        if (!c) return;
        var e = Math.sqrt((c.d - l[0]) * (c.d - l[0]) + (c.s + 1 - l[1]) * (c.s + 1 - l[1])) / rad;
        if (e >= 1) return;
        e = l[2][1] * (1 - e) * (1 - e * .6);
        c.gl = c.gl || [0, 0, 0];
        for (var i = 0; i < 3; i++) c.gl[i] = min(1.05, c.gl[i] + e * c3[i] / 255);
      }); });
    });

    // The fine grid.
    FR = 2 * S + 1; FC = DN + 10;
    sn = new Float32Array(FR * FC); gh = new Float32Array(FR * FC).fill(-9); cp = new Float32Array(FR * FC); lk = new Uint8Array(FR * FC); tile = []; open = [];
    cells.forEach(function (row) { row.forEach(function (c) {
      if (!c) return;
      for (var i = 0, four = []; i < 4; i++) {
        var p = i & 1, q = i >> 1, ss = 2 * c.s + p + q, dd = 2 * c.d + p - q, f = fi(ss, dd);
        if (f < 0) continue;
        gh[f] = c.h; lk[f] = c.busy || c.wet || !stuff ? 1 : 0;
        if (!stuff || c.wet) continue;
        var w = n2(c.d / 4.2 + 11, c.s / 2.6 + 3), drift = clamp((w - .5) * 1.6 + .5, 0, 1);
        if (stuff === STUFF.snow) { cp[f] = c.busy ? 1 : round(2.6 + drift * 2.6); sn[f] = c.busy ? 1 : max(1, round(cp[f] * .58)); }
        else { cp[f] = c.busy || drift < .5 || (stuff.few && rnd() > stuff.few) ? 0 : stuff.cap; sn[f] = !c.busy && rnd() < (drift - .48) * 1.3 * (stuff.few || 1) ? 1 : 0; }
        if (!c.busy) { open.push(f); four.push(f); tile[f] = four; }
      }
    }); });
  }

  // Posts with a line between them, hung with bulbs, pennants or paper lanterns.
  function strings(a0, a1, near) {
    var n = clamp(round((a1 - a0) / 15), 1, 5), gap = (a1 - a0) / (n + .3), row = 1, posts = [], i, j;
    for (i = 0; i <= n; i++) {
      for (var t = 0, p = null; t < 5 && !p; t++) {
        var d = round(a0 + gap * (i + .12) + (t % 2 ? t : -t)); if ((d ^ row) & 1) d++;
        var c = cell(d, row);
        if (!c || c.busy) continue;
        var top = 2.5; while (top > 1.3 && yTop(row + 1, c.h + top) < roof(d * u)) top -= .1;
        c.busy = true;
        p = { x: d * u, y: yTop(row + 1, c.h + top), b: [V.B((row + d) / 2 + .44, (row - d) / 2 + .44, c.h, .12, .12, top, "#5a4a44")], x0: d * u - 3, x1: d * u + 3, h: 0, c: c };
        props[row].push(p); posts.push(p);
      }
    }
    var kind = scene.string, cols = kind === "flags" ? hx(scene.flags) : hx(["#d9554c", "#f3dfae", "#5d9cc0", "#e8a04c"]), on = hx(["#ff9a84", "#ffe9b4", "#b4e2f6", "#ffcf86"]);
    for (i = 1; i < posts.length; i++) {
      var p = posts[i - 1], e = posts[i], w = e.x - p.x, m = max(3, round(w / (kind === "lanterns" ? u * 2.6 : u * 1.25))), hang = [], sag = min(16, w * (w < 110 ? .045 : .09));
      if (w > 30 * u) continue;
      for (j = 0; j <= m; j++) { var f = j / m; hang.push([p.x + w * f, p.y + (e.y - p.y) * f + sag * 4 * f * (1 - f)]); }
      props[row + 1].push({ hang: hang, kind: kind, cols: cols, on: on, x0: p.x - 2, x1: e.x + 2, h: 0, c: p.c });
      if (kind !== "flags") for (j = 1; j < m; j += kind === "bulbs" ? 2 : 1) lights.push([hang[j][0] / u, row + 3, LIGHT[kind === "bulbs" ? "bulb" : "paper"], 1]);
    }
  }

  /* ── Painting ────────────────────────────────────────────────────────── */
  function quad(c, x1, y1, x2, y2, x3, y3, x4, y4, col) {
    c.fillStyle = c.strokeStyle = css(col);
    c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.lineTo(x3, y3); c.lineTo(x4, y4); c.closePath();
    c.fill(); c.stroke();
  }
  function lit(c, f, gl) {
    var L = env.light, a = env.tintAmt, t = env.tint, o = [0, 0, 0], i;
    var warm = gl ? 1 - .6 * gl[0] * env.lamps : 1;
    for (i = 0; i < 3; i++) o[i] = min(255, (c[i] * L[i] * (1 - a) + t[i] * a) * f * warm + (gl ? (c[i] + env.warm) * gl[i] * env.lamps * f : 0));
    return o;
  }
  // Tiles are 2w wide; faces run from height z0 to z1 below the tile's top corner y.
  function left(c, x, y, w, z0, z1, col) { quad(c, x - w, y + w / 2 - z0 * zu, x, y + w - z0 * zu, x, y + w - z1 * zu, x - w, y + w / 2 - z1 * zu, col); }
  function right(c, x, y, w, z0, z1, col) { quad(c, x, y + w - z0 * zu, x + w, y + w / 2 - z0 * zu, x + w, y + w / 2 - z1 * zu, x, y + w - z1 * zu, col); }
  function top(c, x, y, w, z, col) { y -= z * zu; quad(c, x, y, x + w, y + w / 2, x, y + w, x - w, y + w / 2, col); }

  function side(c, k, face, f, x, y, nb) {
    var to = !nb ? -T : nb.wet && !k.wet ? -.35 : nb.h, z = k.h;
    while (z > to + .01) {
      var z0 = max(to, z > 0 ? z - 1 : -T), col = z <= 0 ? look[3] : z === k.h ? look[1] : look[2];
      face(c, x, y, u, z0, z, lit(col, f, k.gl));
      z = z0;
    }
  }
  function paintCell(c, k) {
    var x = k.d * u, y = yTop(k.s, 0), l = cell(k.d - 1, k.s + 1), r = cell(k.d + 1, k.s + 1), i, f;
    if (k.wet && scene.lava) {
      var hot = mix(LAVA[0], LAVA[k.tone > .5 ? 2 : 1], k.tone > .5 ? k.tone - .4 : k.tone * 2);
      if (!l) left(c, x, y, u, -T, -.35, LAVA[3]); if (!r) right(c, x, y, u, -T, -.35, LAVA[3]);
      return top(c, x, y, u, -.35, mix(lit(hot, k.j), hot, max(.5, env.lamps)));
    }
    if (k.wet) {
      var M = V.MAT;
      if (!l) left(c, x, y, u, -T, -.35, lit(M.waterSide, .86)); if (!r) right(c, x, y, u, -T, -.35, lit(M.waterSide, .7));
      return top(c, x, y, u, -.35, lit(k.foam ? M.foam : k.deep ? M.deep : M.shallow, k.j, k.gl));
    }
    side(c, k, left, .84, x, y, l); side(c, k, right, .68, x, y, r);
    top(c, x, y, u, k.h, lit(k.t, k.j, k.gl));
    if (!stuff) return;
    var w = u / 2, n = [0, 0, 0, 0], F = [0, 0, 0, 0], same = true;
    for (i = 0; i < 4; i++) {
      F[i] = fi(2 * k.s + (i & 1) + (i >> 1), 2 * k.d + (i & 1) - (i >> 1));
      n[i] = F[i] < 0 ? 0 : round(sn[F[i]]);
      if (n[i] !== n[0]) same = false;
    }
    if (same && !n[0]) return;
    var snow = stuff === STUFF.snow, q = stuff.q, col = snow ? mix(stuff.cols[0], stuff.cols[1], clamp(k.tone * 1.7 - .45, 0, 1)) : 0, sd = stuff.side;
    for (i = 0; i < 4; i++) {
      if (!n[i]) continue;
      var p = i & 1, e = i >> 1, ss = 2 * k.s + p + e, dd = 2 * k.d + p - e, X = x + (p - e) * w, Y = y + (p + e) * w / 2, z = k.h + n[i] * q, b;
      if (!snow) sd = col = stuff.cols[(F[i] * 7 + (F[i] >> 3)) % stuff.cols.length];
      f = fi(ss + 1, dd - 1); b = f < 0 || gh[f] < -1 ? k.h : max(k.h, gh[f] + round(sn[f]) * q);
      if (b < z) left(c, X, Y, w, b, z, shade(sd, .93, k.gl));
      f = fi(ss + 1, dd + 1); b = f < 0 || gh[f] < -1 ? k.h : max(k.h, gh[f] + round(sn[f]) * q);
      if (b < z) right(c, X, Y, w, b, z, shade(sd, .8, k.gl));
      if (!same || !snow) top(c, X, Y, w, z, shade(col, snow ? k.j : 1, k.gl));
    }
    if (same && snow) top(c, x, y, u, k.h + n[0] * q, lit(col, k.j, k.gl));
  }
  function box(c, b, gl) {
    var x = (b.x - b.y) * u, y = oy + (b.x + b.y) * u / 2 - b.z * zu, w = b.w * u, d = b.d * u, h = b.h * zu;
    function col(k, f) { var o = lit(k, f, gl); return b.glow && env.lamps > 0 ? mix(o, b.glow, env.lamps) : o; }
    quad(c, x - d, y + d / 2, x + w - d, y + (w + d) / 2, x + w - d, y + (w + d) / 2 - h, x - d, y + d / 2 - h, col(b.c, .84));
    quad(c, x + w, y + w / 2, x + w - d, y + (w + d) / 2, x + w - d, y + (w + d) / 2 - h, x + w, y + w / 2 - h, col(b.c, .68));
    quad(c, x, y - h, x + w, y + w / 2 - h, x + w - d, y + (w + d) / 2 - h, x - d, y + d / 2 - h, col(b.top || b.c, 1));
  }
  function cube(c, x, y, r, col, a) {
    var h = r * 1.15;
    if (a !== undefined) c.globalAlpha = a;
    quad(c, x - r, y, x, y + r / 2, x, y + r / 2 + h, x - r, y + h, mix(col, [20, 24, 50], .14));
    quad(c, x + r, y, x, y + r / 2, x, y + r / 2 + h, x + r, y + h, mix(col, [20, 24, 50], .28));
    quad(c, x, y - r / 2, x + r, y, x, y + r / 2, x - r, y, col);
    c.globalAlpha = 1;
  }
  // Hearts keep most of their own colour after dark.
  function shade(c, f, gl) { var o = lit(c, f, gl); return stuff === STUFF.hearts ? mix(o, c, env.lamps * .45) : o; }
  function warmed(c) { return mix(lit(c, 1), c, env.lamps * .85); }
  function pixels(c, rows, x, y, b, k) { rows.forEach(function (row, j) { for (var i = 0; i < row.length; i++) if (row[i] === (k || "#")) c.fillRect(x + (i - row.length / 2) * b, y + j * b, b, b); }); }
  function paintProp(c, p) {
    var gl = p.c.gl, i;
    if (p.heart) {
      var hb = max(1, round(p.heart[2] * u / 6.5)), hw = round(p.heart[0]) + (hb % 2) / 2;
      c.fillStyle = css(warmed(hex("#f06fbd"))); pixels(c, BADGE, hw, round(p.heart[1]), hb, "o");
      c.fillStyle = css(warmed(hex("#ffd9ee"))); pixels(c, BADGE, hw, round(p.heart[1]), hb);
    }
    if (p.b) { for (i = 0; i < p.b.length; i++) box(c, p.b[i], gl); return; }
    c.strokeStyle = css(lit([70, 62, 66], 1)); c.beginPath();
    p.hang.forEach(function (h, i) { if (i) c.lineTo(h[0], h[1]); else c.moveTo(h[0], h[1]); });
    c.lineWidth = 1; c.stroke(); c.lineWidth = .7;
    for (i = p.kind === "flags" ? 0 : 1; i < p.hang.length - 1; i++) {
      var h = p.hang[i], n = p.hang[i + 1], k = p.cols[i % p.cols.length], L = env.lamps;
      if (p.kind === "flags") {
        c.fillStyle = css(lit(k, 1));
        var x = (h[0] + n[0]) / 2, y = (h[1] + n[1]) / 2, w = u * .42;
        c.fillRect(x - w, y, w * 2, w * .8); c.fillRect(x - w * .66, y + w * .8, w * 1.32, w * .6); c.fillRect(x - w * .3, y + w * 1.4, w * .6, w * .5);
      } else if (p.kind === "bulbs") cube(c, h[0], h[1] + 1, u * .17, mix(lit(k, 1), p.on[i % 4], L));
      else {
        cube(c, h[0], h[1] + 1, u * .12, lit(hex("#c9a25a"), 1));
        cube(c, h[0], h[1] + 3.5, u * .3, mix(lit(hex("#c03a36"), 1.1), hex("#ff8058"), L * .92));
      }
    }
  }
  function paintRow(c, s, x0, x1) {
    var row = cells[s], i = max(0, floor((x0 / u + 3 - (s & 1)) / 2)), k;
    for (; i < row.length; i++) {
      if ((k = row[i])) { if (k.d * u - u > x1) break; paintCell(c, k); }
    }
    props[s].forEach(function (p) { if (p.x1 > x0 && p.x0 < x1) paintProp(c, p); });
  }
  function paint(x0, x1) {
    x0 = floor(x0 * R) / R; x1 = Math.ceil(x1 * R) / R;
    gc.save(); gc.beginPath(); gc.rect(x0, 0, x1 - x0, H); gc.clip();
    gc.clearRect(x0, 0, x1 - x0, H);
    var y = yTop(S - 2, -T) + u / 2 - 1;
    gc.fillStyle = pageBg; gc.fillRect(x0, y, x1 - x0, H - y);
    for (var s = 0; s < S; s++) paintRow(gc, s, x0, x1);
    gc.restore();
  }

  /* ── Sky ─────────────────────────────────────────────────────────────── */
  function skyAt(y) { var t = clamp(y / H, 0, 1), k = env.sky; return t < .5 ? mix(k[0], k[1], t * 2) : t < .8 ? mix(k[1], k[2], (t - .5) / .3) : mix(k[2], k[3], (t - .8) / .2); }
  // Keeps a sky object of half size r off the title: above it, or beside it.
  function clear(x, y, r) { return title && x + r > title.l - 8 && x - r < title.r + 14 && y + r > title.t - 2 ? title.t - r - 3 : y; }

  function paintSky() {
    var r = V.rng(V.hash(name)), i, x, y, big = W > 760, small = big ? 1 : .55;
    sc.clearRect(0, 0, W, H); sc.lineWidth = .7;
    if (env.stars > .01) for (i = min(190, W * H / 2300); i > 0; i--) {
      x = round(r() * W); y = round(Math.pow(r(), 1.25) * (H - strip * .45));
      var a = (.3 + r() * .65) * env.stars, b = r();
      if (title && x > title.l - 8 && x < title.r + 8 && y > title.t - 4 && y < title.b) continue;
      sc.fillStyle = "rgba(" + (b < .25 ? "190,214,255," : "255,250,238,") + a.toFixed(2) + ")";
      if (b > .965) { sc.fillRect(x - 2, y, 5, 1); sc.fillRect(x, y - 2, 1, 5); } else sc.fillRect(x, y, b > .8 ? 2 : 1, b > .8 ? 2 : 1);
    }
    x = W - (big ? max(96, W * .13) : 58); y = navH + (big ? 34 : 22);
    var P = V.painter(sc);
    P.set({ env: env });
    if (env.sunA > .01) P.cube(x, clear(x, y, 20 * small) - 8 * small, 20 * small, env.sunCol, env.sunA);
    if (env.moonA > .01) {
      var m = (scene.dim ? 24 : 19) * small;
      y = clear(x, y, m) - 8 * small;
      P.cube(x, y, m, scene.dim ? hx(["#f4d9b4", "#dbb48e", "#b98f74"]) : V.MAT.moon, env.moonA);
      sc.fillStyle = sc.strokeStyle = css(scene.dim ? hex("#e2c199") : V.MAT.crater);
      [[-.32, 0, .24], [.28, .06, .16], [.02, -.24, .12]].forEach(function (k) { var kx = x + k[0] * m, ky = y + k[1] * m, q = k[2] * m; sc.beginPath(); sc.moveTo(kx, ky - q / 2); sc.lineTo(kx + q, ky); sc.lineTo(kx, ky + q / 2); sc.lineTo(kx - q, ky); sc.closePath(); sc.fill(); });
    }
    if (scene.rainbow && env.stars < .5) rainbow(big);
    sc.globalAlpha = env.cloudA;
    var from = W - zone > 260 ? zone : W * .04, wide = W - from;
    [[.06, 16, 1, ["   ####   ", " ######## ", "##########"]], [.4, 42, .62, [" ### ", "#####"]], [.6, 6, .8, ["  ###  ", "#######"]], [1.02, 58, .7, [" #### ", "#######"]]].forEach(function (c, i) {
      if (!big && i > 1) return;
      var b = max(3, round((big ? 8 : 4) * c[2] + (big ? 0 : .5))), n = c[3].length, cw = c[3][n - 1].length * b, cx = round(from + wide * c[0]), cy = navH + c[1] * small;
      cy = round(clear(cx + cw / 2, cy + n * b, cw / 2) - n * b);
      if (i === 3) cx = W - cw - 6;
      if (cy < navH - 14) return;
      c[3].forEach(function (row, j) {
        sc.fillStyle = css(j === n - 1 ? env.cloudShade : env.cloud);
        sc.fillRect(cx + row.search("#") * b, cy + j * b, row.trim().length * b, b);
      });
    });
    sc.globalAlpha = 1;
    ridge();
  }
  // Two lines of far hills, washed towards the sky behind them.
  function ridge() {
    var r = V.rng(V.hash(name + location.pathname)), g = [], i, k, line = yTop(3, 0), w = u * 1.15, p1 = r() * 9, p2 = r() * 9;
    for (k = 0; k < 2; k++) for (i = -1; i * w * 2 < W + w * 2; i++) {
      var x = i * w * 2 + (k ? w : 0), t = x / 210, lift = clamp((x - zone) / 260, 0, 1) * extra * .62;
      var h = (Math.sin(t + p1) + Math.sin(t * 2.3 + p2) * .6 + 1.4) * strip * .11 + lift * (.55 + .45 * Math.sin(t * 1.7 + p2)) - k * 9;
      var y = max(roof(x) + 9, line - 8 - floor(h / (w * .6)) * w * .6 + k * 3);
      if (y > line + 4) continue;
      var c = mix(lit(look[4], 1), skyAt(y), k ? .5 : .68);
      sc.fillStyle = css(mix(c, [30, 40, 80], .07)); sc.fillRect(x - w, y + w / 2, w + .5, H - y);
      sc.fillStyle = css(mix(c, [30, 40, 80], .13)); sc.fillRect(x, y + w / 2, w, H - y);
      sc.fillStyle = css(mix(c, [255, 255, 255], .1 * (1 - env.stars)));
      sc.beginPath(); sc.moveTo(x, y); sc.lineTo(x + w, y + w / 2); sc.lineTo(x, y + w); sc.lineTo(x - w, y + w / 2); sc.fill();
    }
  }
  function rainbow(big) {
    var b = big ? 6 : 4, wide = W - zone > 180, cx = wide ? zone + (W - zone) * .55 : W * .7, cy = yTop(3, 0), ro = wide ? min((W - zone) * .36, cy - navH - 4) : cy - (H - strip) - 5, cols = hx(["#e8837f", "#f0b072", "#f3dc8c", "#86c99a", "#7fb4e0", "#a995dc"]);
    for (var x = -ro; x < ro; x += b) for (var y = 0; y < ro; y += b) {
      var k = floor((ro - Math.sqrt(x * x + y * y)) / b);
      if (k < 0 || k > 5) continue;
      sc.globalAlpha = .62 * (1 - env.stars) * clamp(1.15 - .3 * y / ro, 0, 1);
      sc.fillStyle = css(cols[k]); sc.fillRect(round(cx + x), round(cy - y), b, b);
    }
    sc.globalAlpha = 1;
  }
  // Curtains of light in blocks. Redrawn a few times a second, so it steps like the game's own.
  var VEIL = [];
  for (var vi = 0; vi < 13; vi++) VEIL.push(css(mix([92, 208, 206], [138, 108, 226], vi / 12)));
  function aurora(t) {
    nc.clearRect(0, 0, W, H);
    if (!scene.aurora || env.stars < .2) return;
    var b = W > 760 ? 8 : 6, x0 = W - zone > 260 ? zone - 60 : 0, n = Math.ceil((W - x0) / b), i, j;
    for (var k = 0; k < 2; k++) for (i = 0; i < n; i++) {
      var x = x0 + i * b, f = i / n, w = f * (k ? 5.5 : 7) + k * 2.1;
      var y = navH + strip * (k ? .1 : .52) + Math.sin(w + t * .07) * strip * .2 + Math.sin(w * 2.3 - t * .05) * strip * .08;
      var ray = .62 + .38 * Math.sin(i * 1.9 + Math.sin(i * .37 + t * .2) * 2.2), a = (.35 + .65 * Math.sin(w * 1.7 + t * .09 + k * 2 + .6)) * ray * min(1, f * 4) * min(1, (1 - f) * 5) * env.stars * scene.aurora * (k ? .36 : .56);
      if (a < .015) continue;
      var m = 7 + round(5 * ray + 2 * Math.sin(w * 3 + t * .1));
      if (title && x < title.r + 12 && x + b > title.l - 12 && y > title.t - b * 2) y = title.t - b * 2 - (y - title.t) * .3 - ray * b * 2;
      y = floor(y / b) * b;
      for (j = 0; j < m; j++) {
        nc.globalAlpha = a * (j ? (1 - j / m) * Math.sqrt(1 - j / m * .6) : .5); nc.fillStyle = VEIL[min(12, round(j / m * 15))];
        nc.fillRect(x, y - j * b, b, b);
      }
    }
    nc.globalAlpha = 1;
  }

  /* ── Things in the air ───────────────────────────────────────────────── */
  var flakes = [], bits = [], cubes = [], drops = [], ball = null, dirty = {}, dirtyN = 0, SL = 24;
  function mark(x0, x1) { for (var i = max(0, floor(x0 / SL)), e = min(floor(W / SL), floor(x1 / SL)); i <= e; i++) if (!dirty[i]) { dirty[i] = 1; dirtyN++; } }
  function fx(f) { var ss = floor(f / FC); return (((f - ss * FC) * 2 + (ss & 1) - 10) / 2) * u; }
  function fy(f) { return oy + (floor(f / FC) + 1) * u / 4 - (gh[f] + round(sn[f]) * stuff.q) * zu; }
  function touchCell(f) { var x = fx(f); mark(x - u * 1.5, x + u * 1.5); }
  function around(f) { var ss = floor(f / FC), o = ss & 1; return [f + FC + (o ? 1 : 0), f + FC - (o ? 0 : 1), f - FC + (o ? 1 : 0), f - FC - (o ? 0 : 1)]; }
  // Adds snow one step at a time, each rolling down to the lowest cell beside it.
  function add(f, n) {
    for (n = round(n); n > 0; n--) {
      for (var hop = 0, at = f; hop < 7; hop++) {
        var low = at, lz = gh[at] + sn[at] * stuff.q - stuff.q * 1.6, a = around(at);
        for (var i = 0; i < 4; i++) { var g = a[i]; if (g >= 0 && g < sn.length && !lk[g] && gh[g] > -1) { var z = gh[g] + sn[g] * stuff.q; if (z < lz) { lz = z; low = g; } } }
        if (low === at) break;
        at = low;
      }
      if (lk[at] || sn[at] >= stuff.pile) continue;
      sn[at] += 1; touchCell(at);
    }
  }
  // A flake that lands lifts the low part of its whole tile, so fresh snow lies smooth.
  function settle(f) {
    if (stuff !== STUFF.snow) { if (sn[f] < cp[f]) add(f, 1); return; }
    var low = 99, n = 0;
    tile[f].forEach(function (g) { low = min(low, sn[g]); });
    tile[f].forEach(function (g) { if (sn[g] === low && low < cp[g]) { sn[g]++; n++; } });
    if (n) touchCell(f);
  }
  function at(a, b) { var ss = floor(b * 2), dd = round(a * 2); if ((dd ^ ss) & 1) dd += a * 2 > dd ? 1 : -1; return fi(ss, dd); }
  function groundAt(a, b) { var f = at(a, clamp(b, .3, S)); return f < 0 || gh[f] < -1 ? 0 : gh[f]; }

  function aim(f, first) {
    var best = -1, bl = 9;
    for (var i = 0; i < 4; i++) { var o = open[floor(Math.random() * open.length)], l = cp[o] ? sn[o] / cp[o] : .8; if (l < bl) { bl = l; best = o; } }
    f.f = best; f.v = stuff.v * (.7 + Math.random() * .7); f.p = Math.random() * 6.3; f.c = floor(Math.random() * stuff.cols.length);
    f.z = stuff.size * (W > 760 ? 1 : .8) * (.6 + Math.random() * .6); f.x = fx(best); f.end = fy(best);
    f.y = first ? Math.random() * f.end : -6 - Math.random() * 40; f.lean = .12 + Math.random() * .2;
  }
  function fillAir() {
    flakes = [];
    if (!stuff || !open.length) return;
    for (var i = min(230, round(W * stuff.n * (scene.rate || 1))); i > 0; i--) { var f = {}; aim(f, true); flakes.push(f); }
  }
  function drawFlakes(dt) {
    var snow = stuff === STUFF.snow, hearts = stuff === STUFF.hearts, cols = stuff.cols.map(function (c) { return css(hearts ? warmed(c) : lit(c, snow ? 1.12 : 1)); });
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i];
      f.y += f.v * dt; f.p += dt * (snow ? 1.3 : 2.4);
      var up = f.end - f.y;
      if (up <= 0) { settle(f.f); aim(f); continue; }
      var x = f.x - up * f.lean + Math.sin(f.p) * min(snow ? 7 : 12, up * .3), w = snow ? f.z : f.z * (.35 + .65 * abs(Math.cos(f.p * 1.3)));
      ac.fillStyle = cols[f.c];
      if (hearts) {
        // Big enough to get in the way of words, so they pass unseen behind the menu and the title.
        if (f.y > navH && !(title && x > title.l - 10 && x < title.r + 10 && f.y > title.t - 6 && f.y < title.b + 6)) pixels(ac, HEART, round(x), round(f.y - 6), f.z > 7.6 && W > 760 ? 2 : 1);
        continue;
      }
      ac.fillRect(x - w / 2, f.y - f.z, w, snow ? f.z : f.z * .8);
    }
  }
  function puff(x, y, n, s, col) {
    for (; n > 0 && bits.length < 150; n--) bits.push({ x: x + (Math.random() - .5) * u, y: y, vx: (Math.random() - .5) * s, vy: -Math.random() * s * .8, t: .35 + Math.random() * .4, z: 1.5 + Math.random() * 2.5, g: 130, c: col || lit(stuff.cols[floor(Math.random() * stuff.cols.length)], 1.05) });
  }
  function drawBits(dt) {
    for (var i = bits.length - 1; i >= 0; i--) {
      var b = bits[i];
      b.t -= dt; b.vy += b.g * dt; if (b.d) { b.vx *= 1 - b.d * dt; b.vy *= 1 - b.d * dt; } b.x += b.vx * dt; b.y += b.vy * dt;
      if (b.t <= 0) { bits.splice(i, 1); continue; }
      ac.globalAlpha = min(b.a || 1, b.t * 3); ac.fillStyle = css(b.c);
      if (b.love) pixels(ac, HEART, round(b.x + Math.sin(b.t * 3) * 2), round(b.y), b.z); else ac.fillRect(b.x - b.z / 2, b.y - b.z / 2, b.z, b.z);
    }
    ac.globalAlpha = 1;
  }
  function drawCubes(dt) {
    for (var i = cubes.length - 1; i >= 0; i--) {
      var c = cubes[i], g = groundAt(c.a, c.b), f = at(c.a, c.b), off = gone(c.a, c.b);
      c.vz -= 15 * dt; c.a += c.va * dt; c.b += c.vb * dt; c.z += c.vz * dt;
      if (c.a < .5 || c.a > W / u - .5) c.va = -c.va;
      if (!off && c.b < 1) { c.b = 1; c.vb = abs(c.vb) * .4; }
      if (!off && c.vz < 0 && c.z <= g + sn[f] * stuff.q) {
        if (c.vz < -3.2 && !c.n) { c.n = 1; c.vz *= -.28; c.va *= .5; c.vb *= .5; }
        else { add(f, c.m); cubes.splice(i, 1); continue; }
      }
      var y = oy + c.b * u / 2 - c.z * zu;
      if (y > H + OVER) { cubes.splice(i, 1); continue; }
      cube(ac, c.a * u, y - c.r * u, c.r * u, lit(c.c, 1, glAt(c.a, c.b)), clamp(1 - (y - H) / OVER, 0, 1));
    }
  }
  function glAt(a, b) { var s = clamp(round(b - 1), 0, S - 1), d = round(a), c = cell((d ^ s) & 1 ? d + 1 : d, s); return c && c.gl; }

  /* ── The snowball ────────────────────────────────────────────────────── */
  var shapes = {};
  // Every cube of a ball n across that shows a face, back to front.
  function shape(n) {
    if (shapes[n]) return shapes[n];
    var l = [], r = n / 2, i, j, k;
    function inside(x, y, z) { var p = n < 5 ? 2.3 : 2.8; return Math.pow(abs(x + .5 - r), p) + Math.pow(abs(y + .5 - r), p) + Math.pow(abs(z + .5 - r), p) <= Math.pow(r, p); }
    for (i = 0; i < n; i++) for (j = 0; j < n; j++) for (k = 0; k < n; k++) if (inside(i, j, k)) {
      var X = !inside(i + 1, j, k), Y = !inside(i, j + 1, k), Z = !inside(i, j, k + 1);
      if (X || Y || Z) l.push([i + .5 - r, j + .5 - r, k + .5 - r, X, Y, Z, i + j + k]);
    }
    return shapes[n] = l.sort(function (a, b) { return a[6] - b[6]; });
  }
  function drawBall(o) {
    var rad = o.r, n = clamp(round(rad * u / (u > 9 ? 2.3 : 1.8)), 2, 8), v = rad * 1.42 / n, l = shape(n), i;
    var cx = o.a * u, base = oy + o.b * u / 2 - o.z * zu, cy = base - rad * zu * .72, sp = Math.sqrt(o.va * o.va + o.vb * o.vb);
    if (sp > .3) { o.dx = (o.va + o.vb) / sp / 1.42; o.dy = (o.vb - o.va) / sp / 1.42; }
    var gl = glAt(o.a, o.b), fade = clamp(1 - (base - H) / OVER, 0, 1), snow = stuff === STUFF.snow;
    if (!o.fall) { ac.globalAlpha = .2; ac.fillStyle = "#1c2c4c"; ac.beginPath(); ac.moveTo(cx - rad * u, base); ac.lineTo(cx + u * .2, base - rad * u * .5); ac.lineTo(cx + rad * u * 1.3, base + u * .1); ac.lineTo(cx, base + rad * u * .6); ac.fill(); }
    ac.globalAlpha = fade;
    for (i = 0; i < l.length; i++) {
      var p = l[i], along = p[0] * o.dx + p[1] * o.dy, across = p[1] * o.dx - p[0] * o.dy, turn = Math.atan2(along, p[2]) - o.roll;
      var h = abs(Math.sin(floor(turn * 1.3) * 12.99 + floor(across * .55 + 9) * 78.2) * 43758.5) % 1;
      var c = snow ? mix(stuff.cols[0], [168, 192, 214], h < .22 ? .32 : h < .5 ? .08 : 0) : stuff.cols[floor(h * stuff.cols.length)];
      var x = cx + (p[0] - p[1]) * v * u, y = cy + (p[0] + p[1]) * v * u / 2 - (p[2] + .5) * v * zu, w = v * u, d = v * zu;
      if (p[4]) quad(ac, x - w, y, x, y + w / 2, x, y + w / 2 + d, x - w, y + d, lit(c, .92, gl));
      if (p[3]) quad(ac, x + w, y, x, y + w / 2, x, y + w / 2 + d, x + w, y + d, lit(c, .76, gl));
      if (p[5]) quad(ac, x, y - w / 2, x + w, y, x, y + w / 2, x - w, y, lit(c, 1.12, gl));
    }
    ac.globalAlpha = 1;
    if (o.fall) return;
    // Whatever stands in front of the ball is drawn again over it.
    var x0 = cx - rad * u - 2, x1 = cx + rad * u + 2;
    for (var s = max(0, floor(o.b)); s < S; s++) {
      cells[s].forEach(function (k) { if (k && k.h > o.z + .6 && k.d * u + u > x0 && k.d * u - u < x1) paintCell(ac, k); });
      props[s].forEach(function (p) { if (p.x1 > x0 && p.x0 < x1 && p.h > 0 && p.c.s + 1 > o.b) paintProp(ac, p); });
    }
  }

  // Clears a round patch and shoves some of it ahead and to the sides.
  function plough(o, a, b, rad, dx, dy, keep) {
    var got = 0, i, j, m = Math.ceil(rad * 2) + 1, sc0 = round(b * 2 - .5), dc = round(a * 2);
    for (i = -m; i <= m; i++) for (j = -m; j <= m; j++) {
      if ((sc0 + i ^ dc + j) & 1) continue;
      var f = fi(sc0 + i, dc + j);
      if (f < 0 || lk[f] || !sn[f]) continue;
      var ea = (dc + j) / 2 - a, eb = (sc0 + i + 1) / 2 - b, e = Math.sqrt(ea * ea + eb * eb);
      if (e > rad) continue;
      var take = sn[f] - (e > rad * .82 ? 1 : 0);
      if (take <= 0) continue;
      sn[f] -= take; touchCell(f);
      var mine = take * keep;
      got += mine; take -= mine;
      if (Math.random() < take % 1) take += 1;
      var sd = ea * dy - eb * dx > 0 ? 1 : -1, ahead = Math.random() < .45;
      var to = at(a + dx * rad * (ahead ? 1.5 : .3) + dy * sd * rad * (ahead ? .5 : 1.3), b + dy * rad * (ahead ? 1.5 : .3) - dx * sd * rad * (ahead ? .5 : 1.3));
      if (to >= 0 && gh[to] > -1) add(to, floor(take));
    }
    o.m = min(420, o.m + got);
    o.r = min(1.6, .18 + .215 * Math.pow(o.m, 1 / 3)) * (stuff.grip < 1 ? .8 : 1);
    return got;
  }
  // A snowman in the way goes over, and quietly stands again a while later.
  var felled = [];
  function fell(o, c) {
    var p = c.man, i;
    c.man = null; props[p.s].splice(props[p.s].indexOf(p), 1); mark(p.x0, p.x1); felled.push([p, clock + 14]);
    for (i = 0; i < 13; i++) cubes.push({ a: c.d + Math.random() - .5, b: c.s + 1, z: c.h + i / 8, va: o.va * .35 + Math.random() * 4 - 2, vb: o.vb * .35 + Math.random() * 2 - 1, vz: 2.5 + Math.random() * 3, r: i > 9 ? .14 : .2, m: i > 9 ? 0 : 2, c: i > 10 ? hex("#2b2f3a") : i > 9 ? hex("#ee8434") : stuff.cols[0] });
    puff(c.d * u, yTop(c.s + 1, c.h + .6), 10, 80);
  }
  function rise() {
    if (!felled.length || clock < felled[0][1] || ball) return;
    var p = felled.shift()[0];
    props[p.s].push(p); p.c.man = p; mark(p.x0, p.x1); puff(p.c.d * u, yTop(p.c.s + 1, p.c.h), 8, 50);
  }
  function crumble(o) {
    var n = clamp(round(o.m / 8), 3, 28), i, k = clamp(o.r * .34, .15, .34);
    for (i = 0; i < n; i++) {
      var t = i / n * 6.3 + Math.random(), v = (.5 + Math.random() * 1.7) * (.6 + o.r);
      cubes.push({ a: o.a + Math.cos(t) * o.r * .4, b: o.b + Math.sin(t) * o.r * .4, z: o.z + o.r * (.4 + Math.random()), va: Math.cos(t) * v + o.va * .3, vb: Math.sin(t) * v + o.vb * .3, vz: 1.6 + Math.random() * 3, r: k * (.7 + Math.random() * .6), m: o.m * (stuff.grip < 1 ? 1 : .8) / n, c: stuff.cols[floor(Math.random() * stuff.cols.length)] });
    }
    puff(o.a * u, oy + o.b * u / 2 - o.z * zu - 4, 6 + round(o.r * 10), 70);
  }

  var hand = { on: false, a: 0, b: 0, t: 0, seen: 0 };
  // The point of land under a spot on screen, front to back, or null off the land.
  function spot(x, y) {
    for (var ss = FR - 1; ss >= 0; ss--) {
      var dd = round(x * 2 / u); if ((dd ^ ss) & 1) dd += x * 2 / u > dd ? 1 : -1;
      var f = fi(ss, dd);
      if (f < 0 || gh[f] < -1) continue;
      var t = oy + ss * u / 4 - (gh[f] + sn[f] * stuff.q) * zu;
      if (y >= t && y <= t + u * .5 + (gh[f] + 1) * zu) return { a: x / u, b: clamp((y - oy + gh[f] * zu) / (u / 2), (ss + .2) / 2, (ss + 2) / 2) };
    }
    return null;
  }
  function moved(x, y) {
    if (!alive || !stuff || !sn) return;
    if (y < H - strip - extra || y > H + 40 || x < 0 || x > W) { hand.on = false; return; }
    var p = spot(x, y), now = performance.now();
    if (!p) {
      if (hand.on && y > yTop(S - 2, 0)) p = { a: x / u, b: min(S + 3, (y - oy) / (u / 2)) };
      else { hand.on = false; return; }
    }
    if (hand.on || (hand.seen && now - hand.t < 120)) {
      if (!hand.on || !ball) {
        hand.on = true;
        if (!ball || abs(ball.a - hand.a) + abs(ball.b - hand.b) > 3.5) {
          if (ball) crumble(ball);
          ball = { a: hand.a, b: hand.b, z: groundAt(hand.a, hand.b), va: 0, vb: 0, vz: 0, m: 1, r: .3, roll: 0, dx: 1, dy: 0, pa: hand.a, pb: hand.b, ua: 0, ub: 0, da: 0, db: 0, t: 0 };
        }
        ball.free = 0;
      }
      wake();
    }
    hand.a = p.a; hand.b = p.b; hand.t = now; hand.seen = 1;
  }

  // Over the front edge: it drops past the page's first rows of ground and fades.
  function drop(o, dt) {
    o.vz -= 16 * dt; o.z += o.vz * dt; o.a += o.va * dt; o.b += o.vb * dt; o.roll += dt * 7;
    var y = oy + o.b * u / 2 - o.z * zu;
    if (Math.random() < .5) puff(o.a * u, y, 1, 40);
    if (y > H + OVER) return false;
    drawBall(o);
    return true;
  }
  function solid(a, b) { var s = clamp(round(b - 1), 0, S - 1), d = round(a), c = cell((d ^ s) & 1 ? d + 1 : d, s); return c && c.prop ? c : null; }
  function moveBall(o, dt, now) {
    if (hand.on && now - hand.t > 150) hand.on = false;
    var ga, gb, sp, k, got = 0;
    if (hand.on) {
      // The pusher is pulled to the pointer; the more snow it has, the later it comes.
      k = 210 / (1 + o.m / 130); ga = hand.a - o.pa; gb = hand.b - o.pb;
      o.ua += (ga * k - o.ua * 1.7 * Math.sqrt(k)) * dt; o.ub += (gb * k - o.ub * 1.7 * Math.sqrt(k)) * dt;
      sp = Math.sqrt(o.ua * o.ua + o.ub * o.ub);
      if (sp > 60) { o.ua *= 60 / sp; o.ub *= 60 / sp; sp = 60; }
      var n = clamp(Math.ceil(sp * dt / .3), 1, 6), i;
      if (sp > .5) { k = min(1, dt * 12 + (o.da || o.db ? 0 : 1)); o.da += (o.ua / sp - o.da) * k; o.db += (o.ub / sp - o.db) * k; }
      for (i = 0; i < n; i++) {
        o.pa += o.ua * dt / n; o.pb += o.ub * dt / n;
        if (sp > .8) got += plough(o, o.pa + o.da * o.r * .6, o.pb + o.db * o.r * .6, .62 + o.r * .55, o.da, o.db, .5 * stuff.grip);
      }
      var ta = o.pa + o.da * (o.r + .35), tb = o.pb + o.db * (o.r + .35), pa = o.a, pb = o.b;
      k = min(1, dt * 26);
      o.a += (ta - o.a) * k; o.b += (tb - o.b) * k;
      o.va += ((o.a - pa) / dt - o.va) * min(1, dt * 14); o.vb += ((o.b - pb) / dt - o.vb) * min(1, dt * 14);
    } else {
      o.free += dt;
      if (o.free === dt) { sp = Math.sqrt(o.va * o.va + o.vb * o.vb); if (sp > 13) { o.va *= 13 / sp; o.vb *= 13 / sp; } }
      var here = groundAt(o.a, o.b); // downhill keeps it going
      o.va += (groundAt(o.a - .8, o.b) - groundAt(o.a + .8, o.b)) * 5 * dt; o.vb += (groundAt(o.a, o.b - .8) - groundAt(o.a, o.b + .8)) * 5 * dt;
      k = Math.exp(-dt * 3); o.va *= k; o.vb *= k;
      o.a += o.va * dt; o.b += o.vb * dt;
      sp = Math.sqrt(o.va * o.va + o.vb * o.vb);
      if (sp > .4) got = plough(o, o.a, o.b, .3 + o.r * .8, o.va / sp, o.vb / sp, .6 * stuff.grip);
      o.pa = o.a; o.pb = o.b; o.ua = o.va; o.ub = o.vb;
      if (o.m < 9 || (sp < 1.1 && o.free > .25) || o.free > 1.8 || (o.free > .06 && (here > o.z + .7 || ((k = solid(o.a, o.b)) && !k.man)))) { crumble(o); ball = null; return; }
    }
    sp = Math.sqrt(o.va * o.va + o.vb * o.vb);
    if (sp > 2 && o.m > 14 && (k = solid(o.a, o.b)) && k.man) fell(o, k);
    o.roll += sp * dt / max(.3, o.r) * .8;
    o.a = clamp(o.a, .4, W / u - .4); if (o.b < .8) { o.b = .8; o.vb = 0; }
    o.t += got;
    if (o.t > 5 && sp > 2) { puff((o.a + o.da * o.r) * u, oy + o.b * u / 2 - o.z * zu - 2, 1 + round(min(3, o.t / 9)), 34 + sp * 2.6); o.t = 0; }
    o.z += (groundAt(o.a, o.b) - o.z) * min(1, dt * 13);
    if (gone(o.a, o.b)) {
      // Along the lip it keeps to the land; only a push outwards sends it over.
      if (hand.on ? hand.b < S + .3 && o.db < .6 : o.vb < 1.2) { for (k = 0; k < 6 && gone(o.a, o.b); k++) o.b -= .25; o.vb = min(0, o.vb); return; }
      o.fall = true; o.vz = 1.4; o.va = clamp(o.va, -6, 6); o.vb = clamp(o.vb, 2.2, 5); hand.on = false; hand.seen = 0;
      puff(o.a * u, oy + o.b * u / 2, 8, 60);
      drops.push(o); ball = null;
    }
  }
  function gone(a, b) { var f = at(a, b); return b > S / 2 && (f < 0 || gh[f] < -1); }

  /* ── Rockets over Renewus ────────────────────────────────────────────── */
  var rocket = null, nextRocket = 1.2;
  function burst(x, y, s) {
    var c = pickCol(), d = pickCol(), i, n = 34;
    for (i = 0; i < n; i++) { var t = i / 17 * 6.283 + (i < 17 ? 0 : .18), k = i < 17 ? 1 : i % 2 ? .66 : .34; bits.push({ x: x, y: y, vx: Math.cos(t) * 105 * s * k, vy: Math.sin(t) * 105 * s * k, t: 1.1 + Math.random() * .5, z: 3 * s + (k > .9 ? 1 : 0), g: 22, d: 2.6, a: .95, c: i < 17 ? c : k < .5 ? hex("#fff0cf") : d }); }
  }
  function pickCol() { return hex(["#f2a08e", "#f5dca4", "#9ccdf0", "#c4aef2"][floor(Math.random() * 4)]); }
  function rockets(dt) {
    if (!scene.rockets || env.stars < .2) return;
    if (rocket) {
      rocket.y -= rocket.v * dt; rocket.v *= 1 - dt * .7;
      if (Math.random() < .6) bits.push({ x: rocket.x, y: rocket.y + 4, vx: 0, vy: 12, t: .3, z: 1.5, g: 20, c: hex("#f5dca4") });
      ac.fillStyle = "#fff0cf"; ac.fillRect(rocket.x - 1, rocket.y - 2, 2, 4);
      if (rocket.y < rocket.to) { burst(rocket.x, rocket.y, rocket.s); rocket = null; }
    } else if ((nextRocket -= dt) < 0) {
      nextRocket = 1.6 + Math.random() * 2.6;
      var free = W - zone > 170, s = free ? .8 + Math.random() * .4 : .42, x = free ? zone + 50 + Math.random() * (W - zone - 90) : W * (.15 + Math.random() * .75);
      rocket = { x: x, y: H - strip * .5, v: 190, s: s, to: free ? navH + 16 + Math.random() * 46 : clear(x, navH + 12, 14) };
    }
  }

  /* ── The loop ────────────────────────────────────────────────────────── */
  var raf = 0, last = 0, acc = 0, seen = true, alive = false, still = false, slow = 0, lastGlow = 0, clock = 0, smoke = 0;
  function moving() { return stuff || (scene.rockets && env.stars >= .2) || bits.length; }
  function wake() { if (!raf && alive && !still && seen && !document.hidden && moving()) { last = 0; raf = requestAnimationFrame(frame); } }
  function sleep() { if (raf) cancelAnimationFrame(raf); raf = 0; }
  function frame(t) {
    raf = 0;
    if (!alive || still || !seen || document.hidden) return;
    raf = requestAnimationFrame(frame);
    if (!last) { last = t; return; }
    var busy = ball || cubes.length || drops.length, dt = (t - last) / 1000;
    if (!busy && dt < .03) return;                       // calm weather runs at half speed
    last = t; dt = min(dt, .05); clock += dt;
    var t0 = performance.now(), i;
    ac.clearRect(0, 0, W, H + OVER); ac.lineWidth = .5;
    if (scene.aurora && env.stars >= .2 && clock - lastGlow > .25) { lastGlow = clock; aurora(clock); }
    if (ball) moveBall(ball, dt, t0);
    if (ball) drawBall(ball);
    drops = drops.filter(function (o) { return drop(o, dt); });
    if (cubes.length) drawCubes(dt);
    if (puffers.length && (smoke += dt) > .5) { smoke = 0; puffers.forEach(function (p) { bits.push({ x: p[0], y: p[1], vx: 4 + Math.random() * 4, vy: -11, t: 2.2, z: 3 + Math.random() * 3, g: -1, a: .3, c: lit([226, 230, 238], 1) }); }); }
    if (lovers.length && (smoke += dt) > .7) {
      smoke = 0; i = lovers[floor(Math.random() * lovers.length)];
      bits.push({ x: i[0], y: i[1] - 6, vx: 0, vy: -9, t: 2.4, z: i[2] > 1 && u > 9 ? 2 : 1, g: 0, a: .95, love: 1, c: hex(Math.random() < .5 ? "#ff9fd6" : "#ffc4e4") });
    }
    rockets(dt);
    if (stuff) {
      rise(); drawFlakes(dt);
      for (i = 0; i < 6; i++) { var f = open[floor(Math.random() * open.length)]; if (sn[f] > cp[f] + 1 && Math.random() < .3) { sn[f] -= 1; touchCell(f); } }
    }
    if (bits.length) drawBits(dt);
    if (dirtyN) {
      var most = busy ? 6 : 1.2;
      for (i in dirty) {
        delete dirty[i]; dirtyN--; paint(i * SL, (+i + 1) * SL);
        if (performance.now() - t0 > most) break;
      }
    }
    // A machine that cannot keep up gets less snow, then a still picture.
    slow = clamp(slow + (performance.now() - t0 > 9 ? 2 : -1), 0, 90);
    if (slow > 80) { slow = 0; if (flakes.length > 30) flakes.length = flakes.length >> 1; else { still = true; sleep(); calm(); ac.clearRect(0, 0, W, H + OVER); } }
  }

  /* ── Putting it on the page ──────────────────────────────────────────── */
  function size(c, h, r) { c.width = round(W * r); c.height = round(h * r); c.style.width = W + "px"; c.style.height = h + "px"; c.getContext("2d").setTransform(r, 0, 0, r, 0, 0); }
  function setLight() {
    var e = V.ENV[root.getAttribute("data-vx-tod")] || V.ENV.night;
    // Moonlight: nights here are a step brighter than the island's, most of all on bare ground.
    var up = scene.look === "snow" ? [.13, .2, .06] : [.5, .4, .34];
    env = Object.assign({}, e, { warm: scene.look === "snow" ? 0 : 34, light: e.light.map(function (l, i) { return l * (1 + up[i] * e.stars); }) });
    pageBg = getComputedStyle(root).getPropertyValue("--vx-bg").trim() || pageBg;
  }
  var job = 0, todo = [], made = "";
  // Works through what is still to do, then paints left to right, a few milliseconds a frame.
  function paintAll(done) {
    var x = 0, id = ++job, step = SL * 5;
    dirty = {}; dirtyN = 0;
    (function go() {
      if (id !== job) return;
      var t = performance.now();
      while (todo.length) { todo.shift()(); if (performance.now() - t > 5) return void requestAnimationFrame(go); }
      if (!x) { gc.lineWidth = .7; gc.lineJoin = ac.lineJoin = "round"; paintSky(); aurora(clock); }
      while (x < W && performance.now() - t < 9) { paint(x, min(W, x + step)); x += step; }
      if (x < W) return void requestAnimationFrame(go);
      done();
    })();
  }
  var after = null;
  function calm() { ball = null; cubes = []; bits = []; drops = []; }
  function show() {
    band.classList.add("is-ready"); alive = !reduce.matches;
    if (after) { after(); after = null; }
    if (alive) wake(); else if (scene.rockets && env.stars > .2 && W - zone > 170) { bits = []; ac.clearRect(0, 0, W, H + OVER); burst(zone + (W - zone) * .4, navH + 44, 1); bits.forEach(function (b) { b.t = 1; }); drawBits(.42); bits = []; }
  }
  var key = "";
  function layout() {
    var o = measure(), n = sceneName();
    if (!o.W || !o.H) return;
    // Rounded, so a font swap that nudges the title does not move the hills.
    var z = o.t ? Math.ceil((o.t.r + 40) / 48) * 48 : 0, x = o.W - z > 170 ? round(clamp(o.H - o.strip - o.nav - 10, 0, o.W > 760 ? 84 : 34)) : 0;
    var k = [n, o.W, o.strip, z, x].join(), full = k + "|" + o.H + "|" + round(o.t ? o.t.t : 0) + "|" + min(2, window.devicePixelRatio || 1);
    if (full === key) return;
    key = full; sleep(); alive = false;
    W = o.W; H = o.H; strip = o.strip; navH = o.nav; title = o.t; zone = z; extra = x; R = min(2, window.devicePixelRatio || 1);
    u = strip > 95 ? 12 : max(6, round(strip / 9.6)); zu = u * 1.2; SL = 2 * u;
    S = clamp(floor((strip * .62 - u) / (u / 2)), 6, 12); oy = H - T * zu - (S + 1) * u / 2;
    name = n; scene = SCENE[n]; look = LOOK[scene.look]; if (typeof look[1] === "string") look = LOOK[scene.look] = [hx(look[0])].concat(hx(look.slice(1)));
    stuff = scene.fall ? STUFF[scene.fall] : null;
    setLight();
    todo = [
      function () { if (k !== made) { build(); fillAir(); calm(); made = k; } else flakes.forEach(function (f) { aim(f, true); }); },
      function () { size(sky, H, R); }, function () { size(ground, H, R); }, function () { size(air, H + OVER, R); }, function () { size(glow, scene.aurora ? H : 1, 1); },
    ];
    paintAll(show);
  }
  // The old picture stays on top and fades while the new one goes on beneath it.
  function keep() {
    if (after) after();
    var was = document.createElement("canvas"), c = was.getContext("2d"), old = env, g;
    size(was, H, R);
    g = c.createLinearGradient(0, 0, 0, H);
    old.sky.forEach(function (k, i) { g.addColorStop([0, .5, .8, 1][i], css(k)); });
    c.fillStyle = g; c.fillRect(0, 0, W, H);
    [glow, sky, ground].forEach(function (k) { c.drawImage(k, 0, 0, W, H); });
    was.className = "vx-land-was"; band.insertBefore(was, air);
    after = function () {
      requestAnimationFrame(function () { was.classList.add("is-gone"); });
      setTimeout(function () { was.remove(); }, 700);
    };
  }
  function relight() {
    if (!key) return;
    if (alive || reduce.matches) keep();
    sleep(); alive = false; setLight();
    paintAll(show);
  }
  function rescene() {
    if (!key || sceneName() === name) return;
    if (alive || reduce.matches) keep();
    layout();
  }

  var wait = 0;
  function soon() { if (!wait) wait = requestAnimationFrame(function () { wait = 0; layout(); }); }
  function place(e) { var b = band.offsetParent ? band.offsetParent.getBoundingClientRect() : band.getBoundingClientRect(); moved(e.clientX - b.left, e.clientY - b.top); }
  function near(e) { return alive && stuff && e.clientY + window.scrollY < H + 60 && !(e.target && e.target.closest && e.target.closest("dialog, [role=dialog], .navbar")); }
  window.addEventListener("pointermove", function (e) { if (e.pointerType !== "touch" && near(e)) place(e); else if (hand.on && e.pointerType !== "touch") hand.on = false; }, { passive: true });
  // A sideways drag that starts on the land is a push, not the browser's swipe to go back.
  function hold(on) { root.style.overscrollBehaviorX = on ? "none" : ""; }
  window.addEventListener("touchstart", function (e) { var t = e.touches[0]; hand.seen = 0; hand.on = false; if (near(t) && t.clientY + window.scrollY > H - strip - extra) hold(true); }, { passive: true });
  window.addEventListener("touchmove", function (e) { var t = e.touches[0]; if (t && near(t)) place(t); }, { passive: true });
  ["touchend", "touchcancel", "blur"].forEach(function (n) { window.addEventListener(n, function () { hand.on = false; hand.seen = 0; hold(false); }, { passive: true }); });
  document.addEventListener("visibilitychange", function () { if (document.hidden) sleep(); else wake(); });
  document.addEventListener("btt-tod-changed", relight);
  document.addEventListener("btt-land-changed", rescene);
  if (window.IntersectionObserver) new IntersectionObserver(function (l) { seen = l[l.length - 1].isIntersecting; if (seen) wake(); else sleep(); }).observe(band);
  if (reduce.addEventListener) reduce.addEventListener("change", function () { sleep(); calm(); ac.clearRect(0, 0, W, H + OVER); if (key) show(); });

  function start() {
    layout();
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(soon), h1 = document.querySelector("main h1");
      ro.observe(document.body); ro.observe(band); if (h1) ro.observe(h1);
    } else window.addEventListener("resize", soon);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(soon);
  }
  // One font wait, kept short: hills laid out beside a fallback title would move.
  if (document.fonts && document.fonts.status === "loading") {
    var go = false, once = function () { if (!go) { go = true; start(); } };
    document.fonts.ready.then(once); setTimeout(once, 500);
  } else start();
})();
