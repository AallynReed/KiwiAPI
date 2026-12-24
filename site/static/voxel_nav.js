/* ===========================================================================
   voxel_nav.js - the new design's navbar (templates/partials/navbar_voxel.html).

   The five section buttons open their page list: a menu under the bar on wide
   screens, a sheet above the bottom bar below 1100px. One thing is open at a
   time, and Escape or a press outside closes it.
   ========================================================================== */
(function () {
  "use strict";

  function init() {
    var bar = document.querySelector(".navbar");
    var list = document.getElementById("nav-sections");
    if (!bar || !list) return;
    var narrow = window.matchMedia("(max-width: 1099.98px)");
    var buttons = Array.prototype.slice.call(list.querySelectorAll(".nav-section-btn"));
    var more = document.getElementById("nav-more");
    var utility = document.getElementById("nav-utility");
    var open = null;

    function panelOf(btn) { return document.getElementById(btn.getAttribute("aria-controls")); }

    function place(btn, panel) {
      panel.style.removeProperty("--shift");
      if (narrow.matches) return;
      var over = panel.getBoundingClientRect().right + 16 - document.documentElement.clientWidth;
      if (over > 0) panel.style.setProperty("--shift", -over + "px");
    }
    function close(refocus) {
      if (!open) return;
      var btn = open;
      open = null;
      btn.setAttribute("aria-expanded", "false");
      if (btn === more) utility.classList.remove("is-open");
      else panelOf(btn).hidden = true;
      document.body.classList.remove("nav-open");
      if (refocus) btn.focus();
    }
    function show(btn) {
      close(false);
      open = btn;
      btn.setAttribute("aria-expanded", "true");
      if (btn === more) utility.classList.add("is-open");
      else { var p = panelOf(btn); p.hidden = false; place(btn, p); }
      document.body.classList.add("nav-open");
    }
    function links(btn) {
      return Array.prototype.slice.call((btn === more ? utility : panelOf(btn)).querySelectorAll("a, button, input"))
        .filter(function (el) { return el.offsetParent; });
    }

    buttons.concat(more ? [more] : []).forEach(function (btn) {
      btn.addEventListener("click", function () { if (open === btn) close(false); else show(btn); });
      btn.addEventListener("keydown", function (e) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          if (open !== btn) show(btn);
          var first = links(btn)[0];
          if (first) first.focus();
        }
      });
    });
    list.addEventListener("keydown", function (e) {
      if (!open || open === more || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      var l = links(open), i = l.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      l[(i + (e.key === "ArrowDown" ? 1 : l.length - 1)) % l.length].focus();
    });
    document.addEventListener("click", function (e) {
      if (!open) return;
      var inside = open === more ? e.target.closest(".nav-more-wrap") : e.target.closest(".nav-section");
      if (!inside) close(false);
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && open) close(true); });
    bar.addEventListener("focusout", function (e) {
      if (!open || !e.relatedTarget) return;
      var box = open === more ? open.closest(".nav-more-wrap") : open.closest(".nav-section");
      if (!box.contains(e.relatedTarget)) close(false);
    });
    narrow.addEventListener("change", function () { close(false); });

    function onScroll() { bar.classList.toggle("scrolled", window.scrollY > 12); }
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
