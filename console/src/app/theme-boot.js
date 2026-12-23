// Runs in <head> before the first paint (a classic script, so the CSP's
// script-src 'self' allows it): applies the stored theme exactly as
// app/theme.tsx does, so dark and system-dark users never see a light frame.
// vite.config.ts emits it as a hashed asset and adds the tag to index.html.
(function () {
  var preference = null;
  try {
    preference = localStorage.getItem("pulserill-theme");
  } catch {
    // Storage unavailable: follow the system, like theme.tsx.
  }
  var dark =
    preference === "dark" ||
    (preference !== "light" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
