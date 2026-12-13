/**
 * The theme tokens: every colour and glyph macup draws with (ADR 0064, Look).
 *
 * Renderers name a role (`good`, `muted`, `section`) and a glyph
 * (`GLYPHS.success`), never a colour or a character of their own, so a theme
 * restyles every surface at once: the command line now, the dashboard later.
 * A colour or glyph outside this module is a defect.
 *
 * A theme sets colours only. The look itself, pills in capitals,
 * status icons, green values and muted hints, belongs to the renderers and is
 * the same in every theme. `NO_COLOR` and a piped stdout still turn colour off
 * altogether, so a theme never reaches a pipe.
 *
 * @module
 */

import pc from 'picocolors';
import { useColor, useRoundPills } from '../runtime';

/** The one glyph vocabulary. Every view uses these characters. */
export const GLYPHS = {
  success: '✔',
  warning: '!',
  error: '✖',
  info: 'ℹ',
  /** In-progress marker for the activity header (ADR 0043). Static: the
   *  streamed output lines below it are the motion, not an animated glyph. */
  activity: '◐',
  /** A check that ran out of time, in the dashboard: a clock face, apart from a failure's cross. */
  timeout: '◷',
  bullet: '•',
  /** A backend left out on purpose, as `skip.all` leaves one out of `macup outdated` (#731). */
  excluded: '-',
  /** Before Star on GitHub, the About window's button (#564). */
  star: '★',
  arrow: '→',
  question: '?',
  /** The secondary-line marker under a message: a hint, a failure detail. */
  trace: '↳',
  /** The dashboard's cursor, at the start of the row it is on. */
  cursor: '❯',
  /** A row marked in the dashboard's multi-select, after the cursor cell. */
  mark: '●',
  /** A row marked in the Dashboard's table (#445), apart from the prompts' {@link GLYPHS.mark}. */
  marked: '◆',
  /** A row left unmarked in a multi-select prompt, where {@link GLYPHS.mark} marks a chosen one. */
  unmarked: '○',
  /** Before a version ceiling: `≤ 1.6` on a pinned package (ADR 0057). */
  ceiling: '≤',
  /** Where text was cut short or lines were left out. */
  ellipsis: '…',
  /** Before a count of removals, as in a moved bundle's `Moved +1 −2`. */
  minus: '−',
  /** Between the two ends of a range, as in the table's `12–30 of 214`. */
  range: '–',
  /** The arrow keys, as the key hints name them. */
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  /** A horizontal rule segment, as in the pager's status line. */
  rule: '─',
  /** A box's side and its rounded corners, as the system box draws them. */
  side: '│',
  cornerTopLeft: '╭',
  cornerTopRight: '╮',
  cornerBottomLeft: '╰',
  cornerBottomRight: '╯',
  /** Where a folder tab's side meets the package card's top edge (layout H). */
  joinUp: '┴',
  /** The button that closes a window or quits, in the top bar and every window's top edge (layout H). */
  close: '✕',
  /** The thumb on a card's scroll track, heavier than the side it runs along (#445). */
  thumb: '┃',
  /** Either end of a tab row that hides tabs, before the count it hides: `‹2` and `3›`. */
  overflowLeft: '‹',
  overflowRight: '›',
  /** The thin brackets either side of a key cap where the theme gives the
   *  cap no background, as `mono` does, so the cap never rests on colour. */
  capLeft: '⟨',
  capRight: '⟩',
  /** Powerline half-circles that close a round pill's ends. */
  pillLeft: '',
  pillRight: '',
  /** The Powerline arrow that ends a pointed pill on its right (#533). */
  pillPoint: '\uE0B0',
  /** Before Back out, on the Dashboard's Actions row (layout H). */
  undo: '↩',
} as const;

/**
 * The stops of the macup wordmark's diagonal gradient (#446): Monokai
 * Modern's yellow, green, cyan and purple, as VerBump draws its own. The
 * wordmark keeps them in every theme but `mono`, as the Apple logo keeps its
 * colours.
 */
export const WORDMARK_STOPS: readonly string[] = ['#ffd866', '#a9dc76', '#78dce8', '#ab9df2'];

/** A 24-bit foreground parameter, `38;2;r;g;b`, from its red, green and blue. */
const rgbParams = (r: number, g: number, b: number): string =>
  `38;2;${[r, g, b].map((v) => Math.round(v)).join(';')}`;

/** The dashboard spinner's frames, in turn, while a verb runs. */
export const SPINNER_FRAMES: readonly string[] = ['◐', '◓', '◑', '◒'];

/** What a colour means. A theme gives each role a colour; a renderer only names the role. */
export const ROLES = [
  'good',
  'accent',
  'bad',
  'info',
  'muted',
  'text',
  'section',
  'question',
  'warning',
  'selection',
  /** The key cap's background, one step off the terminal's own. */
  'cap',
  /** The fill of a pill that marks what is selected, such as the open tab. */
  'pillSelected',
  /** The text on a selected pill. */
  'pillSelectedText',
  /** The fill of a pill for what is present but not the point. */
  'pillMuted',
  /** The text on a muted pill. */
  'pillMutedText',
  /**
   * The body text on a scheme's own background. The Dashboard reads it in
   * place of {@link ROLES} `text` when the scheme paints {@link ROLES}
   * `screen`. The command line paints no background, so it keeps `text`.
   */
  'ink',
  /** The Dashboard's background, for a scheme that paints its own (#446). */
  'screen',
  /** A floating window's fill. */
  'panel',
  /** A floating window's drop shadow. */
  'shadow',
  /** The full-width bar under the Dashboard's cursor row. */
  'cursorRow',
] as const;
/** @see {@link ROLES} */
export type Role = (typeof ROLES)[number];

/**
 * The roles that colour a background: the key cap's and the pills' fills.
 * Every other role colours the text. A pill's round caps take its fill as
 * their foreground ({@link asForeground}), so the caps and the body are one
 * colour. A theme gives a pill a fill and a text colour together, or neither,
 * and a pill with neither inverts the terminal's own colours.
 */
export const FILL_ROLES = [
  'cap',
  'pillSelected',
  'pillMuted',
  'screen',
  'panel',
  'shadow',
  'cursorRow',
] as const satisfies readonly Role[];

/**
 * The roles that colour text, which every scheme that paints a background
 * keeps at a contrast of 4.5:1 or more against it (#446).
 */
export const TEXT_ROLES = [
  'good',
  'accent',
  'bad',
  'info',
  'muted',
  'ink',
  'section',
  'question',
  'warning',
  'selection',
] as const satisfies readonly Role[];

/**
 * A theme: one SGR colour parameter per role, such as `38;2;166;226;46` or
 * `32`, a background parameter such as `48;2;62;61;50` or `100` for each of
 * the {@link FILL_ROLES}. An empty string leaves the terminal's own colour.
 */
export interface Theme {
  /** One line for the docs and the `--theme` error. */
  readonly description: string;
  readonly colors: Readonly<Record<Role, string>>;
}

const rgb = (hex: string): string =>
  `38;2;${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(';')}`;
const ansi256 = (n: number): string => `38;5;${n}`;
// The background twin of a 24-bit or 256-colour foreground: `38;…` becomes `48;…`.
const asBackground = (params: string): string => `4${params.slice(1)}`;
const background = (hex: string): string => asBackground(rgb(hex));

// The cursor and selection colour every theme shares, from claude-gauge.
const SELECTION = ansi256(204);

// The selected pill every theme shares: the selection colour as its fill,
// under near-black text that keeps 5.2:1 against it.
const PILL_SELECTED = asBackground(SELECTION);
const PILL_SELECTED_TEXT = rgb('#262626');

// The text on a muted pill, white over each scheme's grey.
const PILL_MUTED_TEXT = rgb('#ffffff');

// A theme from an editor scheme's colours, mapped to roles the way the
// prototype and claude-gauge map them.
// `line` is the scheme's current-line or selection background, the step
// above its editor background that the key caps rest on. `dim` is the grey a
// muted pill fills with: the scheme's comment colour, or a darker grey of its
// own where white text on the comment colour falls under 4.5:1. A scheme
// that paints its own background (#446) gives `paint`: the background, the
// text on it, a floating window's fill and shadow, and the cursor row's bar.
function scheme(
  description: string,
  c: Record<
    'green' | 'cyan' | 'yellow' | 'orange' | 'red' | 'purple' | 'comment' | 'info' | 'line' | 'dim',
    string
  >,
  paint?: Record<'background' | 'text' | 'panel' | 'shadow' | 'cursor', string>,
): Theme {
  return {
    description,
    colors: {
      good: rgb(c.green),
      accent: rgb(c.yellow),
      bad: rgb(c.red),
      info: rgb(c.info),
      muted: rgb(c.comment),
      text: '',
      section: rgb(c.cyan),
      question: rgb(c.purple),
      warning: rgb(c.orange),
      selection: SELECTION,
      cap: background(c.line),
      pillSelected: PILL_SELECTED,
      pillSelectedText: PILL_SELECTED_TEXT,
      pillMuted: background(c.dim),
      pillMutedText: PILL_MUTED_TEXT,
      ink: paint === undefined ? '' : rgb(paint.text),
      screen: paint === undefined ? '' : background(paint.background),
      panel: paint === undefined ? '' : background(paint.panel),
      shadow: background(paint === undefined ? UNPAINTED_SHADOW : paint.shadow),
      cursorRow: paint === undefined ? '' : background(paint.cursor),
    },
  };
}

/**
 * The shadow and backdrop of a theme that leaves its background to the
 * terminal: black, which dims whatever background the terminal has (#446).
 */
const UNPAINTED_SHADOW = '#000000';

/** The roles a theme from the terminal's own palette leaves to the terminal, all but the shadow. */
const UNPAINTED = {
  ink: '',
  screen: '',
  panel: '',
  shadow: background(UNPAINTED_SHADOW),
  cursorRow: '',
} as const;

/**
 * The selectable themes, by name. `monokai-modern` is the default (#446).
 * The Monokai family, Dracula and Tokyo Night paint their own background in
 * the Dashboard. The rest leave it to the terminal.
 */
export const THEMES = {
  'monokai-modern': scheme(
    'Monokai Modern: yellow on warm charcoal, on its own background',
    {
      green: '#a9dc76',
      cyan: '#78dce8',
      yellow: '#ffd866',
      orange: '#fc9867',
      red: '#ff6188',
      purple: '#ab9df2',
      comment: '#939293',
      info: '#78dce8',
      line: '#403e41',
      dim: '#5b595c',
    },
    {
      background: '#2d2a2e',
      text: '#fcfcfa',
      panel: '#221f22',
      shadow: '#19181a',
      cursor: '#4a474b',
    },
  ),
  monokai: scheme(
    'Monokai Classic: the original, on its own background',
    {
      green: '#a6e22e',
      cyan: '#66d9ef',
      yellow: '#e6db74',
      orange: '#fd971f',
      // Monokai's #f92672 falls under 4.5:1 on its own background.
      red: '#ff4f86',
      purple: '#ae81ff',
      // Monokai's comment colour, #75715e, falls under 4.5:1 there too.
      comment: '#a59f85',
      info: '#66d9ef',
      line: '#3e3d32',
      dim: '#75715e',
    },
    {
      background: '#272822',
      text: '#f8f8f2',
      panel: '#1e1f1c',
      shadow: '#12130f',
      cursor: '#49483e',
    },
  ),
  'monokai-machine': scheme(
    'Monokai Machine: yellow on blue-grey, on its own background',
    {
      green: '#a2e57b',
      cyan: '#7cd5f1',
      yellow: '#ffed72',
      orange: '#ffb270',
      red: '#ff6d7e',
      purple: '#baa0f8',
      comment: '#97a3a4',
      info: '#7cd5f1',
      line: '#3a4449',
      dim: '#545f62',
    },
    {
      background: '#273136',
      text: '#f2fffc',
      panel: '#1d2528',
      shadow: '#161b1e',
      cursor: '#3e4c52',
    },
  ),
  'monokai-octagon': scheme(
    'Monokai Octagon: gold on dusk violet, on its own background',
    {
      green: '#bad761',
      cyan: '#9cd1bb',
      yellow: '#ffd76d',
      orange: '#ff9b5e',
      red: '#ff657a',
      purple: '#c39ac9',
      comment: '#9a9fa6',
      info: '#9cd1bb',
      line: '#3a3d4b',
      dim: '#535763',
    },
    {
      background: '#282a3a',
      text: '#eaf2f1',
      panel: '#1e1f2b',
      shadow: '#161821',
      cursor: '#403f52',
    },
  ),
  'monokai-ristretto': scheme(
    'Monokai Ristretto: honey on espresso, on its own background',
    {
      green: '#adda78',
      cyan: '#85dacc',
      yellow: '#f9cc6c',
      orange: '#f38d70',
      red: '#fd6883',
      purple: '#a8a9eb',
      comment: '#a59a9b',
      info: '#85dacc',
      line: '#403838',
      dim: '#5b5353',
    },
    {
      background: '#2c2525',
      text: '#fff1f3',
      panel: '#211c1c',
      shadow: '#191515',
      cursor: '#4a3f3f',
    },
  ),
  nord: scheme("Nord's aurora and frost colours", {
    green: '#a3be8c',
    cyan: '#88c0d0',
    yellow: '#ebcb8b',
    orange: '#d08770',
    red: '#bf616a',
    purple: '#b48ead',
    comment: '#616e88',
    info: '#81a1c1',
    line: '#3b4252',
    dim: '#4c566a',
  }),
  dracula: scheme(
    "Dracula's colours, on its own background",
    {
      green: '#50fa7b',
      cyan: '#8be9fd',
      yellow: '#f1fa8c',
      orange: '#ffb86c',
      red: '#ff5555',
      purple: '#bd93f9',
      comment: '#9aa2c8',
      info: '#ff79c6',
      line: '#44475a',
      dim: '#6272a4',
    },
    {
      background: '#282a36',
      text: '#f8f8f2',
      panel: '#21222c',
      shadow: '#191a21',
      cursor: '#44475a',
    },
  ),
  'tokyo-night': scheme(
    "Tokyo Night's colours, on its own background",
    {
      green: '#9ece6a',
      cyan: '#7dcfff',
      yellow: '#e0af68',
      orange: '#ff9e64',
      red: '#f7768e',
      purple: '#bb9af7',
      comment: '#8189b4',
      info: '#7aa2f7',
      line: '#292e42',
      dim: '#3b4261',
    },
    {
      background: '#1a1b26',
      text: '#c0caf5',
      panel: '#16161e',
      shadow: '#0f0f14',
      cursor: '#283457',
    },
  ),
  'one-dark': scheme("One Dark's colours", {
    green: '#98c379',
    cyan: '#56b6c2',
    yellow: '#e5c07b',
    orange: '#d19a66',
    red: '#e06c75',
    purple: '#c678dd',
    comment: '#7f848e',
    info: '#61afef',
    line: '#3e4451',
    dim: '#5c6370',
  }),
  'solarized-dark': scheme("Solarized's accent colours on a dark terminal", {
    green: '#859900',
    cyan: '#2aa198',
    yellow: '#b58900',
    orange: '#cb4b16',
    red: '#dc322f',
    purple: '#6c71c4',
    comment: '#586e75',
    info: '#268bd2',
    line: '#073642',
    dim: '#586e75',
  }),
  basic: {
    description: "the terminal's own sixteen colours, for a terminal without 24-bit colour",
    colors: {
      good: '32',
      accent: '33',
      bad: '31',
      info: '36',
      muted: '90',
      text: '',
      section: '36',
      question: '35',
      warning: '33',
      selection: '35',
      cap: '100',
      // The palette's bright magenta and its white: the darker fills fall
      // under 4.5:1 against black text in xterm's palette.
      pillSelected: '105',
      pillSelectedText: '30',
      pillMuted: '47',
      pillMutedText: '30',
      ...UNPAINTED,
    },
  },
  'high-contrast': {
    description: "the terminal's bright colours and white details, for dim screens and low vision",
    colors: {
      good: '92',
      accent: '93',
      bad: '91',
      info: '96',
      muted: '97',
      text: '',
      section: '96',
      question: '95',
      warning: '93',
      selection: '95',
      cap: '100',
      pillSelected: '105',
      pillSelectedText: '30',
      pillMuted: '107',
      pillMutedText: '30',
      ...UNPAINTED,
    },
  },
  mono: {
    description: "no colour: the terminal's own text colour throughout, pills and bold kept",
    colors: {
      good: '',
      accent: '',
      bad: '',
      info: '',
      muted: '',
      text: '',
      section: '',
      question: '',
      warning: '',
      selection: '',
      cap: '',
      pillSelected: '',
      pillSelectedText: '',
      pillMuted: '',
      pillMutedText: '',
      ...UNPAINTED,
      // No colour at all, so no shadow and no backdrop either.
      shadow: '',
    },
  },
} as const satisfies Record<string, Theme>;

/** A theme's name. */
export type ThemeName = keyof typeof THEMES;

/** Every theme name, in the order the help and the docs list them. */
export const THEME_NAMES = Object.keys(THEMES) as [ThemeName, ...ThemeName[]];

/** The theme a run uses when neither `--theme` nor the applist names one. */
export const DEFAULT_THEME: ThemeName = 'monokai-modern';

/** Each theme's name as a person reads it, which the Dashboard shows as c or C picks it (#535). */
export const THEME_LABELS: Readonly<Record<ThemeName, string>> = {
  'monokai-modern': 'Monokai Modern',
  monokai: 'Monokai Classic',
  'monokai-machine': 'Monokai Machine',
  'monokai-octagon': 'Monokai Octagon',
  'monokai-ristretto': 'Monokai Ristretto',
  nord: 'Nord',
  dracula: 'Dracula',
  'tokyo-night': 'Tokyo Night',
  'one-dark': 'One Dark',
  'solarized-dark': 'Solarized Dark',
  basic: 'Basic',
  'high-contrast': 'High Contrast',
  mono: 'Mono',
};

/** The theme `step` places from `name` in {@link THEME_NAMES}, wrapping round at either end. */
export function stepTheme(name: ThemeName, step: 1 | -1): ThemeName {
  const at = THEME_NAMES.indexOf(name);
  return THEME_NAMES[(at + step + THEME_NAMES.length) % THEME_NAMES.length] as ThemeName;
}

/**
 * Whether the terminal draws 24-bit colour, as `COLORTERM` says. Apple's
 * Terminal sets no `COLORTERM` and draws 256 colours, so it gets
 * {@link fallback256}. Bootstrap asks once, for the run (#581).
 */
export function trueColor(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? '');
}

// The six levels of each channel in xterm's 6x6x6 colour cube, which starts
// at index 16, and its grey ramp, 24 steps from index 232.
const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];
const CUBE_START = 16;
const GREY_START = 232;
const GREY_STEPS = 24;
const greyLevel = (step: number): number => 8 + 10 * step;

/** The index of xterm's 256 colours nearest to `r`, `g` and `b`: a cell of its cube or a step of its grey ramp. */
export function nearest256(r: number, g: number, b: number): number {
  const level = (v: number): number => {
    let best = 0;
    for (let i = 1; i < CUBE_LEVELS.length; i++)
      if (Math.abs((CUBE_LEVELS[i] as number) - v) < Math.abs((CUBE_LEVELS[best] as number) - v))
        best = i;
    return best;
  };
  const [ri, gi, bi] = [level(r), level(g), level(b)];
  const distance = (x: number, y: number, z: number) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  const cube = distance(
    CUBE_LEVELS[ri] as number,
    CUBE_LEVELS[gi] as number,
    CUBE_LEVELS[bi] as number,
  );
  const step = Math.max(
    0,
    Math.min(GREY_STEPS - 1, Math.round(((r + g + b) / 3 - greyLevel(0)) / 10)),
  );
  const grey = greyLevel(step);
  return distance(grey, grey, grey) < cube ? GREY_START + step : CUBE_START + 36 * ri + 6 * gi + bi;
}

/**
 * One colour parameter for a terminal of 256 colours: a 24-bit one,
 * foreground or background, as the nearest of xterm's 256. A parameter that
 * names the terminal's palette, or none, is kept.
 */
export function params256(params: string): string {
  const [first, mode, r, g, b] = params.split(';').map(Number);
  if ((first !== 38 && first !== 48) || mode !== 2) return params;
  return `${first};5;${nearest256(r ?? 0, g ?? 0, b ?? 0)}`;
}

/**
 * A foreground colour from its red, green and blue, at the run's colour
 * depth, as {@link setTrueColor} set it: 24-bit on a terminal that draws it,
 * else {@link params256}. The one way a colour that is no theme role, such as
 * the wordmark's gradient (#582) or the Apple's cube (#650), reaches the
 * terminal, so no caller can miss the fallback (#661).
 */
export function rgbAtRunDepth(r: number, g: number, b: number): string {
  const params = rgbParams(r, g, b);
  return activeTrueColor ? params : params256(params);
}

/** A theme's colours for a terminal of 256 colours (#446): each parameter as {@link params256} maps it. */
export function fallback256(colors: Readonly<Record<Role, string>>): Record<Role, string> {
  return Object.fromEntries(
    (Object.entries(colors) as [Role, string][]).map(([role, params]) => [role, params256(params)]),
  ) as Record<Role, string>;
}

/**
 * The colours of `theme`: 24-bit on a terminal that draws them, else
 * {@link fallback256}. The depth defaults to the run's, as
 * {@link setTrueColor} set it, so nothing decides it afresh (#581).
 */
export function themeColors(
  theme: ThemeName,
  truecolor: boolean = activeTrueColor,
): Readonly<Record<Role, string>> {
  const colors = THEMES[theme].colors as Readonly<Record<Role, string>>;
  return truecolor ? colors : fallback256(colors);
}

/** Whether `name` is a theme, so a caller can narrow a string from argv or YAML. */
export function isThemeName(name: string): name is ThemeName {
  return Object.hasOwn(THEMES, name);
}

/** The error text for a theme name that is not in the set, listing the ones that are. */
export function unknownThemeMessage(name: string): string {
  return `unknown theme "${name}" (choose one of: ${THEME_NAMES.join(', ')})`;
}

/** How pill ends are drawn: `auto` asks the terminal (see `useRoundPills`). */
export const PILL_STYLES = ['auto', 'round', 'square'] as const;
/** @see {@link PILL_STYLES} */
export type PillStyle = (typeof PILL_STYLES)[number];

/** The pill style a run uses when neither `MACUP_PILLS` nor the applist names one. */
export const DEFAULT_PILLS: PillStyle = 'auto';

// The run's theme, pill style and colour depth: module state like the colour
// decision, set once at startup from the flag, the applist and the
// environment, read on every paint.
let activeTheme: ThemeName = DEFAULT_THEME;
let pillStyle: PillStyle = 'auto';
let activeTrueColor = true;

/** Select the theme every later paint uses. */
export function setTheme(name: ThemeName): void {
  activeTheme = name;
}

/** The theme later paints use, for a surface that draws without `paint()`, such as the dashboard. */
export function currentTheme(): ThemeName {
  return activeTheme;
}

/** Select whether later paints use 24-bit colour, or the theme's {@link fallback256} (#551). */
export function setTrueColor(truecolor: boolean): void {
  activeTrueColor = truecolor;
}

/** Select how later pills end: `auto`, `round` or `square`. */
export function setPillStyle(style: PillStyle): void {
  pillStyle = style;
}

/** Whether pills get rounded caps, from `MACUP_PILLS`, then the applist's `ui.pills`, then the terminal. */
export function roundPills(env: NodeJS.ProcessEnv = process.env): boolean {
  return useRoundPills(env, pillStyle);
}

/** One styling function: text in, text with its escape codes (or none) out. */
export type Style = (s: string) => string;

/** The role colours plus the attributes the look uses, each gated on the colour decision. */
export interface Painter extends Readonly<Record<Role, Style>> {
  readonly bold: Style;
  readonly italic: Style;
  readonly underline: Style;
  readonly strikethrough: Style;
  readonly inverse: Style;
}

// Force-enabled attributes. `paint()` gates on the resolved boolean instead of
// letting picocolors second-guess with its own TTY detection, which would
// drop escapes when a pure formatter is asked for colour under a pipe or in
// tests.
const forced = pc.createColors(true);
const identity: Style = (s) => s;

/** Whether an SGR colour parameter sets the background: `48;…`, `40` to `47` or `100` to `107`. */
export function isBackground(params: string): boolean {
  const first = Number(params.split(';')[0]);
  return first === 48 || (first >= 40 && first <= 47) || (first >= 100 && first <= 107);
}

/**
 * The foreground twin of a background parameter, the same colour on the
 * text: '48;2;r;g;b' becomes '38;2;r;g;b', and '100' becomes '90'. A pill's
 * round caps draw in it, so they meet the fill with no seam. A foreground, or
 * the terminal's own colour, comes back as it is.
 */
export function asForeground(params: string): string {
  if (!isBackground(params)) return params;
  const [first = '', ...rest] = params.split(';');
  return [String(Number(first) - 10), ...rest].join(';');
}

// A colour that survives nesting: a coloured span inside it closes with the
// default-colour code, so each of those reopens this colour, the way
// picocolors' own formatters do.
function colour(params: string): Style {
  if (params === '') return identity;
  const open = `\x1b[${params}m`;
  const close = isBackground(params) ? '\x1b[49m' : '\x1b[39m';
  return (s) => `${open}${s.split(close).join(`${close}${open}`)}${close}`;
}

/**
 * The style a pill's round caps draw in: the fill role's colour on the text,
 * so a cap meets the pill's body with no seam. The identity where colour is
 * off or the theme leaves the fill to the terminal.
 */
export function pillEnd(
  fill: (typeof FILL_ROLES)[number],
  enabled: boolean = useColor(),
  theme: ThemeName = activeTheme,
): Style {
  return enabled ? colour(asForeground(themeColors(theme, activeTrueColor)[fill])) : identity;
}

/** Whether the theme gives `fill` a colour, or leaves the pill to invert the terminal's own pair. */
export function hasFill(
  fill: (typeof FILL_ROLES)[number],
  theme: ThemeName = activeTheme,
): boolean {
  return THEMES[theme].colors[fill] !== '';
}

const painters = new Map<string, Painter>();

/**
 * The painter for a theme, gated on an already-resolved colour decision. Pure
 * formatters that receive the decision as data (`CliDeps.color`, resolved
 * once in bootstrap) pass it; ambient callers omit it and get the live
 * `useColor()` answer. With colour off every style is the identity.
 */
export function paint(enabled: boolean = useColor(), theme: ThemeName = activeTheme): Painter {
  const key = `${enabled}:${theme}:${activeTrueColor}`;
  const cached = painters.get(key);
  if (cached) return cached;
  const colors = themeColors(theme, activeTrueColor);
  const roles = Object.fromEntries(
    ROLES.map((role) => [role, enabled ? colour(colors[role]) : identity]),
  ) as Record<Role, Style>;
  const painter: Painter = {
    ...roles,
    bold: enabled ? forced.bold : identity,
    italic: enabled ? forced.italic : identity,
    underline: enabled ? forced.underline : identity,
    strikethrough: enabled ? forced.strikethrough : identity,
    inverse: enabled ? forced.inverse : identity,
  };
  painters.set(key, painter);
  return painter;
}
