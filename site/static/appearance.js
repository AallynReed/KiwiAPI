/* ===========================================================================
   appearance.js - the navbar's Appearance menu, on every page.

   Three choices, each kept in a first-party cookie the server reads for the first
   paint (native/kiwi-server/src/web/pages.rs), so the right look arrives
   without a flash:
     btt_design  voxel | classic         (switching reloads the page)
     btt_theme   auto | light | dark     (new design; applied live)
     btt_land    a season or event       (new design; no cookie = automatic)
   On auto the palette follows Trove time. Whenever html[data-vx-tod] changes,
   "btt-tod-changed" fires on document, and "btt-land-changed" does the same
   for html[data-vx-land].
   Nothing is sent anywhere. window.BTTAppearance lets the homepage's own theme
   control and the design-feedback prompt share the same setters.
   ========================================================================== */
(function () {
  "use strict";

  var YEAR = 31536000;
  var THEMES = ["auto", "light", "dark"];

  function getCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? m[1] : "";
  }
  function setCookie(name, value) {
    document.cookie = name + "=" + value + "; Path=/; Max-Age=" + YEAR + "; SameSite=Lax" +
      (location.protocol === "https:" ? "; Secure" : "");
  }
  function theme() {
    var t = getCookie("btt_theme");
    return THEMES.indexOf(t) > -1 ? t : "auto";
  }
  function design() {
    return getCookie("btt_design") === "classic" ? "classic" : "voxel";
  }

  function landOption(v) {
    var o = null;
    document.querySelectorAll("select[data-btt-land] option").forEach(function (i) { if (i.value === v) o = i; });
    return o;
  }

  function sync() {
    var t = theme(), d = design(), l = getCookie("btt_land");
    document.querySelectorAll("select[data-btt-land]").forEach(function (s) { s.value = landOption(l) ? l : "auto"; });
    document.querySelectorAll("input[data-btt-theme]").forEach(function (i) { i.checked = i.value === t; });
    document.querySelectorAll("input[data-btt-design]").forEach(function (i) { i.checked = i.value === d; });
  }
  function setTheme(t) {
    if (THEMES.indexOf(t) < 0) return;
    setCookie("btt_theme", t);
    sync();
    document.dispatchEvent(new CustomEvent("btt-theme-changed", { detail: { theme: t } }));
    applyTod();
  }
  function wantedTod() {
    var t = theme();
    if (t !== "auto") return t === "light" ? "day" : "night";
    var h = new Date(Date.now() - 11 * 3600e3).getUTCHours();
    return h >= 5 && h < 9 ? "morning" : h >= 9 && h < 17 ? "day" : h >= 17 && h < 20 ? "dusk" : "night";
  }
  function tintBrowser() {
    var meta = document.querySelector('meta[name="theme-color"]');
    var sky = getComputedStyle(document.documentElement).getPropertyValue("--vx-sky-1").trim();
    if (meta && sky && document.documentElement.dataset.vxTod) meta.content = sky;
  }
  function applyTod() {
    var root = document.documentElement, tod = wantedTod();
    if (!root.dataset.vxTod || root.dataset.vxTod === tod) return;
    root.dataset.vxTod = tod;
    tintBrowser();
    document.dispatchEvent(new CustomEvent("btt-tod-changed", { detail: { tod: tod } }));
  }
  function setLand(v) {
    var o = landOption(v), root = document.documentElement;
    if (!o) return;
    if (v === "auto") document.cookie = "btt_land=; Path=/; Max-Age=0; SameSite=Lax";
    else setCookie("btt_land", v);
    var land = o.getAttribute("data-land") || v;
    if (root.dataset.vxLand === land) return;
    root.dataset.vxLand = land;
    document.dispatchEvent(new CustomEvent("btt-land-changed"));
  }
  function setDesign(d) {
    if (d !== "voxel" && d !== "classic") return;
    setCookie("btt_design", d);
    location.reload();
  }

  window.BTTAppearance = { theme: theme, design: design, setTheme: setTheme, setDesign: setDesign };

  function init() {
    document.addEventListener("change", function (e) {
      var i = e.target;
      if (i && i.matches && i.matches("select[data-btt-land]")) return setLand(i.value);
      if (!i || i.type !== "radio" || !i.checked) return;
      if (i.hasAttribute("data-btt-theme")) setTheme(i.value);
      else if (i.hasAttribute("data-btt-design")) setDesign(i.value);
    });
    sync();
    setInterval(applyTod, 30e3);
    tintBrowser();

    var trigger = document.getElementById("nav-appearance-trigger");
    var panel = document.getElementById("nav-appearance-panel");
    if (!trigger || !panel) return;
    function setOpen(open, refocus) {
      panel.hidden = !open;
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) {
        var first = panel.querySelector("select, input:checked") || panel.querySelector("input");
        if (first) first.focus();
      } else if (refocus) {
        trigger.focus();
      }
    }
    trigger.addEventListener("click", function () { setOpen(panel.hidden, false); });
    document.addEventListener("click", function (e) {
      if (!panel.hidden && !e.target.closest("#nav-appearance")) setOpen(false, false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !panel.hidden) setOpen(false, true);
    });
    panel.addEventListener("focusout", function (e) {
      if (e.relatedTarget && !e.relatedTarget.closest("#nav-appearance")) setOpen(false, false);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
