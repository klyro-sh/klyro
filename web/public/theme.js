// Applies the owner's stored theme before first paint. The page's policy allows
// only same-origin scripts, so this is a file, not an inline script. Only "light"
// and "dark" set data-theme; anything else follows the OS. web/src/theme.ts does
// the rest once the app loads.
(function () {
  try {
    var theme = localStorage.getItem("klyro.theme");
    if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
  } catch (_) {
    // Storage is off: follow the OS.
  }
})();
