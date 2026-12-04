// Runs before first paint to avoid a light/dark flash.
(function () {
  var saved = null;
  try { saved = localStorage.getItem("pc-theme"); } catch (e) { /* storage blocked */ }
  var dark = saved ? saved === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
