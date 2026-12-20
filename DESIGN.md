---
name: Relay console
description: Pastel-plum tui/gui hybrid dashboard for the relay AI proxy.
colors:
  background-dark: "#2a2242"
  surface-dark: "#352b52"
  raised-dark: "#42366a"
  line-dark: "#4b3d74"
  line-strong-dark: "#63538f"
  text-dark: "#f6f0ff"
  muted-dark: "#d9cdf5"
  faint-dark: "#c3b4e2"
  accent-dark: "#e3c9ff"
  accent-ink-dark: "#2a1e46"
  ok-dark: "#9ff0c4"
  warn-dark: "#ffe08a"
  danger-dark: "#ffa8c0"
  background-light: "#f5f1fb"
  surface-light: "#ffffff"
  raised-light: "#f7f2ff"
  line-light: "#ddd3f0"
  line-strong-light: "#c0b2de"
  text-light: "#1f1730"
  muted-light: "#5b4d76"
  faint-light: "#6e5f8a"
  accent-light: "#6a48d8"
  accent-ink-light: "#ffffff"
  ok-light: "#17703f"
  warn-light: "#7a5300"
  danger-light: "#b3254a"
typography:
  display:
    fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "17px"
    fontWeight: 600
    letterSpacing: "-0.01em"
  body:
    fontFamily: "Inter var, Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "1.5"
  label-mono:
    fontFamily: "JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
    fontSize: "11px"
    fontWeight: 500
    letterSpacing: "0.02em"
rounded:
  sharp: "2px"
  default: "3px"
  card: "6px"
spacing:
  tight: "6px"
  default: "14px"
  loose: "20px"
components:
  button-primary:
    backgroundColor: "{colors.accent-dark}"
    textColor: "{colors.accent-ink-dark}"
    rounded: "{rounded.default}"
    padding: "6px 11px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.muted-dark}"
    rounded: "{rounded.default}"
    padding: "6px 11px"
  panel:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.text-dark}"
    rounded: "{rounded.card}"
    padding: "14px 16px"
  row-head:
    backgroundColor: "{colors.raised-dark}"
    textColor: "{colors.faint-dark}"
    padding: "0 14px"
---

# Design System: Relay console

## Overview
**Creative North Star: "The Lavender Terminal"**

Relay is a control surface an operator keeps open beside other windows, so the look is half terminal and half desktop app. The command-line half shows up in monospace chrome: the `relay › $ Overview` prompt in the topbar, the nav rail with its `·` and `›` markers, uppercase mono table heads, and mostly 3px corners. The desktop half shows up in the cards, switches, and forms, which stay conventional so the dashboard reads as a normal tool.

The palette is a pastel plum in dark mode (lavender ground, lilac accent) with a matching pale-lilac light theme. State colors (mint ok, gold warn, rose danger) sit on top of the plum palette and keep their semantic meaning. No other accent color is used.

**Key Characteristics:**
- Mono voices for chrome, sans for running copy
- Lavender ground, one lilac accent, three semantic colors
- Hairline borders instead of heavy shadows
- Dense data tables with flush row padding
- 11px is the smallest functional text size anywhere

## Colors
One palette with a dark and a light variant; the dark variant is the default.

### Primary
- **Lilac accent** (#e3c9ff dark / #6a48d8 light): the primary button, the active nav item, focus rings, links, code highlights, and all accent-tinted backgrounds.

### Neutral
- **Plum ground** (#2a2242 dark / #f5f1fb light): the page background.
- **Surface** (#352b52 / #ffffff): panels, cards, inputs in light mode.
- **Raised** (#42366a / #f7f2ff): table heads, hover rows, editor wells.
- **Line and line-strong** (#4b3d74 / #63538f and #ddd3f0 / #c0b2de): hairlines and form borders.
- **Text / muted / faint** (#f6f0ff / #d9cdf5 / #c3b4e2 dark; #1f1730 / #5b4d76 / #6e5f8a light): three text ranks, all at or above 4.5:1 on their surfaces.

### Tertiary (status)
- **Mint ok** (#9ff0c4 / #17703f), **gold warn** (#ffe08a / #7a5300), **rose danger** (#ffa8c0 / #b3254a).

## Typography
**Display Font:** JetBrains Mono (fallback ui-monospace, SFMono-Regular, Menlo, Consolas)\
**Body Font:** Inter var (fallback ui-sans-serif, system-ui)

Mono is the voice of the machine half of the interface and Sans is the voice of the human half. Headings, nav, buttons, inputs, table heads, and numeric cells are mono; descriptions and running copy are sans. `font-variant-numeric: tabular-nums` applies wherever numbers line up.

### Hierarchy
- **Heading** (JetBrains Mono, 600, 15-17px, -0.015em): page and panel titles; the topbar title carries a `$ ` prompt glyph.
- **Body** (Inter var, 400, 13px, 1.5 line height): descriptions and form helper text. Nothing below 12px.
- **Label-Mono** (JetBrains Mono, 500, 11px, 0.02em tracking, uppercase): table column heads, field labels, and micro-labels.

## Layout
A fixed 212px sidebar on the left and a workspace column with a sticky 54px topbar; content is capped at 1440px with 20px gutters. Data tables are flush panels: the panel has zero padding and each row carries 0-14px of horizontal padding. Breakpoints drop the sidebar into a top strip at 900px, collapse grids to one column at 900px, and let provider rows shed columns at 600px. There is no page scroll container; the window scrolls.

## Elevation & Depth
Flat surfaces separated by hairlines. Panels and the summary strip are one step above the ground; raised surfaces (table heads, hover, editor wells) are one further step. The single shadow is a 1px bottom hairline (`box-shadow: 0 1px 0 rgba(0,0,0,.35)` in dark, `rgba(60,40,110,.06)` in light) that seats a panel on the ground. No blur, no halo, no glow rings except a 3px status-dot halo for online health.

## Shapes
Corners are nearly square: 3px on buttons, inputs, and nav items; 2px on code and the brand mark; 6px on cards and panels. No radius anywhere is round except the 50% circular status dots and switch knobs. The console is built from rectangles and hairlines, and the TUI half depends on that.

## Components
- **Buttons** (mono, 3px radius, 6px 11px padding): `primary` fills lilac with dark ink and an inset highlight, `secondary` is surface with a strong hairline, `ghost` is transparent with a line border, `danger` is text-only rose on transparent. Preferred pressure is a 1px translateY on active.
- **Nav rail** (sidebar, mono): `·` at rest, `›` on the active item which also gains an accent-soft fill and strong border. Column headers use a `────` hairline after the label.
- **Panels** (surface, hairline border, 6px radius, 1px bottom seat shadow): flush variant for tables and lists, padded variant for forms.
- **Inputs** (mono, ground fill, strong hairline, 3px radius): focus swaps the border to accent and adds a 1px accent ring; placeholders use the faint text color.
- **Switches** (30x17px pill, 9px radius, lilac when on): the only rounded control shape besides dots.
- **Data tables** (`row-head` uppercase mono in the raised fill; rows 0-14px padding, 14px column gaps, hover to raised): the numeric columns are right-aligned tabular monospace.
- **Summary strip** (6 cells joined by hairlines): each cell shows an 11px muted label above a 16px mono value.

## Do's and Don'ts
- **Do** keep the mono/sans split: mono chrome, sans prose.
- **Do** stay at or above 11px for any functional label, and 12px for any running text.
- **Do** use the lilac accent only for action, selection, and focus, not decoration.
- **Don't** add gradients, glass, or blur; they are not part of this world.
- **Don't** soften the square corners into pills; only dots and switch knobs are round.
- **Don't** use a bare `.provider-grid{display:none}` at narrow widths: the provider row shares that class with its header.
