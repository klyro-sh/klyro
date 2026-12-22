# Klyro's web design

The web app (`web/`) is a tool the owner reads many times a day. It should look calm and quiet, and the design rules below set that look. The tokens, type sizes and components described after them are what the app uses today, until klyro-sh/klyro#448 (colours, type, font) and klyro-sh/klyro#449 (components) change them. Status comes from words as well as colour, never from colour alone.

## Design rules

Views follow these rules as their tickets in klyro-sh/klyro#446 land, so today's pages do not all do so yet.

- **Say what is true, then what to do.** A heading is the answer, not a label: "3 need you", "One check fails, 18 pass".
- **One main thing per screen.** Each screen has one primary button, and its label says what happens: "Sign and merge", not "Submit".
- **List and detail.** Choosing something opens it beside its list. On a phone it opens as its own screen with Back.
- **Plain words first.** Titles and short track names come first. Refs, commands and ids are one step away, and never repeated on each card.
- **Colour means something.** Yellow is Klyro and "you are here". The needs-you colour marks what waits for the owner. Red means broken. Every state is also in words.
- **Quiet layout.** Rows with thin dividers. Boxes only for something to act on. No pill badges, no decoration.
- **The phone is the whole app.** Every action works there, with touch targets of at least 44px. What must stay on the Mac says so.
- **Nothing gets lost.** Each action, confirmation, passkey rule and CLI command of today's portal stays.

## Tokens

Every design value lives in one file, [`web/src/tokens.css`](../web/src/tokens.css), as a CSS custom property on `:root`. `web/src/main.tsx` imports it before `styles.css`. Add a token there before you use a new value anywhere else.

The page `/design` shows every token in both themes: its name, a live sample, and its light and dark values, read from `tokens.css` itself. It is not in the header nav. A new token needs its `.sample--<name>` rule in [`web/src/views/design.css`](../web/src/views/design.css) unless it is a layer, and `web/src/views/Design.test.tsx` names any that lacks one. The page also shows every component that [`web/src/components/index.ts`](../web/src/components/index.ts) exports, in each of its states, generated from the index: a new export needs its entry in `DEMOS` (or, for a helper or hook another demo shows, `SHOWN_WITH`) in [`web/src/views/design-components.tsx`](../web/src/views/design-components.tsx), and `web/src/views/design-components.test.tsx` names any that lacks one.

### Colour

| Token | Use |
| --- | --- |
| `--bg` | The page behind everything; also inset areas inside a panel (columns, code blocks). |
| `--panel` | Cards, tables, forms, menus, dialogs, inputs. |
| `--text` | Body text. |
| `--muted` | Secondary text: meta lines, labels, hints, inactive nav. |
| `--line` | Dividers and the borders of panels. Not for controls. |
| `--control-edge` | The borders of `input`, `select`, `textarea`, and the toggle's track when off. |
| `--accent`, `--accent-text`, `--accent-soft` | Links, primary buttons, the current item, the focus outline; text on an accent fill; a tinted background with accent text. |
| `--good`, `--good-soft` | Done, passing, running. |
| `--warn`, `--warn-soft` | Waiting on someone, needs a look. |
| `--bad`, `--bad-soft` | Failed, stalled, refused. |
| `--knob` | The toggle's knob. |
| `--term-bg`, `--term-fg` | The session terminal's background and text. |
| `--backdrop` | Behind a modal dialog. |

### Spacing

`--space-1` (2px) · `--space-2` (4px) · `--space-3` (6px) · `--space-4` (8px) · `--space-5` (12px) · `--space-6` (16px) · `--space-7` (20px) · `--space-8` (32px), at the 15px root size. Use 1 to 3 inside small things (badges, chips, a nav pill), 4 to 6 inside panels and between rows, 7 and 8 between sections. A value off the scale is `calc()` of tokens, such as `calc(var(--space-8) * 1.5)`.

### Type

- `--font-sans` for everything; `--font-mono` for code, refs, logs and the terminal.
- `--text-xs` (11px): badges, flags, section labels. `--text-sm` (13px): meta lines, tables, small buttons, code, the terminal. `--text-md` (15px): body, the root size. `--text-lg` (17px): section headings. `--text-xl` (22px): the page heading.

### Radius, elevation, layers

- `--radius-sm` (6px): buttons, inputs, small boxes. `--radius` (10px): cards, tables, the terminal. `--radius-lg` (14px): large surfaces such as a sheet. `--radius-full`: pills and dots.
- `--shadow-1`: a surface raised a little: the `Menu` panel. `--shadow-2`: a surface over the page: the `Dialog` and each `Toast`.
- `--z-base`, `--z-sticky` (menus and sticky bars: the card menu and the `Menu` panel), `--z-dialog` (the `Dialog`), `--z-toast` (the `Toast` region). Never a bare number. A `--z-*` orders only surfaces outside the top layer: an open modal `Dialog` and a `Menu` shown with `showPopover()` sit in the top layer above every z-index, so toasts sit under an open modal Dialog.

## Themes

1. Settings > General has an Appearance group: System, Light or Dark. The choice is kept in this browser's `localStorage` under `klyro.theme` (`system`, `light` or `dark`); a missing or unknown value, or storage that throws, means System. Each origin keeps its own, so the Tailscale page may differ from the localhost one.
2. Light and Dark set `data-theme="light"` or `data-theme="dark"` on `<html>`; System sets none. `tokens.css` holds the light set on `:root` and the dark set twice, under `:root[data-theme="dark"]` and under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }`. Keep the two dark blocks equal: a test checks it. `color-scheme` follows (`light dark` on System).
3. No flash: the page's Content-Security-Policy allows only same-origin scripts, so [`web/public/theme.js`](../web/public/theme.js), a plain script loaded first in `web/index.html`'s `<head>`, applies the stored choice before any stylesheet or module script. The build checks the order in `dist/ui/index.html`.
4. [`web/src/theme.ts`](../web/src/theme.ts) is the one place for theme logic: `getTheme()`, `setTheme(choice)`, `appliedTheme()` and `onThemeChange(callback)`. The Appearance group, the header logo (`logo-dark.png` on a dark theme) and the live terminal (which recolours in place) use it. A component that reads a token from script reads it with `getComputedStyle` and follows `onThemeChange`.
5. Both themes meet WCAG AA, and a test computes it from `tokens.css`: 4.5:1 for text (`--text`, `--muted`, `--accent`, `--good`, `--warn`, `--bad` on `--bg` and `--panel`; each colour on its `-soft` pair; `--term-fg` on `--term-bg`; `--accent-text` on `--accent`), and 3:1 for controls (`--control-edge` on `--panel` and `--bg`, `--knob` on the toggle's track off and on, the `--accent` focus outline on `--bg` and `--panel`). A colour change that fails is refused by the test.

## The literal rule

6. Outside `web/src/tokens.css`, no stylesheet under `web/src/` holds a colour literal (`#hex`, `rgb(`, `rgba(`, `hsl(`, `hsla(`, or a CSS named colour; `transparent`, `currentColor` and `inherit` are fine). `font-size`, the size in the `font` shorthand, `padding*`, `margin*`, `gap`, `row-gap`, `column-gap`, `border-radius`, `box-shadow` and `z-index` take only `var(--…)`, `calc()` of tokens, `0`, `auto`, `inherit` or `none`. Layout sizes (`width`, `height`, `max-width`, `min-height`, `vh` and `%` values, border widths, `line-height`) may stay literal. No component sets a colour or size in a `style` attribute. One exception: `Menu` writes `element.style.setProperty("top" | "left", px)` with the coordinates `placePopover` computes, and nothing else. `test/design.test.ts` enforces all of it and names the file, line and property it refuses.

## Checks in CI

7. `./zuke webcheck` ([`web/e2e/check.ts`](../web/e2e/check.ts)) opens every view the header links to, and `/design`, in a real browser and fails on what the source checks above cannot see. It builds the app, then serves `dist/ui` and the API in-process through Playwright's request routing, so it binds no port and reaches no network. CI runs it in its own Linux job, "Web checks (layout and accessibility)"; it is not part of `./zuke`.
8. It checks each view the header's `nav[aria-label="Views"]` links to, and `/design`, in the light and dark themes (from the browser's colour scheme, the System path), at 360, 768 and 1280px wide and 900px tall, after fonts load. Each failure is one line, `<path> <theme> <width> <check> <selector> <detail>`, for these checks: `page-scroll` (the page scrolls sideways), `escapes` (an element outside any clipping box goes past the page's edge), `clipped` (a box with `overflow-x: hidden` or `clip` hides content, unless it ends the text with an ellipsis), `overlap` (two links, buttons or fields cross), `axe` (an axe-core WCAG 2.0/2.1 A or AA violation, colour contrast included) and `console` (an uncaught error or a `console.error`). Before the views, a self-test page (`web/e2e/broken.*`) breaks each rule on purpose, and the run fails if a check does not fire. It also loads `/now` at 1280px in both themes and fails if the header's links, its text or its items take a second line (`header-wrap`, never allowlisted).
9. It needs Google Chrome installed (`WEBCHECK_CHROME_CHANNEL` picks another channel, such as `chrome-beta`); it downloads no browser. A worker's sandbox may not start Chrome: the CI job is then the proof.
10. A view that makes a new GET on load needs a fixture in [`web/e2e/fixtures.ts`](../web/e2e/fixtures.ts), keyed by its path and typed with `satisfies` and the type the server sends; a GET with no fixture, or any other API request, fails the run and names it. Fixtures stress layout: each list has two items or more, a title of 120 characters or more, and an unbroken 60-character ref or branch.
11. [`web/e2e/known-issues.json`](../web/e2e/known-issues.json) allowlists a failure that is not fixed yet: `{ "path", "check", "selector", "reason" }`, matching that path, check and exact selector in every theme and width. Each entry has a one-line reason, and the PR that adds it lists it so a follow-up ticket can be filed; an entry that matches nothing fails the run as stale, so fixing a problem means deleting its entry.
12. On Linux in GitHub Actions, `./zuke webcheck` also shoots each view in `SHOT_PATHS` ([`web/e2e/screenshots.ts`](../web/e2e/screenshots.ts); every view `./zuke webcheck` checks: the header's views and `/design`) in both themes at 360, 768 and 1280px, `/now` full page and every other view as its first screen, 900px tall (`FULL_PAGE_SHOTS`), with a fixed clock, animations off, the caret hidden and the live indicator masked, with any other region listed in `SHOT_MASK`, and compares each with `web/e2e/screenshots/<view>-<theme>-<width>.png`: more than 20 pixels off by more than 2 in a channel, another size, no baseline, a shot that will not hold still, or a baseline no view makes fails the run. A checked view missing from `SHOT_PATHS` fails the run, and a change below the first screen of a view other than `/now` is not seen. The failed run's `webshots` artifact holds the new image, the baseline and a diff, and the job summary lists them. Run `./zuke webshots` on the branch to copy the new images into web/e2e/screenshots/ and commit them; where `gh` does not work inside `./zuke`, check that `gh --version` is 2.63.1 or later, download the artifact with `gh run download <id> --name webshots --dir <fresh folder outside the checkout>` and run `./zuke webshots --from <that folder>`. Elsewhere, macOS included, screenshots are skipped: fonts render differently.

## Components

Klyro has its own small component library in [`web/src/components/`](../web/src/components/), imported from `web/src/components/index.ts`. Its styles are in `components.css`, which `web/src/main.tsx` imports after `styles.css`. Views use these components; a new control is added here first, with its tests, and then used in a view. Every class starts with `k-`, so none collides with the legacy rules in `styles.css` that views still use until they move (klyro-sh/klyro#168, #169). A view keeps its own layout rules in a CSS file beside it, which it imports, with classes that start with its name: `web/src/views/now/now.css` (`now-`), `web/src/views/sessions.css` (`session-`), `web/src/views/decisions.css` (`decision-`), `web/src/views/shipped.css` (`shipped-`) and `web/src/views/terminal/terminal.css`.

| Component | Props | Classes | Tokens |
| --- | --- | --- | --- |
| `Button` | `variant?: "primary" \| "secondary" \| "danger"` (primary), `size?: "md" \| "sm"`, `busy?`, native button attributes; `type` defaults to `"button"`; `busy` disables it and sets `aria-busy="true"`, keeping the label | `k-button`, `k-button-primary` / `-secondary` / `-danger`, `k-button-sm` | primary: `--accent` fill and border, `--accent-text`; secondary: transparent, `--accent` text and border, `--accent-soft` on hover; danger: transparent, `--bad` text and border; `--radius-sm`; `--space-3`/`--space-6` with `--text-md`, or `--space-1`/`--space-4` with `--text-sm` |
| `IconButton` | `label` (its `aria-label`), `children` (the icon, `aria-hidden`), `size?`, `pressed?` (`aria-pressed`), native button attributes | `k-icon-button`, `k-icon-button-sm` | `--muted`; `--text` on `--bg` on hover; `--accent` on `--accent-soft` when pressed; `--radius-sm`; `--space-2` |
| `TextField` | `label`, `hint?`, `error?`, native `input` attributes, or `textarea` ones with `multiline` | `k-field`, `k-label`, `k-input`, `k-hint`, `k-error` | `--control-edge` border (`--bad` when invalid), `--panel`, `--radius-sm`, `--space-3`/`--space-4`; label `--text-sm`; hint `--muted` `--text-xs`; error `--bad` `--text-sm` |
| `Select` | `label`, `options`, `value`, `onChange(value)`, `hint?`, `error?`, `disabled?`, `name?`, `className?` | as TextField | as TextField |
| `Checkbox` | `label`, `checked`, `onChange(checked)`, `hint?`, `disabled?`, `name?`, `className?` | `k-field`, `k-label`, `k-checkbox`, `k-hint` | `accent-color: var(--accent)`, `--space-3` gap |
| `Toggle` | as Checkbox; a checkbox with `role="switch"` | `k-field`, `k-label`, `k-toggle`, `k-hint` | track `--control-edge` off and `--accent` on, knob `--knob`, `--radius-full` |
| `Badge` | `tone?: "neutral" \| "accent" \| "good" \| "warn" \| "bad"` (neutral), `children: string` | `k-badge`, `k-badge-<tone>` | each tone's `--X-soft` with `--X` text; neutral `--bg`, `--muted`, `--line` border; `--text-xs`, `--space-1`/`--space-4`, `--radius-full` |
| `Card` | `title?`, `level?: 2 \| 3` (2), `actions?`, `children`; with a title it is a `section` named by its heading, else a `div` | `k-card`, `k-card-head` | `--panel`, `--line` border, `--radius`, `--space-6`/`--space-7`, `--text-lg` heading |
| `Table<T>` | `caption`, `captionHidden?`, `columns` (`key`, `header`, `render(row)`, `align?`), `rows`, `rowKey(row)`, `empty?` (an `EmptyState` "Nothing here") | `k-table-wrap` (a focusable region named by the caption), `k-table`, `k-cell-end`, `k-sr-only` | `--panel`, `--line` border and dividers, `--radius`, `--text-sm`, `--muted` headers, `--space-4`/`--space-5` cells |
| `EmptyState` | `title`, `children?` (detail), `action?` | `k-empty` | `--muted`, `--space-5` |
| `LoadingState` | `label?` ("Loading…"); `role="status"`, no animation | `k-loading` | `--muted`, `--text-sm` |
| `ErrorState` | `title?` ("Something went wrong"), `message`, `onRetry?` (a secondary "Try again" button); `role="alert"` | `k-error-state` | `--bad-soft`, `--bad` text and border, `--radius`, `--space-5` |
| `Dialog` | `open`, `title` (its heading and name), `onClose()` (Escape and the browser's cancel), `children`, `actions?`, `className?`; a modal native `dialog` that focuses its first control and gives focus back on close; no close button of its own | `k-dialog`, `k-dialog-title`, `k-dialog-body`, `k-dialog-actions` | `--panel`, `--text`, `--line` border, `--radius`, `--shadow-2`, `--space-6`/`--space-7`, `--z-dialog`; backdrop `--backdrop` |
| `Menu` | `label` (the trigger's name and the menu's), `icon?` (an `IconButton` trigger; else a small secondary `Button`), `items` (`label`, `onSelect()`, `disabled?`, `tone?: "danger"`), `className?`; a `popover="auto"` panel of `menuitem` buttons placed by `placePopover(anchor, size, viewport)`; arrows, Home and End move focus, Escape, Tab, a light dismiss or a choice close it | `k-menu-root`, `k-menu`, `k-menu-item`, `k-menu-item-danger` | `--panel`, `--line` border, `--radius-sm`, `--shadow-1`, `--z-sticky`; items `--text-sm`, `--bg` on hover, `--bad` for danger |
| `Tabs` | `label` (the tablist's name), `tabs` (`id`, `label`, `panel`), `selected`, `onSelect(id)`, `className?`; controlled, roving tabindex, arrows, Home and End select and focus; only the selected panel renders | `k-tabs`, `k-tablist`, `k-tab`, `k-tabpanel` | `--line` divider, `--muted` tabs, `--accent` text and underline on the selected one, `--text-sm`, `--space-3`/`--space-5` |
| `Toast` | `ToastHost` around the page; `useToast().show(message, tone?)`, `tone: "neutral" \| "good" \| "bad"` (neutral); a polite `role="status"` region of at most 3 toasts, each with a Dismiss button, gone 5 seconds after it appears or, while the pointer is over it or focus is in it, 5 seconds after both leave | `k-toast-region`, `k-toast`, `k-toast-<tone>`, `k-toast-message` | `--shadow-2`, `--line` border, `--radius`, `--z-toast`; neutral `--panel` with `--text`, good and bad their `-soft` with `--good`/`--bad` text |
| `ListField` | `label`, `items`, `onChange(items)`, `validate?(item)` (the error text, or `undefined`), `choices?` (`SelectOption`s; the add control becomes a `Select` of those not yet listed), `error?` (for the whole list), `hint?`, `placeholder?`, `disabled?`, `className?`; a group named by `label`, with a Remove button per item and an add field (`Add to <label>`) with an Add button; Enter adds; a refused item (empty, repeated, or refused by `validate`) shows its error and calls nothing; a polite status announces each add, removal and refusal | `k-field`, `k-label`, `k-list`, `k-list-item`, `k-list-text`, `k-list-empty`, `k-list-add`, `k-sr-only` | `--line` dividers, `--muted` empty text, `--text-sm`, `--space-2`/`--space-4` |

`test/design.test.ts` checks rules 7 to 11 on `components.css` and on every `.tsx` in the folder:

7. **No reliance on styles.css.** `components.css` sets every state itself. Each focusable class (`k-button`, `k-icon-button`, `k-input`, `k-checkbox`, `k-toggle`, `k-table-wrap`, `k-tab`, `k-tabpanel`, `k-menu-item`) has its own `:focus-visible` rule, `outline: 2px solid var(--accent); outline-offset: 2px`. Each `:hover` and `:focus-visible` (or `:focus`) rule also names its twin in the same rule, `.k-demo-hover` or `.k-demo-focus` and the selector without the pseudo-class (`.k-tab:hover, .k-demo-hover .k-tab`), which `/design` uses to show the state; one rule per state keeps the shown look the real one. `.k-button:disabled` and `.k-button[aria-busy="true"]` get `opacity: 0.5; cursor: default`. `k-icon-button` has a transparent background and border at rest. A `textarea.k-input` has `margin: 0`. `k-sr-only` repeats `.sr-only`.
8. **Pass-through.** Native attributes go on the control: the `button`, or the field's `input`, `textarea` or `select`. `className` goes on the outermost element (for fields, the `k-field` wrapper), after the component's own classes. Every field id comes from React's `useId`; a caller cannot pass one. With `exactOptionalPropertyTypes`, an optional prop that is passed on is typed `T | undefined`.
9. **Native elements and keyboard.** Every interactive component renders a native `button`, `input` or `select`, so keyboard use comes from the browser. No component puts `onClick` on a `div` or `span`, or sets a negative `tabIndex`. One exception: `Tabs` computes a `tabIndex` of -1 for its roving tabindex (`tabIndex={selected ? 0 : -1}`), only in `tabs.tsx` and never as a literal.
10. **360px.** No `width`, `min-width` or `flex-basis` in `components.css` is above `20rem` or `300px`, and no unit but those two and `%` is used. Fields are `width: 100%` of their container, and a table scrolls inside `k-table-wrap`.
11. **Safe rendering.** Views feed GitHub text into these components. No component uses `style={{`, `setAttribute("style"`, a `.style` write other than `Menu`'s `element.style.setProperty("top" | "left", px)` for the coordinates `placePopover` computes (a `.test.tsx` beside it may read an inline style), `dangerouslySetInnerHTML`, or an `href` or `src` attribute, and text renders only as React children, which React escapes.
