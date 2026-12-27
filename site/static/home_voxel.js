/* ===========================================================================
   home_voxel.js - the Voxel Island homepage (/).

   The hero is a voxel island drawn on <canvas>, built from the biomes that are
   in rotation right now (each biome's `icon` key from the game data picks its
   look) and lit for Trove server time. Each biome's icon stands on its own land,
   and the rotation card beside the island highlights one rotation at a time.
   Everything else on the page is server-rendered first (templates/home_voxel.html)
   and refreshed here from the same sources the classic dashboard uses:
     rotations -> /site/rotations           records  -> /site/leaderboards/records
     servers   -> /site/trove-status        players  -> /site/leaderboards/activity
     update    -> /site/updates/live-us/versions        giveaway -> /site/giveaways
   Every section fails closed: an error leaves the server copy in place.
   ========================================================================== */
(function () {
  "use strict";

  var U = window.BTTUtil || {};
  var getJSON = U.getJSON || function (u) { return fetch(u).then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); }); };
  function tr(s) { return window.BTTi18n && window.BTTi18n.t ? window.BTTi18n.t(s) : s; }
  function esc(s) { return U.esc ? U.esc(s) : String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return "&#" + c.charCodeAt(0) + ";"; }); }
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function pad(n) { return String(n).padStart(2, "0"); }
  function num(n) { return n == null ? "—" : Number(n).toLocaleString(); }

  var HOUR = 3600e3, DAY = 86400e3;
  var root = document.documentElement;
  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  var clockOffset = 0;                                   // server clock - local clock, ms
  function now() { return Date.now() + clockOffset; }
  function server(t) { return new Date((t === undefined ? now() : t) - 11 * HOUR); }
  function fmt(ms) {
    if (ms == null || isNaN(ms)) return "—";
    if (ms <= 0) return tr("now");
    var ts = Math.ceil(ms / 1000);
    if (ts >= 86400) { var th = Math.ceil(ts / 3600); return Math.floor(th / 24) + "d " + (th % 24) + "h"; }
    if (ts >= 3600) { var tm = Math.ceil(ts / 60); return Math.floor(tm / 60) + "h " + (tm % 60) + "m"; }
    return Math.floor(ts / 60) + "m " + pad(ts % 60) + "s";
  }

  /* ── Drawing engine (voxel_engine.js) ────────────────────────────────── */
  var V = window.BTTVoxel, hex = V.hex, hashStr = V.hash;
  var STYLE = V.STYLE, ENV = V.ENV, lerpEnv = V.lerpEnv, genWorld = V.genWorld;

  /* ── Island rendering ────────────────────────────────────────────────── */
  // The island's own evenings: the engine's palettes, plus a moonlit night with
  // enough light left to read the biomes. `night` drives the moon, the star river
  // and the glitter on the sea.
  var LOOK = {};
  Object.keys(ENV).forEach(function (k) { LOOK[k] = Object.assign({}, ENV[k], { moonA: 0, night: 0 }); });
  Object.assign(LOOK.night, {
    sky: ["#081026", "#12204a", "#234072", "#3f6496"].map(hex), light: [.5, .6, .86], tintAmt: .04,
    cloud: hex("#48608f"), cloudShade: hex("#354a76"), cloudA: .8, night: 1,
  });
  Object.assign(LOOK.dusk, { sunX: .93, sunY: .7 });
  var MOONLIGHT = [206, 226, 255];

  function createWorld(canvas, stage, pins, horizonEl) {
    var ctx = canvas && canvas.getContext && canvas.getContext("2d");
    if (!ctx) return null;
    var paint = V.painter(ctx);
    var world = null, W = 0, H = 0, u = 10, ox = 0, oy = 0, S = { x: 0, y: 0, w: 1, h: 1 };
    var env = LOOK[root.dataset.vxTod] || LOOK.day, anim = 0, river = [], moon = { x: 0, y: 0, s: 20 };

    function Pr(x, y, z) { return paint.project(x, y, z); }
    function diamond(x, y, z, k, col, a) {
      if (a < .02) return;
      ctx.globalAlpha = Math.min(1, a);
      paint.poly([Pr(x + k, y + k, z), Pr(x + 1 - k, y + k, z), Pr(x + 1 - k, y + 1 - k, z), Pr(x + k, y + 1 - k, z)], col);
      ctx.globalAlpha = 1;
    }

    /* Everything that shines (lanterns, the portal, lava, crystals, lit towers) warms
       the ground around it and leaves a streak on open water after dark. */
    function wire(w) {
      var lamps = [];
      var shore = w.cols.filter(function (c) {
        return !c.water && !c.props && !c.path && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(function (d) {
          var n = w.at(c.x + d[0], c.y + d[1]);
          return n && n.water;
        });
      });
      var placed = [], C = (w.N - 1) / 2;
      [-20, 14, 48, 78, 104, 134, 166, 200].forEach(function (deg) {
        var best = null, bd = 9;
        shore.forEach(function (c) {
          var a = Math.atan2(c.x - C + c.y - C, c.x - c.y) * 180 / Math.PI, d = Math.abs(((a - deg) % 360 + 540) % 360 - 180);
          if (d < bd && !placed.some(function (p) { return Math.hypot(p.x - c.x, p.y - c.y) < 4; })) { bd = d; best = c; }
        });
        if (best) { placed.push(best); best.props = V.P.lantern(best.x, best.y, best.h); }
      });
      w.cols.forEach(function (c) {
        if (!c.props) return;
        c.props.forEach(function (b) { if (b.glow) lamps.push({ x: b.x + b.w / 2, y: b.y + b.d / 2, c: b.glow, r: b.h > 1.5 ? 3.8 : 3.2, p: b.h > .1 ? .8 : .45 }); });
        if (c.props.win) lamps.push({ x: c.x + .5, y: c.y + .5, c: hex("#ffd07a"), r: 2, p: .35 });
      });
      w.cols.forEach(function (c) {
        var L = [0, 0, 0];
        lamps.forEach(function (l) {
          var d = Math.hypot(c.x + .5 - l.x, c.y + .5 - l.y) / l.r;
          if (d < 1) for (var i = 0; i < 3; i++) L[i] += (l.c[i] / 255 * .5 + .45) * l.p * Math.pow(1 - d, 1.5);
        });
        if (L[0] + L[1] + L[2] < .02) return;
        c.lamp = L.map(function (v) { return Math.min(.62, v); });
        c.base = c.top;
        (c.props || []).forEach(function (b) { if (!b.glow) b.base = [b.c, b.top]; });
      });
      // Water the viewer can see: nothing taller stands between it and the screen.
      w.sea = w.cols.filter(function (c) {
        if (!c.water) return false;
        for (var j = 1; j < 9; j++) for (var i = -1; i < 2; i++) {
          var n = w.at(c.x + j + (i > 0 ? 1 : 0), c.y + j + (i < 0 ? 1 : 0));
          if (n && !n.water && (n.h + (n.propTop || 0)) * 1.2 > j) return false;
        }
        c.spark = V.rng(c.x * 73 + c.y * 179 + 5)();
        return true;
      });
      w.streaks = [];
      lamps.forEach(function (l) {
        for (var k = 1; k < 7; k++) [[k, k, 1], [k, k - 1, .3], [k - 1, k, .3]].forEach(function (s) {
          var c = w.at(Math.floor(l.x) + s[0], Math.floor(l.y) + s[1]), a = .8 * l.p * s[2] * (1 - k / 7.5);
          if (c && w.sea.indexOf(c) > -1 && (s[2] === 1 || k < 5)) w.streaks.push({ x: c.x, y: c.y, c: l.c, a: a, k: .02 + k * .025 });
        });
      });
      return w;
    }
    function lampLight() {
      var on = env.lamps;
      function warm(col, L) { return col && col.map(function (v, i) { return v * (1 + on * L[i] / env.light[i]); }); }
      world.cols.forEach(function (c) {
        if (!c.lamp) return;
        if (c.base) c.top = warm(c.base, c.lamp);
        (c.props || []).forEach(function (b) { if (b.base) { b.c = warm(b.base[0], c.lamp); b.top = warm(b.base[1], c.lamp); } });
      });
    }

    // The star river: a band of faint blocks from the lower left to the upper right.
    function planSky() {
      river = [];
      var g = Math.max(8, Math.min(14, Math.round(W / 110))), rnd = V.rng(77), n = 14, grid = [];
      for (var i = 0; i < n * n; i++) grid.push(rnd());
      function at(x, y) { return grid[((y % n + n) % n) * n + (x % n + n) % n]; }
      function noise(x, y) {
        var xi = Math.floor(x), yi = Math.floor(y), a = x - xi, b = y - yi;
        return (at(xi, yi) * (1 - a) + at(xi + 1, yi) * a) * (1 - b) + (at(xi, yi + 1) * (1 - a) + at(xi + 1, yi + 1) * a) * b;
      }
      for (var y = 0; y < H; y += g) for (var x = 0; x < W; x += g) {
        var mid = H * (.82 - .9 * x / W), d = Math.abs(y - mid) / (H * .3);
        if (d > 1) continue;
        var low = Math.min(1, (H * .97 - y) / (H * .4)), v = (1 - d) * low * (.25 + 1.1 * noise(x / g / 7, y / g / 4));
        if (v > .2) river.push({ x: x, y: y, w: g, a: Math.min(5, Math.floor(v / .16)) * .032 });
        if (rnd() < (1 - d) * low * .3) river.push({ x: x + rnd() * g, y: y + rnd() * g, w: rnd() < .2 ? 2 : 1, a: .35 + rnd() * .5, star: true });
      }
    }
    function drawNightSky(a) {
      if (a < .01) return;
      river.forEach(function (r) {
        ctx.fillStyle = r.star ? "rgba(236,243,255," + (r.a * a).toFixed(3) + ")" : "rgba(150,186,244," + (r.a * a).toFixed(3) + ")";
        ctx.fillRect(Math.round(r.x), Math.round(r.y), r.w, r.w);
      });
      var m = moon, s = m.s, d = s * .24;
      paint.cube(m.x, m.y, s, V.MAT.moon, a);
      ctx.globalAlpha = a;
      [[-.32, -.02, 1], [.3, .1, .62], [.02, -.24, .5]].forEach(function (c) {
        var x = m.x + c[0] * s, y = m.y + c[1] * s, r = d * c[2];
        paint.poly([[x, y - r / 2], [x + r, y], [x, y + r / 2], [x - r, y]], V.MAT.crater);
      });
      ctx.globalAlpha = 1;
    }
    function drawSea() {
      var n = env.night, on = env.lamps;
      if (n > .01) {
        var tx = Math.max(ox - 20 * u, Math.min(ox - 9 * u, moon.x)), WL = world.WL;
        world.sea.forEach(function (c) {
          var p = Pr(c.x + .5, c.y + .5, WL), near = Math.max(0, 1 - Math.abs(p[0] - tx) / (5.5 * u));
          if (c.spark < .06 + near * .8) diamond(c.x, c.y, WL, .1 + (1 - near) * .16, MOONLIGHT, n * (.1 + near * .55 * (.45 + c.spark)));
        });
      }
      if (on > .3) world.streaks.forEach(function (s) { diamond(s.x, s.y, world.WL, s.k, s.c, on * s.a); });
    }
    function render() {
      if (!W || !H || !world) return;
      ctx.clearRect(0, 0, W, H);
      lampLight();
      paint.set({ world: world, W: W, H: H, u: u, ox: ox, oy: oy, S: S, env: env });
      paint.sky();
      drawNightSky(env.night);
      paint.island();
      drawSea();
    }

    // Each biome's icon stands on its own land; close neighbours nudge apart.
    function placePins() {
      if (!world || !pins) return;
      var pr = pins.getBoundingClientRect(), cr = canvas.getBoundingClientRect(), size = 0;
      var list = $$(".vx-pin", pins).map(function (el) {
        var a = world.anchors[el.dataset.at], p = a && Pr(a[0], a[1], a[2]);
        el.hidden = !p;
        size = size || el.offsetWidth;
        return p && { el: el, x: p[0] + cr.left - pr.left, y: p[1] + cr.top - pr.top, hub: el.dataset.at === "hub" };
      }).filter(Boolean);
      for (var k = 0; k < 24; k++) list.forEach(function (a, i) {
        list.slice(i + 1).forEach(function (b) {
          if (a.hub || b.hub) return;
          var dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, gap = size * 1.05 - d;
          if (gap <= 0) return;
          a.x -= dx / d * gap / 2; a.y -= dy / d * gap / 2; b.x += dx / d * gap / 2; b.y += dy / d * gap / 2;
        });
      });
      list.forEach(function (p) {
        p.el.style.setProperty("--x", Math.round(p.x) + "px");
        p.el.style.setProperty("--y", Math.round(p.y) + "px");
      });
    }
    function drawHorizon() {
      if (!horizonEl) return;
      var w = Math.max(1, Math.ceil(W)), hh = 40, step = w < 640 ? 12 : 18, d = "M0 " + hh;
      for (var i = 0, x = 0; x < w; i++, x += step) {
        var v = Math.sin(i * .21) * .5 + Math.sin(i * .077 + 1.3) * .5;
        var y = hh - 5 - Math.round((v * .5 + .5) * 3) * 6;
        d += "L" + x + " " + y + "L" + (x + step) + " " + y;
      }
      d += "L" + w + " " + hh + "Z";
      horizonEl.setAttribute("viewBox", "0 0 " + w + " " + hh);
      $("path", horizonEl).setAttribute("d", d);
    }
    function layout() {
      var cr = canvas.getBoundingClientRect();
      W = cr.width; H = cr.height;
      if (!W || !H || !world) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var sr = stage.getBoundingClientRect();
      S = { x: sr.left - cr.left, y: sr.top - cr.top, w: sr.width, h: sr.height };
      // The whole island always fits: never wider than the stage, never past its
      // share of a large screen, with headroom for the icon on the farthest biome.
      var spanY = world.bounds.maxY - world.bounds.minY, head = S.w < 560 ? 14 : 24;
      var share = W >= 960 ? W * .47 : W >= 600 ? W * .8 : W;
      u = Math.min(Math.min(S.w, share) / (2 * world.N), (S.h - head) / spanY);
      ox = S.x + S.w / 2;
      oy = S.y + head + (S.h - head - spanY * u) / 2 - world.bounds.minY * u;
      moon = { x: S.x + S.w * .1, y: S.y + S.h * .1, s: Math.max(13, Math.min(32, S.w * .04)) };
      paint.set({ u: u, ox: ox, oy: oy });
      planSky();
      render();
      placePins();
      drawHorizon();
    }
    function setRegions(regions, start) {
      var key = regions.join(",") + "@" + start;
      if (world && world.key === key) return false;
      world = wire(genWorld(regions, hashStr("btt|" + regions.join(",")), start));
      world.key = key;
      layout();
      return true;
    }
    function setEnv(name, animate) {
      var target = LOOK[name];
      if (!target) return;
      cancelAnimationFrame(anim);
      if (!animate) { env = target; render(); return; }
      var from = env, t0 = performance.now();
      function step(t) {
        var k = Math.min(1, (t - t0) / 600), e = 1 - Math.pow(1 - k, 3);
        env = lerpEnv(from, target, e);
        render();
        if (k < 1) anim = requestAnimationFrame(step);
      }
      anim = requestAnimationFrame(step);
    }
    return { layout: layout, placePins: placePins, setEnv: setEnv, setRegions: setRegions };
  }

  /* ── Winter: a light snowfall over the hero sky, behind the text ────── */
  function snowfall(hero, after) {
    var cv = document.createElement("canvas"), ctx = cv.getContext("2d");
    if (!ctx) return;
    cv.className = "vx-snow";
    cv.setAttribute("aria-hidden", "true");
    after.insertAdjacentElement("afterend", cv);
    var W = 0, H = 0, flakes = [], raf = 0, last = 0, onScreen = true;
    function flake(y) {
      var near = Math.random();
      return { x: Math.random() * W, y: y, s: near > .8 ? 4 : near > .4 ? 3 : 2, v: 14 + near * 26, sway: 6 + Math.random() * 16, t: Math.random() * 7, a: .45 + near * .45 };
    }
    function snowy() { return ["winter", "renewus", "snowfest"].indexOf(root.dataset.vxLand) > -1; }
    function size() {
      cv.hidden = !snowy();
      W = cv.clientWidth; H = cv.clientHeight;
      cv.width = W; cv.height = H;
      var n = Math.round(Math.min(90, Math.max(26, W * H / 11000)));
      while (flakes.length > n) flakes.pop();
      while (flakes.length < n) flakes.push(flake(Math.random() * H));
    }
    function frame(t) {
      raf = requestAnimationFrame(frame);
      if (t - last < 32) return;
      var dt = Math.min(.1, (t - last) / 1000);
      last = t;
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = "#fff";
      flakes.forEach(function (f, i) {
        f.y += f.v * dt; f.t += dt;
        if (f.y > H) flakes[i] = f = flake(-6);
        ctx.globalAlpha = f.a;
        ctx.fillRect(Math.round(f.x + Math.sin(f.t * .7) * f.sway), Math.round(f.y), f.s, f.s);
      });
      ctx.globalAlpha = 1;
    }
    function sync() {
      var run = snowy() && onScreen && !document.hidden && !reduce.matches;
      cancelAnimationFrame(raf);
      if (run) { last = performance.now(); raf = requestAnimationFrame(frame); }
      else if (reduce.matches) ctx.clearRect(0, 0, W, H);
    }
    size();
    if ("ResizeObserver" in window) new ResizeObserver(size).observe(hero);
    if ("IntersectionObserver" in window) new IntersectionObserver(function (es) { onScreen = es[es.length - 1].isIntersecting; sync(); }).observe(hero);
    document.addEventListener("visibilitychange", sync);
    if (reduce.addEventListener) reduce.addEventListener("change", sync);
    document.addEventListener("btt-land-changed", function () { size(); sync(); });
    sync();
  }

  /* ── Iso boxes as inline SVG: podiums + the giveaway gift ───────────── */
  function isoSVG(boxes, s, extra) {
    function Pp(x, y, z) { return [(x - y) * s, (x + y) * s / 2 - z * s * 1.2]; }
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, out = [];
    function grow(p) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    function add(pts, fill) {
      pts.forEach(grow);
      out.push('<path d="M' + pts.map(function (p) { return p[0].toFixed(1) + " " + p[1].toFixed(1); }).join("L") + 'Z" style="fill:' + fill + ";stroke:" + fill + '"/>');
    }
    boxes.forEach(function (b) {
      var f = b.faces || "tlr", x = b.x, y = b.y, z = b.z, x2 = x + b.w, y2 = y + b.d, z2 = z + b.h;
      var L = "color-mix(in srgb," + b.c + " 80%,#16121e)", R = "color-mix(in srgb," + b.c + " 63%,#16121e)";
      if (f.indexOf("l") > -1) add([Pp(x, y2, z), Pp(x2, y2, z), Pp(x2, y2, z2), Pp(x, y2, z2)], L);
      if (f.indexOf("r") > -1) add([Pp(x2, y, z), Pp(x2, y2, z), Pp(x2, y2, z2), Pp(x2, y, z2)], R);
      if (f.indexOf("t") > -1) add([Pp(x, y, z2), Pp(x2, y, z2), Pp(x2, y2, z2), Pp(x, y2, z2)], b.top || b.c);
    });
    (extra || []).forEach(function (p) { grow(Pp(p[0], p[1], p[2])); });
    return { body: '<g stroke-width=".6" stroke-linejoin="round">' + out.join("") + "</g>", vb: [x0 - 1, y0 - 1, x1 - x0 + 2, y1 - y0 + 2].map(function (v) { return v.toFixed(1); }).join(" ") };
  }

  /* ── Rotations: the island, Today and Who's in town ─────────────────── */
  var MERCHANT_COLOR = { corruxion: "#9b6fd0", fluxion: "#5fb6c9", luxion: "#e8b64c", wild_mana: "#6fb4d8", d15: "#7c86b8", stampy: "#ec94b5" };
  function mColor(m) { return MERCHANT_COLOR[m.id] || "#8f99b5"; }
  var ISLAND_ORDER = ["d15", "wild_mana", "stampy"];
  var merchants = [], targets = {}, world = null;

  function plan(list) {
    var byId = {}, groups = [];
    list.forEach(function (m) { byId[m.id] = m; });
    ISLAND_ORDER.forEach(function (id) {
      var m = byId[id], icons = [];
      if (!m || !m.active) return;
      (m.biomes || []).forEach(function (b) {
        if (b && STYLE[b.icon] && b.icon !== "hub" && icons.indexOf(b.icon) < 0) icons.push(b.icon);
      });
      if (icons.length) groups.push(icons);
    });
    // Each rotation's biomes sit side by side around the ring, so picking one lights
    // up one stretch of land.
    var regions = [];
    groups.forEach(function (g, gi) {
      var later = [].concat.apply([], groups.slice(gi + 1));
      g.filter(function (i) { return regions.indexOf(i) < 0; })
        .sort(function (a, b) { return (later.indexOf(a) > -1) - (later.indexOf(b) > -1); })
        .forEach(function (i) { if (regions.length < 7) regions.push(i); });
    });
    var icons = regions.slice();
    if (!regions.length) regions = ["tundra", "neon", "candy", "fae", "undead"];
    // Turn the ring so the tall biomes stand at the back and hide the least.
    var span = 360 / regions.length, start = 0, best = Infinity;
    regions.forEach(function (_, k) {
      var from = -90 - span * (k + .5), front = regions.reduce(function (sum, b, i) {
        return sum + (STYLE[b].tall ? Math.sin((from + span * (i + .5)) * Math.PI / 180) : 0);
      }, 0);
      if (front < best - 1e-6) { best = front; start = from; }
    });
    return { regions: regions, start: start, icons: icons };
  }

  // What each merchant's countdown points at, and how it's labelled.
  function change(m) {
    var w = m.window;
    if (m.active && w && w.open && w.ends_at) return { at: w.ends_at, label: tr("closes"), line: tr("open · closes in") };
    if (m.active && w && !w.open && w.starts_at) return { at: w.starts_at, label: tr("opens"), line: tr("next window in") };
    var rotating = m.biomes && m.biomes.length && m.id !== "stampy";
    if (m.active && m.ends_at) return { at: m.ends_at, label: rotating ? tr("rotates") : tr("leaves"), line: rotating ? tr("changes in") : tr("leaves in") };
    if (!m.active && m.starts_at) return { at: m.starts_at, label: tr("back"), line: tr("back in") };
    return null;
  }
  function iconImgs(bs) {
    return (bs || []).filter(function (b) { return b.icon && b.icon !== "unknown"; }).slice(0, 3).map(function (b) {
      return '<img src="/static/assets/biomes/' + encodeURIComponent(b.icon) + '.png" alt="" width="28" height="28" loading="lazy">';
    }).join("");
  }
  function cube(color, cls) {
    return '<svg class="vx-cube' + (cls ? " " + cls : "") + '" aria-hidden="true" style="--c:' + color + '"><use href="#vx-cube"/></svg>';
  }

  var STATES = { selling: "Selling", voting: "Voting" };
  function stateOf(m) { return m.state ? tr(STATES[m.state] || m.state) : tr("In town"); }

  /* ── The rotation card: one tab per rotation or merchant that's here ── */
  var picked = null, dockKey = "";
  function here() {
    function rank(m) { var i = ISLAND_ORDER.indexOf(m.id); return i < 0 ? 9 : i; }
    return merchants.filter(function (m) { return m.active; }).map(function (m, i) { return { m: m, i: i }; })
      .sort(function (a, b) { return rank(a.m) - rank(b.m) || a.i - b.i; })
      .map(function (x) { return x.m; });
  }
  function biomeRow(b) {
    var icon = b.icon && b.icon !== "unknown"
      ? '<img src="/static/assets/biomes/' + encodeURIComponent(b.icon) + '.png" alt="" width="28" height="28">' : cube("var(--vx-ink-2)");
    return "<li>" + icon + "<span>" + esc(b.name) + "</span></li>";
  }
  function renderDock(icons) {
    var dock = $("#vx-dock"), tabs = $("#vx-dock-tabs"), panels = $("#vx-dock-panels"), pins = $("#vx-pins");
    if (!dock) return;
    var list = here();
    if (!list.some(function (m) { return m.id === picked; })) picked = list.length ? list[0].id : null;
    var tabHtml = list.map(function (m) {
      var id = esc(m.id);
      return '<button type="button" class="vx-tab" role="tab" id="vx-tab-' + id + '" aria-controls="vx-panel-' + id + '" data-id="' + id + '">' + esc(m.name) + "</button>";
    }).join("");
    var panelHtml = list.map(function (m) {
      var ch = change(m), id = esc(m.id), at = m.biomes && m.biomes.length;
      return '<div class="vx-panel" role="tabpanel" id="vx-panel-' + id + '" aria-labelledby="vx-tab-' + id + '" tabindex="0">' +
        (ch ? '<p class="vx-dock-when">' + esc(ch.line) + ' <b data-vx-cd="m:' + id + '"></b></p>' : "") +
        '<ul class="vx-places' + (at ? "" : " is-hub") + '">' +
        (at ? m.biomes.map(biomeRow).join("") : "<li>" + cube(mColor(m)) + "<span>" + esc(stateOf(m)) + "</span></li>") + "</ul></div>";
    }).join("");
    var key = tabHtml + panelHtml + icons.join(",");
    if (key !== dockKey) {
      dockKey = key;
      var focused = tabs.contains(document.activeElement);
      tabs.dataset.n = list.length;
      tabs.innerHTML = tabHtml;
      panels.innerHTML = panelHtml;
      dock.hidden = !list.length;
      pins.innerHTML = icons.map(function (i) {
        return '<img class="vx-pin" data-at="' + esc(i) + '" src="/static/assets/biomes/' + encodeURIComponent(i) + '.png" alt="" width="40" height="40">';
      }).join("") + '<span class="vx-pin vx-pin-hub" data-at="hub"></span>';
      if (focused && picked) $("#vx-tab-" + picked).focus();
      if (world) world.placePins();
    }
    pick(picked);
  }
  function pick(id) {
    picked = id;
    var m = merchants.filter(function (x) { return x.id === id; })[0];
    var at = ((m && m.biomes) || []).map(function (b) { return b.icon; });
    $$("#vx-dock-tabs .vx-tab").forEach(function (t) {
      var on = t.dataset.id === id;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
      $("#vx-panel-" + t.dataset.id).classList.toggle("is-on", on);
    });
    $$("#vx-pins .vx-pin").forEach(function (p) {
      var hub = p.dataset.at === "hub";
      p.classList.toggle("is-on", hub ? !!m && !at.length : at.indexOf(p.dataset.at) > -1);
      if (hub && m) p.innerHTML = cube(mColor(m));
    });
  }
  function wireDock() {
    var tabs = $("#vx-dock-tabs");
    if (!tabs) return;
    tabs.addEventListener("click", function (e) {
      var t = e.target.closest(".vx-tab");
      if (t) pick(t.dataset.id);
    });
    tabs.addEventListener("keydown", function (e) {
      var all = $$(".vx-tab", tabs), i = all.indexOf(document.activeElement), n = all.length;
      var to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: n - 1 }[e.key];
      if (i < 0 || to === undefined) return;
      e.preventDefault();
      to = (to + n) % n;
      pick(all[to].dataset.id);
      all[to].focus();
    });
  }

  function nextBiomes(m) {
    var ch = change(m), from = ch ? ch.at : 0;
    if (!m.active && m.biomes && m.biomes.length) return m.biomes;
    var s = (m.schedule || []).filter(function (x) { return x.starts_at >= from - 60 && x.biomes && x.biomes.length; })[0];
    return s ? s.biomes : null;
  }
  function renderTable() {
    var body = $("#vx-merchants");
    if (!body || !merchants.length) return;
    body.innerHTML = here().concat(merchants.filter(function (m) { return !m.active; })).map(function (m) {
      var ch = change(m), where;
      if (m.active && m.biomes && m.biomes.length) {
        where = '<span class="vx-icons">' + iconImgs(m.biomes) + "</span>" + esc(m.biomes.map(function (b) { return b.name; }).join(", "));
      } else {
        where = '<span class="vx-away">' + esc(m.active ? stateOf(m) : tr("Away")) + "</span>";
      }
      var nb = nextBiomes(m);
      return "<tr>" +
        '<td class="vx-p"><div class="vx-who">' + cube(mColor(m)) + "<b>" + esc(m.name) + "</b></div></td>" +
        '<td class="vx-w"><div class="vx-where">' + where + "</div></td>" +
        '<td class="vx-l">' + (ch ? '<span class="vx-when"><span data-vx-cd="m:' + esc(m.id) + '"></span><small>' + esc(ch.label) + "</small></span>" : "") + "</td>" +
        '<td class="vx-n">' + (nb ? '<span class="vx-then">' + esc(tr("Then")) + "</span> " + esc(nb.map(function (b) { return b.name; }).join(", ")) : "") + "</td>" +
        '<td class="vx-tl-col"><div class="vx-tl" data-vx-tl="' + esc(m.id) + '"></div></td></tr>';
    }).join("");
    renderTimeline();
    tickCountdowns();
  }
  function renderTimeline() {
    var n = now() / 1000, span = 12 * 3600;
    merchants.forEach(function (m) {
      var el = $('.vx-tl[data-vx-tl="' + m.id + '"]');
      if (!el) return;
      var wins = [];
      if (m.active && m.ends_at) wins.push([n, m.ends_at]);
      else if (!m.active && m.starts_at) wins.push([m.starts_at, m.ends_at || m.starts_at + 3600]);
      (m.schedule || []).forEach(function (s) {
        if (s.starts_at && s.ends_at && s.ends_at > n && !wins.some(function (w) { return Math.abs(w[0] - s.starts_at) < 60 || (s.starts_at < w[1] && s.ends_at <= w[1]); })) wins.push([s.starts_at, s.ends_at]);
      });
      el.innerHTML = wins.map(function (w, i) {
        var a = Math.max(0, w[0] - n), b = Math.min(span, w[1] - n);
        if (b - a <= 0) return "";
        var open = w[1] - n > span;
        return '<i class="' + (open ? "open" : "") + '" style="left:' + (a / span * 100).toFixed(2) + "%;width:calc(" + ((b - a) / span * 100).toFixed(2) + "% - " + (i ? 2 : 0) + "px);--c:" + mColor(m) + (i ? ";opacity:.62" : "") + '"></i>';
      }).join("");
    });
    var ticks = $("#vx-ticks");
    if (ticks) {
      var out = ['<span>' + esc(tr("Now")) + "</span>"];
      for (var i = 1; i <= 4; i++) {
        var t = server(now() + i * 3 * HOUR);
        out.push('<span style="left:' + i * 25 + '%">' + pad(t.getUTCHours()) + ":" + pad(t.getUTCMinutes()) + "</span>");
      }
      ticks.innerHTML = out.join("");
    }
  }

  var rotations = null;
  function renderToday() {
    var d = rotations;
    if (!d) return;
    var db = d.daily_buff;
    if (db && db.name) {
      $("#vx-today-day").textContent = db.name;
      function items(bs) { return (bs || []).map(function (b) { return "<li>" + cube("var(--vx-accent)") + "<span>" + esc(b) + "</span></li>"; }).join(""); }
      $("#vx-today-bonuses").innerHTML = items(db.normal_buffs);
      $("#vx-today-patron").innerHTML = items(db.premium_buffs);
      $("#vx-tier").hidden = !(db.premium_buffs || []).length;
    }
    var week = $("#vx-week");
    if (week && d.daily_rotation && d.daily_rotation.length) {
      week.innerHTML = d.daily_rotation.map(function (x) {
        var wd = typeof x.weekday === "string" ? x.weekday.slice(0, 3) : "";
        return "<li" + (x.is_current ? ' aria-current="date"' : "") + "><b>" + esc(wd) + "</b>" + esc(String(x.name || "").replace(/ Day$/, "")) + "</li>";
      }).join("");
      showToday();
    }
    var wb = d.weekly_buff, wEl = $("#vx-weekly");
    if (wb && wb.name && wEl) {
      wEl.querySelector("strong").textContent = wb.name;
      var wt = $("#vx-weekly-text");
      if (!wt) { wt = document.createElement("span"); wt.id = "vx-weekly-text"; wEl.insertBefore(wt, wEl.querySelector("strong").nextSibling); wEl.insertBefore(document.createTextNode(" "), wt.nextSibling); }
      wt.textContent = (wb.buffs || []).join(" · ");
    }
    var ch = d.chaos, cEl = $("#vx-chaos");
    if (ch && ch.item && ch.item.name && cEl) {
      cEl.querySelector("strong").textContent = ch.item.name;
      var cd = cEl.querySelector("[data-vx-cd]");
      if (cd && ch.ends_at) cd.dataset.vxAt = ch.ends_at;
    }
  }

  // The server's answer can be older than the current window: past next_at a new
  // challenge is running and its name arrives with the next fetch.
  function challengeNow(t) {
    var c = rotations && rotations.challenge;
    if (!c) return null;
    var s = t / 1000;
    if (s >= c.next_at) return { active: true, name: null, start: c.next_at, until: c.next_at + (c.ends_at - c.starts_at) };
    if (s < c.ends_at) return { active: true, name: c.name, start: c.starts_at, until: c.ends_at };
    return { active: false, until: c.next_at };
  }
  function renderChallenge(t) {
    var c = challengeNow(t), el = $("#vx-challenge");
    if (!c || !el) return;
    var name = !c.active ? tr("None right now") : c.name || tr("Not known yet"), when = c.active ? tr("Ends in") : tr("Next one in");
    var strong = $("strong", el), span = $("span", el);
    if (strong.textContent !== name) strong.textContent = name;
    if (span.textContent !== when) span.textContent = when;
    $("b", el).dataset.vxAt = c.until;
  }

  // On phones the week strip scrolls sideways: start it at today.
  function showToday() {
    var week = $("#vx-week"), li = week && $("[aria-current]", week);
    if (!li) return;
    if (week.scrollWidth > week.clientWidth + 1) week.tabIndex = 0; else week.removeAttribute("tabindex");
    week.scrollLeft = li.offsetLeft - week.firstElementChild.offsetLeft;
  }

  function applyRotations(d) {
    rotations = d;
    var st = d.server_time || {};
    if (typeof st.now_unix === "number") {
      var off = st.now_unix * 1000 - Date.now();
      clockOffset = Math.abs(off) < 10 * 60e3 ? off : 0;
    }
    targets.daily = st.daily_reset_at ? st.daily_reset_at * 1000 : null;
    targets.weekly = st.weekly_reset_at ? st.weekly_reset_at * 1000 : null;
    merchants = (d.merchants || []).map(function (m) {
      return { id: m.id, name: m.name, active: !!m.active, state: m.state, starts_at: m.starts_at, ends_at: m.ends_at,
        biomes: m.biomes || [], window: m.window || null, schedule: m.schedule || [] };
    });
    renderAll();
  }
  function renderAll() {
    var p = plan(merchants);
    renderTable();
    renderToday();
    if (world) world.setRegions(p.regions, p.start);
    renderDock(p.icons);
    tickCountdowns();
  }

  /* ── Records ─────────────────────────────────────────────────────────── */
  var RECORD = {
    trove_mastery: { per: 100, c: "#e2ae4c", note: function () { return tr("One block is 100 levels"); } },
    geode_mastery: { per: 10, c: "#63b0b4", note: function () { return tr("One block is 10 levels"); } },
    power_rank: { per: 5000, c: "#de7a60", note: function () { return tr("One block is 5,000 power rank"); } },
  };
  function drawPodium(li) {
    var spec = RECORD[li.dataset.key], raw = parseFloat(li.dataset.raw);
    var pod = $(".vx-podium", li);
    if (!spec || !pod || !(raw > 0)) return;
    var n = Math.min(12, raw / spec.per), c = spec.c, light = "color-mix(in srgb," + c + " 84%,#fff)";
    var boxes = [{ x: 0, y: 0, z: 0, w: 1.8, d: 1.8, h: .45, c: "var(--vx-plinth)" }], full = Math.floor(n + 1e-6);
    for (var i = 0; i < full; i++) boxes.push({ x: .4, y: .4, z: .45 + i, w: 1, d: 1, h: 1, c: i % 2 ? c : light });
    if (n - full > .02) boxes.push({ x: .4, y: .4, z: .45 + full, w: 1, d: 1, h: n - full, c: full % 2 ? c : light });
    var r = isoSVG(boxes, 20, [[.4, .4, 12.6]]);
    pod.innerHTML = '<svg viewBox="' + r.vb + '" focusable="false">' + r.body + "</svg>";
    var body = pod.nextElementSibling, sc = body && $(".vx-scale", body);
    if (body && !sc) { sc = document.createElement("p"); sc.className = "vx-scale"; body.appendChild(sc); }
    if (sc) sc.innerHTML = cube(c) + esc(spec.note());
  }
  function renderRecords(d) {
    var box = $("#vx-records");
    if (!box || !d) return;
    var rows = [];
    [["trove_mastery", "Trove Mastery", true], ["geode_mastery", "Geode Mastery", true], ["power_rank", "Power Rank", false]].forEach(function (k) {
      var r = d[k[0]];
      if (!r) return;
      var raw = k[2] ? r.level : r.value;
      var value = k[2] ? tr("Level") + " " + num(r.level) + (r.points != null ? " · " + num(r.points) + " " + tr("points") : "") : num(r.value);
      var holder = r.player_name ? '<a href="/player/' + (r.uid ? "uid:" + r.uid : encodeURIComponent(r.player_name)) + '">' + esc(r.player_name) + "</a>" : "—";
      rows.push('<li class="vx-record" data-key="' + k[0] + '" data-raw="' + (raw == null ? "" : raw) + '"><div class="vx-podium" aria-hidden="true"></div><div>' +
        '<p class="vx-metric">' + esc(tr(k[1])) + '</p><p class="vx-holder">' + holder + '</p><p class="vx-value">' + esc(value) + "</p></div></li>");
    });
    if (rows.length) box.innerHTML = rows.join("");
    $$(".vx-record", box).forEach(drawPodium);
  }

  /* ── Servers, players, latest update, giveaway ──────────────────────── */
  var statusData = null, activityData = null, giveaway = null;
  function renderStatus() {
    var dd = $("#vx-servers"), txt = $("#vx-status-text");
    if (dd && txt && statusData) {
      var up = statusData.overall === "online", down = statusData.overall === "down";
      dd.classList.toggle("vx-servers-up", up);
      dd.classList.toggle("vx-servers-down", down);
      txt.textContent = up ? tr("Online") : down ? tr("Down") : tr("Unknown");
    }
    var pl = $("#vx-players");
    if (pl && activityData) {
      var a = activityData;
      pl.innerHTML = "<b>" + num(a.estimate_24h) + "</b> " + esc(tr("players active in the last 24 hours and")) + " <b>" +
        num(a.estimate_7d) + "</b> " + esc(tr("in the last 7 days."));
    }
  }
  function renderGiveaway() {
    var sec = $("#giveaways");
    if (!sec) return;
    if (!giveaway) { sec.hidden = true; return; }
    $("#vx-give-title").textContent = tr("Win") + " " + (giveaway.prize_name || giveaway.prize || giveaway.title || tr("a prize"));
    var entries = typeof giveaway.entry_count === "number" ? giveaway.entry_count : giveaway.entries;
    var ends = giveaway.ends_at ? (typeof giveaway.ends_at === "number" ? giveaway.ends_at * 1000 : Date.parse(giveaway.ends_at)) : null;
    var parts = [];
    if (typeof entries === "number") parts.push("<b>" + num(entries) + "</b> " + esc(tr("entries so far.")));
    if (ends && !isNaN(ends)) { targets.giveaway = ends; parts.push(esc(tr("Entries close in")) + ' <b data-vx-cd="giveaway"></b>.'); }
    $("#vx-give-meta").innerHTML = parts.join(" ");
    var gift = $("#vx-gift");
    if (gift && !gift.childNodes.length) {
      var r = isoSVG([
        { x: -.3, y: -.3, z: -.3, w: 2.6, d: 2.6, h: .3, c: "var(--vx-plinth)" },
        { x: 0, y: 0, z: 0, w: 2, d: 2, h: 1.3, c: "#e07c93" },
        { x: .82, y: -.01, z: 0, w: .36, d: 2.02, h: 1.31, c: "#f2c46b", faces: "tl" },
        { x: -.01, y: .82, z: 0, w: 2.02, d: .36, h: 1.31, c: "#f2c46b", faces: "tr" },
        { x: .52, y: .86, z: 1.31, w: .3, d: .3, h: .3, c: "#f2c46b" },
        { x: .88, y: .88, z: 1.31, w: .24, d: .24, h: .2, c: "#e6ad4f" },
        { x: 1.18, y: .86, z: 1.31, w: .3, d: .3, h: .3, c: "#f2c46b" },
      ], 34);
      gift.setAttribute("viewBox", r.vb);
      gift.innerHTML = r.body;
    }
    sec.hidden = false;
    tickCountdowns();
  }

  /* ── News, videos, mods: server-rendered; fetched only if that came up empty ── */
  function fillList(sel, url, pick, row, empty) {
    var el = $(sel);
    if (!el || el.children.length) return;
    getJSON(url).then(function (d) {
      var items = pick((d && d.items) || []);
      el.innerHTML = items.length ? items.map(row).join("") : '<li class="vx-empty">' + esc(tr(empty)) + "</li>";
    }).catch(function () {});
  }
  function ago(v) { return U.timeAgo ? U.timeAgo(v) || "" : ""; }
  var MOD_COLORS = ["#7a82b8", "#e79a7c", "#8fc3a3", "#e6bf62", "#c58fd0", "#6fb4d8"];
  function fillLists() {
    fillList("#vx-news", "/site/feeds/news", function (xs) {
      return xs.filter(function (n) { return (n.categories || []).indexOf("Shop Offers") < 0; }).slice(0, 5);
    }, function (n) {
      return '<li><a href="' + esc(n.url || "#") + '" target="_blank" rel="noopener"><span class="vx-t">' + esc(n.title) + '</span><span class="vx-meta">' +
        [n.category ? cube("var(--vx-accent)") + esc(n.category) : "", esc(ago(n.published_at))].filter(Boolean).join(" · ") + "</span></a></li>";
    }, "No news right now.");
    fillList("#vx-videos", "/site/feeds/videos?platform=youtube", function (xs) { return xs.slice(0, 5); }, function (v) {
      var th = (v.thumbnail_url || v.thumbnail || "").replace("{width}", "440").replace("{height}", "248");
      return '<li><a href="' + esc(v.url || "#") + '" target="_blank" rel="noopener"><span class="vx-thumb">' +
        (th ? '<img src="' + esc(th) + '" alt="" loading="lazy" decoding="async" width="148" height="83">' : "") +
        '</span><span><span class="vx-t">' + esc(v.title) + '</span><span class="vx-meta">' + esc(v.channel || "") + "</span></span></a></li>";
    }, "No videos right now.");
    fillList("#vx-mods", "/site/mods/projects?sort=recent&limit=40", function (xs) {
      var per = {}, out = [];
      xs.forEach(function (m) {
        if (out.length >= 6 || !m.handle || !m.slug) return;
        var k = String(m.author || m.owner_username || m.handle).toLowerCase();
        if ((per[k] || 0) >= 2) return;
        per[k] = (per[k] || 0) + 1;
        out.push(m);
      });
      return out;
    }, function (m, i) {
      var by = m.author || m.owner_username || "";
      return '<li><a href="/mods/' + encodeURIComponent(m.handle) + "/" + encodeURIComponent(m.slug) + '">' + cube(MOD_COLORS[i % 6]) +
        "<span><b>" + esc(m.title || m.slug) + "</b><span>" + (by ? esc(tr("by")) + " " + esc(by) : "") + "</span></span></a></li>";
    }, "No mods yet.");
  }

  /* ── Countdowns ───────────────────────────────────────────────────────── */
  function untilDaily(t) {
    if (targets.daily && targets.daily > t) return targets.daily - t;
    var s = server(t);
    return DAY - (((s.getUTCHours() * 60 + s.getUTCMinutes()) * 60 + s.getUTCSeconds()) * 1000 + s.getUTCMilliseconds());
  }
  function untilWeekly(t) {
    if (targets.weekly && targets.weekly > t) return targets.weekly - t;
    var s = server(t), d = (1 - s.getUTCDay() + 7) % 7 || 7;
    return d * DAY - (((s.getUTCHours() * 60 + s.getUTCMinutes()) * 60 + s.getUTCSeconds()) * 1000);
  }
  function tickCountdowns() {
    var t = now();
    $$("[data-vx-cd]").forEach(function (el) {
      var k = el.dataset.vxCd, ms = null;
      if (k === "daily") ms = untilDaily(t);
      else if (k === "weekly") ms = untilWeekly(t);
      else if (k === "chaos" || k === "challenge") ms = el.dataset.vxAt ? el.dataset.vxAt * 1000 - t : null;
      else if (k === "giveaway") ms = targets.giveaway ? targets.giveaway - t : null;
      else if (k.indexOf("m:") === 0) {
        var m = merchants.filter(function (x) { return x.id === k.slice(2); })[0], ch = m && change(m);
        ms = ch ? ch.at * 1000 - t : null;
      }
      el.textContent = fmt(ms);
    });
  }
  var lastSlow = 0, lastMinute = -1;
  function tick() {
    var t = now(), s = server(t);
    var hms = pad(s.getUTCHours()) + ":" + pad(s.getUTCMinutes()) + ":" + pad(s.getUTCSeconds());
    var clock = $("#vx-clock");
    if (clock) clock.textContent = hms;
    renderChallenge(t);
    tickCountdowns();
    var c = challengeNow(t);
    if (c && c.active && !c.name && t / 1000 - c.start < 300 && t - lastSlow > 45e3) lastSlow = 0;
    if (s.getUTCMinutes() !== lastMinute) { lastMinute = s.getUTCMinutes(); renderTimeline(); }
    if (t - lastSlow > 5 * 60e3) {
      lastSlow = t;
      if (lastSlow && rotations) getJSON("/site/rotations").then(applyRotations).catch(function () {});
    }
  }

  /* ── Boot ────────────────────────────────────────────────────────────── */
  function boot() {
    world = createWorld($("#vx-world"), $("#vx-stage"), $("#vx-pins"), $("#vx-horizon"));
    wireDock();
    var seed = {};
    try { seed = JSON.parse(($("#vx-island-data") || {}).textContent || "{}") || {}; } catch (_) { seed = {}; }
    if (seed.merchants) {
      targets.daily = seed.daily_reset_at ? seed.daily_reset_at * 1000 : null;
      targets.weekly = seed.weekly_reset_at ? seed.weekly_reset_at * 1000 : null;
      merchants = seed.merchants;
    }
    renderAll();
    $$(".vx-record").forEach(drawPodium);

    if (world) {
      var pending = 0;
      function schedule() { clearTimeout(pending); pending = setTimeout(function () { world.layout(); }, 80); }
      if ("ResizeObserver" in window) new ResizeObserver(schedule).observe($(".vx-hero"));
      else window.addEventListener("resize", schedule);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
    }
    snowfall($(".vx-hero"), $("#vx-world"));
    showToday();
    lastSlow = now();
    tick();
    setInterval(tick, 1000);

    getJSON("/site/rotations").then(applyRotations).catch(function () {});
    fillLists();
    if ($("#vx-records")) getJSON("/site/leaderboards/records").then(function (d) { recordsData = d; renderRecords(d); }).catch(function () {});
    if ($("#vx-servers")) getJSON("/site/trove-status").then(function (d) { statusData = d; renderStatus(); }).catch(function () {});
    if ($("#vx-players")) getJSON("/site/leaderboards/activity").then(function (d) { activityData = d; renderStatus(); }).catch(function () {});
    if ($("#vx-patch")) getJSON("/site/updates/live-us/versions?limit=1").then(function (d) {
      var it = d && d.items && d.items[0], tag = it && (it.version_tag || it.ordinal);
      if (!tag) return;
      $("#vx-patch-text").textContent = tag;
      $("#vx-patch-when").textContent = ago(it.captured_at);
      $("#vx-patch").hidden = false;
    }).catch(function () {});
    if ($("#giveaways")) getJSON("/site/giveaways").then(function (d) {
      giveaway = ((d && d.items) || []).filter(function (g) { return !g.status || ["open", "ongoing", "active"].indexOf(g.status) > -1; })[0] || null;
      renderGiveaway();
    }).catch(function () {});

    var nav = $(".navbar");
    function onScroll() { if (nav) nav.classList.toggle("scrolled", window.scrollY > 12); }
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    try {
      if (localStorage.getItem("btt-bonus-tier") === "patron") $("#vx-tier-patron").checked = true;
    } catch (_) {}
    $$('input[name="vx-tier"]').forEach(function (i) {
      i.addEventListener("change", function () { try { localStorage.setItem("btt-bonus-tier", i.value); } catch (_) {} });
    });

    document.addEventListener("btt-tod-changed", function (e) {
      if (world) world.setEnv(e.detail.tod, !reduce.matches);
    });
    document.addEventListener("btt-lang-changed", function () {
      renderAll();
      if (recordsData) renderRecords(recordsData);
      renderStatus();
      if (giveaway) renderGiveaway();
    });
  }
  var recordsData = null;

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
