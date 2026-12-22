/* Blocking, same-origin head script: apply appearance before React and its styles load. */
(function () {
  var mode = "system";
  try {
    var saved = window.localStorage.getItem("academiccloud.theme");
    if (saved === "light" || saved === "dark") mode = saved;
  } catch (_) { /* Storage is optional. */ }
  var dark = false;
  try { dark = window.matchMedia("(prefers-color-scheme: dark)").matches; } catch (_) { /* Older browser: light. */ }
  document.documentElement.setAttribute("data-theme-mode", mode);
  document.documentElement.setAttribute("data-theme", mode === "system" ? dark ? "dark" : "light" : mode);
}());
