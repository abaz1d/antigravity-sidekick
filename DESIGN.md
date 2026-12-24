---
name: Sidekick
description: Liner-Note Studio Workbench for Antigravity Desktop's integrated developer side panel.
colors:
  cobalt-signal: "#2563eb"
  cobalt-press: "#1d4ed8"
  cobalt-focus: "#3b82f6"
  cobalt-link: "#60a5fa"
  steel-folder: "#7aa2d6"
  emerald-live: "#34d399"
  amber-modified: "#fbbf24"
  coral-alert: "#f87171"
  crimson-stroke: "#ef4444"
  matte-carbon: "#111214"
  graphite-rail: "#141619"
  carbon-slate: "#16181c"
  popover-charcoal: "#171a1f"
  elevated-carbon: "#181b20"
  quiet-hover: "#1d2128"
  cobalt-selection: "#1d293e"
  rail-capsule: "#1f242d"
  secondary-steel: "#22262e"
  hairline-seam: "#23262d"
  control-stroke: "#2d323c"
  strong-seam: "#313640"
  chalk-ink: "#fafafa"
  zinc-ink: "#d4d4d8"
  slate-muted: "#939aa6"
  dim-placeholder: "#808794"
  cool-alabaster: "#f4f5f7"
  cool-paper: "#eceef2"
  pure-sheet: "#ffffff"
  alabaster-hover: "#e4e7ed"
  light-cobalt-wash: "#dbeafe"
  light-hairline: "#dfe3ea"
  light-control-stroke: "#cbd1dc"
  light-strong-seam: "#c8cfd9"
  obsidian-ink: "#09090b"
  charcoal-ink: "#27272a"
  graphite-muted: "#525866"
  emerald-light: "#15803d"
  amber-light: "#b45309"
  coral-light: "#dc2626"
typography:
  title:
    fontFamily: "var(--font-sans, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif)"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.01em"
  headline:
    fontFamily: "var(--font-sans, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif)"
    fontSize: "0.8125rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  body:
    fontFamily: "var(--font-sans, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif)"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "0em"
  code:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, \"Liberation Mono\", monospace"
    fontSize: "0.84375rem"
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: "0em"
  label:
    fontFamily: "var(--font-sans, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif)"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0.05em"
  telemetry:
    fontFamily: "var(--font-sans, -apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, sans-serif)"
    fontSize: "0.6875rem"
    fontWeight: 500
    lineHeight: 1.739
    letterSpacing: "0em"
rounded:
  none: "0px"
  xs: "2px"
  sm: "4px"
  md: "4px"
  lg: "4px"
  xl: "6px"
  card: "6px"
  pill: "999px"
spacing:
  xxs: "2px"
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "12px"
  xl: "16px"
  xxl: "20px"
components:
  button-primary:
    backgroundColor: "{colors.cobalt-signal}"
    textColor: "{colors.pure-sheet}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "0 10px"
    height: "26px"
  button-primary-hover:
    backgroundColor: "{colors.cobalt-press}"
    textColor: "{colors.pure-sheet}"
  button-secondary:
    backgroundColor: "{colors.secondary-steel}"
    textColor: "{colors.zinc-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "0 10px"
    height: "26px"
  button-danger:
    backgroundColor: "transparent"
    textColor: "{colors.coral-alert}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "0 10px"
    height: "26px"
  input-field:
    backgroundColor: "{colors.elevated-carbon}"
    textColor: "{colors.zinc-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.lg}"
    padding: "0 4px 0 8px"
    height: "28px"
  activity-rail-item:
    backgroundColor: "transparent"
    textColor: "{colors.slate-muted}"
    rounded: "{rounded.xl}"
    width: "36px"
    height: "34px"
  activity-rail-item-active:
    backgroundColor: "{colors.rail-capsule}"
    textColor: "{colors.chalk-ink}"
  editor-tab:
    backgroundColor: "{colors.graphite-rail}"
    textColor: "{colors.slate-muted}"
    typography: "{typography.body}"
    rounded: "{rounded.none}"
    padding: "0 2px 0 10px"
    height: "36px"
  editor-tab-active:
    backgroundColor: "{colors.matte-carbon}"
    textColor: "{colors.chalk-ink}"
  status-chip:
    backgroundColor: "{colors.secondary-steel}"
    textColor: "{colors.zinc-ink}"
    typography: "{typography.telemetry}"
    rounded: "{rounded.lg}"
    padding: "0 9px"
    height: "24px"
  studio-card:
    backgroundColor: "{colors.elevated-carbon}"
    textColor: "{colors.zinc-ink}"
    rounded: "{rounded.card}"
    padding: "20px"
---

# Design System: Sidekick

## Overview

**Creative North Star: "Liner-Note Studio Workbench"**

Sidekick is a precision-calibrated developer workbench embedded inside Antigravity Desktop's right-hand side panel. Its visual language pairs the quiet discipline of technical mastering sleeves and liner-note indexes with dense, keyboard-first operator ergonomics across file browsing, search, Git source control, WireGuard VPN, SSH/SFTP, API testing, database inspection, and service monitoring.

Rather than relying on heavy chrome, saturated gradients, or drop-shadow stacks, the interface builds hierarchy through stepped matte grounds, crisp 1px hairline seams, uppercase micro-labels, tabular telemetry figures, and compact 3px semantic signal strips. Both Dark mode (`dark` Matte Carbon) and Light mode (`light` Cool Alabaster) synchronize automatically with the Antigravity host (`auto`), alongside optional high-contrast OLED Black (`black`) and 8 curated workbench themes (`tokyo-night`, `catppuccin-mocha`, `nord`, `gruvbox-dark`, `dracula`, `solarized-dark`, `solarized-light`, and `warm-ivory`) selectable from Settings or the Command Palette (`Preferences: Color Theme: ...`).

**Key Characteristics:**
- Stepped matte neutral grounds divided strictly by 1px hairline borders instead of thick elevation cards.
- Cobalt reserved for active focus, primary commits/actions, and live selection bars, paired with Emerald, Amber, and Coral strictly for telemetry and state.
- Compact, fixed-scale hierarchy relying on font weight, uppercase section headers, and tabular numerals rather than oversized display headings.
- Signature 3px × 12px leading signal-strip indicators on active tabs, selected tree rows, VPN tunnels, and API request rows.
- Full Dark (`Matte Carbon`) and Light (`Cool Alabaster`) host parity plus 9 optional curated workbench presets (`Black (OLED)`, `Tokyo Night`, `Catppuccin Mocha`, `Nord`, `Gruvbox Dark`, `Dracula`, `Solarized Dark`, `Solarized Light`, and `Warm Ivory`), each syncing workbench CSS tokens, Monaco editor canvas/minimap backgrounds, and paired xterm terminal palettes with reduced-motion compliance.

## Colors

Sidekick uses a restrained, dual-theme palette centered on stepped neutral surfaces and a single cobalt primary accent, with semantic status colors strictly scoped to Git, VPN, terminal, and database telemetry.

### Primary
- **Signal Cobalt** (`cobalt-signal`): Primary button fills, active notification badges, status bar update pills, and toggle active tracks across both Dark and Light modes.
- **Cobalt Press** (`cobalt-press`): Hover and pressed fill state for primary action buttons and split commit chevrons.
- **Electric Cobalt Focus** (`cobalt-focus`): Keyboard `:focus-visible` outlines, active editor tab indicator ticks/underlines, active activity rail edge markers, search progress bars, and resize sash hover lines in Dark mode (paired with `cobalt-signal` in Light mode).
- **Cobalt Link** (`cobalt-link`): Inline links, info toasts, clickable commit hashes, and ER diagram focus accents in Dark mode (paired with `cobalt-signal` in Light mode).
- **Muted Steel Blue** (`steel-folder`): Folder icons, renamed file indicators, and the Sidekick studio mark stroke in Dark mode.

### Neutral
- **Matte Carbon** (`matte-carbon`) / **Cool Alabaster** (`cool-alabaster`): Primary editor canvas, breadcrumb strip, and main viewport ground.
- **Graphite Rail** (`graphite-rail`) / **Cool Paper** (`cool-paper`): Tab bar, bottom status bar, and bottom terminal drawer ground (`cool-paper` also serves as sidebar and activity rail ground in Light mode).
- **Carbon Slate** (`carbon-slate`): Dark mode sidebar, settings card containers, and quick-open backing surface.
- **Elevated Carbon** (`elevated-carbon`) / **Pure Sheet** (`pure-sheet`): Text inputs, dropdowns, floating widgets, inline confirms, and the Welcome studio card.
- **Popover Charcoal** (`popover-charcoal`): Context menus and toast notification cards in Dark mode (`pure-sheet` in Light mode).
- **Quiet Hover** (`quiet-hover`) / **Alabaster Hover** (`alabaster-hover`): Row hover fills and inactive selection backgrounds.
- **Deep Cobalt Selection** (`cobalt-selection`) / **Cobalt Wash Selection** (`light-cobalt-wash`): Focused tree row and palette active selection background.
- **Hairline Seam** (`hairline-seam`) / **Light Hairline** (`light-hairline`): Structural 1px pane dividers, section borders, and table grid lines.
- **Strong Seam** (`strong-seam`) / **Light Strong Seam** (`light-strong-seam`): Secondary button borders, card frames, keyboard keycaps, and palette dialog outlines.
- **Control Stroke** (`control-stroke`) / **Light Control Stroke** (`light-control-stroke`): Input boxes, menus, select boxes, and toast borders.
- **Chalk Ink** (`chalk-ink`) / **Obsidian Ink** (`obsidian-ink`): High-contrast headings, active tab labels, active icons, and selected text.
- **Zinc Ink** (`zinc-ink`) / **Charcoal Body Ink** (`charcoal-ink`): Default body copy, tree labels, code text, and menu items.
- **Muted Slate Ink** (`slate-muted`) / **Graphite Muted Ink** (`graphite-muted`): Secondary descriptions, inactive tabs, line numbers, breadcrumbs, and section headers.

### Telemetry & Semantic
- **Emerald Live** (`emerald-live`) / **Emerald Light** (`emerald-light`): Connected VPN dots, running task/terminal dots, Git added/untracked badges, diff additions, and success toasts.
- **Amber Modified** (`amber-modified`) / **Amber Light** (`amber-light`): Dirty tab indicators, Git modified badges, search match highlights, warning notices, and connecting VPN dots.
- **Coral Alert** (`coral-alert`) / **Coral Light** (`coral-light`): Git deletions, diff removals, destructive button outlines/fills, syntax error rows, and error toasts.

### Named Rules
**The One-Accent Focus Rule.** Within the default Liner-Note Studio themes (`Dark`, `Light`, `Black`), Cobalt is the sole interactive brand accent across the workbench; curated theme presets swap only the focus/active accent CSS custom property (`--sk-focus`) to match each preset's canonical signature hue. Never introduce decorative gradients, neon glows, or unprompted extra accent colors inside a theme.

**The Telemetry-Only Status Rule.** Emerald, Amber, and Coral are reserved exclusively for live operational state (Git diffs, VPN/service status, errors/warnings, HTTP methods). Never use them for decorative borders or non-semantic badges.

### Workbench Theme Presets
Users can switch between all **12 workbench presets** via **Settings -> Appearance & Privacy -> Color Theme** or **Command Palette (`⇧⌘P` -> `Preferences: Color Theme: ...`)**. When terminal theme is set to `auto`, xterm terminals and Monaco editor canvases (`--sk-editor-bg`) automatically track the active theme:

| Preset ID (`data-theme`) | Display Label | Polarity (`data-theme-mode`) | Editor Ground (`--sk-editor-bg`) | Sidebar Ground (`--sk-sidebar-bg`) | Focus Accent (`--sk-focus`) |
|---|---|---|---|---|---|
| `auto` | Auto (Follow Host) | Host `dark` / `light` | `#111214` / `#f4f5f7` | `#16181c` / `#eceef2` | `#3b82f6` / `#2563eb` |
| `dark` | Dark (Matte Carbon) | `dark` | `#111214` | `#16181c` | `#3b82f6` |
| `black` | Black (OLED) | `dark` | `#000000` | `#0a0b0e` | `#3b82f6` |
| `light` | Light (Cool Alabaster) | `light` | `#f4f5f7` | `#eceef2` | `#2563eb` |
| `tokyo-night` | Tokyo Night | `dark` | `#1a1b26` | `#16161e` | `#7aa2f7` |
| `catppuccin-mocha` | Catppuccin Mocha | `dark` | `#1e1e2e` | `#181825` | `#89b4fa` |
| `nord` | Nord | `dark` | `#2e3440` | `#272c36` | `#88c0d0` |
| `gruvbox-dark` | Gruvbox Dark | `dark` | `#282828` | `#1d2021` | `#fabd2f` |
| `dracula` | Dracula | `dark` | `#282a36` | `#21222c` | `#bd93f9` |
| `solarized-dark` | Solarized Dark | `dark` | `#002b36` | `#073642` | `#268bd2` |
| `solarized-light` | Solarized Light | `light` | `#fdf6e3` | `#eee8d5` | `#268bd2` |
| `warm-ivory` | Warm Ivory (Paper Studio) | `light` | `#f7f5f0` | `#eeebe3` | `#0f766e` |

## Typography

**Display / Title Font:** Host `--font-sans` (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` fallback)
**Body Font:** Host `--font-sans` (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` fallback)
**Code / Mono Font:** `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace`

**Character:** Compact, utilitarian clarity calibrated for narrow side-panel reading. Weight shifts, uppercase micro-labels, and tabular monospace figures create instant scan hierarchy without large display scales. *(Note: the earlier surface brief aspired to Inter + JetBrains Mono, whereas the shipped stylesheets inherit the host `--font-sans` and system UI/monospace stacks.)*

### Hierarchy
- **Title** (`600`, `16px`–`18px`, `1.2` line-height, `-0.01em` tracking): Welcome studio title, WireGuard tunnel heading, and Settings page title.
- **Headline** (`600`, `13px`, `1.4` line-height): Modal dialog titles and empty-state subheadings.
- **Body** (`400`, `13px`, `1.4` line-height): Default workbench density for tree rows, menus, inputs, buttons, and sidebar controls.
- **Code** (`400`, `13.5px`, `1.6` / `21.6px` line-height): Monaco editor host, fallback code viewer, diff viewer, and search editor output.
- **Label** (`600`, `11px`, `1.2` line-height, `0.04em`–`0.06em` tracking, uppercase): Sidebar view headers, collapsible section headers, terminal panel title, and palette/settings group labels.
- **Telemetry** (`500`, `11px`, `20px` line-height, `tabular-nums`): Bottom status bar items, count badges (`11px`), and port badges.

### Named Rules
**The Five-Size Rule.** CSS text uses `10px` (micro badges only), `11px`, `12px`, `13px`, and `14px`, plus `16px`/`18px`/`28px` for titles and the logo stage. No half-pixel sizes.

**The Fixed-Scale Hierarchy Rule.** Rank UI regions through weight (`600`), uppercase micro-labels (`11px`, `0.05em` tracking), and ink polarity (`chalk-ink` vs `slate-muted`) rather than scaling headings above `18px`.

**The Tabular Numerals Rule.** Apply `font-variant-numeric: tabular-nums` on every counter badge, status bar readout, port number, and telemetry table cell so numbers align cleanly during live updates.

## Layout

Sidekick operates inside a full-bleed `100% × 100%` viewport shell (`overflow: hidden`) supporting three selectable layout presets (`workbenchLayout`: `classic`, `compact`, `focus`), three **Sidebar Behavior** modes (`sidebarMode`: `auto`, `docked`, `overlay`), and configurable dock edges (`sidebarSide`: `right` / `left`; `terminalPosition`: `bottom` / `right`):

1. **Classic IDE (`classic`, Default):** Traditional `46px` vertical Activity Rail docked alongside `.sidebar` and `.editor-pane`.
2. **Compact Top-Rail (`compact`):** Moves navigation from the vertical `46px` right rail into a horizontal `34px` Top Strip directly above `.workbench-content`, reclaiming `46px` of horizontal space and exposing a recessed Quick Open trigger (`⌘P`), Layout switcher (`codicon-split-horizontal`), Folder switcher, and Settings.
3. **Focus Drawer (`focus`):** Keeps the `34px` Top Strip and expands `.editor-pane` to `100%` width while floating `.sidebar` as a `280px` (`z-index: 25`) slide-over drawer over a dismissible translucent backdrop (`Escape` or click outside closes).

**Sidebar Behavior (`sidebarMode`):**
- **`auto` (`Auto — Overlay When Narrow`, Default):** Renders docked side-by-side on wide panels (`>= 560px`, unless `focus` layout is active) and automatically promotes `.sidebar` to a floating slide-over overlay drawer (`data-sidebar-overlay="1"`) when the viewport narrows below `560px`.
- **`docked` (`Docked — Non-Overlay`):** Keeps `.sidebar` non-overlay at all widths (side-by-side on wide, view-swapping narrow split below `560px` with `←` back navigation).
- **`overlay` (`Overlay — Slide-Over Drawer`):** Always floats `.sidebar` over a `100%`-width editor canvas regardless of viewport width.

Within `.workbench-content`, the structural bands are:
1. **Main Editor / Preview Pane** (`flex: 1`, `min-width: 0`): Stacked `.editor-title` (`36px` height), `.breadcrumb-bar` (`26px` height), flexible `.viewer-body` (or centered `.empty-state` liner-note studio card max-width `420px`), resize sash (`.sash-h`), and `.terminal-drawer` (bottom dock `260px` default or right dock `340px` beside the editor with `36px`-aligned header on `>= 640px`).
2. **Vertical Resize Sash** (`4px` hit target normally, `6px` along the drawer edge when `data-sidebar-overlay="1"`, `1px` hairline center rule expanding to `2px` cobalt on hover/drag; remains active for both docked and open overlay drawers, hiding only in `docked` narrow `< 560px`).
3. **Primary Sidebar** (`280px` default, `200px` min, `min(560px, calc(100% - 240px))` max; dockable `right` or `left`, or floating `min(280px, calc(100% - 28px))` overlay below `560px`): `36px` uppercase `.sidebar-header` above scrollable tree/list views with `26px` default (or `22px` compact) row height.
4. **Navigation Bar** (`34px` Top Strip in `compact`/`focus`; `46px` side rail in `classic`) and **Bottom Status Bar** (`26px` high).

Responsive adaptation handles narrow right-side panel widths:
- Below `720px`: Dual-pane SFTP splits stack vertically.
- Below `640px` (or `@container (max-width: 480px)`): Terminal list sidebar hides in favor of compact inline header tabs.
- Below `600px`: WireGuard key-value detail rows collapse from 3 columns to single-column stacked pairs.
- Below `560px` (`is-narrow`): Vertical resize sash hides; in `auto` (and `overlay`) `.sidebar` floats as a slide-over overlay over `.editor-pane` (auto-collapsing when opening files), while in `docked` the shell toggles cleanly between non-overlay Sidebar view and Main Viewer.
- Below `480px`: Toast notifications stretch full width (`12px` inset) and secondary status bar labels hide to keep branch, refresh, and VPN telemetry unclipped.

### Named Rules
**The Zero-Overflow Side-Panel Rule.** Every flex and grid container inside the workbench must declare `min-width: 0` / `min-height: 0` so long paths, URLs, and SQL cells truncate or scroll internally without breaking the narrow panel shell.

## Elevation & Depth

Sidekick is **flat by default**. Structural hierarchy is conveyed through stepped matte tonal grounds (`#111214` → `#141619` → `#16181c` → `#181b20` in Dark; `#f4f5f7` → `#eceef2` → `#ffffff` in Light) and `1px` hairline dividers (`hairline-seam` / `light-hairline`). Drop shadows are prohibited on resting cards, panes, sidebars, and buttons, appearing strictly on floating overlay widgets that sit above the workbench plane.

### Shadow Vocabulary
- **Menu / Blame / Tooltip Float** (`box-shadow: 0 2px 8px var(--sk-widget-shadow)`): Context dropdowns, hover tooltips, and GitLens blame popovers.
- **Toast Notification Lift** (`box-shadow: 0 2px 8px 1px var(--sk-widget-shadow)`): Bottom-right notification stack cards.
- **Inline Widget / Find Float** (`box-shadow: 0 0 8px 2px var(--sk-widget-shadow)`): Floating explorer tree find bar and inline confirmation strips.
- **Modal Confirm Dialog** (`box-shadow: 0 0 20px 4px var(--sk-widget-shadow)`): Destructive action and agent-approval modal dialogs.
- **Command Palette Sheet** (`box-shadow: 0 16px 40px var(--sk-widget-shadow)`): Quick Open and workspace switcher backdrop dialog.
- **Sticky Tree Header Edge** (`box-shadow: 0 3px 3px -2px var(--sk-sticky-shadow)`): Subtle bottom lip beneath sticky-scrolled folder or terminal headers.

### Named Rules
**The Flat-By-Default Rule.** Resting workbench surfaces never cast drop shadows; separation comes from stepped tonal grounds and 1px hairline seams. Reserve shadows exclusively for floating popovers, menus, toasts, and modal dialogs.

## Shapes

Form language favors crisp, machined edges with restrained corner radii calibrated by element scale:
- **Flush Chrome (`0px`):** Activity bar, sidebar, tab bar, tab items, status bar, terminal drawer, and inline tree rename boxes remain square so `1px` hairline seams meet cleanly without gaps.
- **Micro Controls (`2px`):** Select boxes, inline code highlights.
- **Standard Interactive (`4px`):** Action buttons, `.input-wrap` text fields, icon buttons, search toggle pills, keycaps, context menu items, confirm strips, tree/status badges.
- **Focused Containers (`6px`):** Welcome studio card, Command Palette box, settings cards, activity rail buttons, and modal confirm dialogs.
- **Capsules & Dots (`999px` / `50%`):** Count badges, activity badges, toggle switches (`9px` track), status dots (`7px`), and hover scrollbars (`7px`).

**Signature Signal-Strip Device:** A `3px × 12px` vertical pill (`1.5px` radius) sits at the leading edge of editor tabs (subtle seam at rest, Amber when dirty, Cobalt when active), selected Explorer tree rows, active terminal split rows, selected VPN tunnels, and selected API requests, paired with a `2px` bottom bar on active editor tabs and terminal titles and a `2px` right-edge marker on active Activity Bar buttons.

## Components

### Buttons
Compact, predictable controls sized for high-density toolbars and forms (`130ms` color/background transitions).
- **Shape:** Gently rounded technical rectangles (`4px` radius).
- **Primary (`.btn-sm.primary`, `.empty-open-btn`, `.scm-primary-btn`):** Signal Cobalt fill (`cobalt-signal`) with Pure Sheet text (`#ffffff`), `26px` height (`28px`–`30px` for SCM/Welcome primary), `0 10px` padding, `500` weight; shifts to Cobalt Press (`cobalt-press`) on hover.
- **Secondary (`.btn-sm.secondary`, `.empty-secondary-btn`, `.action-chip`):** Secondary Steel fill (`secondary-steel` dark / `#e5e7eb` light) with `1px` Strong Seam border and Zinc Ink text; lifts to `#2b303a` (dark) / `#d1d5db` (light) on hover.
- **Danger (`.btn-sm.danger`):** Transparent background with `1px` 48%-opacity Coral Alert border and Coral Alert text; fills solid Coral Alert with `#ffffff` text on hover.
- **Icon / Toggle Buttons (`.icon-btn`, `.toggle-pill`):** `22px`–`24px` (`4px` radius) transparent icon triggers shifting to subtle toolbar hover wash; checked state uses `22%` Cobalt wash with `1px` Cobalt Focus outline.

### Chips & Badges
Compact indicators for counts, keyboard hints, and action filters.
- **Count Badges (`.section-count`, `.pane-badge`, `.activity-badge`):** Full pill (`999px` radius), `11px` (`10px` on activity rail), `600` weight, `tabular-nums`, muted count fill (`#252a34` dark / `#e2e5eb` light) or Signal Cobalt when alerting.
- **Keycaps (`.kbd`):** `4px` radius, `20px` height, `0 6px` padding, monospace `11px`, Sidebar ground with `1px` Strong Seam border.

### Cards / Containers
Structured liner-note containers without heavy elevation.
- **Studio Welcome Card (`.empty-studio-card`):** `6px` radius, Elevated Carbon / Pure Sheet fill, `1px` Hairline Seam border, `20px` padding, displaying the ribbon "S" `logo.svg` mark, which flows in once when shown, monospace workspace path, and hairlined `.empty-shortcuts` table (`6px` radius).
- **Settings & WireGuard Cards (`.settings-rows`, `.wg-card`):** `6px` radius, Sidebar Slate / Pure Sheet surface, `1px` Hairline or Strong Seam border, internal rows separated by `1px` horizontal hairlines (`11px 14px` or `8px 12px` padding).

### Inputs / Fields
Tight, inline-capable text controls with high focus legibility.
- **Style (`.input-wrap`, `.settings-text`, `.hosts-input`):** `28px` height (`26px` in host forms, `32px` in settings search), `4px` radius, Elevated Carbon / Pure Sheet fill, `1px` Control Stroke border, `0 4px 0 8px` padding with optional inline `.toggle-pill` options (`Aa`, `ab`, `.*`).
- **Focus:** `1px` border shift to Electric Cobalt Focus (`cobalt-focus`), suppressing inner input outline so the wrapper acts as a unified control.
- **Validation:** Inline tree rename errors shift border to Crimson Error Stroke (`crimson-stroke`) with an attached `12px` validation message drawer directly underneath.

### Navigation
Right-aligned rail and integrated tab strips built for muscle memory.
- **Activity Bar (`.activity-bar`):** `46px` fixed right rail (`6px 0` padding, `3px` gap), `36px × 34px` buttons (`6px` radius). Active item receives Rail Capsule / Pure Sheet background, Chalk/Obsidian ink, and a `2px` vertical Electric Cobalt edge marker on the right rail border.
- **Sub Tabs (view switches inside a tab or sidebar):** transparent, `12px` / `500`, `2px` Cobalt Focus underline on the active one (API, Database, SSH, Services, VPN). If a click changes which content is on screen, it is a tab.
- **Segmented Control (`.api-seg-group`):** filters and display modes over the same content (All / Failed, Pretty / Tree, JSON / Text, terminal session filters). One bordered `24px` group, active segment in Selected fill, never solid Cobalt: that is for primary actions.
- **Counts:** `.sk-count` / `.section-count` pill, never "(N)" in a heading or tab label. Buttons may keep "(N)" (e.g. `Delete (3)`).
- **Editor Tabs (`.tabs-bar`, `.tab-item`):** `36px` high, `84px` min-width (`240px` max), `1px` right hairline divider, `12px` label, `3px × 12px` leading signal tick (`::before`), `2px` bottom Cobalt active bar (`::after`), and hover-revealed `20px` close slot.
- **Status Bar (`.statusbar`):** `26px` bottom telemetry bar with `20px`-tall interactive items (`4px` radius, `11.5px` tabular numerals) showing branch, refresh, change count, terminal toggle, VPN dot, privacy toggle, system rings, file metadata, and update pill.

### Signal-Strip Row (Signature Component)
Shared selection grammar across Explorer trees, Terminal split lists, WireGuard tunnels, SSH hosts, Database connections, Services rows, and API collections: `24px`–`36px` row height, `110ms` background transition, Deep Cobalt Selection (`#1d293e` dark / `#dbeafe` light) when focused, Quiet Hover fill when unfocused, and a `3px × 14px` leading vertical signal pill (`1.5px` radius) positioned `3px` from the left edge (Cobalt when selected; Emerald / Coral on VPN tunnels, where no status dot is shown. Tree rows use a dot instead).

### Ops Modules (`Liner-Note Signal Matrix`: VPN → Services)
All five operational sidebars (`vpn`, `hosts`, `api`, `db`, `services`) share one uniform chrome grammar capped at `3` header actions (`Primary Add/Action`, `Refresh`, and `⋯` More menu):
- **Sidebar Trees (`.sk-row`, `src/ui/tree.css`):** API Client, Database, SSH Hosts, Services, and Source Control share the Explorer grid: `26px` rows, `8px` inset, `8px` per level (`--depth`), a `16px` chevron slot, then a `16px` icon column, `6px` apart. Leaf rows (`.is-leaf`) start in the icon column and may put one status dot in the empty chevron slot. No hairlines between rows, one status mark per row, folders in sentence case, plain tabular counts in rows (filled pills only on section headers), and row actions on hover/focus.
- **Shared Scaffolds:** `.ops-filter-bar` (`26px` filter input revealed cleanly for multi-item lists), `.ops-empty-card` (compact heading + brief copy + horizontal `.ops-empty-actions`), and `.ops-sub-footer` (`30px` top-bordered utility strip such as VPN's macOS Menu Bar toggle).
- **Per-Module Discipline:** VPN exposes hover Connect/Disconnect beside masked `.vpn-tunnel-sub`; SSH Hosts pairs smart filter/Quick Connect with max-3 hover actions (`SFTP`, `Copy Config`, `⋯`); API Client collapses Environment selector + `Vars` + `⋯ Env` into a single `32px` row above catalog-aligned `34px` monospace method tags; Database keeps crisp connection titles separate from `.sk-sensitive` URIs and trims hover icons to `ERD`, `SQL/Shell`, `⋯`; Services omits empty `Pinned & Running` prompts when no tasks exist and eliminates Unicode emoji in favor of Codicons and plain `[pinned]` indicators.

## Do's and Don'ts

### Do:
- **Do** separate adjacent workbench regions (editor, sidebar, activity bar, status bar, terminal drawer) with `1px` `--sk-border` hairlines rather than drop shadows or thick borders.
- **Do** preserve both Dark (`Matte Carbon`) and Light (`Cool Alabaster`) token parity using CSS custom properties (`--sk-*`) for every new control and surface.
- **Do** use the `3px × 12px` leading signal-strip indicator (`1.5px` radius) for selected tree/list rows and editor tabs so active focus reads at a glance without heavy row borders.
- **Do** apply `font-variant-numeric: tabular-nums` and `min-width: 0` / `overflow: hidden` / `text-overflow: ellipsis` on telemetry strips, counts, and narrow sidebar rows.
- **Do** keep transitions crisp (`110ms`–`150ms`) and respect `@media (prefers-reduced-motion: reduce)` across all animations and indicators.

### Don't:
- **Don't** add drop shadows (`box-shadow`) to resting cards, sidebar sections, tabs, or inline buttons.
- **Don't** introduce unprompted accent hues (gradients, neon glows, decorative pills) outside the Signal Cobalt / Emerald / Amber / Coral palette.
- **Don't** replace or alter the Sidekick ribbon "S" logo mark (`assets/logo.svg`); its gradient and one-time flow-in are exceptions for the logo only. Don't strip keyboard shortcut hints from toolbars and welcome rows.
- **Don't** hardcode dark-only or light-only hex colors in component styles when a semantic `--sk-*` CSS custom property exists.
- **Don't** use `window.confirm` or `window.alert` inside the sandboxed MCP App webview; use `.sk-dialog` or `.inline-confirm` patterns instead.
