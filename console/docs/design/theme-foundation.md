# Dashboard appearance

The dashboard supports Light, Dark and System appearance. The topbar sun/moon
button switches modes; Settings → Console preferences → Appearance also offers
System. The selection is stored under `pulserill-theme`, survives reloads and
syncs between tabs. System follows operating-system appearance until an explicit
mode is selected. Unavailable browser storage leaves an in-memory preference.

`src/styles/tokens.css` is the authoritative palette, typography, spacing and
geometry source. The component and page styles consume these tokens. Keep new
dashboard colors out of component CSS and JavaScript. Login has its own
stylesheets, `login-base.css` and `login.css`.

Dark canvas, cards, secondary surfaces and navigation are neutral grayscale:
`#171717`, `#202020`, `#292929`, `#1c1c1c`. Dark primary actions use an off-white
background and a separate `--pr-on-accent` text token. Status and chart colors
remain distinct and readable. Canvas charts read the same CSS series/axis/grid
tokens as their legends and repaint when appearance changes.

Login, MFA and recovery keep their own presentation in both themes.

Browser coverage: `tests/browser/theme.spec.ts` exercises every dashboard route,
grayscale surfaces, dialog contrast, keyboard switching, mobile overflow and
drawers, reload persistence, system changes, cross-tab synchronization, blocked
storage and actual canvas pixels when changing themes. Existing foundation
checks cover populated/empty layouts and Login isolation. Optional screenshots
are captured using `PULSERILL_SCREENSHOT_DIR`.
