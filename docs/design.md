# Klyro's web design

The web app (`web/`) is a tool the owner reads many times a day. It should feel calm, dense and tool-like: plain surfaces, one accent colour, small type, tight but even spacing, no decoration that does not carry information. Status comes from the `--good`, `--warn` and `--bad` colours and from words, never from colour alone.

## Tokens

Every design value lives in one file, [`web/src/tokens.css`](../web/src/tokens.css), as a CSS custom property on `:root`. `web/src/main.tsx` imports it before `styles.css`. Add a token there before you use a new value anywhere else.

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
- `--shadow-1`: a surface raised a little, such as a menu. `--shadow-2`: a surface over the page, such as a dialog. Nothing uses them yet: they are for the component library (#166). Today a `--line` border does the work.
- `--z-base`, `--z-sticky` (menus and sticky bars), `--z-dialog`, `--z-toast`. Today only the card menu uses one (`--z-sticky`); the rest are for the component library (#166). Never a bare number.

## Themes

1. The header has a Theme switch: System, Light or Dark. The choice is kept in this browser's `localStorage` under `klyro.theme` (`system`, `light` or `dark`); a missing or unknown value, or storage that throws, means System. Each origin keeps its own, so the Tailscale page may differ from the localhost one.
2. Light and Dark set `data-theme="light"` or `data-theme="dark"` on `<html>`; System sets none. `tokens.css` holds the light set on `:root` and the dark set twice, under `:root[data-theme="dark"]` and under `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) }`. Keep the two dark blocks equal: a test checks it. `color-scheme` follows (`light dark` on System).
3. No flash: the page's Content-Security-Policy allows only same-origin scripts, so [`web/public/theme.js`](../web/public/theme.js), a plain script loaded first in `web/index.html`'s `<head>`, applies the stored choice before any stylesheet or module script. The build checks the order in `dist/ui/index.html`.
4. [`web/src/theme.ts`](../web/src/theme.ts) is the one place for theme logic: `getTheme()`, `setTheme(choice)`, `appliedTheme()` and `onThemeChange(callback)`. The switch, the header logo (`logo-dark.png` on a dark theme) and the live terminal (which recolours in place) use it. A component that reads a token from script reads it with `getComputedStyle` and follows `onThemeChange`.
5. Both themes meet WCAG AA, and a test computes it from `tokens.css`: 4.5:1 for text (`--text`, `--muted`, `--accent`, `--good`, `--warn`, `--bad` on `--bg` and `--panel`; each colour on its `-soft` pair; `--term-fg` on `--term-bg`; `--accent-text` on `--accent`), and 3:1 for controls (`--control-edge` on `--panel` and `--bg`, `--knob` on the toggle's track off and on, the `--accent` focus outline on `--bg` and `--panel`). A colour change that fails is refused by the test.

## The literal rule

6. Outside `web/src/tokens.css`, no stylesheet under `web/src/` holds a colour literal (`#hex`, `rgb(`, `rgba(`, `hsl(`, `hsla(`, or a CSS named colour; `transparent`, `currentColor` and `inherit` are fine). `font-size`, the size in the `font` shorthand, `padding*`, `margin*`, `gap`, `row-gap`, `column-gap`, `border-radius`, `box-shadow` and `z-index` take only `var(--…)`, `calc()` of tokens, `0`, `auto`, `inherit` or `none`. Layout sizes (`width`, `height`, `max-width`, `min-height`, `vh` and `%` values, border widths, `line-height`) may stay literal. No component sets a colour or size in a `style` attribute. `test/design.test.ts` enforces all of it and names the file, line and property it refuses.
