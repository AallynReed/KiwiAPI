/* ===========================================================================
   voxel_engine.js - the voxel drawing shared by the homepage island
   (home_voxel.js) and the terrain under every page title (land.js).
   window.BTTVoxel: colours, props, biome looks, skies, island generation and
   a painter that draws them on a 2D canvas.
   ========================================================================== */
(function () {
  "use strict";


  /* ── Colour helpers ─────────────────────────────────────────────────── */
  function hex(h) { var n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function css(c) { return "rgb(" + Math.round(c[0]) + "," + Math.round(c[1]) + "," + Math.round(c[2]) + ")"; }
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function hashStr(s) { var h = 0x811c9dc5; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

  /* ── Props: small builds out of boxes [x, y, z, w, d, h] in tile units ── */
  var LEFT = .8, RIGHT = .63;
  function B(x, y, z, w, d, h, c, top, faces, glow) {
    return { x: x, y: y, z: z, w: w, d: d, h: h, c: hex(c), top: top ? hex(top) : null, faces: faces || "tlr", glow: glow ? hex(glow) : null };
  }
  var P = {
    pine: function (x, y, h) { var px = x + .5, py = y + .5; return [
      B(px - .08, py - .08, h, .16, .16, .35, "#6b5446"),
      B(px - .4, py - .4, h + .3, .8, .8, .35, "#3f6d62", "#e6eef3"),
      B(px - .3, py - .3, h + .65, .6, .6, .35, "#437265", "#edf2f6"),
      B(px - .19, py - .19, h + 1, .38, .38, .32, "#477769", "#f4f7fa"),
      B(px - .08, py - .08, h + 1.32, .16, .16, .18, "#f4f7fa")]; },
    faeTree: function (x, y, h, r) { var px = x + .5, py = y + .5, s = .74 + r * .18; return [
      B(px - .1, py - .1, h, .2, .2, .55, "#8a6c58"),
      B(px - s / 2, py - s / 2, h + .5, s, s, .62, "#5fa35f", "#78bb70"),
      B(px - s / 3.2, py - s / 3.2, h + 1.12, s / 1.6, s / 1.6, .34, "#67ad65", "#86c67b")]; },
    mushroom: function (x, y, h) { var px = x + .5, py = y + .5; return [
      B(px - .08, py - .08, h, .16, .16, .32, "#f1e6d4"),
      B(px - .26, py - .26, h + .32, .52, .52, .16, "#d9655a", "#e67a6b")]; },
    deadTree: function (x, y, h) { var px = x + .5, py = y + .5, k = "#5d5064"; return [
      B(px - .3, py - .05, h + .55, .23, .1, .1, k),
      B(px - .07, py - .07, h, .14, .14, 1.25, k),
      B(px + .07, py - .05, h + .72, .3, .1, .1, k),
      B(px - .05, py + .07, h + .95, .1, .26, .1, k)]; },
    grave: function (x, y, h) { var px = x + .5, py = y + .5; return [B(px - .2, py - .07, h, .4, .14, .5, "#b7afc0", "#c8c1cf")]; },
    lolly: function (x, y, h, r) { var px = x + .5, py = y + .5, c = r < .4 ? "#ef8fb3" : r < .75 ? "#9fd8c6" : "#f5d68a"; return [
      B(px - .05, py - .05, h, .1, .1, 1, "#fbf3ea"),
      B(px - .24, py - .24, h + 1, .48, .48, .48, c)]; },
    gumdrop: function (x, y, h, r) { var px = x + .5, py = y + .5, c = r < .5 ? "#f6b8cf" : "#b6e2d3"; return [
      B(px - .25, py - .25, h, .5, .5, .3, c),
      B(px - .16, py - .16, h + .3, .32, .32, .18, c)]; },
    palm: function (x, y, h, r, a, b) { var px = x + .5, py = y + .5, l = (r - .5) * .3; return [
      B(px - .07, py - .07, h, .14, .14, .5, "#8a6a4c"),
      B(px - .07 + l * .5, py - .07, h + .5, .14, .14, .5, "#8a6a4c"),
      B(px - .07 + l, py - .07, h + 1, .14, .14, .42, "#8a6a4c"),
      B(px - .5 + l, py - .12, h + 1.38, 1, .24, .12, a, b),
      B(px - .12 + l, py - .5, h + 1.38, .24, 1, .12, a, b),
      B(px - .15 + l, py - .15, h + 1.46, .3, .3, .14, b)]; },
    fern: function (x, y, h) { var px = x + .5, py = y + .5; return [B(px - .3, py - .3, h, .6, .6, .25, "#4f8f45", "#63a653")]; },
    lava: function (x, y, h) { return [B(x + .12, y + .12, h, .76, .76, .06, "#c9542a", "#f07a3a", null, "#ffb35a")]; },
    spike: function (x, y, h) { var px = x + .5, py = y + .5; return [
      B(px - .14, py - .14, h, .28, .28, 1.1, "#3a2c2b", "#4d3a38"),
      B(px - .08, py - .08, h + 1.1, .16, .16, .4, "#3a2c2b")]; },
    crystal: function (x, y, h, r) { var px = x + .5, py = y + .5, c = r < .5 ? "#7fd3d0" : "#b59be8", g = r < .5 ? "#b8f2ee" : "#d9ccff"; return [
      B(px - .12, py - .12, h, .24, .24, .9, c, null, null, g),
      B(px + .1, py - .05, h, .16, .16, .55, c, null, null, g)]; },
    oak: function (x, y, h, r, s) { var px = x + .5, py = y + .5; return [
      B(px - .1 * s, py - .1 * s, h, .2 * s, .2 * s, .6 * s, "#7a5a42"),
      B(px - .42 * s, py - .42 * s, h + .6 * s, .84 * s, .84 * s, .6 * s, "#4f8f45", "#66a857"),
      B(px - .28 * s, py - .28 * s, h + 1.2 * s, .56 * s, .56 * s, .3 * s, "#5a9a4d", "#72b561")]; },
    cactus: function (x, y, h) { var px = x + .5, py = y + .5, g = "#5f9e56"; return [
      B(px - .3, py - .06, h + .3, .2, .12, .12, g),
      B(px - .3, py - .06, h + .3, .1, .12, .34, g),
      B(px - .1, py - .1, h, .2, .2, 1, g, "#76b86a"),
      B(px + .1, py - .06, h + .45, .2, .12, .12, g),
      B(px + .2, py - .06, h + .45, .1, .12, .36, g)]; },
    rock: function (x, y, h, c) { var px = x + .5, py = y + .5; return [
      B(px - .25, py - .2, h, .5, .4, .3, c),
      B(px - .1, py - .05, h + .3, .25, .2, .15, c)]; },
    shrub: function (x, y, h) { var px = x + .5, py = y + .5; return [B(px - .2, py - .2, h, .4, .4, .2, "#8a8060", "#9c9270")]; },
    // Forbidden Spires: sandstone hoodoos, pink at the foot and orange up top, capped with grass.
    hoodoo: function (x, y, h, r) { var px = x + .5, py = y + .5, H = 2.4 + r * 2.4, a = H * .4, b = H * .32; return [
      B(px - .3, py - .3, h, .6, .6, a, "#e6a48e"),
      B(px - .21, py - .21, h + a, .42, .42, b, "#ec9868"),
      B(px - .31, py - .31, h + a + b, .62, .62, H - a - b, "#f08847"),
      B(px - .38, py - .38, h + H, .76, .76, .24, "#4c8c38", "#62a84a")]; },
    gnarl: function (x, y, h, r) { var px = x + .5, py = y + .5, k = "#5a3a2b", l = r < .5 ? .14 : -.14; return [
      B(px - .07, py - .07, h, .14, .14, .62, k),
      B(px - .07 + l, py - .07, h + .62, .14, .14, .5, k),
      B(px - .2 - l, py - .16, h + .72, .32, .3, .12, "#3b7134", "#4b8b40"),
      B(px - .34 + l, py - .3, h + 1.12, .68, .6, .16, "#3b7134", "#4b8b40")]; },
    // Sundered Uplands ("up vs. down"): turquoise sky islands on tapering stone,
    // with gold posts and navy banners, floating over red-brown ash and embers.
    skyIsle: function (x, y, h, r) { var z = h + 2.3 + r * 1.3, st = "#8f8b84"; return [
      B(x + .36, y + .36, z - .9, .28, .28, .3, st),
      B(x + .2, y + .2, z - .6, .6, .6, .3, st),
      B(x + .06, y + .06, z - .3, .88, .88, .3, st),
      B(x - .06, y - .06, z, 1.12, 1.12, .24, "#2a9d8f", "#3cc2b0"),
      B(x + .32, y + .34, z + .24, .12, .12, .78, "#d49a22", "#ffd84a", null, "#ffe28a"),
      B(x + .2, y + .46, z + .56, .08, .3, .44, "#2d3f86", "#3a52a8")]; },
    ember: function (x, y, h) { return [B(x + .2, y + .2, h, .6, .6, .04, "#8a2e1c", "#e0582c", null, "#ff8a4a")]; },
    lantern: function (x, y, h) { var px = x + .5, py = y + .5; return [
      B(px - .06, py - .06, h, .12, .12, 1, "#76604f"),
      B(px - .15, py - .15, h + 1, .3, .3, .3, "#f0dcb0", null, null, "#ffc964"),
      B(px - .18, py - .18, h + 1.3, .36, .36, .06, "#5a4a3f")]; },
  };
  function tower(x, y, h, H, prand) {
    var boxes = [B(x + .1, y + .1, h, .8, .8, H, "#3b4059", "#5d6486")];
    if (H >= 4) boxes.push(B(x + .46, y + .46, h + H, .08, .08, .7, "#5d6486"));
    var win = [];
    for (var k = 0; k < H; k++) for (var j = 0; j < 2; j++) {
      var a = .1 + .8 * (.16 + j * .42), b = a + .8 * .26, z0 = h + k + .3, z1 = z0 + .4;
      win.push({ f: RIGHT, lit: prand() < .62, lamp: hex(prand() < .8 ? "#ffd07a" : "#a6e4da"), q: [[x + .9, y + a, z0], [x + .9, y + b, z0], [x + .9, y + b, z1], [x + .9, y + a, z1]] });
      win.push({ f: LEFT, lit: prand() < .62, lamp: hex(prand() < .8 ? "#ffd07a" : "#a6e4da"), q: [[x + a, y + .9, z0], [x + b, y + .9, z0], [x + b, y + .9, z1], [x + a, y + .9, z1]] });
    }
    boxes.win = win;
    return boxes;
  }

  /* ── Models: seasonal and event builds ───────────────────────────────── */
  // Raw boxes [x, y, z, w, d, h, side, top, glow] around their own origin, back to
  // front. model() places one: k scales it, flip turns it to face right, r varies it.
  var SNOW = "#f3f7fa", WOOD = "#7a5842", DARK = "#2b2f3a";
  function bx(x, y, z, w, d, h, c, t, g) { return [x, y, z, w, d, h, c, t, g]; }
  function ct(w, z, h, c, t, g) { return [-w / 2, -w / 2, z, w, w, h, c, t, g]; }
  function pick(a, r) { return a[Math.min(a.length - 1, Math.floor(r * a.length))]; }
  // Pixel art stood on edge: rows from the top down, one colour per letter.
  function art(rows, key, s, y, d, z, glow) {
    var out = [], n = rows.length;
    for (var i = n - 1; i >= 0; i--) for (var j = 0, row = rows[i]; j < row.length;) {
      var e = j; while (e < row.length && row[e] === row[j]) e++;
      if (row[j] !== " ") out.push(bx((j - row.length / 2) * s, y, z + (n - 1 - i) * s, (e - j) * s, d, s, key[row[j]], null, glow && glow[row[j]]));
      j = e;
    }
    return out;
  }
  function prop(name) { return function (r) { return P[name](-.5, -.5, 0, r, 1).map(function (b) { return [b.x, b.y, b.z, b.w, b.d, b.h, b.c, b.top, b.glow]; }); }; }
  function pole(h, c) { return ct(.12, 0, h, c || WOOD); }
  function leafy(cols, r) {
    var c = pick(cols, r);
    return [ct(.18, 0, .7, "#5b4238"), ct(1.12, .62, .4, c[0], c[1]), bx(-.62, -.2, .82, .3, .5, .3, c[0], c[1]), ct(.86, 1.02, .34, c[1], c[2]),
      bx(.2, -.05, .74, .42, .42, .36, c[1], c[2]), bx(-.3, .3, .8, .5, .34, .3, c[1], c[2]), ct(.48, 1.36, .22, c[1], c[2])];
  }
  var EGG = [["#e58fa8", "#fbeef2"], ["#7fb7d8", "#eef6fb"], ["#f0c26c", "#fff6e0"], ["#a996dc", "#f1edfb"], ["#86c6a4", "#eefaf3"]];
  var GIFT = [["#c4433f", "#f4e7d3"], ["#3f7f9e", "#f4f7fa"], ["#f0e6d8", "#c4433f"], ["#7b5aa8", "#f3d9e6"]];
  // Body, lit top, shade: the red ones are the common sort, pink is the Lovebug.
  var HECK = [["#b92c20", "#cf4030", "#821c16"], ["#8a57bd", "#a272d1", "#623b90"], ["#dd6cb9", "#ec8bcd", "#ad4a96"], ["#eabb45", "#f6d165", "#c08e2c"]];
  var MODEL = {
    spruce: function (r) {
      var g = pick([["#2c584f", "#336257", "#3c6d61"], ["#34635a", "#3b6e63", "#45796d"], ["#285149", "#2f5b51", "#38665b"]], r);
      return [ct(.18, 0, .4, "#6b5446"), ct(1, .32, .36, g[0], SNOW), ct(.78, .68, .34, g[1], SNOW), ct(.56, 1.02, .32, g[2], SNOW), ct(.34, 1.34, .28, g[2], SNOW), ct(.15, 1.62, .16, SNOW)];
    },
    snowbush: function () { return [ct(.62, 0, .26, "#34635a", SNOW), ct(.36, .26, .16, SNOW)]; },
    snowrock: function () { return [bx(-.34, -.26, 0, .68, .52, .34, "#8c9bb0", SNOW), bx(-.1, -.2, .34, .34, .34, .2, "#9aa8bb", SNOW)]; },
    snowman: function (r) {
      var s = pick(["#c4433f", "#3f7f9e", "#6f5aa0"], r), hat = r < .34
        ? [ct(.62, 1.4, .08, DARK, "#3d4250"), ct(.4, 1.48, .1, s), ct(.4, 1.58, .3, DARK, "#3d4250")]
        : [ct(.48, 1.38, .1, SNOW), ct(.4, 1.48, .16, s), ct(.24, 1.64, .12, s), ct(.12, 1.76, .11, SNOW)];
      return [bx(-.72, -.04, .74, .4, .08, .08, WOOD), ct(.84, 0, .48, "#e6eef4", SNOW), ct(.64, .46, .4, "#eef4f8", SNOW), bx(.32, -.04, .74, .42, .08, .08, WOOD),
        bx(-.05, .32, .54, .1, .02, .1, DARK), bx(-.05, .32, .7, .1, .02, .08, DARK), ct(.5, .86, .1, s),
        ct(.5, .96, .42, "#f6f9fb", SNOW), bx(-.19, .25, 1.2, .11, .02, .11, DARK), bx(.08, .25, 1.2, .11, .02, .11, DARK), bx(-.06, .25, 1.05, .12, .24, .11, "#ee8434")].concat(hat);
    },
    gift: function (r) {
      var c = pick(GIFT, r), q = c[1];
      return [ct(.6, 0, .46, c[0]), bx(-.07, .3, 0, .14, .01, .46, q), bx(.3, -.07, 0, .01, .14, .46, q), bx(-.3, -.07, .46, .6, .14, .04, q), bx(-.07, -.3, .46, .14, .6, .04, q), bx(-.2, -.06, .5, .16, .12, .1, q), bx(.04, -.06, .5, .16, .12, .1, q)];
    },
    cane: function () {
      var o = [], i, W = "#f6f3ee", R = "#c4433f";
      for (i = 0; i < 9; i++) o.push(ct(.17, i * .16, .16, i % 2 ? W : R));
      return o.concat([bx(-.085, -.085, 1.44, .3, .17, .16, W), bx(.215, -.085, 1.36, .17, .17, .2, R), bx(.215, -.085, 1.2, .17, .17, .16, W)]);
    },
    cabin: function () {
      var o = [bx(-.62, -.62, 1.3, .36, .36, 1, "#8f8790", SNOW)], i, G = "#ffc86e", pane = "#a9c2d0";
      for (i = 0; i < 4; i++) o.push(bx(-1, -.8, i * .3, 2, 1.6, .3, i % 2 ? "#8a6048" : "#79523d"));
      o.push(bx(-.18, .8, 0, .42, .03, .82, "#4f3529"), bx(-.8, .8, .4, .4, .03, .4, pane, null, G), bx(.46, .8, .4, .4, .03, .4, pane, null, G), bx(1, -.3, .4, .03, .56, .4, pane, null, G));
      o.push(bx(-1.14, -1.04, 1.2, 2.28, 2.08, .12, "#5d4133"));
      for (i = 0; i < 4; i++) o.push(bx(-1.1, -.98 + i * .25, 1.32 + i * .2, 2.2, 1.96 - i * .5, .2, "#e6eef4", SNOW));
      return o;
    },
    bigtree: function () {
      var o = [ct(.44, 0, .6, "#6b5446")], L = [["#d2504a", "#ff8f7a"], ["#f3e3b8", "#ffe6a8"], ["#5d9cc0", "#a6dcf4"], ["#e8a04c", "#ffca7a"]], n = 0;
      [2.5, 2.1, 1.7, 1.3, .9, .5].forEach(function (w, i) {
        var z = .5 + i * .6;
        o.push(ct(w, z, .5, i % 2 ? "#33655a" : "#2c594f"), ct(w + .06, z + .5, .1, "#e3ecf2", SNOW));
        for (var j = 0, m = Math.max(1, Math.round(w / .55)); j < m; j++) {
          var p = -w / 2 + w * (j + .5) / m - .07, y = z + (j % 2 ? .1 : .26), a = L[n++ % 4], b = L[n % 4];
          o.push(bx(p, w / 2, y, .15, .08, .15, a[0], null, a[1]), bx(w / 2, p, y, .08, .15, .15, b[0], null, b[1]));
        }
      });
      return o.concat([ct(.16, 4.1, .22, "#f3d38a", null, "#ffe6a8"), bx(-.3, -.08, 4.3, .6, .16, .18, "#f3d38a", null, "#ffe6a8"), ct(.18, 4.46, .26, "#f7dfa4", null, "#ffeebf")]);
    },
    lamp: function () { return [ct(.3, 0, .12, "#4a4f5e"), ct(.12, .12, 1.3, "#4a4f5e"), ct(.34, 1.42, .08, "#4a4f5e"), ct(.28, 1.5, .32, "#e9dcbc", null, "#ffc876"), ct(.4, 1.82, .09, "#4a4f5e", SNOW), ct(.2, 1.91, .07, SNOW)]; },
    stump: function () { return [ct(.42, 0, .26, "#7a5842", "#c9a884")]; },
    log: function () { return [bx(-.6, -.15, 0, 1.2, .3, .28, "#7a5842", "#8a6850"), bx(.6, -.1, .05, .01, .2, .18, "#d3b28c")]; },
    igloo: function () { return [ct(1.7, 0, .34, "#dbe8f1", SNOW), ct(1.44, .34, .3, "#e2edf4", SNOW), ct(1.06, .64, .24, "#dbe8f1", SNOW), ct(.56, .88, .14, "#e6eff5", SNOW), bx(-.34, .7, 0, .68, .56, .5, "#dbe8f1", SNOW), bx(-.2, 1.26, 0, .4, .01, .36, "#46607a", null, "#ffc876")]; },

    blossom: function (r) { return leafy([["#e59ab4", "#f0b4c8", "#f8cfdc"], ["#eeb3c6", "#f6cad8", "#fbe1e9"], ["#d987a8", "#e8a3be", "#f3c0d2"]], r); },
    plum: function (r) { return leafy([["#c95f78", "#da7c91", "#e9a0b0"], ["#e9c7cf", "#f3dbe0", "#faedf0"], ["#d4778b", "#e294a4", "#efb5c0"]], r); },
    oakling: function (r) { return leafy([["#4f8f4a", "#5fa157", "#75b56a"], ["#5a9a52", "#6cab61", "#82be75"]], r); },
    maple: function (r) { return leafy([["#b8452f", "#cc5a38", "#dd7446"], ["#c9682c", "#dc7f38", "#ea9a4e"], ["#9c3a34", "#b34c3c", "#c96347"], ["#a8522e", "#bd6838", "#d08248"]], r); },
    bush: function (r) { return [ct(.56, 0, .28, pick(["#5a9a52", "#4f8f4a"], r), "#74b368"), ct(.3, .28, .14, "#6cab61", "#82be75")]; },
    fallbush: function (r) { return [ct(.56, 0, .28, pick(["#b8552f", "#c07a35"], r), pick(["#cc6c3e", "#d29148"], r)), ct(.3, .28, .14, "#cc6c3e", "#dd8a52")]; },
    flower: function (r) { var c = pick([["#e07a94", "#f0a0b4"], ["#f4f1ea", "#fffdf6"], ["#8b7fd0", "#a89de2"], ["#f0b25a", "#f8c97e"]], r); return [ct(.08, 0, .28, "#4f8f4a"), ct(.3, .28, .14, c[0], c[1]), ct(.12, .42, .06, "#f6dc9a")]; },
    tulip: function (r) { var c = pick([["#d9566a", "#ec7f8e"], ["#e9a14c", "#f3bb70"], ["#b27fd0", "#c89fe0"], ["#f0ead8", "#fffaf0"]], r); return [ct(.08, 0, .34, "#4f8f4a"), bx(-.2, -.04, .06, .4, .08, .1, "#5a9a52"), ct(.26, .34, .24, c[0], c[1])]; },
    reeds: function () { return [bx(-.26, -.2, 0, .1, .1, .5, "#5a9a52"), bx(.02, -.12, 0, .1, .1, .66, "#64a55a"), bx(-.1, .12, 0, .1, .1, .42, "#5a9a52")]; },
    well: function () { return [ct(.96, 0, .5, "#a39c94", "#4d5a66"), bx(-.46, -.06, .5, .1, .12, .8, WOOD), bx(.36, -.06, .5, .1, .12, .8, WOOD), bx(-.62, -.44, 1.3, 1.24, .88, .14, "#a04b3c", "#b85d4a"), bx(-.62, -.24, 1.44, 1.24, .48, .14, "#a04b3c", "#b85d4a")]; },
    mill: function () {
      var o = [ct(1.3, 0, .6, "#c9c0b3"), ct(1.14, .6, .7, "#ddd5c8"), ct(.98, 1.3, .7, "#e6dfd3"), bx(-.16, .65, 0, .34, .02, .6, "#6a4c3a"), bx(-.12, .5, 1.5, .26, .02, .28, "#a9c2d0", null, "#ffc86e"), bx(.57, -.12, .8, .02, .26, .28, "#a9c2d0", null, "#ffc86e"),
        ct(1.14, 2, .2, "#9c4a3c", "#b35a48"), ct(.8, 2.2, .22, "#9c4a3c", "#b35a48"), ct(.4, 2.42, .2, "#9c4a3c", "#b35a48"), bx(-.07, .5, 2, .14, .2, .14, WOOD)];
      return o.concat([bx(-.07, .7, 2.1, .14, .05, 1, "#f1ebdf"), bx(-.07, .7, 1.04, .14, .05, 1, "#e6dccb"), bx(-1.08, .7, 2, 1, .05, .14, "#f1ebdf"), bx(.08, .7, 2, 1, .05, .14, "#f1ebdf"), bx(.07, .72, 2.5, .2, .03, .56, "#d8cdb9"), bx(-.27, .72, 1.08, .2, .03, .56, "#d8cdb9"), bx(-1.04, .72, 2.14, .56, .03, .2, "#d8cdb9"), bx(.5, .72, 1.8, .56, .03, .2, "#d8cdb9")]);
    },

    palmtree: function (r) {
      var l = r < .5 ? .16 : -.16, a = "#4a9560", b = "#62ad72", o = [], i, T = 1.9, x = l * 3.4;
      for (i = 0; i < 4; i++) o.push(bx(-.09 + l * i * i / 3, -.09, i * .48, .18, .18, .5, i % 2 ? "#94714f" : "#8a6747"));
      return o.concat([bx(x - .95, -.13, T - .3, .4, .26, .16, a, b), bx(x - .13, -.95, T - .3, .26, .4, .16, a, b), bx(x - .7, -.15, T - .1, .6, .3, .16, a, b), bx(x - .15, -.7, T - .1, .3, .6, .16, a, b),
        bx(x + .1, -.15, T - .1, .6, .3, .16, a, b), bx(x - .15, .1, T - .1, .3, .6, .16, a, b), bx(x + .55, -.13, T - .3, .4, .26, .16, a, b), bx(x - .13, .55, T - .3, .26, .4, .16, a, b), ct2(x, .4, T + .02, .14, "#6cb67b"), bx(x + .1, .1, T - .24, .16, .16, .16, "#6a4c36")]);
    },
    parasol: function (r) {
      var c = pick([["#d9645a", "#f5ece0"], ["#4a94b8", "#f5f2ea"], ["#e6a04a", "#fbf1df"]], r), o = [ct(.09, 0, 1.3, "#efe6d8")], i;
      for (i = 0; i < 5; i++) o.push(bx(-.75 + i * .3, -.75, 1.26, .3, 1.5, .14, c[i % 2]));
      for (i = 0; i < 3; i++) o.push(bx(-.45 + i * .3, -.45, 1.4, .3, .9, .14, c[1 - i % 2]));
      return o.concat([ct(.3, 1.54, .12, c[0]), ct(.1, 1.66, .1, "#efe6d8")]);
    },
    torch: function () { return [ct(.13, 0, 1.2, "#8a6747"), ct(.26, 1.2, .16, "#6a4c36"), ct(.2, 1.36, .2, "#e8a04c", null, "#ffb347"), ct(.1, 1.56, .12, "#f3cf8a", null, "#ffe0a0")]; },
    towel: function (r) { var c = pick([["#d9645a", "#f5ece0"], ["#4a94b8", "#f5f2ea"], ["#8d78c4", "#f3eefb"]], r), o = [], i; for (i = 0; i < 5; i++) o.push(bx(-.7 + i * .28, -.35, 0, .28, .7, .05, c[i % 2])); return o; },
    sandcastle: function () { var a = "#d9c08e", b = "#ecd7a8"; return [bx(-.6, -.6, 0, 1.2, 1.2, .3, a, b), ct(.62, .3, .5, a, b), bx(-.68, -.68, 0, .34, .34, .62, a, b), bx(.34, -.68, 0, .34, .34, .62, a, b), bx(-.68, .34, 0, .34, .34, .62, a, b), bx(.34, .34, 0, .34, .34, .62, a, b), bx(-.1, .6, 0, .22, .02, .2, "#8a744c"), ct(.05, .8, .5, "#8a6747"), bx(.03, -.02, 1.08, .3, .04, .2, "#d9645a")]; },
    beachball: function () { return [ct(.3, 0, .1, "#4a94b8"), bx(-.22, -.22, .1, .15, .44, .24, "#d9645a"), bx(-.07, -.22, .1, .14, .44, .24, "#f7f1e6"), bx(.07, -.22, .1, .15, .44, .24, "#4a94b8"), ct(.3, .34, .1, "#f7f1e6")]; },
    shell: function () { return [bx(-.16, -.1, 0, .32, .22, .12, "#efc9b8", "#f8ded1")]; },
    boat: function () { return [bx(-1, -.36, -.1, 2, .72, .34, "#8a5a40", "#c79a72"), bx(1, -.24, .04, .26, .48, .24, "#8a5a40", "#c79a72"), bx(-1.06, -.4, .24, 2.1, .1, .1, "#a46d4e"), bx(-1.06, .3, .24, 2.1, .1, .1, "#a46d4e"), bx(-.06, -.05, .24, .12, .1, 2.3, WOOD), bx(.08, -.03, .6, .9, .06, .4, "#f3ece0"), bx(.08, -.03, 1, .74, .06, .4, "#f8f3ea"), bx(.08, -.03, 1.4, .54, .06, .4, "#f3ece0"), bx(.08, -.03, 1.8, .3, .06, .34, "#f8f3ea"), bx(-.62, -.03, .7, .54, .06, .4, "#d9645a"), bx(-.44, -.03, 1.1, .36, .06, .4, "#e2776c"), bx(-.26, -.03, 1.5, .18, .06, .4, "#d9645a")]; },
    cake: function () {
      var o = [ct(2.5, 0, .1, "#cfd8de", "#e6edf1")], T = [[2.1, .1, "#f1e0c6"], [1.5, .9, "#e6a9bd"], [.92, 1.7, "#f1e0c6"]], i, j;
      T.forEach(function (t, n) {
        var w = t[0], z = t[1], ice = n === 1 ? "#fbf3ea" : "#d97f9b";
        o.push(ct(w, z, .66, t[2]), ct(w + .08, z + .6, .2, ice, n === 1 ? "#fffaf3" : "#ec9fb5"));
        for (j = 0; j < Math.round(w / .36); j++) { var p = -w / 2 + .05 + j * .36; o.push(bx(p, w / 2 + .04, z + .4 + (j % 2) * .1, .18, .01, .22, ice), bx(w / 2 + .04, p, z + .4 + (j % 2) * .1, .01, .18, .22, ice)); }
      });
      for (i = 0; i < 3; i++) { var x = -.28 + i * .2, y = .2 - i * .2, c = ["#4a94b8", "#d9645a", "#8d78c4"][i]; o.push(bx(x, y, 2.5, .11, .11, .4, c), bx(x + .01, y + .01, 2.9, .09, .09, .15, "#f6d08a", null, "#ffe0a0")); }
      return o;
    },

    egg: function (r) { var c = pick(EGG, r), a = c[0], b = c[1]; return [ct(.4, 0, .12, a), ct(.56, .12, .2, a), ct(.6, .32, .14, b), ct(.54, .46, .18, a), ct(.42, .64, .12, b), ct(.24, .76, .1, a)]; },
    bunny: function (r) { var c = r < .5 ? "#f4efe8" : "#c9a88a", t = r < .5 ? "#fffcf7" : "#d9bda2"; return [bx(-.13, -.48, .1, .26, .18, .22, "#fffdf8"), bx(-.27, -.34, 0, .54, .66, .42, c, t), bx(-.21, .1, .36, .42, .4, .4, c, t), bx(-.17, .16, .76, .12, .1, .42, c, t), bx(.05, .16, .76, .12, .1, .42, c, t), bx(-.15, .5, .54, .08, .01, .09, DARK), bx(.07, .5, .54, .08, .01, .09, DARK), bx(-.04, .5, .45, .08, .02, .06, "#e58fa8")]; },
    basket: function () { return [ct(.7, 0, .34, "#a87f55", "#8a6747"), bx(-.24, -.24, .3, .24, .24, .2, "#e58fa8", "#f3b3c4"), bx(.02, -.2, .3, .24, .24, .2, "#7fb7d8", "#a8d1e8"), bx(-.12, .04, .3, .24, .24, .2, "#f0c26c", "#f8d997"), bx(-.36, -.04, .3, .08, .08, .5, "#a87f55"), bx(.28, -.04, .3, .08, .08, .5, "#a87f55"), bx(-.36, -.04, .8, .72, .08, .08, "#a87f55")]; },
    cloverpatch: function (r) { return [bx(-.3, -.2, 0, .24, .24, .14, "#4f9a68", "#6dbb89"), bx(.02, -.3, 0, .24, .24, .16, "#4f9a68", "#7cc596"), bx(-.12, .06, 0, .24, .24, .18, "#4f9a68", "#6dbb89")].concat(r < .4 ? [bx(.18, .1, 0, .08, .08, .26, "#4f9a68"), bx(.12, .04, .26, .2, .2, .14, "#f3eef4", "#fffafd")] : []); },
    stones: function () { return [bx(-.9, -.2, 0, .4, .4, 1.5, "#9a958f", "#b3aea6"), bx(.5, -.2, 0, .4, .4, 1.4, "#928d88", "#aaa59e"), bx(-1, -.26, 1.45, 2, .52, .36, "#a39d96", "#bcb7ae"), bx(-.9, .2, .5, .16, .01, .3, "#6dbb89"), bx(.7, .2, .8, .16, .01, .4, "#6dbb89")]; },

    // Trove's Heckbug: a tall drop of a body, a square mouth full of teeth and bowed legs.
    heckbug: function (r) {
      var c = pick(HECK, r), K = "#2b0f10", W = "#fbf5ea", o = [], fire = c === HECK[0], F = "#f08a2c", G = "#ffb347", i;
      function leg(s, y) { o.push(bx(s < 0 ? -1.06 : .92, y - .08, 0, .14, .15, .56, c[2]), bx(s < 0 ? -.98 : .82, y - .08, .52, .16, .15, .2, c[0], c[1]), bx(s < 0 ? -.86 : .5, y - .08, .66, .36, .15, .15, c[0], c[1])); }
      [-.46, -.06, .34].forEach(function (y) { leg(-1, y); });
      [[.9, .1, .16, 2], [1.12, .26, .18, 0], [1.2, .44, .42, 0], [1.08, .86, .2, 0], [.86, 1.06, .16, 0], [.6, 1.22, .14, 0], [.36, 1.36, .14, 0]].forEach(function (l) { o.push(bx(-l[0] / 2, .52 - l[0], l[1], l[0], l[0], l[2], c[l[3]], l[0] > .9 ? c[0] : c[1])); });
      o.push(bx(-.1, .1, 1.5, .24, .2, .16, c[0], c[1]), bx(.02, .08, 1.66, .2, .16, .12, c[1]),
        bx(-.46, .52, .22, .92, .02, .72, K), bx(-.28, .54, .42, .56, .01, .3, F, null, G));
      for (i = 0; i < 4; i++) o.push(bx(-.46 + i * .25, .54, .7, .17, .1, .24, W, null, "#e2d6d2"));
      for (i = 0; i < 3; i++) o.push(bx(-.35 + i * .25, .54, .2, .17, .1, .22, W, null, "#e2d6d2"));
      if (fire) o.push(bx(.6, -.5, .52, .01, .22, .24, F, null, G), bx(.6, -.16, .6, .01, .2, .2, "#ffb04a", null, G), bx(.54, -.36, .9, .01, .24, .13, F, null, G));
      [-.46, -.06, .34].forEach(function (y) { leg(1, y); });
      return o;
    },
    // Two of them turned towards each other.
    heckpair: function (r) {
      return shift(MODEL.heckbug(r < .5 ? .1 : .4), 1.05, -1.15, 0).concat(shift(turn(MODEL.heckbug(r < .5 ? .6 : .9)), -1.15, 1.05, 0));
    },
    // A Heckbug burrow: a spiked egg on a base with lava behind its slits.
    burrow: function () {
      var R = "#8c211b", R2 = "#9c2a21", P = "#a4512f", P2 = "#b55f39", D = "#661815", N = "#f0e2cc", F = "#f08a2c", G = "#ffb347", o = [ct(1.6, 0, .9, R, D)], i, w;
      for (i = 0; i < 4; i++) { w = i % 2; o.push(bx(-.62 + i * .34, .8, w ? .3 : .12, .2, .02, w ? .46 : .62, F, null, G), bx(.8, -.62 + i * .34, w ? .3 : .12, .02, .2, w ? .46 : .62, F, null, G)); }
      o.push(ct(1.74, .86, .8, R, R2), ct(1.5, 1.66, .4, R, R2), ct(1.14, 2.06, .3, R, R2), ct(.74, 2.36, .16, D, F, null));
      o.push(ct(.5, 2.5, .04, F, G, G));
      for (i = 0; i < 4; i++) { w = i % 2 ? .62 : .9; o.push(bx(-.8 + i * .42, .87, .9, .26, .08, w, P, P2), bx(.87, -.8 + i * .42, .9, .08, .26, w, P, P2)); }
      for (i = 0; i < 3; i++) o.push(bx(-.62 + i * .46, .75, 1.7, .26, .07, .34, P, P2), bx(.75, -.62 + i * .46, 1.7, .07, .26, .34, P, P2));
      for (i = 0; i < 3; i++) o.push(bx(-.5 + i * .42, .9, 1.62 + i % 2 * .2, .13, .2, .13, N), bx(.9, -.5 + i * .42, 1.62 + i % 2 * .2, .2, .13, .13, N));
      return o.concat([bx(-.4, -.4, 2.5, .15, .15, .34, N), bx(.25, -.4, 2.5, .15, .15, .34, N), bx(-.4, .25, 2.5, .15, .15, .34, N), bx(.25, .25, 2.5, .15, .15, .34, N)]);
    },
    // The standard H.E.C.K. plants: a pole with a small lava-winged bug on it.
    heckpole: function () {
      var R = "#8c211b", R2 = "#a62f24", F = "#f08a2c", G = "#ffb347";
      return [ct(.2, 0, .14, "#5f1614", R2), ct(.1, .14, 1.62, "#5f1614"), ct(.2, 1.5, .12, "#eedfc9"), bx(-.44, -.12, 1.96, .22, .1, .5, F, "#ffc25e", G), bx(-.3, -.12, 1.8, .14, .1, .2, R, R2), bx(-.2, -.24, 1.76, .4, .48, .34, R, R2), bx(-.13, .24, 1.84, .26, .02, .16, "#ffdf9e", null, "#ffd27a"), bx(.16, -.12, 1.8, .14, .1, .2, R, R2), bx(.22, -.12, 1.96, .22, .1, .5, F, "#ffc25e", G)];
    },
    spire: function (r) {
      var k = "#3a2a30", t = "#4f3a40", o = [ct(.62, 0, .5, k, t), ct(.46, .5, .55 + r * .4, k, t), ct(.28, 1.05 + r * .4, .5, k, t), ct(.14, 1.55 + r * .4, .3, k, t)];
      if (r > .4) o.push(bx(.31, -.06, .08, .01, .1, .3, "#f08a2c", null, "#ff9a3c"));
      return r > .6 ? o.concat([bx(.2, .1, 0, .34, .34, .6, k, t), bx(.29, .19, .6, .16, .16, .3, k, t)]) : o;
    },
    charred: function () { return prop("deadTree")(0).map(function (b) { b[6] = "#36272c"; return b; }); },
    lavarock: function (r) { var o = [bx(-.32, -.26, 0, .64, .54, .3, "#4a363c", "#604850"), bx(-.12, -.14, .3, .34, .3, .18, "#4a363c", "#604850")]; return r < .5 ? o : o.concat([bx(-.16, .28, .08, .08, .01, .16, "#f08a2c", null, "#ff9a3c"), bx(.32, -.1, .06, .01, .08, .2, "#f08a2c", null, "#ff9a3c")]); },

    redlantern: function () { return [ct(.12, 0, 1.9, "#4b3a3c"), bx(-.06, -.06, 1.8, .06, .7, .1, "#4b3a3c"), bx(-.02, .5, 1.62, .04, .04, .2, "#c9a25a"), bx(-.12, .4, 1.54, .24, .24, .08, "#c9a25a"), bx(-.23, .29, 1.08, .46, .46, .46, "#c03a36", "#d24d44", "#ff7a52"), bx(-.12, .4, 1, .24, .24, .08, "#c9a25a"), bx(-.02, .5, .78, .04, .04, .22, "#d24d44")]; },
    gate: function () {
      var R = "#a8322f", T = "#3f4a5c", U = "#56637a", G = "#c9a25a";
      return [bx(-1.9, -.16, 0, .32, .32, 2.2, R), bx(-.86, -.16, 0, .3, .32, 2.5, R), bx(.56, -.16, 0, .3, .32, 2.5, R), bx(1.58, -.16, 0, .32, .32, 2.2, R), bx(-2.1, -.14, 1.6, 4.2, .28, .24, "#bd433a"), bx(-.6, -.2, 1.84, 1.2, .4, .42, "#2f3f5c"), bx(-.4, .2, 1.92, .8, .02, .26, "#e8d3a0", null, "#ffdf9c"),
        bx(-2.3, -.4, 2.1, 1.34, .8, .16, T, U), bx(.96, -.4, 2.1, 1.34, .8, .16, T, U), bx(-2.1, -.24, 2.26, 1.1, .48, .14, T, U), bx(1, -.24, 2.26, 1.1, .48, .14, T, U), bx(-1.2, -.5, 2.44, 2.4, 1, .18, T, U), bx(-1, -.32, 2.62, 2, .64, .16, T, U), bx(-.8, -.14, 2.78, 1.6, .28, .14, T, U), bx(-.9, -.1, 2.92, .2, .2, .16, G), bx(.7, -.1, 2.92, .2, .2, .16, G)];
    },
    dragon: function () {
      var o = [], n = 15, R = "#b93a34", S = "#cf5243", G = "#d9b061", i;
      for (i = 0; i < n; i++) {
        var x = -2.7 + i * .34, z = 1 + Math.sin(i * .95) * .42, w = .3 + Math.min(i, 5) * .03;
        if (i % 4 === 2) o.push(bx(x + .1, -.05, 0, .09, .09, z, "#8a6747"));
        o.push(bx(x, -w / 2, z, .36, w, w, i % 2 ? R : S, i % 2 ? S : "#e0695a"), bx(x + .1, -.05, z + w, .15, .1, .15, G));
      }
      x = 2.35; z = 1.1;
      return o.concat([bx(x, -.05, 0, .1, .1, z, "#8a6747"), bx(x - .1, -.52, z + .02, .2, 1.04, .72, G, "#e8c67e"), bx(x + .1, -.4, z, .64, .8, .66, R, S), bx(x + .74, -.3, z + .24, .5, .6, .26, S, "#e0695a"), bx(x + .74, -.26, z - .02, .42, .52, .18, "#8d2a28", S), bx(x + .8, .2, z + .16, .34, .06, .1, "#fdf3dc"),
        bx(x + .3, .4, z + .36, .2, .02, .18, "#fdf3dc", null, "#ffe6a8"), bx(x + .74, -.1, z + .52, .02, .3, .12, "#fdf3dc", null, "#ffe6a8"), bx(x + .24, -.34, z + .66, .12, .12, .4, G), bx(x + .24, .22, z + .66, .12, .12, .4, G), bx(x + 1.24, .06, z + .34, .16, .06, .08, G), bx(x + 1.24, -.2, z + .34, .16, .06, .08, G)]);
    },
    bamboo: function () { return [bx(-.3, -.2, 0, .13, .13, 1.7, "#6f9a68", "#8fb884"), bx(.02, -.26, 0, .13, .13, 2.1, "#7ba573", "#8fb884"), bx(.12, .1, 0, .13, .13, 1.5, "#6f9a68", "#8fb884"), bx(-.42, -.24, 1.3, .34, .22, .12, "#7fae76", "#98c48e"), bx(-.02, -.34, 1.8, .42, .24, .12, "#7fae76", "#98c48e"), bx(.1, .04, 1.2, .4, .24, .12, "#7fae76", "#98c48e")]; },

    jack: function (r) {
      var a = "#d0702c", b = "#e08a40", g = "#ffc25e", k = "#5d2f18", o = [ct(.6, 0, .08, a), ct(.76, .08, .44, a, b), bx(-.1, .38, .08, .2, .02, .44, b), bx(.38, -.1, .08, .02, .2, .44, b), ct(.56, .52, .06, b), ct(.12, .58, .14, "#5a6b45")];
      return r < 0 ? o : o.concat([bx(-.27, .39, .32, .16, .02, .13, k, null, g), bx(.11, .39, .32, .16, .02, .13, k, null, g), bx(-.25, .39, .14, .5, .02, .1, k, null, g), bx(-.12, .4, .21, .08, .01, .06, a), bx(.06, .4, .21, .08, .01, .06, a)]);
    },
    pumpkin: function () { return MODEL.jack(-1); },
    lantern: prop("lantern"), deadtree: prop("deadTree"), grave: prop("grave"), mushroom: prop("mushroom"), rock: function () { return [bx(-.3, -.24, 0, .6, .5, .3, "#9a958f", "#b3aea6"), bx(-.12, -.1, .3, .3, .26, .16, "#9a958f", "#b3aea6")]; },
    bigdead: function () { var k = "#54475c", t = "#675872"; return [bx(-.2, -.2, 0, .4, .4, 1.4, k, t), bx(-.3, -.12, 0, .14, .3, .2, k, t), bx(.16, -.1, 0, .18, .26, .16, k, t), bx(-1, -.09, 1.3, .84, .18, .18, k, t), bx(-1, -.09, 1.48, .16, .18, .5, k, t), bx(-.14, -.14, 1.4, .28, .28, .9, k, t), bx(.1, -.09, 1.7, .8, .18, .18, k, t), bx(.74, -.09, 1.88, .16, .18, .6, k, t), bx(-.09, .1, 1.9, .18, .6, .16, k, t), bx(-.5, -.07, 2.1, .4, .14, .14, k, t), bx(-.5, -.07, 2.24, .13, .14, .34, k, t), bx(-.07, -.07, 2.3, .14, .14, .5, k, t)]; },
    fence: function () { return [bx(-.5, -.05, .36, 1, .06, .1, "#5d5064"), bx(-.5, -.05, .14, 1, .06, .1, "#5d5064"), bx(-.44, -.08, 0, .1, .1, .62, "#6c5e74"), bx(-.1, -.08, 0, .1, .1, .54, "#6c5e74"), bx(.26, -.08, 0, .1, .1, .66, "#6c5e74")]; },

    hay: function () { return [bx(-.5, -.34, 0, 1, .68, .56, "#c9a14f", "#dcb868"), bx(-.24, .34, 0, .08, .01, .56, "#8a6747"), bx(.16, .34, 0, .08, .01, .56, "#8a6747"), bx(-.24, -.34, .56, .08, .68, .01, "#8a6747"), bx(.16, -.34, .56, .08, .68, .01, "#8a6747")]; },
    haystack: function () { return shift(MODEL.hay(), -.52, -.1, 0).concat(shift(MODEL.hay(), .52, -.1, 0), shift(MODEL.hay(), 0, -.06, .56)); },
    pies: function () {
      var o = [bx(-1.1, -.42, 0, .14, .14, .6, WOOD), bx(.96, -.42, 0, .14, .14, .6, WOOD), bx(-1.1, .28, 0, .14, .14, .6, WOOD), bx(.96, .28, 0, .14, .14, .6, WOOD), bx(-1.24, -.52, .58, 2.48, 1.04, .1, "#94694c", "#a97c5a"), bx(-.6, -.53, .69, 1.2, 1.06, .02, "#c25a42", "#d06a50"), bx(-.6, .52, .42, 1.2, .02, .28, "#c25a42")];
      [["#d99a4e", -.8], ["#a8483a", 0], ["#cf7a34", .8]].forEach(function (p) { o.push(bx(p[1] - .3, -.3, .7, .6, .6, .12, "#c79356", "#dcae72"), bx(p[1] - .22, -.22, .82, .44, .44, .06, "#dcae72", p[0]), bx(p[1] - .08, -.08, .88, .16, .16, .1, "#fbf3ea")); });
      return o;
    },
    turkey: function () { return art(["  aba  ", " abcba ", "abcccba", "abcdcba", " bcdcb "], { a: "#7d3f2b", b: "#b8552f", c: "#d98a45", d: "#7d3f2b" }, .2, -.34, .12, .22).concat([bx(-.12, .1, 0, .08, .08, .24, "#d98a45"), bx(.08, .1, 0, .08, .08, .24, "#d98a45"), bx(-.3, -.22, .2, .6, .62, .5, "#6a4130", "#7d5040"), bx(-.12, .3, .56, .24, .24, .5, "#8a5a44", "#9c6a52"), bx(-.06, .54, .82, .12, .14, .1, "#e8a04c"), bx(-.05, .54, .64, .08, .06, .18, "#c03a36"), bx(-.1, .54, .94, .06, .01, .07, DARK), bx(.05, .54, .94, .06, .01, .07, DARK)]); },
    crate: function (r) { var c = pick(["#a8483a", "#3f6f8e", "#6f5aa0"], r); return [bx(-.34, -.34, 0, .68, .68, .4, WOOD, "#5d4133"), bx(-.2, -.16, .4, .12, .12, .4, c), bx(.06, -.2, .4, .12, .12, .52, "#e8a04c"), bx(-.04, .08, .4, .12, .12, .36, "#f0e6d8")]; },
  };
  function ct2(x, w, z, h, c) { return bx(x - w / 2, -w / 2, z, w, w, h, c); }
  function shift(l, x, y, z) { return l.map(function (b) { b = b.slice(); b[0] += x; b[1] += y; b[2] += z; return b; }); }
  function turn(l) { return l.map(function (b) { return [b[1], b[0], b[2], b[4], b[3], b[5], b[6], b[7], b[8]]; }); }
  function model(name, x, y, z, k, flip, r) {
    var top = 0, R = function (c) { return !c ? null : typeof c === "string" ? hex(c) : c; };
    var out = MODEL[name](r || 0).map(function (b) {
      var i = flip ? 1 : 0, w = b[3 + i] * k, d = b[4 - i] * k;
      top = Math.max(top, (b[2] + b[5]) * k);
      return { x: x + b[i] * k, y: y + b[1 - i] * k, z: z + b[2] * k, w: w, d: d, h: b[5] * k, c: R(b[6]), top: R(b[7]), faces: "tlr", glow: R(b[8]) };
    });
    out.tall = top;
    return out;
  }

  /* ── Biome looks, keyed by the game's biome icon ─────────────────────── */
  var STYLE = {
    hub: { top: ["#d9d0c1", "#d3c9b9"], edge: "#bfb1a0", under: "#ab9d8c", beach: false, marker: "#d9a86c" },
    candy: { top: ["#f2a8c4", "#f5b6ce", "#fbeee6"], edge: "#f8e2d4", under: "#e999b8", layer: ["#f8e2d4", "#e999b8"], marker: "#ec94b5",
      h: function (f) { return 2 + Math.round(f * 2.2); },
      prop: function (x, y, h, r, r2) { return r < .13 ? P.lolly(x, y, h, r2) : r < .23 ? P.gumdrop(x, y, h, r2) : null; } },
    neon: { top: ["#4f5572", "#585f7e", "#4a506b"], edge: "#464c67", under: "#3b4058", beach: false, tall: true, marker: "#6f78a3",
      h: function (f) { return 2 + (f > .58 ? 1 : 0); },
      prop: function (x, y, h, r, r2, pr) { return r < .45 ? tower(x, y, h, 2 + Math.floor(r2 * 4.2), pr) : null; } },
    tundra: { top: ["#f3f6f9", "#e9f0f5"], edge: "#e2ebf1", under: "#a5cee2", beach: false, tall: true, cap: 2.4, marker: "#9ccbe2",
      h: function (f) { return 2 + Math.round(Math.pow(f, 1.2) * 6.5); },
      prop: function (x, y, h, r) { return r < .42 ? P.pine(x, y, h) : null; } },
    undead: { top: ["#9d92ab", "#a69cb3", "#968aa4"], edge: "#877b98", under: "#766a86", marker: "#9a8fa8",
      h: function (f) { return 2 + Math.round(f * 3.4); },
      prop: function (x, y, h, r) { return r < .32 ? P.deadTree(x, y, h) : r < .46 ? P.grave(x, y, h) : null; } },
    fae: { top: ["#8cc680", "#80bd77", "#97cf89"], edge: "#72ad6c", under: "#b39b83", marker: "#6fb46f",
      h: function (f) { return 1 + Math.round(f * 2.6); },
      prop: function (x, y, h, r, r2) { return r < .26 ? P.faeTree(x, y, h, r2) : r < .33 ? P.mushroom(x, y, h) : null; } },
    dinosaur: { top: ["#5f9e4f", "#6aa857", "#579447"], edge: "#4f8a42", under: "#8a6a4c", marker: "#6aa857",
      h: function (f) { return 1 + Math.round(f * 3); },
      prop: function (x, y, h, r, r2) { return r < .3 ? P.palm(x, y, h, r2, "#4f9a47", "#6db85a") : r < .36 ? P.fern(x, y, h) : null; } },
    dragon: { top: ["#5a4644", "#634d4a", "#523f3d"], edge: "#4d3b39", under: "#3f302f", beach: false, tall: true, cap: 2, marker: "#d0643e",
      h: function (f) { return 2 + Math.round(Math.pow(f, 1.3) * 6); },
      prop: function (x, y, h, r) { return r < .12 ? P.lava(x, y, h) : r < .22 ? P.spike(x, y, h) : null; } },
    dunes: { top: ["#d9c29a", "#e2cca4", "#cfb78e"], edge: "#c4aa80", under: "#a88f6a", marker: "#7fd3d0",
      h: function (f) { return 1 + Math.round(f * 2.4); },
      prop: function (x, y, h, r, r2) { return r < .14 ? P.crystal(x, y, h, r2) : null; } },
    forest: { top: ["#7db86a", "#88c273", "#74ad62"], edge: "#6aa159", under: "#9b7f60", marker: "#7db86a",
      h: function (f) { return 1 + Math.round(f * 3); },
      prop: function (x, y, h, r, r2) { return r < .24 ? P.oak(x, y, h, r2, 1) : null; } },
    frontier: { top: ["#e8b877", "#edc387", "#e1ad6a"], edge: "#d49c5c", under: "#c0864b", marker: "#e8a857",
      h: function (f) { return 1 + Math.round(f * 1.6) + (f > .7 ? 3 : 0); },
      prop: function (x, y, h, r) { return r < .14 ? P.cactus(x, y, h) : null; } },
    giantland: { top: ["#6a4c44", "#75564c", "#5e443d"], edge: "#553c35", under: "#43302b", beach: false, marker: "#3cc2b0",
      h: function (f) { return 1 + Math.round(f * 2.2); },
      prop: function (x, y, h, r, r2) { return r < .1 ? P.ember(x, y, h) : r < .22 ? P.skyIsle(x, y, h, r2) : null; } },
    pirate: { top: ["#8ccf8a", "#98d694"], edge: "#7cbf7a", under: "#c9b18a", marker: "#f0cf8a",
      h: function (f) { return 1 + Math.round(f * 1.5); },
      prop: function (x, y, h, r, r2) { return r < .2 ? P.palm(x, y, h, r2, "#4fa257", "#6fc070") : null; } },
    sandsea: { top: ["#e3a08c", "#e9ad98", "#dc9480"], edge: "#d18a77", under: "#b8735f", marker: "#e3a08c",
      h: function (f) { return 1 + Math.round(f * 2.2); },
      prop: function (x, y, h, r) { return r < .06 ? P.rock(x, y, h, "#a6614f") : null; } },
    spires: { top: ["#6cb244", "#78bd4e", "#62a53d"], edge: "#5b9838", under: "#e39a70", bands: ["#e39a70", "#ebb08e"], tall: true, marker: "#ec8a4f",
      h: function (f) { return 1 + Math.round(f * 2.6); },
      prop: function (x, y, h, r, r2) { return r < .1 ? P.hoodoo(x, y, h, r2) : r < .19 ? P.gnarl(x, y, h, r2) : null; } },
    wasteland: { top: ["#a39a88", "#aba290", "#9b927f"], edge: "#8f8674", under: "#7d7462", marker: "#a39a88",
      h: function (f) { return 1 + Math.round(f * 2.4); },
      prop: function (x, y, h, r) { return r < .1 ? P.rock(x, y, h, "#857b6a") : r < .16 ? P.shrub(x, y, h) : null; } },
  };
  Object.keys(STYLE).forEach(function (k) {
    var s = STYLE[k];
    s.top = s.top.map(hex); s.edge = hex(s.edge); s.under = hex(s.under);
    if (s.layer) s.layer = s.layer.map(hex);
    if (s.bands) s.bands = s.bands.map(hex);
  });
  var MAT = {
    deep: hex("#4a8fb8"), shallow: hex("#70b8c8"), foam: hex("#9ed5d3"), waterSide: hex("#3f80a8"),
    sand: hex("#eedcb4"), sandSide: hex("#dcc398"), path: hex("#e4be8b"),
    strata: [hex("#b39d86"), hex("#c7b194"), hex("#dcc8a2")], glass: hex("#6f7a9c"),
    moon: [hex("#eef1f8"), hex("#cdd5e6"), hex("#aab5cf")], crater: hex("#d3d9e7"),
  };
  var RAW_ENV = {
    morning: { sky: ["#9cc0e2", "#c4d4e7", "#f2d6c8", "#f9e3d2"], light: [1.03, .97, .93], tint: [255, 190, 160], tintAmt: .07, stars: 0, lamps: .12, sunA: 1, moonA: 0, sunX: .05, sunY: .3, sunCol: ["#fff3d8", "#ffd9a2", "#f4bd7e"], cloud: "#fff8f2", cloudShade: "#efd6cf", cloudA: .95 },
    day: { sky: ["#69addd", "#8fc3e6", "#c2e0ef", "#dcedf5"], light: [1, 1, 1], tint: [255, 255, 255], tintAmt: 0, stars: 0, lamps: 0, sunA: 1, moonA: 0, sunX: .86, sunY: .06, sunCol: ["#fffbe2", "#ffe8a6", "#fbd57a"], cloud: "#ffffff", cloudShade: "#dbe8f1", cloudA: 1 },
    dusk: { sky: ["#29234d", "#4e3565", "#9a5670", "#eea06c"], light: [.97, .79, .74], tint: [255, 130, 100], tintAmt: .1, stars: .3, lamps: .7, sunA: 1, moonA: 0, sunX: .96, sunY: .43, sunCol: ["#ffd8a6", "#f7a66c", "#e0845a"], cloud: "#8e5876", cloudShade: "#6c4466", cloudA: .9 },
    night: { sky: ["#060a1a", "#0d1430", "#182247", "#263158"], light: [.38, .45, .64], tint: [30, 50, 110], tintAmt: .08, stars: 1, lamps: 1, sunA: 0, moonA: 1, sunX: .97, sunY: .8, sunCol: ["#ffd8a6", "#f7a66c", "#e0845a"], cloud: "#34406a", cloudShade: "#26304f", cloudA: .75 },
  };
  var ENV = {};
  Object.keys(RAW_ENV).forEach(function (k) {
    var e = Object.assign({}, RAW_ENV[k]);
    e.sky = e.sky.map(hex); e.sunCol = e.sunCol.map(hex); e.cloud = hex(e.cloud); e.cloudShade = hex(e.cloudShade);
    ENV[k] = e;
  });
  function lerpEnv(a, b, t) {
    var o = {};
    Object.keys(b).forEach(function (k) {
      var va = a[k], vb = b[k];
      if (Array.isArray(vb)) o[k] = Array.isArray(vb[0]) ? vb.map(function (c, i) { return mix(va[i], c, t); }) : mix(va, vb, t);
      else o[k] = va + (vb - va) * t;
    });
    return o;
  }

  /* ── Island generation (pure) ────────────────────────────────────────── */
  function genWorld(regions, seed, start) {
    var rand = mulberry32(seed), prand = mulberry32(seed ^ 0x5f3759df);
    function noise(size) {
      var g = new Float32Array(size * size);
      for (var i = 0; i < g.length; i++) g[i] = rand();
      function at(i, j) { return g[((j % size + size) % size) * size + ((i % size + size) % size)]; }
      return function (x, y) {
        var xi = Math.floor(x), yi = Math.floor(y), u = x - xi, v = y - yi;
        u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
        var a = at(xi, yi), b = at(xi + 1, yi), c = at(xi, yi + 1), d = at(xi + 1, yi + 1);
        return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
      };
    }
    var n1 = noise(16), n2 = noise(16), n3 = noise(16);
    function fbm(x, y) { return n1(x / 5, y / 5) * .6 + n2(x / 2.6, y / 2.6) * .3 + n3(x / 1.3, y / 1.3) * .1; }
    var N = 28, WL = .62, FLOOR = -3, CEN = (N - 1) / 2, RAD = N / 2 - 1.9;
    var K = regions.length, SPAN = 360 / K, START = start;
    var cols = [];
    function at(x, y) { return (x < 0 || y < 0 || x >= N || y >= N) ? null : cols[x * N + y]; }
    function regionAt(deg) { var a = ((deg - START) % 360 + 360) % 360; return regions[Math.min(K - 1, Math.floor(a / SPAN))]; }

    for (var x = 0; x < N; x++) for (var y = 0; y < N; y++) {
      var dx = x - CEN, dy = y - CEN;
      var r = Math.pow(Math.pow(Math.abs(dx), 2.6) + Math.pow(Math.abs(dy), 2.6), 1 / 2.6) / RAD;
      var border = Math.min(x, y, N - 1 - x, N - 1 - y);
      var ang = Math.atan2(dx + dy, dx - dy);
      var edge = .9 + (n1(Math.cos(ang) * 1.7 + 8, Math.sin(ang) * 1.7 + 8) - .5) * .3 + (fbm(x, y) - .5) * .1;
      var coast = Math.min(edge - r, (border - 1.6) / RAD);
      var c = { x: x, y: y, h: 0, water: false, biome: "sea", props: null, propTop: 0, top: null, beach: false, path: false, foam: false, jit: .97 + rand() * .06 };
      if (coast <= 0) {
        c.water = true; c.h = coast > -.13 ? -1 : -2;
      } else {
        var deg = ang * 180 / Math.PI + (n2(x / 3 + 20, y / 3 + 20) - .5) * 30;
        var hubR = .27 + (n3(x / 2 + 5, y / 2 + 5) - .5) * .06;
        c.biome = r < hubR ? "hub" : regionAt(deg);
        var st = STYLE[c.biome], f = fbm(x, y);
        var h = c.biome === "hub" ? 3 : st.h(f);
        var cap = 1 + Math.floor(coast * RAD * (st.cap || 1.15));
        c.h = Math.max(1, Math.min(h, cap));
        c.beach = c.h === 1 && st.beach !== false;
        c.path = c.biome === "hub" && (x === 13 || x === 14 || y === 13 || y === 14);
        var arr = st.top;
        c.top = c.beach ? MAT.sand : c.path ? MAT.path : arr[Math.min(arr.length - 1, Math.floor(n3(x * .8 + 3, y * .8 + 9) * arr.length))];
      }
      cols.push(c);
    }
    cols.forEach(function (c) {
      if (c.water) c.foam = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(function (d) { var n = at(c.x + d[0], c.y + d[1]); return n && !n.water; });
    });

    cols.forEach(function (c) {
      var r1 = prand(), r2 = prand();
      if (c.water || c.beach || c.path || c.biome === "hub") return;
      c.props = STYLE[c.biome].prop(c.x, c.y, c.h, r1, r2, prand);
    });
    var portal = at(13, 15);
    if (portal && portal.biome === "hub") {
      var ph = portal.h, stone = "#cabdab";
      portal.props = [
        B(13.25, 12.25, ph, .5, .5, 2.1, stone, null, "lr"),
        B(13.46, 12.75, ph, .08, 2.5, 2.1, "#a192e2", "#b5a8ee", "tr", "#c3b8ff"),
        B(13.25, 15.25, ph, .5, .5, 2.1, stone, null, "lr"),
        B(13.15, 12.15, ph + 2.1, .7, 3.7, .45, stone, "#d9cebc"),
      ];
    }
    [[11, 12], [15, 11], [12, 16], [16, 15]].forEach(function (l) {
      var t = at(l[0], l[1]);
      if (t && t.biome === "hub" && !t.path && !t.props) t.props = P.lantern(l[0], l[1], t.h);
    });
    cols.forEach(function (c) { if (c.props) c.propTop = Math.max.apply(null, c.props.map(function (b) { return b.z + b.h; })) - c.h; });

    function centroid(b) {
      var sx = 0, sy = 0, n = 0;
      cols.forEach(function (c) { if (c.biome === b && !c.beach) { sx += c.x; sy += c.y; n++; } });
      return n ? [sx / n, sy / n] : null;
    }
    // Screen columns already holding a pin: a second pin straight below another
    // would put one leader line through the other's pin.
    var pinCols = [];
    function nearest(b, p, tall) {
      var best = null, bd = 1e9;
      cols.forEach(function (c) {
        if (c.biome !== b || c.beach) return;
        var d = Math.hypot(c.x - p[0], c.y - p[1]) - (tall && c.propTop ? Math.min(3, c.propTop) : 0);
        if (pinCols.some(function (k) { return Math.abs(c.x - c.y - k) < 1.6; })) d += 8;
        if (d < bd) { bd = d; best = c; }
      });
      return best;
    }
    // Each biome's pin sits near the middle of its slice of the ring (on a tall
    // prop close by, for the tall looks), so pins run around the island in the same
    // order as the slices and a rotation's pins stay on its own side.
    var anchors = { hub: portal ? [13.5, 14, portal.h + 2.7] : [CEN, CEN, 4] };
    pinCols.push(anchors.hub[0] - anchors.hub[1]);
    regions.forEach(function (b, i) {
      var a = (START + (i + .5) * SPAN) * Math.PI / 180, rho = RAD * .78;
      var sx = Math.cos(a) * rho, sy = Math.sin(a) * rho;
      var c = nearest(b, [CEN + (sx + sy) / 2, CEN + (sy - sx) / 2], STYLE[b].tall) || nearest(b, centroid(b) || [CEN, CEN]);
      if (!c) return;
      anchors[b] = [c.x + .5, c.y + .5, c.h + c.propTop + (c.propTop ? .3 : .15)];
      pinCols.push(c.x - c.y);
    });

    var minY = Infinity;
    cols.forEach(function (c) { minY = Math.min(minY, (c.x + c.y) / 2 - (Math.max(c.h, WL) + c.propTop) * 1.2); });
    var stars = [];
    for (var i = 0; i < 150; i++) { var s = rand(); stars.push({ x: rand(), y: rand(), s: s < .18 ? 2 : 1, big: s > .975, a: .35 + rand() * .6 }); }
    return { N: N, WL: WL, FLOOR: FLOOR, cols: cols, at: at, anchors: anchors, stars: stars, bounds: { minY: minY, maxY: N + -FLOOR * 1.2 } };
  }

  /* ── Painter ─────────────────────────────────────────────────────────── */
  // set() takes any of: world, W, H (canvas size in CSS px), u (tile half width),
  // ox, oy (screen origin), S (the box the sun, moon and clouds sit in), env.
  function painter(ctx) {
    var world = null, W = 0, H = 0, u = 10, ox = 0, oy = 0, S = { x: 0, y: 0, w: 1, h: 1 }, env = ENV.day;
    function set(o) {
      if (o.world !== undefined) world = o.world;
      if (o.W !== undefined) W = o.W;
      if (o.H !== undefined) H = o.H;
      if (o.u !== undefined) u = o.u;
      if (o.ox !== undefined) ox = o.ox;
      if (o.oy !== undefined) oy = o.oy;
      if (o.S !== undefined) S = o.S;
      if (o.env !== undefined) env = o.env;
    }
    function Pr(x, y, z) { return [ox + (x - y) * u, oy + (x + y) * u / 2 - z * u * 1.2]; }
    function lit(c, f) {
      var L = env.light, a = env.tintAmt, t = env.tint;
      return [(c[0] * L[0] * (1 - a) + t[0] * a) * f, (c[1] * L[1] * (1 - a) + t[1] * a) * f, (c[2] * L[2] * (1 - a) + t[2] * a) * f];
    }
    function glowing(c, f, g) {
      var base = lit(c, f);
      if (env.lamps <= 0) return base;
      var k = .9 + .1 * f;
      return mix(base, [g[0] * k, g[1] * k, g[2] * k], env.lamps);
    }
    function poly(pts, col) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      var s = css(col);
      ctx.fillStyle = s; ctx.strokeStyle = s;
      ctx.fill(); ctx.stroke();
    }
    function drawBox(b) {
      var x = b.x, y = b.y, z = b.z, x2 = x + b.w, y2 = y + b.d, z2 = z + b.h;
      function col(c, f) { return b.glow ? glowing(c, f, b.glow) : lit(c, f); }
      if (b.faces.indexOf("l") > -1) poly([Pr(x, y2, z), Pr(x2, y2, z), Pr(x2, y2, z2), Pr(x, y2, z2)], col(b.c, LEFT));
      if (b.faces.indexOf("r") > -1) poly([Pr(x2, y, z), Pr(x2, y2, z), Pr(x2, y2, z2), Pr(x2, y, z2)], col(b.c, RIGHT));
      if (b.faces.indexOf("t") > -1) poly([Pr(x, y, z2), Pr(x2, y, z2), Pr(x2, y2, z2), Pr(x, y2, z2)], col(b.top || b.c, 1));
    }
    function sideCol(c, z) {
      if (z < 0) return MAT.strata[Math.max(0, Math.min(2, z - world.FLOOR))];
      if (c.beach) return MAT.sandSide;
      var st = STYLE[c.biome];
      if (st.layer) return z % 2 ? st.layer[1] : st.layer[0];
      if (st.bands && z < c.h - 1) return z % 2 ? st.bands[1] : st.bands[0];
      return z === c.h - 1 ? st.edge : st.under;
    }
    function drawColumn(c) {
      var x = c.x, y = c.y, nx = world.at(x + 1, y), ny = world.at(x, y + 1), F = world.FLOOR, WL = world.WL;
      var hx = nx ? nx.h : F, hy = ny ? ny.h : F;
      for (var z = F; z < c.h; z++) {
        var above = z + 1 > WL, ao = .8 + .2 * Math.min(1, (z - F) / 8);
        if (z >= hy && (!ny || above)) poly([Pr(x, y + 1, z), Pr(x + 1, y + 1, z), Pr(x + 1, y + 1, z + 1), Pr(x, y + 1, z + 1)], lit(sideCol(c, z), LEFT * ao));
        if (z >= hx && (!nx || above)) poly([Pr(x + 1, y, z), Pr(x + 1, y + 1, z), Pr(x + 1, y + 1, z + 1), Pr(x + 1, y, z + 1)], lit(sideCol(c, z), RIGHT * ao));
      }
      if (c.water) {
        if (!ny) poly([Pr(x, y + 1, c.h), Pr(x + 1, y + 1, c.h), Pr(x + 1, y + 1, WL), Pr(x, y + 1, WL)], lit(MAT.waterSide, LEFT));
        if (!nx) poly([Pr(x + 1, y, c.h), Pr(x + 1, y + 1, c.h), Pr(x + 1, y + 1, WL), Pr(x + 1, y, WL)], lit(MAT.waterSide, RIGHT));
        var wc = c.foam ? MAT.foam : c.h === -1 ? MAT.shallow : MAT.deep;
        poly([Pr(x, y, WL), Pr(x + 1, y, WL), Pr(x + 1, y + 1, WL), Pr(x, y + 1, WL)], lit(wc, c.jit));
      } else {
        poly([Pr(x, y, c.h), Pr(x + 1, y, c.h), Pr(x + 1, y + 1, c.h), Pr(x, y + 1, c.h)], lit(c.top, c.jit));
      }
    }
    function drawIsland() {
      var N = world.N;
      ctx.lineWidth = .7; ctx.lineJoin = "round";
      for (var s = 0; s <= 2 * (N - 1); s++) {
        for (var x = Math.max(0, s - N + 1); x <= Math.min(s, N - 1); x++) {
          var c = world.cols[x * N + (s - x)];
          drawColumn(c);
          if (!c.props) continue;
          c.props.forEach(drawBox);
          if (c.props.win) c.props.win.forEach(function (w) {
            var glass = lit(MAT.glass, w.f);
            poly(w.q.map(function (p) { return Pr(p[0], p[1], p[2]); }), w.lit && env.lamps > 0 ? mix(glass, w.lamp, env.lamps) : glass);
          });
        }
      }
    }
    function cubeAt(cx, cy, s, cc, a) {
      ctx.globalAlpha = a;
      var hh = s / 2, ch = s * 1.2;
      poly([[cx, cy - hh], [cx + s, cy], [cx, cy + hh], [cx - s, cy]], cc[0]);
      poly([[cx - s, cy], [cx, cy + hh], [cx, cy + hh + ch], [cx - s, cy + ch]], cc[1]);
      poly([[cx, cy + hh], [cx + s, cy], [cx + s, cy + ch], [cx, cy + hh + ch]], cc[2]);
      ctx.globalAlpha = 1;
    }
    var CLOUDS = [
      { fx: .02, fy: .1, k: 1, shape: ["   ####   ", " ######## ", "##########"] },
      { fx: .62, fy: .02, k: .8, shape: ["  ###  ", "#######"] },
      { fx: .34, fy: .2, k: .65, shape: [" ### ", "#####"] },
    ];
    function drawSky() {
      var g = ctx.createLinearGradient(0, 0, 0, H), stops = [0, .5, .8, 1];
      env.sky.forEach(function (c, i) { g.addColorStop(stops[i], css(c)); });
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      if (env.stars > .01) {
        world.stars.forEach(function (s) {
          ctx.fillStyle = "rgba(255,250,238," + (s.a * env.stars).toFixed(3) + ")";
          var px = Math.round(s.x * W), py = Math.round(s.y * H * .78);
          if (s.big) { ctx.fillRect(px - 2, py, 5, 1.5); ctx.fillRect(px, py - 2, 1.5, 5); }
          else ctx.fillRect(px, py, s.s, s.s);
        });
      }
      var sz = Math.max(9, Math.min(24, S.w * .028));
      if (env.sunA > .01) cubeAt(S.x + S.w * env.sunX, S.y + S.h * env.sunY, sz, env.sunCol, env.sunA);
      if (env.moonA > .01) {
        var mx = S.x + S.w * .84, my = S.y + S.h * .06, d = sz * .22;
        cubeAt(mx, my, sz * .9, MAT.moon, env.moonA);
        ctx.globalAlpha = env.moonA;
        poly([[mx - sz * .3, my - d / 2], [mx - sz * .3 + d, my], [mx - sz * .3, my + d / 2], [mx - sz * .3 - d, my]], MAT.crater);
        poly([[mx + sz * .28, my + sz * .05 - d / 3], [mx + sz * .28 + d * .7, my + sz * .05], [mx + sz * .28, my + sz * .05 + d / 3], [mx + sz * .28 - d * .7, my + sz * .05]], MAT.crater);
        ctx.globalAlpha = 1;
      }
      var bu = Math.max(4, Math.round(S.w * .011));
      ctx.globalAlpha = env.cloudA;
      CLOUDS.forEach(function (cl) {
        var x0 = Math.round(S.x + S.w * cl.fx), y0 = Math.round(S.y + S.h * cl.fy), b = Math.max(3, Math.round(bu * cl.k)), last = cl.shape.length - 1;
        [false, true].forEach(function (shade) {
          ctx.beginPath();
          cl.shape.forEach(function (row, r) {
            if ((r === last) !== shade) return;
            for (var i = 0; i < row.length; i++) if (row[i] === "#") ctx.rect(x0 + i * b, y0 + r * b, b, b);
          });
          ctx.fillStyle = css(shade ? env.cloudShade : env.cloud);
          ctx.fill();
        });
      });
      ctx.globalAlpha = 1;
    }
    return { set: set, project: Pr, lit: lit, poly: poly, box: drawBox, cube: cubeAt, sky: drawSky, island: drawIsland };
  }

  window.BTTVoxel = {
    hex: hex, mix: mix, css: css, rng: mulberry32, hash: hashStr,
    LEFT: LEFT, RIGHT: RIGHT, B: B, P: P, MODEL: MODEL, model: model, STYLE: STYLE, MAT: MAT, ENV: ENV, lerpEnv: lerpEnv,
    genWorld: genWorld, painter: painter,
  };
})();
