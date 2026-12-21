/* shared/js/theme-toggle.js — dark-first theme toggle.
   SINGLE SOURCE OF TRUTH. Canonical source: projects-hub/index.html, 2026-11-27.
   Dark is the default; light paper applies only when picked, persists via
   localStorage. Configure with data-storage-key on the <script> tag
   (default "casuconsulto-theme", the site-wide shared key).
   Do not edit copies in individual properties — edit here, run shared/sync-shared.py, redeploy. */
/* theme toggle — dark is the default; the light paper variant applies
   only when picked here, and the choice persists across visits and is
   shared with the infra page (same stored key, read in the head). */
(function(){
  var btn = document.getElementById("themeToggle");
  if (!btn) return;
  function sync(){
    var light = document.documentElement.getAttribute("data-theme") === "light";
    btn.setAttribute("aria-pressed", light ? "true" : "false");
    btn.textContent = light ? "◐ dark" : "◐ paper";
  }
  btn.addEventListener("click", function(){
    var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    try { window.localStorage.setItem((document.currentScript && document.currentScript.getAttribute("data-storage-key")) || window.DIRECTION04_THEME_KEY || "casuconsulto-theme", next); } catch(e){}
    sync();
  });
  sync();
})();
