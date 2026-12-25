# Console UI rules

Standing rules for every Console screen, desktop and mobile. Login keeps its layout and artwork, but takes its colours from the same tokens, so it follows the light and dark themes and shares the dashboard's accent.

## Visual over text

- Answer "is anything wrong?" with an icon, a tone and a few words, then compact chips. A chip is an icon plus one to three words (`5.6% errors`, `No heartbeat`). The Overview headline is the reference: `lib/health.ts` returns the reasons as `parts`, and the page renders one `.reason-chip` for each.
- Keep the full sentence for screen readers in visually hidden text (`.sr-only`), and mark the chips `aria-hidden`, so nothing is read twice.
- Prefer a bar, a strip, a dot or a number over a sentence. Copy is short and plain.
- Never state a fact the page doesn't know. A count that failed to load is unknown, not zero: `health()` takes `undefined` for it and shows a "Couldn't load requests" chip instead of "No requests" or "No errors". Label percentages for what they measure ("96% of checks healthy", not "uptime"): `checkShare()` counts Idle as fine, leaves checks with no heartbeat out, and returns no figure when nothing reported. Show a health status of `Unknown` as "No heartbeat" (`healthLabel()` in `lib/labels.ts`; `Status` does this), and reason codes through `reasonLabel()`, never `replaceAll("_", " ")`.
- Unknown never looks healthy. The green tone means every service in scope reports a Healthy or Idle heartbeat and errors stay under 1%. When any service has no heartbeat, the Overview headline is neutral and says so ("2 of 3 services healthy · 1 has no heartbeat", "Requests are arriving · no heartbeat yet"), even while requests arrive; Down, Degraded and Elevated errors still take precedence. No heartbeat is neutral wherever it is drawn: `Status`, the health bar, availability and status strips.

## One colour scheme, semantic tokens

- Status colour comes only from the semantic tokens in `styles/tokens.css`: `--pr-ok`, `--pr-warn`, `--pr-error`, `--pr-neutral` and `--pr-info`, each with a `-soft` fill. They mean the same in light and dark mode. Never hard-code a hex colour in a component.
- Use the `.tone-*` classes (`tone-ok`, `tone-warn`, `tone-error`, `tone-neutral`, `tone-info`; health names such as `tone-down` map onto them) or `.status` badges. Don't add new status colours.
- Every ink token must read at 4.5:1 on the surface and on its own soft fill. Form-control edges (inputs, textareas, search, `Select`, date-range fields, checkboxes) use `--pr-control-border` (3:1); placeholders use `--pr-muted` at full opacity. Text never sits on a chart series fill: no ink passes on every series colour. A chart's series take the five `--pr-chart-*` colours in turn and then repeat them with another line pattern, in the legend and tooltip too, so colour is never the only difference. `tests/tokens.test.ts` checks these pairs in both themes. `tests/browser/visual.spec.ts` runs axe on Overview and Traces in both themes. Fix contrast in the tokens, never page by page.

## No browser-native UI

- Dropdowns use `components/select.tsx`. Confirmations use `Dialog` from `components/ui.tsx` (focus trap with `containFocus`, Esc closes, focus goes back to the trigger). Feedback uses toasts.
- Never call `window.confirm`, `alert` or `prompt`, and never use a native `<select>`.
- Forms use `Form` from `components/form.tsx`: it sets `noValidate`, checks the same constraints on submit, marks each failing field with `aria-invalid`, writes a short message under it and focuses the first one. Give a `pattern` a `data-format` sentence that says what is expected.
- Label a control with `Field` (or `CheckField` for a checkbox with a hint) from the same file. The hint and any error sit outside the label and describe the control through `aria-describedby`, so they never become part of its name. Don't wrap a hint in a `<label>` by hand.
- Edit a structured value (a list of queues, labels with their values) with `StructuredField` and `ListField` from `components/structured.tsx`: one field per part, each checked on its own, with "Edit as JSON" for pasting a whole reviewed contract. Show it as names and values, never as a JSON dump.
- On a touch screen every control is at least 44 px high (`--pr-touch`). One `(pointer: coarse)` rule in `styles/components.css` covers them all.
- Dates and times use `DateTimeRange` from `components/date-range.tsx` (a keyboard-usable calendar grid plus 24-hour time fields), never `type="datetime-local"`, `date` or `time`. Show a level with a div bar and `role="meter"` (`.usage-meter`), never `<meter>`.
- Checkboxes and radios are drawn by `styles/base.css` (`appearance: none`, tick and indeterminate states, both themes); number fields have no spin buttons.
- Never put a `title` attribute on a DOM element or a `Link`. Use `components/tooltip.tsx`, or drop the hint when the text is already visible. A tooltip opens on hover, on keyboard focus and on tap, closes on Esc, and is linked with `aria-describedby`. Pass `focusable` when the trigger isn't interactive, and `describe={false}` when the trigger is already named by the same text. On touch, a tap on a named button or link runs it and doesn't pop the tooltip.
- `tests/native-ui.test.ts` scans `src/**/*.tsx` and fails on any of these, including date and time inputs, `<meter>` and a `<form>` without `noValidate`. An allow-list entry needs a written reason.

## Charts

- Draw a time series with `components/metric-chart.tsx`. A time without data is a gap, never zero, and a value between two gaps is drawn as a point.
- Dragging over a chart with the mouse writes `from` and `to` to the URL, so it zooms every chart of the page, Back undoes it and a reload keeps it. A drag shorter than one bucket is a slip and does nothing; touch only inspects. The "Custom range" dialog is the keyboard way to the same result.
- An error rate has no value where nothing was requested (`errorRates()` in `lib/metrics.ts`). Read both counters with `aggregate=all` when it covers several services: one line keeps fine slots, however many services there are.
- `.chart-row` puts small charts side by side and stacks them on a phone.

## Nothing moves while a page loads

- A page keeps its place while its answers arrive: a placeholder is as tall as what replaces it (`.chart-panel .skeleton`), a line that gets chips later has their height from the start, and a table shows a column whose values come later with a dash. When the height of a section isn't known yet, show nothing below it.
- The Overview lists at most ten services, those with a problem first (`problemsFirst()` in `lib/health.ts`), and says how many there are beside "All services".

## Secrets

- Secret-like attribute values (authorization, cookies, passwords, tokens, API keys, secret URL parameters) are masked by default behind a per-row Reveal toggle (`isSecretKey` and `maskAttribute` in `lib/attributes.ts`), and Copy as JSON always copies the masks.
- Secrets inside free-text values (command arguments, `db.statement`, `exception.message`) are not looked for in the Console; ingest-side redaction covers those.

## Feedback: toasts or inline

- Transient results (saved, copied, deleted, a failed one-off action) go through `useToast()`. Toasts sit top right on desktop (bottom right while a modal dialog is open, so they never cover its header) and at the bottom on mobile, with a tone colour and an icon. Success and info dismiss themselves. Errors stay until dismissed. Repeats merge into one toast. The region is `aria-live`. The channel covers Login too, so a change that signs the operator out (password change, signing out everywhere) is confirmed there, with `sessionEnded()`. Everything else a session reported, or still reports after its end, is dropped with it.
- A rejected or failed change (save, create, revoke, sign out) raises an error toast: `useAction` does this for every `run`, and forms that call `mutate` directly do the same. The form stays open with its input, so it can be corrected and resubmitted.
- Persistent states stay inline: a section that failed to load (with its "Try again" button, plain text from `lib/errors.ts` and the raw message behind a small Details disclosure) and form field validation that the form checks itself.

## Motion

- Anything that opens, closes or slides animates. Drawers slide. Popovers, menus, tooltips and dialogs fade and scale slightly; a dialog closed from its own close button, Esc or backdrop also plays a short exit. Tabs move one sliding indicator and the panel under them fades in. Panels such as More filters animate on the way in and on the way out.
- Durations come from `--pr-duration-fast` (150 ms), `--pr-duration` (200 ms) and `--pr-duration-slow` (250 ms), with `--pr-ease-out`. Animate `transform` and `opacity` only.
- `prefers-reduced-motion: reduce` turns every transition and animation off globally (`styles/base.css`). No decorative or looping motion beyond loading indicators.

## Focus

- Clicking into a field shows a quiet accent border with no ring, on Login too. Reaching it with the keyboard shows the clear ring (`lib/modality.ts` sets `data-modality` on `<html>`). Buttons and links keep the global `:focus-visible` outline. Never remove focus styles without a visible replacement.

## Tabs

- `SectionNavigation` with a matching `SectionPanel` (same `id`) follows the WAI-ARIA tabs pattern: `tablist`, `tab` with `aria-selected` and a roving tabindex, `tabpanel`. Arrow keys, Home and End move between tabs and select them. Below 760 px the same choice is a `Select`.

## Clean, not cluttered

- Every widget must answer a real question for the person looking at the page. If it doesn't, propose removing it instead of styling it.
- State that changes with every stream signal belongs in `useLive()`, read only by what shows it. `useScope()` re-renders the whole page when it changes, so keep such state out of it.
- `Table` renders either a table or, on phones, cards; use `useNarrow()` when content itself differs by layout instead of rendering both and hiding one.
- Reuse what exists: `Panel`, `Status`, `Empty`, `DataState`, `Dialog`, `Select`, `Tooltip` and toasts. Add a runtime dependency only when the design system lacks the primitive, and report its bundle cost.
