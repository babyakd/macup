/**
 * The dashboard (ADR 0064, #445, layout H in ADR 0100): the top bar, the
 * folder tabs and the package card under them, then the Actions row
 * (`actions-row.ts`) and the key hints. The cards are the only borders
 * (`card.tsx`).
 * Tracked packages show at once from the applist, every backend is checked in
 * parallel with a checking mark on its tab until it answers, and r checks
 * every backend again. Tab, Shift-Tab and 1 to 9 move between tabs, the
 * pager's keys move the cursor (`scroll.ts`), and q or Ctrl-C quits. A table
 * longer than its view scrolls only when the cursor would leave it, and its
 * card's scroll track shows which rows are in view.
 *
 * The mouse does what the keys do (#445): a click opens a tab, moves the
 * cursor to a row, picks a half of the section control or runs a hint's key,
 * a double click on a row runs its verb (`primaryAction`), and the wheel or a
 * drag on the scroll thumb moves the package card's view.
 *
 * The verbs run through the session (ADR 0054): space marks rows, u updates
 * the marked rows or the row at the cursor, U updates the tab's outdated
 * tracked packages, i installs, and t tracks the untracked rows or, once y
 * confirms, untracks the tracked ones. Every verb runs in the run window,
 * which follows its output, and Alt with o opens it again once it is closed.
 * While a verb runs with its window closed, its button on the Actions row
 * shows the spinner. The cursor follows the package being changed, onto the
 * ALL tab when the open tab does not hold it. s opens the search and track
 * overlay in place of the table, and ? opens the Help window, which lists
 * every key.
 *
 * A card with nothing to show draws a designed state instead (`blank.tsx`,
 * #332): a short title, why, and the key that helps. The spinner turns while
 * any backend is checked, and each check has a time limit, past which its
 * tab is timed out until r checks it again.
 *
 * Floating windows sit above it all (#446, `windows.tsx`): the loading card
 * while the first checks run, which closes by itself once every plugin has
 * answered, Doctor on D, System on S, About on A, Help on ?, Settings on `,`,
 * and the run window, which every verb opens with its output. The top bar's
 * buttons open Doctor, System, Settings and About too. Only the window on top takes keys, and esc,
 * q or a click outside it closes it. The Actions menu on enter, and Update
 * all's and Uninstall's confirm dialogs, float on the same layer (#536,
 * `dialog.tsx`), and esc or a click outside closes them too. Inside the menu
 * r reinstalls and d asks before it uninstalls (#534).
 *
 * The first-run wizard floats above everything when bare `macup` finds no
 * applist at the default path (#673, ADR 0096, `wizard-view.tsx`). It takes
 * every key until it ends: its finish writes the applist and installs the
 * ticked bundles in the run window, then the ALL tab shows the new tracked
 * rows, and its skip writes an empty applist. `macup setup` opens it over
 * an applist on disk (#674): its finish merges into it, and its skip leaves
 * it as it is.
 *
 * The top bar's Refresh button, or Alt with R, opens a menu of two entries
 * (#677, `rescan.ts`): Check for updates checks again as alt+r does, and
 * Rescan for new packages opens the wizard's Scan step in a window of its
 * own, over the Dashboard's plugins that track packages, showing only what
 * the applist does not track yet. Its enter tracks the accepted lists, merged
 * as `init` merges, and the ALL tab shows the new rows. While a verb or a
 * check runs, the button and both entries are faint and take no click or key.
 *
 * As the Dashboard opens it asks once whether a newer macup is out (ADR
 * 0098, `self-update.ts`). When one is, the top bar shows an Update macup
 * button in the warning colour, the theme's orange, before Refresh. The
 * button, or Alt with M, opens a dialog that asks first, and yes runs the
 * self-update in the run window. Once it has updated, the button goes,
 * and the Dashboard open now stays on the old version until it is opened
 * again. While a verb runs the button is faint.
 *
 * The bundles tab lists every bundle beside the bundle card for the one at
 * the cursor (`bundles-view.tsx`, `bundle-card.tsx`, #350, layout H). Enter
 * moves the cursor into the card's packages, and Enter there opens the
 * Actions menu for the package at it. Where the card cannot dock, Enter
 * opens it as a floating window. There i installs, u updates and x backs out the
 * bundle at the cursor (#351). Install and back-out show their preview in
 * place of the table first: Enter runs an install, y runs a back-out (a bare
 * Enter must not delete software, ADR 0039), Escape drops it with nothing
 * run, and the preview takes every other key but q while it shows.
 *
 * Alt with a, or the section control in the package card's header, switches
 * a tab that can track between its tracked packages and everything
 * installed, where a bullet marks the tracked rows as `list --all` marks
 * them. Typing filters the table, or the bundle table, by a part of the name
 * at once (#331, #558): the filter shows in the card's header, Backspace
 * edits it, and Escape clears it.
 *
 * Settings lists every plugin this OS supports with its setting (ADR 0099):
 * enabled, enabled and out of `all`, or disabled. The arrows step a setting,
 * which the session writes to the applist at once, and the tabs, the rows
 * and the badges follow it. A disabled plugin has no tab and no check, and
 * the folder tabs count the disabled plugins. Under the plugins, Settings
 * holds the theme, the pill style and `notify` (#698). A theme picked there
 * takes the same step and save as alt+c, and a new theme or pill style draws
 * at once. While a verb runs no setting changes, and a write that fails says
 * why in the window.
 *
 * What each key does in each mode, and its hint, come from the key map
 * (`keymap.ts`, ADR 0091). The key handler sends each key through its
 * `route`, and one dispatcher here carries out the action it returns.
 *
 * Every colour comes from the theme tokens through {@link sgrColor}, every
 * glyph from `GLYPHS`, and every gap from `layout.ts`, so a theme restyles
 * this surface and the command line together, and the spacing keeps one
 * rhythm.
 *
 * @module
 */

import {
  type ColorInput,
  type KeyEvent,
  type MouseEvent,
  RGBA,
  type TerminalCapabilities,
  TextAttributes,
} from '@opentui/core';
import { useKeyboard, useRenderer, useTerminalDimensions } from '@opentui/react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { DoctorReport } from '../commands/doctor/report';
import { errorMessage } from '../plugins/probe';
import type { Plugin } from '../plugins/types';
import { GLYPHS, type Role, type ThemeName, stepTheme } from '../ui/theme';
import { visualWidth } from '../ui/width';
import { actionsFor, primaryAction } from './actions';
import {
  type ActionButton,
  actionButtonCells,
  altHint,
  bundleButtons,
  middleCells,
  packageButtons,
  showsRun,
} from './actions-row';
import { ActionsRow } from './actions-row-view';
import { Blank, tableBlank } from './blank';
import { ABOUT } from './brand';
import { BundleCard, bundleCardLines, bundleCardPage } from './bundle-card';
import type { BundleEntry } from './bundles';
import {
  BundlePreviewBody,
  BundleTabBody,
  bundleBodyRows,
  useBundleAction,
  useBundleLoad,
  useBundleTab,
} from './bundles-view';
import { Card, scrollable } from './card';
import { type BackendCheck, CHECKING } from './checks';
import type { CopyOutcome } from './clipboard';
import { sgrColor } from './colors';
import { CrumbBar } from './crumb-bar';
import {
  ActionsMenu,
  QuitDialog,
  SelfUpdateDialog,
  SkipSetupDialog,
  UninstallDialog,
  UpdateAllDialog,
  UpdateSelectedDialog,
} from './dialog';
import { DisplayCard } from './display-card';
import { LinesView, doctorWindowLines, systemLines, useDoctor } from './doctor';
import { FolderTabs, InfoTab } from './folder-tabs';
import { HintLine } from './help';
import {
  type InfoCache,
  hasInfo,
  infoCells,
  infoDocks,
  infoLines,
  infoWindowRows,
  loadInfo,
} from './info';
import {
  type Action,
  BUTTON_KEYS,
  INFO_KEY,
  type Modal,
  type Mode,
  REFRESH_KEY,
  SELF_UPDATE_KEY,
  WINDOW_KEYS,
  type WindowId,
  actionKey,
  altCap,
  altHeld,
  helpGroups,
  hintKey,
  isModifier,
  hints as keyMapHints,
  refreshKey,
  refreshes,
  route,
  selfUpdates,
} from './keymap';
import {
  ACTIVITY_ROWS,
  CARD_BORDER,
  CARD_BORDER_ROWS,
  CARD_FRAME_CELLS,
  CARD_HEADER_ROWS,
  COLUMN_GAP,
  CONTROL_GAP,
  DISPLAY_ROWS,
  DOUBLE_CLICK_MS,
  FOLDER_ROWS,
  GLYPH_CELLS,
  GLYPH_GAP,
  HINT_ROWS,
  INFO_GAP,
  LABEL_GAP,
  SCREEN_PADDING,
  TABLE_HEAD_ROWS,
  TITLE_GAP,
  WHEEL_ROWS,
  cardInner,
  screenInner,
  spaces,
} from './layout';
import { SearchOverlayView, overlayListRows, useSearchOverlay } from './overlay';
import type { Palette } from './pill';
import { type RefreshId, refreshEntries } from './rescan';
import { RescanWindow, useRescan } from './rescan-view';
import {
  type Activity,
  type Row,
  STATES,
  type TabMark,
  type TableView,
  type TrackedPackage,
  activity,
  canTrack,
  columnText,
  fitCell,
  fitWords,
  ofSubtype,
  stateText,
  subtypeChoices,
  tabMark,
  tableRows,
  targetText,
} from './rows';
import {
  type QueueEntry,
  lastStep as lastStepOf,
  queueLines,
  queueStates,
  runFraction,
  updateQueue,
} from './run-queue';
import { scrollTo, useMovableWindow } from './scroll';
import { cursorInView, topForDrag } from './scrollbar';
import { highlighted, searchTargets } from './search';
import { type MacupUpdate, SELF_UPDATE_LABEL } from './self-update';
import {
  type DashboardSession,
  type InfoSubject,
  RUNNING,
  type RunLine,
  type VerbRequest,
  canRemove,
} from './session';
import {
  PREFERENCE_KEYS,
  type SettingsStatus,
  outrankedBy,
  settingsLines,
  stepPills,
  stepSetting,
} from './settings';
import {
  type ColumnId,
  type ColumnWants,
  ROW_MARKER,
  bigWindowBox,
  bundleCardCells,
  centredBox,
  columnWidths,
  fitView,
  innerCells,
  pagerRows,
  placeRows,
  windowInner,
} from './size';
import type { StarOutcome } from './star';
import { HeaderButton, headerButtonCells } from './tab-bar';
import { ALL_TAB, BUNDLES_TAB, type Tab } from './tabs';
import { useThemeCycle } from './theme-cycle';
import { ThemeFlash } from './theme-flash';
import { useFilterInput, useMultiSelect, useSpinner } from './widgets';
import {
  type ViewLine,
  type WindowLine,
  helpWindowLines,
  keepRunLines,
  layoutLines,
  placeLabel,
  plainText,
  updateWindowLines,
} from './window-lines';
import {
  AboutWindow,
  BAR_Z,
  BarShown,
  FloatingWindow,
  LoadingCard,
  type LoadingLine,
  type PagerStatus,
  PagerWindow,
  SettingsWindow,
  SystemWindow,
  WindowButton,
  smallWindowWidth,
  windowButtonCells,
} from './windows';
import { type WizardKey, scanning, wizardBusy } from './wizard';
import { WizardWindow, useWizard } from './wizard-view';

/** What the dashboard draws. */
export interface DashboardProps {
  /** The tabs, in bar order. */
  readonly tabs: readonly Tab[];
  /**
   * The backends to check as the Dashboard opens, in registry order: one tab
   * each. Settings changes them through the session (ADR 0099).
   */
  readonly plugins: readonly Plugin[];
  /** What the applist tracks, shown before any backend answers. */
  readonly tracked: readonly TrackedPackage[];
  /** Check one backend. Resolves with the outcome and never rejects. */
  readonly check: (plugin: Plugin) => Promise<BackendCheck>;
  /** Run the doctor's checks for the Doctor and System windows, and resolve with its report. */
  readonly doctor: () => Promise<DoctorReport>;
  /** Put a finished update's output on the clipboard (`clipboard.ts`). */
  readonly copy: (text: string) => Promise<CopyOutcome>;
  /** Open macup's GitHub page from About's Star on GitHub button (`star.ts`, #564). */
  readonly star: () => Promise<StarOutcome>;
  /**
   * Ask whether a newer macup is out, once, as the Dashboard opens (ADR
   * 0098). Resolves undefined when none is or the check fails, and never
   * rejects. Absent, the Dashboard never asks.
   */
  readonly selfUpdate?: () => Promise<MacupUpdate | undefined>;
  /** Read every bundle for the bundles tab. Reads only, and never fetches. */
  readonly bundles: () => Promise<readonly BundleEntry[]>;
  /** Runs the verbs, records them for the exit report, and feeds the run window. */
  readonly session: DashboardSession;
  /** The theme the Dashboard opens in, which c and C step from (#535). */
  readonly theme: ThemeName;
  /** A theme's colour for each role, as SGR parameters from the theme tokens. */
  readonly colorsFor: (theme: ThemeName) => Readonly<Record<Role, string>>;
  /**
   * Save a theme as the applist's `ui.theme`: the one c or C picked (#535),
   * or the one Settings picked (#698). Absent, no theme is saved.
   */
  readonly saveTheme?: (theme: ThemeName) => Promise<void>;
  /**
   * Whether `--theme` chose the run's theme, so a pick on c or C lasts for
   * this run only, and Settings saves its pick for a later run (#698).
   */
  readonly themeFromFlag?: boolean;
  /** Whether the terminal takes no colour, as under `NO_COLOR`, so every theme draws as mono. */
  readonly plain?: boolean;
  /** Whether pills get rounded powerline caps (`roundPills()`). */
  readonly roundPills: boolean;
  /** Called on q or Ctrl-C. The caller tears the renderer down. */
  readonly onQuit: () => void;
  /**
   * The first-run wizard, open over the Dashboard from the first frame, and
   * the applist it writes (#673), and whether that applist is on disk
   * already, as when `macup setup` opens it (#674). Absent, the Dashboard
   * opens as it is.
   */
  readonly wizard?: { readonly applistPath: string; readonly existing?: boolean };
}

function palette(colors: Readonly<Record<Role, string>>): Palette {
  const out: Partial<Record<Role, ColorInput | undefined>> = {};
  for (const [role, params] of Object.entries(colors) as [Role, string][]) {
    const spec = sgrColor(params);
    out[role] =
      spec === undefined
        ? undefined
        : 'rgb' in spec
          ? RGBA.fromInts(...spec.rgb)
          : RGBA.fromIndex(spec.index);
  }
  // A scheme that paints its own background gives its body text for it (#446).
  if (out.screen !== undefined && out.ink !== undefined) out.text = out.ink;
  return out as Palette;
}

/** The Shortcuts toggle's word in the top bar, which has no key of its own (layout H). */
const SHORTCUTS = 'Shortcuts';

/**
 * The top bar's buttons in the order it draws them (#533, layout H), and the
 * key each sends when clicked, as the key map routes it. Shortcuts and the
 * close button have no key, so their cap is their word. A narrow bar shows
 * the keys alone, and keeps them in {@link WINDOW_BUTTONS_KEPT} order.
 */
const WINDOW_BUTTONS = [
  // Shown only while a newer macup is out (ADR 0098).
  [SELF_UPDATE_LABEL, SELF_UPDATE_KEY],
  [SHORTCUTS, SHORTCUTS],
  ['Refresh', REFRESH_KEY],
  ['Doctor', WINDOW_KEYS.doctor],
  ['System', WINDOW_KEYS.system],
  ['Settings', WINDOW_KEYS.settings],
  ['Help', WINDOW_KEYS.help],
  ['About', WINDOW_KEYS.about],
  [GLYPHS.close, GLYPHS.close],
] as const satisfies readonly (readonly [label: string, cap: string])[];

/**
 * The order a narrow top bar keeps its buttons in, the one kept longest
 * first: the close button stays, as the way out for a mouse, then Doctor,
 * then Update macup while it shows (ADR 0098). Settings follows Help (ADR
 * 0099). Refresh drops next to last (#497, #677), and Shortcuts first,
 * since Alt shows the shortcuts too.
 */
const WINDOW_BUTTONS_KEPT: readonly (typeof WINDOW_BUTTONS)[number][0][] = [
  GLYPHS.close,
  'Doctor',
  SELF_UPDATE_LABEL,
  'System',
  'Help',
  'Settings',
  'About',
  'Refresh',
  SHORTCUTS,
];

/** How long Copy to clipboard reads `✔ Copied` after it copies, in milliseconds. */
const COPIED_MS = 2000;

/** What a click on the skip question's buttons sends the wizard, as its keys do (#673). */
const KEY_YES: WizardKey = { name: 'y' };
/** What a click on the wizard's `✕` sends it: q, which asks whether to skip the setup. */
const KEY_QUIT: WizardKey = { name: 'q' };
const KEY_NO: WizardKey = { name: 'n' };

/** What the run window's title calls each verb once it ends: `Back out finished` (layout H). */
const RUN_NOUNS: Readonly<Record<VerbRequest['verb'], string>> = {
  install: 'Install',
  update: 'Update',
  'update-all': 'Update',
  reinstall: 'Reinstall',
  track: 'Track',
  untrack: 'Untrack',
  uninstall: 'Uninstall',
  'bundle-install': 'Install',
  'bundle-update': 'Update',
  'bundle-uninstall': 'Back out',
  setup: 'Setup',
  rescan: 'Rescan',
  'self-update': 'Update',
};

/** A check's line in the loading card: its glyph and role, and what it says. */
function loadingLine(
  check: BackendCheck | undefined,
  ms: number | undefined,
  spinner: string,
): Pick<LoadingLine, 'glyph' | 'role' | 'text'> {
  switch (check?.state) {
    case undefined:
    case 'checking':
      return { glyph: spinner, role: 'accent', text: 'Checking' };
    case 'loaded':
      return { glyph: GLYPHS.success, role: 'good', text: ms === undefined ? 'Done' : took(ms) };
    case 'unavailable':
      return { glyph: GLYPHS.unmarked, role: 'muted', text: withTime(check.reason, ms) };
    case 'timed-out':
      return { glyph: GLYPHS.timeout, role: 'warning', text: withTime(check.reason, ms) };
    case 'failed':
      return { glyph: GLYPHS.error, role: 'bad', text: withTime(check.reason, ms) };
  }
}

/** A check's time, as the loading card shows it: `2.1 s`. */
const took = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** A check's time, then what it came to: `30.0 s  Timed out after 30 s`. */
const withTime = (reason: string, ms: number | undefined): string =>
  ms === undefined ? reason : `${took(ms)}${spaces(LABEL_GAP)}${reason}`;

/** The marker a tab that reads on its own shows: checking while it reads, and none after. */
const loadMark = (reading: boolean): TabMark | undefined =>
  reading ? { kind: 'checking' } : undefined;

/** A list's place, as a card's title shows it: `12–30 / 214`. */
const counter = (from: number, to: number, of: number): string =>
  `${from}${GLYPHS.range}${to} / ${of}`;

/** Each column's head. */
const HEADS: Readonly<Record<ColumnId, string>> = {
  name: 'Name',
  backend: 'Plugin',
  installed: 'Installed',
  latest: 'Latest',
  pin: 'Pin',
  state: 'State',
};

/** The cells before each name in the installed view, where a bullet marks a tracked row. */
const trackedMark = (row: Row): string =>
  `${row.tracked ? GLYPHS.bullet : ' '}${spaces(GLYPH_CELLS - 1)}`;

/**
 * What one cell of `row` says, and in which role. `changing` is what its
 * state cell says while a verb works on it, `showTracked` puts the tracked mark
 * before the name, and `short` keeps only the state's glyph.
 */
function cell(
  row: Row,
  column: ColumnId,
  changing: string | undefined,
  showTracked: boolean,
  short = false,
): readonly [text: string, role: Role] {
  const pending = row.state === 'checking' ? GLYPHS.ellipsis : '';
  switch (column) {
    case 'name':
      return [showTracked ? `${trackedMark(row)}${row.name}` : row.name, 'text'];
    case 'backend':
      return [row.backend, 'muted'];
    case 'installed':
      return [row.installed ?? pending, 'muted'];
    case 'latest':
      return [row.latest ?? pending, row.state === 'outdated' ? 'good' : 'muted'];
    case 'pin':
      return [row.pin ?? '', 'info'];
    case 'state':
      if (short)
        return changing === undefined
          ? [STATES[row.state][0], STATES[row.state][2]]
          : [[...changing][0] ?? '', 'accent'];
      return changing === undefined
        ? [stateText(row.state), STATES[row.state][2]]
        : [changing, 'accent'];
  }
}

/** Whether the row's Installed cell ends with the outdated arrow: an outdated row with a version installed. */
const outdatedFrom = (row: Row): boolean => row.state === 'outdated' && row.installed !== undefined;

/** The cells the outdated arrow takes after an installed version. */
const ARROW_CELLS = visualWidth(` ${GLYPHS.arrow}`);

/**
 * The cells the longest text of each of `columns` takes over `rows`, for
 * {@link columnWidths}, the outdated arrow included after an installed version.
 */
function columnWants(
  rows: readonly Row[],
  columns: readonly ColumnId[],
  showTracked: boolean,
  short: boolean,
): ColumnWants {
  return Object.fromEntries(
    columns.map((column) => [
      column,
      Math.max(
        0,
        ...rows.map(
          (row) =>
            visualWidth(cell(row, column, undefined, showTracked, short)[0]) +
            (column === 'installed' && outdatedFrom(row) ? ARROW_CELLS : 0),
        ),
      ),
    ]),
  );
}

function TableHead({
  columns,
  widths,
  showTracked,
  short,
  colors,
}: {
  columns: readonly ColumnId[];
  widths: Readonly<Record<ColumnId, number>>;
  showTracked: boolean;
  short: boolean;
  colors: Palette;
}): ReactNode {
  // The name's head sits over the names, past the tracked mark. A State
  // column cut to its glyph has no room for its head.
  const lead = (c: ColumnId) => (c === 'name' && showTracked ? GLYPH_CELLS : 0);
  const head = (c: ColumnId) => (c === 'state' && short ? '' : HEADS[c]);
  // Each head is bold and underlined across its column, and the underline
  // stops at the gap before the next column (layout H).
  return (
    <text wrapMode="none" fg={colors.muted}>
      <span>{spaces(ROW_MARKER)}</span>
      {columns.map((c, i) => {
        const last = i === columns.length - 1;
        const cells = widths[c] - (last ? 0 : COLUMN_GAP) - lead(c);
        return (
          <span key={c}>
            {spaces(lead(c))}
            {head(c) === '' ? (
              spaces(cells)
            ) : (
              <span attributes={TextAttributes.BOLD | TextAttributes.UNDERLINE}>
                {fitCell(head(c), cells)}
              </span>
            )}
            {last ? '' : spaces(COLUMN_GAP)}
          </span>
        );
      })}
    </text>
  );
}

function TableRow({
  row,
  cursor,
  marked,
  changing,
  showTracked,
  short,
  columns,
  widths,
  colors,
  onPress,
}: {
  row: Row;
  cursor: boolean;
  marked: boolean;
  changing: string | undefined;
  showTracked: boolean;
  short: boolean;
  columns: readonly ColumnId[];
  widths: Readonly<Record<ColumnId, number>>;
  colors: Palette;
  onPress: () => void;
}): ReactNode {
  // The mark shares the cursor's marker cells, so a marked row keeps its columns in line.
  const marker = `${cursor ? GLYPHS.cursor : ' '} ${marked ? GLYPHS.marked : ' '}`;
  // The cursor row is a bar across the card, where the theme has one (#446).
  const bar = cursor ? colors.cursorRow : undefined;
  return (
    <box height={1} flexShrink={0} {...(bar === undefined ? {} : { backgroundColor: bar })}>
      <text wrapMode="none" onMouseDown={onPress}>
        <span fg={colors.selection}>{fitCell(marker, ROW_MARKER)}</span>
        {columns.map((column, i) => {
          const [text, role] = cell(row, column, changing, showTracked, short);
          const last = i === columns.length - 1;
          const fitted = columnText(text, widths[column], last);
          // An outdated row ends its Installed cell with an arrow in the
          // warning colour, where the cell has room for it (layout H).
          const arrow = ` ${GLYPHS.arrow}`;
          const room = widths[column] - (last ? 0 : COLUMN_GAP) - visualWidth(arrow);
          if (column === 'installed' && outdatedFrom(row) && visualWidth(text) <= room) {
            return (
              <span key={column}>
                <span fg={colors[role]}>{text}</span>
                <span fg={colors.warning}>{arrow}</span>
                <span>{spaces(widths[column] - visualWidth(text) - visualWidth(arrow))}</span>
              </span>
            );
          }
          return column === 'name' && cursor ? (
            <span key={column} fg={colors.selection} attributes={TextAttributes.BOLD}>
              {fitted}
            </span>
          ) : (
            <span key={column} fg={colors[role]}>
              {fitted}
            </span>
          );
        })}
      </text>
    </box>
  );
}

/** The other button of a dialog's two. */
const other = (focus: 0 | 1): 0 | 1 => (focus === 0 ? 1 : 0);

/** What the activity line asks before t untracks `rows`. */
function confirmText(rows: readonly Row[]): string {
  const [only] = rows;
  const what = rows.length === 1 && only !== undefined ? only.name : `${rows.length} packages`;
  return `Untrack ${what}?`;
}

const ACTIVITY: Readonly<Record<Activity['tone'], readonly [glyph: string, role: Role]>> = {
  checking: [GLYPHS.activity, 'muted'],
  good: [GLYPHS.success, 'good'],
  warning: [GLYPHS.warning, 'warning'],
};

/** A line of `width` cells that opens with a status glyph, as the activity line does. */
function GlyphLine({
  glyph,
  glyphColor,
  text,
  textColor,
  width,
}: {
  glyph: string;
  glyphColor: ColorInput | undefined;
  text: string;
  textColor: ColorInput | undefined;
  width: number;
}): ReactNode {
  return (
    <text wrapMode="none">
      <span fg={glyphColor}>{`${glyph}${spaces(GLYPH_GAP)}`}</span>
      <span fg={textColor}>{fitWords(text, width - GLYPH_CELLS).trimEnd()}</span>
    </text>
  );
}

function ActivityLine({
  line,
  spinner,
  width,
  colors,
}: { line: Activity; spinner: string | undefined; width: number; colors: Palette }): ReactNode {
  const [still, role] = ACTIVITY[line.tone];
  return (
    <GlyphLine
      glyph={spinner ?? still}
      glyphColor={colors[role]}
      text={line.text}
      textColor={colors.text}
      width={width}
    />
  );
}

/** A checking state for each of `plugins`, by its id. */
const allChecking = (plugins: readonly Plugin[]) =>
  new Map(plugins.map((p): [string, BackendCheck] => [p.manifest.id, CHECKING]));

/**
 * Every backend's check, started together, and a function that starts them
 * all again. A check that answers after a newer round started is dropped, so
 * a slow first answer never overwrites a fresh checking state. Each answer's
 * time since its round started, in milliseconds by `clock`, is kept for the
 * loading card. A plugin that Settings enables joins the round with a check
 * of its own, and one it disables leaves it, so the others keep their
 * answers (ADR 0099).
 */
function useChecks(
  plugins: readonly Plugin[],
  check: DashboardProps['check'],
  clock: { now(): number },
): [
  ReadonlyMap<string, BackendCheck>,
  () => void,
  (fresh: ReadonlyMap<string, BackendCheck>) => void,
  ReadonlyMap<string, number>,
] {
  const [checks, setChecks] = useState(() => allChecking(plugins));
  const [times, setTimes] = useState<ReadonlyMap<string, number>>(() => new Map());
  const round = useRef(0);
  const started = useRef(0);
  // The plugins checked now, which a check again reads.
  const current = useRef(plugins);
  const begin = useCallback(
    (some: readonly Plugin[]) => {
      const mine = round.current;
      for (const plugin of some) {
        void check(plugin).then((outcome) => {
          // A plugin Settings disabled while its check ran keeps no answer.
          if (round.current !== mine || !current.current.includes(plugin)) return;
          setChecks((prev) => new Map(prev).set(plugin.manifest.id, outcome));
          setTimes((prev) => new Map(prev).set(plugin.manifest.id, clock.now() - started.current));
        });
      }
    },
    [check, clock],
  );
  const run = useCallback(() => {
    round.current += 1;
    started.current = clock.now();
    setChecks(allChecking(current.current));
    setTimes(new Map());
    begin(current.current);
  }, [begin, clock]);
  useEffect(() => run(), [run]);
  useEffect(() => {
    const before = new Set(current.current.map((p) => p.manifest.id));
    const now = new Set(plugins.map((p) => p.manifest.id));
    current.current = plugins;
    const joined = plugins.filter((p) => !before.has(p.manifest.id));
    setChecks((prev) => {
      const next = new Map([...prev].filter(([id]) => now.has(id)));
      for (const [id, state] of allChecking(joined)) next.set(id, state);
      return next;
    });
    begin(joined);
  }, [plugins, begin]);
  // A verb's listing after it ran is the backend's check from then on.
  const mergeChecks = useCallback((fresh: ReadonlyMap<string, BackendCheck>) => {
    if (fresh.size > 0) setChecks((prev) => new Map([...prev, ...fresh]));
  }, []);
  return [checks, run, mergeChecks, times];
}

/**
 * What a run said, from the moment `start` is called, for the run window.
 * Lines said before the first run are not kept.
 */
function useRunLog(session: DashboardSession): {
  readonly said: readonly RunLine[];
  start(): void;
  stop(): void;
} {
  const [said, setSaid] = useState<readonly RunLine[]>([]);
  const recording = useRef(false);
  useEffect(
    () =>
      session.listen((line) => {
        if (recording.current) setSaid((prev) => keepRunLines([...prev, line]));
      }),
    [session],
  );
  const start = useCallback(() => {
    recording.current = true;
    setSaid([]);
  }, []);
  // A search, a rescan or the wizard says lines after the verb ends, and
  // they are not the run's, so the log stops when the verb settles.
  const stop = useCallback(() => {
    recording.current = false;
  }, []);
  return { said, start, stop };
}

/**
 * The Shortcuts toggle (layout H), the press that flips it, and whether Alt
 * can be held. A held Alt shows the shortcuts bar only over the kitty
 * keyboard protocol, so Shortcuts starts on, and turns off once the terminal
 * reports the protocol, which it can do after the first frame. Once the
 * person presses Shortcuts, their choice stands and no report changes it.
 */
function useShortcuts(): {
  readonly on: boolean;
  readonly press: () => void;
  readonly holdsAlt: boolean;
} {
  const renderer = useRenderer();
  const [kitty, setKitty] = useState(() => renderer.capabilities?.kitty_keyboard === true);
  const [chosen, setChosen] = useState<boolean | undefined>();
  useEffect(() => {
    const heard = (capabilities: TerminalCapabilities | null) => {
      if (capabilities?.kitty_keyboard === true) setKitty(true);
    };
    heard(renderer.capabilities);
    renderer.on('capabilities', heard);
    return () => {
      renderer.off('capabilities', heard);
    };
  }, [renderer]);
  const on = chosen ?? !kitty;
  return { on, press: () => setChosen(!on), holdsAlt: kitty };
}

/** The whole dashboard surface. */
export function Dashboard({
  tabs: firstTabs,
  plugins: firstPlugins,
  tracked: firstTracked,
  check,
  doctor: runDoctor,
  copy,
  star,
  selfUpdate: askSelfUpdate,
  bundles: readBundles,
  session,
  theme: firstTheme,
  colorsFor,
  saveTheme,
  themeFromFlag = false,
  plain = false,
  roundPills: firstRoundPills,
  onQuit,
  wizard: firstRun,
}: DashboardProps): ReactNode {
  const { width, height } = useTerminalDimensions();
  const { clock } = useRenderer();
  const [tabs, setTabs] = useState(firstTabs);
  const [plugins, setPlugins] = useState(firstPlugins);
  // Settings (ADR 0099): each plugin's setting as the applist holds it, the
  // row at the window's cursor, and why the last change did not save.
  const [settingRows, setSettingRows] = useState(() => session.settings());
  const [settingsAt, setSettingsAt] = useState(0);
  // What the status line says after the last change, where that is not the
  // usual line: why it did not save, or that a flag or a variable outranks it.
  const [settingsNote, setSettingsNote] = useState<SettingsStatus | undefined>();
  // Whether pills get rounded caps, which a new pill style in Settings changes (#698).
  const [roundPills, setRoundPills] = useState(firstRoundPills);
  // Whether a change is still being written. A press meanwhile changes nothing.
  const settingWrite = useRef(false);
  // The applist disables every plugin this OS supports, so the ALL tab says so.
  const everyDisabled =
    settingRows.length > 0 && settingRows.every((row) => row.setting === 'disabled');
  const [tracked, setTracked] = useState(firstTracked);
  const [selected, setSelected] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [checks, checkAgain, mergeChecks, checkTimes] = useChecks(plugins, check, clock);
  const marks = useMultiSelect();
  // The floating window on top (#446): the loading card while the first checks run.
  const [shownWindow, setShownWindow] = useState<WindowId | undefined>('loading');
  // A large window's first line in view, and whether the run window follows new output.
  const [windowTop, setWindowTop] = useState(0);
  const [following, setFollowing] = useState(false);
  // Whether Copy to clipboard reads `✔ Copied`.
  const [copied, setCopied] = useState(false);
  const runLog = useRunLog(session);
  // The verb the run window shows, the running one or the last to run. None
  // until a verb runs, so Alt with o has nothing to open.
  const [runVerb, setRunVerb] = useState<VerbRequest['verb'] | undefined>();
  // Each outdated row's versions when the update started, for its step's heading.
  const versionsAtStart = useRef<ReadonlyMap<string, string>>(new Map());
  // The packages an Update run set out to update, which its window lists (#718 follow-up).
  const [runQueue, setRunQueue] = useState<readonly QueueEntry[]>([]);
  // The tabs that show everything installed rather than what the applist tracks.
  const [installedTabs, setInstalledTabs] = useState<ReadonlySet<string>>(() => new Set());
  // The subtype each tab shows, by its id, where the tab has a subtype control
  // and shows one rather than all (layout H).
  const [subtypeBy, setSubtypeBy] = useState<Readonly<Record<string, string>>>({});
  // The table's filter, or the bundle table's, which typing fills (#558).
  const filter = useFilterInput();
  // A line the activity line says until the next key, and the rows an untrack waits to untrack.
  const [notice, setNotice] = useState<string | undefined>();
  const [confirming, setConfirming] = useState<readonly Row[] | undefined>();
  // The Actions menu while it is open, and the entry at its cursor.
  const [menu, setMenu] = useState<{ readonly cursor: number } | undefined>();
  // The Refresh menu while it is open, and the entry at its cursor (#677).
  const [refreshMenu, setRefreshMenu] = useState<{ readonly cursor: number } | undefined>();
  // The newer macup the top bar's Update macup button offers (ADR 0098),
  // asked once as the Dashboard opens, and dropped once a self-update lands.
  const [newer, setNewer] = useState<MacupUpdate | undefined>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked once, on mount.
  useEffect(() => {
    let live = true;
    void askSelfUpdate?.().then((update) => {
      if (live) setNewer(update);
    });
    return () => {
      live = false;
    };
  }, []);
  // The confirm dialog while one is open, as its key layer, and the button
  // with the focus: 0 for yes. Update all's opens on yes, and so does
  // Update's over two or more rows, which holds the rows it updates and
  // takes Update all's keys. Uninstall's (#534) holds the rows it removes
  // and opens on Cancel. Untrack asks on the activity line instead, through
  // `confirming` above.
  const [dialog, setDialog] = useState<
    | {
        readonly kind: 'confirm-all';
        readonly focus: 0 | 1;
        /** The rows Update updates, or undefined for Update all. */
        readonly rows?: readonly Row[];
      }
    | { readonly kind: 'confirm-self-update' | 'confirm-quit'; readonly focus: 0 | 1 }
    | { readonly kind: 'confirm-uninstall'; readonly rows: readonly Row[]; readonly focus: 0 | 1 }
    | undefined
  >();
  // The verb running now, and the row key of the package it is changing.
  const [running, setRunning] = useState<VerbRequest['verb'] | undefined>();
  const [changing, setChanging] = useState<string | undefined>();
  // Whether Alt is held, so each button, tab and menu entry shows its key (#535).
  const [alt, setAlt] = useState(false);
  // The Shortcuts toggle (layout H): while it is on, the shortcuts bar stays
  // shown in a row of its own. While it is off, the bar draws over the bottom
  // row only while Alt is held. It starts off only where Alt can be held.
  const shortcuts = useShortcuts();
  const shortcutsOn = shortcuts.on;
  const barShown = shortcutsOn || alt;
  // Whether I has shown the Info sidebar, what each row's info command came
  // to this session, and the sidebar's first line in view (#497).
  const [infoShown, setInfoShown] = useState(false);
  // Whether the bundle card docks on BUNDLES, until the person closes it (layout H).
  const [bundleCardOn, setBundleCardOn] = useState(true);
  const [infoCache, setInfoCache] = useState<InfoCache>(() => new Map());
  const [infoTop, setInfoTop] = useState(0);
  // The theme c and C step through, and the change flashing on screen (#535).
  const themes = useThemeCycle(
    firstTheme,
    themeFromFlag ? undefined : saveTheme,
    plain,
    clock,
    setNotice,
  );
  // Settings' theme, pill style and notify as the applist holds them, read
  // again after each change and after each theme save, so a theme that alt+c
  // saved shows there too (#698). What outranks the applist for this run:
  // --theme, and MACUP_PILLS.
  const [preferenceValues, setPreferenceValues] = useState(() => session.preferences());
  useEffect(() => {
    if (themes.saves > 0) setPreferenceValues(session.preferences());
  }, [themes.saves, session]);
  const pillsVariable = session.pillsVariable();
  const preferences = {
    values: preferenceValues,
    outranked: {
      ...(themeFromFlag ? { theme: themes.name } : {}),
      ...(pillsVariable === undefined ? {} : { pills: pillsVariable }),
    },
  };
  // The doctor's checks, for the Doctor and System windows.
  const doctor = useDoctor(runDoctor);
  // The bundles tab's read, and its cursors over the bundles and an open bundle.
  const bundleLoad = useBundleLoad(readBundles);
  const bundleTab = useBundleTab(bundleLoad, plugins, checks, filter.value);
  // An install or back-out's preview, while it is planned or shows. A plan
  // that fails says why on the activity line.
  const bundleAction = useBundleAction(session, plugins, setNotice);
  const previewing = bundleAction.state;
  // The ALL tab's place in the bar.
  const allTab = Math.max(
    0,
    tabs.findIndex((t) => t.id === ALL_TAB),
  );
  // The first-run wizard (#673). Its finish runs the setup verb in the run
  // window and opens the ALL tab on the new tracked rows. Its skip writes an
  // empty applist with no window, so the empty Dashboard shows, and says so
  // on the activity line when the write fails, since the wizard opens again.
  const wizardHook = useWizard(session, firstRun !== undefined, {
    finish: (groups, bundles) => {
      openTab(allTab);
      start({ verb: 'setup', groups, bundles });
    },
    skip: () => {
      setRunning('setup');
      void session
        .run({ verb: 'setup', groups: [], bundles: [] }, checks, () => {})
        .then((result) => {
          setRunning(undefined);
          if (result.applist === undefined)
            setNotice(
              'The applist was not written, so setup opens again next time. The output says why.',
            );
        });
    },
  });
  const openWizard = wizardHook.wizard;
  // The rescan the Refresh menu opens (#677). Its enter tracks the accepted
  // lists, and the ALL tab shows the new rows.
  const rescanHook = useRescan(session, (groups) => {
    openTab(allTab);
    start({ verb: 'rescan', groups });
  });
  const openRescan = rescanHook.rescan;
  const wizardTurns =
    openWizard !== undefined &&
    (wizardBusy(openWizard) || [...wizardHook.glances.values()].some((g) => g.kind === 'planning'));
  const fit = fitView(width, height, shortcutsOn);
  // The rows a view in the table's place has, as the search results and the bundles tab are.
  const place = placeRows(fit);
  // The cards' contents sit inside their border and padding.
  const content = cardInner(width);
  const search = useSearchOverlay(
    session,
    plugins,
    tracked,
    (target, names) =>
      start({
        verb: 'track',
        backend: target.backend,
        names,
        ...(target.subtype === undefined ? {} : { subtype: target.subtype }),
      }),
    overlayListRows(place),
  );
  // The spinner turns while anything runs: a verb, a search, a backend's check or the doctor.
  const checking = [...checks.values()].some((c) => c.state === 'checking');
  const spinner = useSpinner(
    running !== undefined ||
      search.overlay?.step === 'searching' ||
      checking ||
      doctor.state.step === 'running' ||
      bundleLoad.state.step === 'loading' ||
      wizardTurns ||
      (openRescan !== undefined && scanning(openRescan)),
    clock,
  );
  const theme = palette(colorsFor(themes.name));
  const tabId = tabs[selected]?.id ?? ALL_TAB;
  // The ALL tab can track when any backend can. Xcode, System and doctor cannot.
  const tracks = (backend: string): boolean =>
    plugins.some((p) => p.manifest.id === backend && canTrack(p));
  const trackable = tabId === ALL_TAB ? plugins.some(canTrack) : tracks(tabId);
  // s searches only where a backend on the tab can search and track what it finds.
  const searchable = searchTargets(plugins, tabId).length > 0;
  const view: TableView = trackable && installedTabs.has(tabId) ? 'installed' : 'tracked';
  // A plugin with subtypes shows all its rows, or one subtype's by the row's
  // subtype field (layout H). The ALL tab has no subtype control.
  const everyViewRow = tableRows(plugins, tracked, checks, tabId, view);
  const subtypes = subtypeChoices(
    plugins.find((p) => p.manifest.id === tabId)?.manifest.subtypes,
    everyViewRow,
  );
  const subtypeAt = Math.max(
    0,
    subtypes.findIndex((c) => c.id !== undefined && c.id === subtypeBy[tabId]),
  );
  const viewRows = ofSubtype(everyViewRow, subtypes[subtypeAt]?.id);
  // The chosen subtype's name when it has no rows and the plugin has others,
  // so the table names the subtype and not the whole plugin as empty.
  const subtypeEmpty =
    viewRows.length === 0 && everyViewRow.length > 0 ? subtypes[subtypeAt]?.label : undefined;
  const needle = filter.value.toLowerCase();
  const rows =
    needle === '' ? viewRows : viewRows.filter((r) => r.name.toLowerCase().includes(needle));
  const allRows = tableRows(plugins, tracked, checks, ALL_TAB);
  const at = Math.min(cursor, Math.max(0, rows.length - 1));
  // The table scrolls only when the cursor would leave it.
  const [first, moveView] = useMovableWindow(at, fit.rows, rows.length);
  const { state: doctorState, run: runDoctorAgain } = doctor;
  // The loading card closes by itself once every plugin has answered or run
  // out of time. Later checks show on the activity line instead.
  useEffect(() => {
    if (shownWindow === 'loading' && !checking) setShownWindow(undefined);
  }, [shownWindow, checking]);
  // The bundles tab reads its bundles the first time it opens. Its strip has
  // a line more than a backend tab's, taken from the table.
  const onBundles = tabId === BUNDLES_TAB;
  const { state: bundleState, run: readBundlesAgain } = bundleLoad;
  useEffect(() => {
    if (onBundles && bundleState.step === 'idle') readBundlesAgain();
  }, [onBundles, bundleState.step, readBundlesAgain]);
  const bundleView = bundleTab.view;
  const bundleOpen = bundleView.open !== undefined;
  // On BUNDLES the bundle card takes Info's place (layout H). It shows the
  // bundle at the cursor, or the one Enter moved into, while no preview
  // shows. It docks where the screen has room and the person has not closed
  // it. alt+I and its tab's cross close it, and alt+I and the INFO tab dock
  // it again. Where it cannot dock, the cursor in it floats it over the list.
  // The Actions menu floats on the same layer, so the floating card steps
  // aside while the menu is open.
  const bundleShown =
    previewing === undefined ? (bundleView.open ?? bundleView.rows[bundleView.at]) : undefined;
  const bundleCardHere = onBundles && bundleShown !== undefined && infoDocks(width);
  const bundleDocked = bundleCardHere && bundleCardOn;
  const bundleFloats = onBundles && bundleOpen && bundleShown !== undefined && !bundleDocked;
  // The Info sidebar shows the selection (#497, #561): the row at a package
  // table's cursor, or the search result highlighted. `hasInfo` decides
  // where it has something to show, once for alt+I, through the mode, and
  // the INFO tab alike (#597).
  // It docks where the screen has room for it and floats where it does not.
  // It works out the info command of its package, shows it, then runs it,
  // once a session for each package. A step that lands after the selection
  // moved on is dropped, and a command worked out for a package no longer
  // selected does not run (ADR 0094).
  const infoSubject: InfoSubject | undefined = onBundles
    ? undefined
    : search.overlay === undefined
      ? rows[at]
      : highlighted(search.overlay, plugins);
  const infoHere = hasInfo({
    tab: onBundles ? 'bundles' : 'table',
    searching: search.overlay !== undefined,
    selected: onBundles ? bundleCardHere : infoSubject !== undefined,
  });
  const infoOn = infoShown && infoHere && !onBundles;
  const infoDocked = infoOn && infoDocks(width);
  const infoFloats = infoOn && !infoDocked;
  const infoKey = infoOn ? infoSubject?.key : undefined;
  const currentInfoKey = useRef<string | undefined>(undefined);
  currentInfoKey.current = infoKey;
  useEffect(() => {
    if (infoKey === undefined || infoSubject === undefined || infoCache.has(infoKey)) return;
    void loadInfo(
      infoKey,
      () => session.resolveInfo(infoSubject, checks),
      () => currentInfoKey.current,
      setInfoCache,
    );
  }, [infoKey, infoSubject, infoCache, session, checks]);
  // A new package's info starts at its top.
  useEffect(() => {
    if (infoKey !== undefined) setInfoTop(0);
  }, [infoKey]);
  // The bundles tab draws no header row, so its body takes that row too.
  const bundleArea = place + CARD_HEADER_ROWS + TABLE_HEAD_ROWS;
  const bundlePage = bundleBodyRows(bundleArea);
  const bundleLength = bundleView.rows.length;
  const bundleAt = bundleView.at;
  const [bundleFirst, moveBundleView] = useMovableWindow(bundleAt, bundlePage, bundleLength);
  // The large window's lines, laid out at its width, and the part in view.
  // The activity line shows under the cards where neither the Display row
  // nor the Actions row holds it: in search, and on BUNDLES with no Actions row.
  const bigBox = bigWindowBox(
    width,
    height,
    search.overlay !== undefined || (onBundles && !fit.actions),
    shortcutsOn,
  );
  // An Update of two or more packages lists them at the run window's top,
  // each with how it stands (#718 follow-up).
  const runHead =
    shownWindow === 'run'
      ? queueLines(runQueue, queueStates(runQueue, runLog.said, running === undefined), spinner)
      : [];
  const pageRows = pagerRows(bigBox, runHead.length);
  const pluginNames = plugins.map(
    (p) => tabs.find((t) => t.id === p.manifest.id)?.label ?? p.manifest.id,
  );
  const runDone = running === undefined;
  const windowLines: readonly WindowLine[] =
    shownWindow === 'doctor'
      ? doctorWindowLines(doctorState)
      : shownWindow === 'help'
        ? helpWindowLines(helpGroups(), pluginNames)
        : shownWindow === 'run'
          ? updateWindowLines(runLog.said, runDone, (key) => versionsAtStart.current.get(key))
          : [];
  const laidOut = layoutLines(windowLines, windowInner(bigBox), spinner);
  const lastWindowTop = Math.max(0, laidOut.length - pageRows);
  const windowFirst = following ? lastWindowTop : Math.min(windowTop, lastWindowTop);
  // Move the large window's view to `to`. The run window follows its output again once the view reaches its end.
  const windowTo = (to: number) => {
    const top = Math.max(0, Math.min(lastWindowTop, to));
    setWindowTop(top);
    setFollowing(shownWindow === 'run' && top >= lastWindowTop);
  };

  // Follow the package being changed: the cursor moves to its row, on the
  // ALL tab when the open tab does not hold it. Where the open tab holds it
  // under another subtype, the tab shows all its subtypes instead.
  const followAt = changing === undefined ? -1 : rows.findIndex((r) => r.key === changing);
  const subtypeHides =
    followAt < 0 && subtypeBy[tabId] !== undefined && everyViewRow.some((r) => r.key === changing);
  useEffect(() => {
    if (changing === undefined) return;
    if (followAt >= 0) setCursor(followAt);
    else if (subtypeHides)
      setSubtypeBy((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([tab]) => tab !== tabId)),
      );
    else if (tabId !== ALL_TAB) {
      // The filter belongs to the table it was typed on.
      filter.clear();
      setSelected(allTab);
    }
  }, [changing, followAt, subtypeHides, tabId, allTab, filter.clear]);

  // Open the run window on its output, its view at the newest line.
  const openRun = () => {
    setShownWindow('run');
    setFollowing(true);
  };

  // Every verb runs in the run window (#446, layout H), which follows its output.
  const start = (request: VerbRequest) => {
    setRunning(request.verb);
    setRunVerb(request.verb);
    versionsAtStart.current = new Map(
      allRows.flatMap((r): [string, string][] =>
        r.installed !== undefined && r.latest !== undefined
          ? [[r.key, `${r.installed} ${GLYPHS.arrow} ${r.latest}`]]
          : [],
      ),
    );
    runLog.start();
    setRunQueue(
      request.verb === 'update'
        ? updateQueue(request.rows)
        : request.verb === 'update-all'
          ? updateQueue(outdated)
          : [],
    );
    setCopied(false);
    setWindowTop(0);
    openRun();
    marks.clear();
    void session.run(request, checks, setChanging).then((result) => {
      mergeChecks(result.checks);
      if (result.applist !== undefined) {
        setTabs(result.applist.tabs);
        setTracked(result.applist.tracked);
      }
      // A bundle verb, even one that stopped part way, or an applist write
      // opened the next round, so the bundles tab reads its set (ADR 0093).
      if (request.verb.startsWith('bundle-') || result.applist !== undefined) readBundlesAgain();
      // The newer macup is on disk, so the button has no more to offer (ADR 0098).
      if (result.selfUpdated === true) setNewer(undefined);
      runLog.stop();
      setChanging(undefined);
      setRunning(undefined);
    });
  };

  // The rows a verb acts on: the marked rows, wherever they are and in
  // either view, or else the row at the cursor. On BUNDLES it is the package
  // at the bundle card's cursor, tracked as the applist tracks it.
  const trackedKeys = new Set(allRows.filter((r) => r.tracked).map((r) => r.key));
  const targets = (): Row[] => {
    if (onBundles) {
      const row = bundleOpen ? bundleView.packages[bundleView.packageAt] : undefined;
      return row === undefined ? [] : [{ ...row, tracked: trackedKeys.has(row.key) }];
    }
    if (marks.marked.size > 0) {
      const every = [...allRows, ...tableRows(plugins, tracked, checks, ALL_TAB, 'installed')];
      return [...new Map(every.map((r) => [r.key, r])).values()].filter((r) =>
        marks.marked.has(r.key),
      );
    }
    const row = rows[at];
    return row === undefined ? [] : [row];
  };

  // t tracks rows that are all untracked, and asks before it untracks rows
  // that are all tracked. A mark of both, or of a backend that cannot track,
  // changes nothing and says why.
  const trackOrUntrack = () => {
    const picked = targets();
    if (picked.length === 0) return;
    const untrackable = [
      ...new Set(picked.filter((r) => !tracks(r.backend)).map((r) => r.backend)),
    ];
    if (untrackable.length > 0)
      return setNotice(`Packages from ${untrackable.join(', ')} cannot be tracked`);
    const untracked = picked.filter((r) => !r.tracked).length;
    if (untracked === picked.length) return start({ verb: 'track', rows: picked });
    if (untracked > 0)
      return setNotice('Mark only tracked or only untracked packages, then press alt+t again');
    setConfirming(picked);
  };

  // The Actions menu's entries for the marked rows or the row at the cursor,
  // and running one: the verbs run at once, and an untrack and an uninstall
  // ask first. A faint entry takes no key or click, and the cursor passes it.
  const removes = (backend: string): boolean =>
    plugins.some((p) => p.manifest.id === backend && canRemove(p));
  // The bundle card holds the bundle, so its packages offer no Info entry.
  const entries = actionsFor(targets(), tracks, removes).filter(
    (e) => !(onBundles && e.id === 'info'),
  );
  const runnable = entries.flatMap((entry, i) => (entry.faint ? [] : [i]));
  const runEntry = (index: number) => {
    const entry = entries[index];
    if (entry === undefined || entry.faint) return;
    setMenu(undefined);
    if (entry.id === 'info') return setInfoShown(true);
    if (entry.id === 'untrack') return setConfirming(entry.rows);
    if (entry.id === 'uninstall')
      return setDialog({ kind: 'confirm-uninstall', rows: entry.rows, focus: 1 });
    if (entry.id === 'update') return askUpdate(entry.rows);
    start({ verb: entry.id, rows: entry.rows });
  };
  // Update over two or more outdated rows asks first, in a dialog that lists
  // them, as Update all does. One row updates at once.
  const askUpdate = (rows: readonly Row[]) => {
    const queue = rows.filter((r) => r.state === 'outdated');
    if (queue.length < 2) return start({ verb: 'update', rows: [...rows] });
    setDialog({ kind: 'confirm-all', focus: 0, rows: queue });
  };
  const uninstall = () => {
    setDialog(undefined);
    if (dialog?.kind === 'confirm-uninstall') start({ verb: 'uninstall', rows: dialog.rows });
  };

  // Check every backend again, as alt+r does, and on the bundles tab read
  // the bundles again too.
  const checkHere = () => {
    checkAgain();
    if (onBundles) readBundlesAgain();
  };

  // The Refresh menu's entries, faint while a verb or a check runs, and
  // running one (#677): the check runs as alt+r runs it on the open tab, and
  // the rescan scans every plugin on the Dashboard that tracks packages.
  const busy = !refreshes({ running: running !== undefined, checking });
  const refreshItems = refreshEntries(busy);
  const runRefresh = (id: RefreshId | undefined) => {
    setRefreshMenu(undefined);
    if (busy || id === undefined) return;
    if (id === 'rescan') return rescanHook.open(plugins.filter(canTrack).map((p) => p.manifest.id));
    checkHere();
  };

  // The tracked packages on the tab with an update, which Update all updates.
  const trackedRows = tableRows(plugins, tracked, checks, tabId, 'tracked');
  const outdated = session.updateAllRows(tracked, checks, tabId);
  const updateAll = () => {
    setDialog(undefined);
    if (dialog?.kind === 'confirm-all' && dialog.rows !== undefined)
      return start({ verb: 'update', rows: [...dialog.rows] });
    if (tabId !== ALL_TAB) return start({ verb: 'update-all', backends: [tabId] });
    start({ verb: 'update-all', backends: plugins.map((p) => p.manifest.id), composite: true });
  };

  // Update macup itself, once its dialog says yes (ADR 0098).
  const selfUpdate = () => {
    setDialog(undefined);
    if (newer !== undefined && running === undefined) start({ verb: 'self-update' });
  };
  // The dialog's yes, by the dialog open.
  const dialogYes = () =>
    dialog?.kind === 'confirm-uninstall'
      ? uninstall()
      : dialog?.kind === 'confirm-self-update'
        ? selfUpdate()
        : dialog?.kind === 'confirm-quit'
          ? quit()
          : updateAll();
  // The one rule for every way to quit, the top bar's close button and each
  // key the Key map gives the quit action: quit at once while no verb runs.
  // While a verb runs, ask first, with the focus on Cancel, and quit once the
  // question is open (layout H). The question takes the menus' place.
  const quit = () => {
    if (running === undefined || dialog?.kind === 'confirm-quit') return onQuit();
    setMenu(undefined);
    setRefreshMenu(undefined);
    setDialog({ kind: 'confirm-quit', focus: 1 });
  };
  // Once the verb ends, nothing is left to ask about, so its question closes.
  useEffect(() => {
    if (running === undefined) setDialog((now) => (now?.kind === 'confirm-quit' ? undefined : now));
  }, [running]);

  // Clear the filter, and put the table's cursor on its first row.
  const clearFilter = () => {
    filter.clear();
    setCursor(0);
  };

  // The cursor on the first row of the open list: the bundle table or the package table.
  const toFirstRow = () => (onBundles ? bundleTab.place(0) : setCursor(0));

  // Open the tab at `index`, as alt+1 to alt+9 and a click on a tab do.
  const openTab = (index: number) => {
    if (index < 0 || index >= tabs.length || index === selected) return;
    setSelected(index);
    clearFilter();
  };

  // Open a window on top (#446). Doctor and System read the doctor's checks,
  // which run the first time either opens. Settings opens on the first
  // plugin, with no error from the last time it was open.
  const openWindow = (id: WindowId) => {
    setShownWindow(id);
    setWindowTop(0);
    setFollowing(false);
    if ((id === 'doctor' || id === 'system') && doctorState.step === 'idle') runDoctorAgain();
    if (id === 'settings') {
      setSettingsAt(0);
      setSettingsNote(undefined);
    }
  };

  // Step the setting at the Settings window's cursor, and write it to the
  // applist at once (ADR 0099). Nothing changes while a verb runs, or while
  // the last change is still being written. Once it saves, the tabs, the
  // rows and the badges follow: a disabled plugin's tab goes, and ALL opens
  // in its place where it was open. A write that fails says why in the
  // window, and the setting stays as it was.
  const changeSetting = (step: 1 | -1) => {
    if (running !== undefined || settingWrite.current) return;
    const row = settingRows[settingsAt];
    if (row === undefined) {
      const key = PREFERENCE_KEYS[settingsAt - settingRows.length];
      return key === undefined ? undefined : changePreference(key, step);
    }
    settingWrite.current = true;
    const openId = tabId;
    void session.setPlugin(row.id, stepSetting(row.setting, step)).then((result) => {
      settingWrite.current = false;
      setSettingRows(session.settings());
      if (!result.saved) return setSettingsNote({ kind: 'failed', error: result.error });
      setSettingsNote(undefined);
      setPlugins(result.plugins);
      setTracked(result.applist.tracked);
      setTabs(result.applist.tabs);
      const still = result.applist.tabs.findIndex((t) => t.id === openId);
      if (still >= 0) return setSelected(still);
      filter.clear();
      setSelected(
        Math.max(
          0,
          result.applist.tabs.findIndex((t) => t.id === ALL_TAB),
        ),
      );
    });
  };

  // Step the theme, the pill style or notify, and write it to the applist at
  // once (#698). The theme takes alt+c's own step and save, so the two never
  // disagree. Under --theme, the theme on show stays, and only the save is
  // shared. A new pill style draws at once. Where a flag or a variable
  // outranks the value, the window says the change shows once it is gone.
  const changePreference = (key: (typeof PREFERENCE_KEYS)[number], step: 1 | -1) => {
    const by = outrankedBy(key, preferences.outranked)?.by;
    const done = (error: string | undefined) => {
      settingWrite.current = false;
      setPreferenceValues(session.preferences());
      setSettingsNote(
        error !== undefined
          ? { kind: 'failed', error }
          : by === undefined
            ? undefined
            : { kind: 'outranked', by },
      );
    };
    const { values } = preferences;
    if (key === 'theme') {
      if (!themeFromFlag) {
        settingWrite.current = true;
        return void themes.pick(step).then(done);
      }
      if (saveTheme === undefined) return;
      settingWrite.current = true;
      return void saveTheme(stepTheme(values.theme.value, step)).then(
        () => done(undefined),
        (err: unknown) => done(errorMessage(err)),
      );
    }
    settingWrite.current = true;
    void session
      .setPreference(
        key === 'pills'
          ? { key, value: stepPills(values.pills.value, step) }
          : { key, value: !values.notify.value },
      )
      .then((result) => {
        if (result.saved) setRoundPills(result.roundPills);
        done(result.saved ? undefined : result.error);
      });
  };

  // Copy the finished run's output, as plain text, and say so on its button.
  const copyRun = () => {
    void copy(plainText(windowLines)).then((outcome) => {
      if (outcome.via === 'none') return setNotice(`Could not copy the output. ${outcome.reason}`);
      setCopied(true);
      clock.setTimeout(() => setCopied(false), COPIED_MS);
    });
  };

  // Open macup's GitHub page from About, and say so when it does not open (#564).
  const starRun = () => {
    void star().then((outcome) => {
      if (!outcome.opened) setNotice(`Could not open GitHub. ${outcome.reason}`);
    });
  };

  // Close the docked bundle card, and take the cursor out of it.
  const closeBundleCard = () => {
    setBundleCardOn(false);
    if (bundleOpen) bundleTab.step({ kind: 'back' }, bundlePage);
  };

  // The window on top: one a key opened, or else Info where it floats.
  const onTop: WindowId | undefined = shownWindow ?? (infoFloats ? 'info' : undefined);
  // Close the window on top. Closing the Info window hides the sidebar too.
  const closeWindow = () =>
    shownWindow === undefined ? setInfoShown(false) : setShownWindow(undefined);

  // What the Dashboard shows that decides what its keys do (`keymap.ts`).
  // The window on top takes the keys before anything under it, and the Quit
  // question takes them before every window, since any of them can be open
  // while a verb runs.
  const modal: Modal | undefined =
    dialog?.kind === 'confirm-quit'
      ? { kind: dialog.kind }
      : openWizard !== undefined
        ? { kind: 'wizard', wizard: openWizard }
        : openRescan !== undefined
          ? { kind: 'rescan', rescan: openRescan }
          : onTop !== undefined
            ? {
                kind: 'window',
                window: { id: onTop, checking: doctorState.step === 'running', done: runDone },
              }
            : search.overlay !== undefined
              ? { kind: 'overlay', overlay: search.overlay }
              : previewing !== undefined
                ? {
                    kind: 'preview',
                    verb: previewing.step === 'preview' ? previewing.preview.verb : previewing.verb,
                    shows: previewing.step === 'preview',
                  }
                : menu !== undefined
                  ? { kind: 'actions' }
                  : refreshMenu !== undefined
                    ? { kind: 'refresh' }
                    : dialog !== undefined
                      ? { kind: dialog.kind }
                      : confirming !== undefined
                        ? { kind: 'confirm' }
                        : undefined;
  const mode: Mode = {
    ...(modal === undefined ? {} : { modal }),
    output: runVerb !== undefined,
    tab: onBundles
      ? {
          kind: 'bundles',
          open: bundleOpen,
          filtered: filter.value !== '',
          empty: bundleView.rows.length === 0,
        }
      : {
          kind: 'table',
          trackable,
          searchable,
          view,
          filtered: filter.value !== '',
          marked: marks.marked.size > 0,
          subtyped: subtypes.length > 0,
        },
    info: infoHere,
    running: running !== undefined,
    checking,
    selfUpdate: newer !== undefined,
  };

  // Carries out what a key does in the key map. `key` is the press itself,
  // which the filter's input and the search overlay read.
  const dispatch = (action: Action, key: KeyEvent) => {
    switch (action.kind) {
      case 'quit':
        return quit();
      case 'open-window':
        return openWindow(action.window);
      case 'close-window':
        return closeWindow();
      // The key map offers Info only where `hasInfo` says it has something
      // to show (#561, #597). On BUNDLES it closes the bundle card, or docks it again.
      case 'info':
        if (onBundles) return bundleDocked ? closeBundleCard() : setBundleCardOn(true);
        return setInfoShown((shown) => !shown);
      case 'copy':
        return copyRun();
      case 'settings-move':
        return setSettingsAt((i) =>
          Math.max(0, Math.min(settingRows.length + PREFERENCE_KEYS.length - 1, i + action.step)),
        );
      case 'settings-step':
        return changeSetting(action.step);
      case 'star':
        return starRun();
      case 'output':
        return openRun();
      case 'tab':
        setSelected((i) => (i + action.step + tabs.length) % tabs.length);
        return clearFilter();
      case 'open-tab':
        return openTab(action.index);
      case 'open-bundles':
        return openTab(tabs.findIndex((t) => t.id === BUNDLES_TAB));
      case 'theme':
        return themes.step(action.step);
      case 'move':
        return setCursor(scrollTo(action.move, at, rows.length, fit.rows));
      case 'scroll':
        if (action.pane === 'preview') return bundleAction.scroll(action.move, bundleArea);
        return windowTo(scrollTo(action.move, windowFirst, lastWindowTop + 1, pageRows));
      // A typed key or Backspace edits the filter, and Escape clears it. The
      // cursor goes back to the first row of the list the filter narrows.
      case 'type':
        filter.key(key);
        return toFirstRow();
      case 'clear-filter':
        filter.clear();
        return toFirstRow();
      case 'clear-marks':
        return marks.clear();
      case 'view':
        setInstalledTabs((prev) => {
          const next = new Set(prev);
          if (!next.delete(tabId)) next.add(tabId);
          return next;
        });
        return setCursor(0);
      case 'subtype':
        return pickSubtype((subtypeAt + 1) % Math.max(1, subtypes.length));
      case 'check':
        return checkHere();
      case 'run-doctor':
        return runDoctorAgain();
      case 'search':
        return search.open(tabId);
      case 'no-search': {
        const label = (tabs[selected]?.label ?? tabId).toUpperCase();
        return setNotice(`${label} has no search. Search from a tab that tracks packages.`);
      }
      // space marks the row and moves on to the next, so a run of rows marks in one go.
      case 'mark': {
        const row = rows[at];
        if (row !== undefined) marks.toggle(row.key);
        return setCursor(scrollTo('row-down', at, rows.length, fit.rows));
      }
      // Alt with U asks first, in a dialog that lists what it will update (#445).
      case 'update-all':
        if (outdated.length === 0) return setNotice('Every tracked package here is current');
        return setDialog({ kind: 'confirm-all', focus: 0 });
      case 'confirm-all':
        return updateAll();
      case 'press-dialog':
        if (dialog?.focus === 1) return setDialog(undefined);
        return dialogYes();
      // Alt with M asks first, in a dialog that names the two versions (ADR 0098).
      case 'self-update':
        return setDialog({ kind: 'confirm-self-update', focus: 0 });
      case 'confirm-self-update':
        return selfUpdate();
      case 'dialog-focus':
        return setDialog((now) => (now === undefined ? now : { ...now, focus: other(now.focus) }));
      case 'uninstall':
        return uninstall();
      case 'cancel-dialog':
        return setDialog(undefined);
      case 'open-actions':
        if (entries.length === 0) return setNotice('Nothing to do for this row');
        return setMenu({ cursor: runnable[0] ?? -1 });
      case 'actions-move':
        return setMenu((now) => {
          if (now === undefined || runnable.length === 0) return now;
          const at = runnable.indexOf(now.cursor);
          const next = (at + action.step + runnable.length) % runnable.length;
          return { cursor: runnable[next] ?? now.cursor };
        });
      case 'actions-run':
        return runEntry(menu?.cursor ?? 0);
      case 'actions-key':
        return runEntry(entries.findIndex((e) => e.id === action.id));
      case 'actions-close':
        return setMenu(undefined);
      case 'open-refresh':
        return setRefreshMenu({ cursor: 0 });
      case 'refresh-move':
        return setRefreshMenu((now) =>
          now === undefined
            ? now
            : { cursor: (now.cursor + action.step + refreshItems.length) % refreshItems.length },
        );
      case 'refresh-run':
        return runRefresh(refreshItems[refreshMenu?.cursor ?? 0]?.id);
      case 'refresh-key':
        return runRefresh(action.id);
      case 'refresh-close':
        return setRefreshMenu(undefined);
      case 'update':
        return askUpdate(targets());
      case 'install':
        return start({ verb: 'install', rows: targets() });
      case 'track':
        return trackOrUntrack();
      case 'untrack':
        setConfirming(undefined);
        if (confirming !== undefined) start({ verb: 'untrack', rows: confirming });
        return;
      case 'cancel':
        return setConfirming(undefined);
      case 'bundle-cursor':
        return bundleTab.step(action.step, bundleOpen ? cardPage : bundlePage);
      case 'read-bundles':
        return checkHere();
      case 'bundle-verb': {
        const entry = (bundleView.open ?? bundleView.rows[bundleView.at])?.entry;
        if (entry === undefined) return;
        if (action.verb === 'bundle-update') return start({ verb: action.verb, ref: entry.ref });
        return bundleAction.open(action.verb, entry);
      }
      case 'run-preview':
        if (previewing?.step !== 'preview') return;
        bundleAction.cancel();
        return start(previewing.preview);
      case 'cancel-preview':
        return bundleAction.cancel();
      case 'search-key':
        return search.key(key);
      case 'wizard-key':
        return wizardHook.key(key);
      case 'rescan-key':
        return rescanHook.key(key);
    }
  };

  // A key, or a click that sends one: a hint's (`hintKey`).
  const press = (key: KeyEvent) => {
    const action = route(mode, key);
    // A notice lasts until the next key, but for one typed into the search.
    if (action?.kind !== 'search-key') setNotice(undefined);
    if (action !== undefined) dispatch(action, key);
  };
  // Every key event says whether Alt is held, its release too. A modifier on
  // its own, which the kitty protocol sends as a key, acts as nothing (#535).
  useKeyboard(
    (key) => {
      setAlt(altHeld(key));
      if (key.eventType !== 'release' && !isModifier(key)) press(key);
    },
    { release: true },
  );

  // A click outside an overlay in the package card's place, or outside the
  // question on the activity line, closes it as Escape does. A click in the
  // package card goes no further while one is open. The Actions menu and
  // Update all's dialog float, so their backdrop closes them, and only a
  // click on the bottom bar beside its hints reaches here.
  const layered = mode.modal !== undefined;
  const closeLayer = () => {
    const esc = hintKey('esc');
    if (layered && esc !== undefined) press(esc as KeyEvent);
  };
  const keepLayer = (event: MouseEvent) => {
    const inCard = search.overlay !== undefined || previewing !== undefined;
    if (layered && inCard) event.stopPropagation();
  };

  // A click on a hint runs its key, as the key map routes it.
  const pressHint = (cap: string) => {
    const key = hintKey(cap);
    if (key !== undefined) press(key as KeyEvent);
  };
  // A click on a button sends Alt with its key, as a table needs (#558).
  const pressButton = (key: string) => pressHint(altCap(key));

  // The wheel over the package card, or a drag on its thumb, moves its view,
  // and the cursor stays in the view it lands on.
  const viewTo = (top: number) => setCursor(cursorInView(at, moveView(top), fit.rows, rows.length));

  // The wheel over the bundles card moves its view, and the cursor stays in
  // the view it lands on, as on the package card (#543).
  const bundleViewTo = (top: number) =>
    bundleTab.place(cursorInView(bundleAt, moveBundleView(top), bundlePage, bundleLength));

  // A click on a row moves the cursor to it, and a second click on it soon
  // after runs its verb (`primaryAction`).
  const lastClick = useRef<{ key: string; at: number } | undefined>(undefined);
  const pressRow = (index: number) => {
    const row = rows[index];
    if (row === undefined) return;
    const now = Date.now();
    const before = lastClick.current;
    lastClick.current = { key: row.key, at: now };
    setCursor(index);
    if (before === undefined || before.key !== row.key || now - before.at > DOUBLE_CLICK_MS) return;
    lastClick.current = undefined;
    const entry = running === undefined ? primaryAction(row, tracks) : undefined;
    if (entry !== undefined) start({ verb: entry.id, rows: entry.rows });
  };

  // A click on a half of the section control shows that view.
  const pickView = (installed: boolean) => {
    if (!trackable || installed === (view === 'installed')) return;
    setInstalledTabs((prev) => {
      const next = new Set(prev);
      if (installed) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
    setCursor(0);
  };

  // A click on a subtype, or alt+e, shows that subtype's rows, or all of them.
  // The filter stays, and the cursor goes to the first row.
  const pickSubtype = (index: number) => {
    const id = subtypes[index]?.id;
    setSubtypeBy((prev) => ({
      ...Object.fromEntries(Object.entries(prev).filter(([tab]) => tab !== tabId)),
      ...(id === undefined ? {} : { [tabId]: id }),
    }));
    setCursor(0);
  };

  // The top bar and the status lines sit on the screen's padding.
  const inner = screenInner(width);
  const overlay = search.overlay !== undefined;
  // The search hides the Actions row, and takes its row (layout H).
  const actionsShown = fit.actions && !overlay;
  const hints = keyMapHints(mode);
  // The docked Info sidebar takes its cells and its gap from the package
  // card, and the table or the search results fit what is left (#497, #561).
  // On BUNDLES the bundle card docks in its place, at its own width.
  const docked = infoDocked || bundleDocked;
  const sideCells = bundleDocked ? bundleCardCells(content) : infoDocked ? infoCells(width) : 0;
  const sideRoom = docked ? sideCells + INFO_GAP : 0;
  const tableContent = content - sideRoom;
  const tableFit = docked ? fitView(width - sideRoom, height, shortcutsOn) : fit;
  // The plugin column only tells rows apart on the ALL tab, and gives its
  // cells to the table while the sidebar is open.
  const columns = tableFit.columns.filter(
    (c) => c !== 'backend' || (tabId === ALL_TAB && !infoDocked),
  );
  const marksTracked = view === 'installed';
  const short = tableFit.shortState;
  // The widths fit every row the view holds, not only the ones in sight, so
  // the columns hold still while the table scrolls.
  const widths = columnWidths(
    columns,
    tableContent,
    columnWants(rows, columns, marksTracked, short),
    short,
  );
  // The package table: the Display card, the column heads, then the rows.
  const table = !overlay && !onBundles;
  // The bundles card scrolls while it lists the bundles or an open bundle's
  // packages, and not while a preview takes its place.
  const bundleList = !overlay && onBundles && previewing === undefined;
  // The package card's rows inside its border: the Display card, the column
  // heads and the table, or a view in the table's place.
  const cardRows = table ? DISPLAY_ROWS + TABLE_HEAD_ROWS + fit.rows : bundleArea;
  const label = (tabs[selected]?.label ?? tabId).toUpperCase();
  // The package card's title, in its top edge between the folder tabs: what
  // the card shows, and where a longer list is, then the bundle table's
  // filter. A plugin tab's card has none, because the breadcrumb names the
  // tab, and its filter shows in the Display row (layout H).
  const cardTitle = overlay
    ? 'Search'
    : onBundles
      ? bundleLength > bundlePage
        ? `Bundles ${counter(bundleFirst + 1, bundleFirst + bundlePage, bundleLength)}`
        : 'Bundles'
      : undefined;
  const titleFilter =
    !overlay && onBundles && filter.value !== '' ? `Filter: ${filter.value}` : undefined;
  // The cursor's place in the list, in the package card's bottom edge.
  const counterText = rows.length > 0 ? `${at + 1} / ${rows.length}` : '';
  const trackedCount = trackable ? trackedRows.length : viewRows.length;
  const installedCount = trackable
    ? tableRows(plugins, tracked, checks, tabId, 'installed').length
    : 0;
  const segments = [
    { label: 'Tracked', count: trackedCount },
    { label: 'All installed', count: installedCount },
  ];
  // While Alt is held, each button shows the key that presses it (#535).
  const capFor = (key: string): string | undefined => (alt ? key : undefined);
  const changingText =
    running === undefined ? undefined : `${spinner} ${RUNNING[running]}${GLYPHS.ellipsis}`;
  // The activity line shows the newest line the verb said, and the run window all of them.
  const newest = runLog.said.at(-1);
  // A row whose check did not load says why, as the Selected card did.
  const cursorReason = rows[at]?.reason;
  const activityLine: Activity =
    running !== undefined
      ? { tone: 'checking', text: newest?.text ?? `${RUNNING[running]}${GLYPHS.ellipsis}` }
      : cursorReason !== undefined
        ? { tone: 'warning', text: cursorReason }
        : activity(checks, allRows);
  const shownActivity: Activity =
    confirming !== undefined
      ? { tone: 'warning', text: confirmText(confirming) }
      : notice !== undefined
        ? { tone: 'warning', text: notice }
        : activityLine;
  // The loading card and a running verb's window say how the work goes, so
  // the activity line under them says nothing rather than say it twice.
  const windowSays =
    shownActivity === activityLine &&
    (shownWindow === 'loading' || (shownWindow === 'run' && running !== undefined));

  // The windows' screen.
  const screen = { width, height };
  // The wizard names each plugin as its manifest does.
  const wizardNames = new Map(
    session.wizardPlugins().map((p) => [p.manifest.id, p.manifest.displayName]),
  );
  // A large window's wheel and thumb drag move its view.
  const pagerMouse = {
    onScroll: (notches: number) => windowTo(windowFirst + notches * WHEEL_ROWS),
    onDrag: (from: number, cells: number) =>
      windowTo(topForDrag(laidOut.length, pageRows, from, cells)),
  };
  const pager = (
    title: string,
    status: PagerStatus,
    button?: { node: ReactNode; cells: number },
    head?: readonly ViewLine[],
  ) => (
    <PagerWindow
      box={bigBox}
      screen={screen}
      title={title}
      {...(head === undefined ? {} : { head })}
      lines={laidOut}
      top={windowFirst}
      following={following && !runDone}
      status={status}
      button={button}
      colors={theme}
      onClose={closeWindow}
      {...pagerMouse}
    />
  );
  // The step the update is on, from the last step line it said.
  const lastStep = lastStepOf(runLog.said);
  const copyLabel = copied ? `${GLYPHS.success} Copied` : 'Copy to clipboard';
  const window =
    shownWindow === 'loading' ? (
      <LoadingCard
        lines={plugins.map((p) => ({
          name: pluginNames[plugins.indexOf(p)] ?? p.manifest.id,
          ...loadingLine(checks.get(p.manifest.id), checkTimes.get(p.manifest.id), spinner),
        }))}
        answered={[...checks.values()].filter((c) => c.state !== 'checking').length}
        screen={screen}
        colors={theme}
        onClose={closeWindow}
      />
    ) : shownWindow === 'doctor' ? (
      pager(
        'Doctor',
        doctorState.step === 'running'
          ? { glyph: spinner, glyphColor: theme.accent, text: 'Checking' }
          : {
              text:
                doctorState.step === 'done'
                  ? `Ran ${doctorState.report.sections.reduce((n, sec) => n + sec.results.length, 0)} checks`
                  : '',
            },
      )
    ) : shownWindow === 'help' ? (
      pager('Help', { text: `macup ${ABOUT.version}` })
    ) : shownWindow === 'run' && runVerb !== undefined ? (
      pager(
        // `Backing out` while the verb runs, then `Back out finished` (layout H).
        // An Update of two or more packages says how many.
        runDone
          ? `${RUN_NOUNS[runVerb]} finished`
          : runQueue.length > 1
            ? `${RUNNING[runVerb]} ${runQueue.length} packages`
            : RUNNING[runVerb],
        // Once the run ends, its Summary says how it went, so the row holds only Copy and the place.
        runDone || lastStep === undefined
          ? { text: '' }
          : {
              glyph: spinner,
              glyphColor: theme.accent,
              // The step's place, a bar as far as the run has got, then the step (#446, #548).
              lead: placeLabel(lastStep),
              progress: runFraction(runLog.said, runDone) ?? 0,
              text: `${lastStep.action} ${lastStep.name}`,
            },
        runDone
          ? {
              node: (
                <WindowButton
                  label={copyLabel}
                  cap={capFor(BUTTON_KEYS.copy)}
                  colors={theme}
                  onPress={() => pressButton(BUTTON_KEYS.copy)}
                />
              ),
              cells: windowButtonCells(copyLabel, capFor(BUTTON_KEYS.copy)),
            }
          : undefined,
        runHead,
      )
    ) : shownWindow === 'system' ? (
      <SystemWindow
        lines={
          doctorState.step === 'done'
            ? systemLines(
                doctorState.report,
                windowInner({ ...bigBox, width: smallWindowWidth(width) }),
              )
            : []
        }
        waiting={doctorState.step === 'failed' ? doctorState.reason : 'Checking'}
        screen={screen}
        colors={theme}
        onClose={closeWindow}
      />
    ) : shownWindow === 'settings' ? (
      <SettingsWindow
        lines={settingsLines(
          settingRows,
          preferences,
          settingsAt,
          running !== undefined ? { kind: 'running' } : (settingsNote ?? { kind: 'idle' }),
          windowInner({ ...bigBox, width: smallWindowWidth(width) }),
        )}
        screen={screen}
        colors={theme}
        onClose={closeWindow}
      />
    ) : shownWindow === 'about' ? (
      <AboutWindow
        screen={screen}
        colors={theme}
        cap={capFor(BUTTON_KEYS.star)}
        onStar={() => pressButton(BUTTON_KEYS.star)}
        onClose={closeWindow}
      />
    ) : null;

  // The Actions row's buttons (layout H): the tab's, live by what the cursor
  // and the marks hold.
  const bundleHere = bundleView.open ?? bundleView.rows[bundleView.at];
  const actionButtons: readonly ActionButton[] = onBundles
    ? bundleButtons({
        bundle: bundleHere === undefined ? undefined : { adopted: bundleHere.entry.adopted },
        previewing: previewing !== undefined,
        running: running !== undefined,
        busy,
      })
    : packageButtons({
        view,
        outdated: outdated.length,
        targets: targets(),
        tracks,
        running: running !== undefined,
        busy,
      });
  // Beside a docked side card, the list's buttons sit under the list and the
  // rest under the side card's contents.
  const actionSide = docked ? sideCells - CARD_FRAME_CELLS : undefined;
  const listButtons = actionButtons.filter((b) => b.list).length;
  const actionCells = actionButtonCells(
    outdated.length,
    actionSide === undefined
      ? [{ count: actionButtons.length, room: content - CONTROL_GAP }]
      : [
          { count: listButtons, room: tableContent },
          { count: actionButtons.length - listButtons, room: actionSide },
        ],
  );
  const actionMiddle = middleCells(content, actionButtons, actionCells, actionSide);
  const runShown = shownWindow === 'run';
  // A button whose verb runs with its window closed opens the window again.
  // Rescan has no key: it opens the rescan window, as the Refresh menu's entry does.
  const pressAction = (button: ActionButton) => {
    if (showsRun(button, running, runShown)) return openRun();
    if (button.key === undefined) return runRefresh('rescan');
    pressButton(button.key);
  };
  // The row's middle: the activity line on BUNDLES, which has no Display row,
  // and elsewhere the hint to hold Alt while the shortcuts bar is hidden, in
  // a terminal where a held Alt shows it.
  const actionsMiddle = onBundles ? (
    windowSays ? null : (
      <ActivityLine
        line={shownActivity}
        spinner={shownActivity.tone === 'checking' ? spinner : undefined}
        width={actionMiddle}
        colors={theme}
      />
    )
  ) : barShown || !shortcuts.holdsAlt || altHint(actionMiddle) === '' ? null : (
    <text wrapMode="none" fg={theme.muted}>
      {altHint(actionMiddle)}
    </text>
  );

  // On a screen too short for the Actions row, Update and Update all sit at
  // the Display row's right end.
  const displayButtons = actionsShown
    ? []
    : [BUTTON_KEYS.update, BUTTON_KEYS.updateAll].flatMap((key) =>
        actionButtons.filter((b) => b.key === key),
      );
  const updateButtons =
    displayButtons.length === 0
      ? undefined
      : {
          node: displayButtons.map((b, i) => (
            <box key={b.label} marginLeft={i === 0 ? 0 : CONTROL_GAP} flexShrink={0}>
              <HeaderButton
                label={b.label}
                cap={b.key === undefined ? undefined : capFor(b.key)}
                live={b.live}
                colors={theme}
                onPress={() => pressAction(b)}
              />
            </box>
          )),
          cells: displayButtons.reduce(
            (sum, b, i) =>
              sum +
              (i === 0 ? 0 : CONTROL_GAP) +
              headerButtonCells(b.label, b.key === undefined ? undefined : capFor(b.key)),
            0,
          ),
        };

  // The folder tabs and the package card they open into.
  const cards = (
    <>
      <FolderTabs
        tabs={tabs}
        marks={tabs.map((t) =>
          t.id === BUNDLES_TAB
            ? loadMark(bundleState.step === 'loading')
            : tabMark(t.id, plugins, tracked, checks),
        )}
        selected={selected}
        width={inner - sideRoom}
        badges={fit.badges}
        alt={alt}
        spinner={spinner}
        title={cardTitle}
        filter={titleFilter}
        // The INFO tab opens Info where its key opens it. While Info or the
        // bundle card docks, its own tab closes it instead.
        info={infoHere && !docked}
        disabled={settingRows.filter((row) => row.setting === 'disabled').length}
        colors={theme}
        onOpen={openTab}
        onDisabled={() => pressButton(WINDOW_KEYS.settings)}
        onInfo={(event) => {
          // Info shows beside the search results, so its click is not one
          // outside them that closes them (#561).
          event.stopPropagation();
          pressButton(INFO_KEY);
        }}
      />
      <Card
        openTop
        place={table && counterText !== '' ? counterText : undefined}
        // The cursor in the docked bundle card takes the focus from the list.
        focused={!(bundleDocked && bundleOpen)}
        rows={cardRows}
        onMouseDown={keepLayer}
        colors={theme}
        {...(table
          ? scrollable(
              {
                length: rows.length,
                size: fit.rows,
                first,
                offset: DISPLAY_ROWS + TABLE_HEAD_ROWS,
              },
              viewTo,
            )
          : bundleList
            ? scrollable(
                {
                  length: bundleLength,
                  size: bundlePage,
                  first: bundleFirst,
                  // Above the list: its head.
                  offset: bundleArea - bundlePage,
                },
                bundleViewTo,
              )
            : {})}
      >
        {overlay ? (
          <SearchOverlayView
            search={search}
            tracked={tracked}
            spinner={spinner}
            rows={place}
            width={tableContent}
            roundPills={roundPills}
            colors={theme}
          />
        ) : onBundles && previewing !== undefined ? (
          <BundlePreviewBody
            state={previewing}
            rows={bundleArea}
            width={tableContent}
            colors={theme}
          />
        ) : onBundles ? (
          <BundleTabBody
            load={bundleState}
            view={bundleView}
            first={bundleFirst}
            rows={bundleArea}
            width={tableContent}
            colors={theme}
            onPress={bundleTab.place}
          />
        ) : (
          <>
            <DisplayCard
              width={tableContent}
              sections={
                trackable
                  ? {
                      segments,
                      active: view === 'installed' ? 1 : 0,
                      cap: capFor(BUTTON_KEYS.view),
                      onPick: (i) => pickView(i === 1),
                    }
                  : undefined
              }
              subtypes={
                subtypes.length === 0
                  ? undefined
                  : {
                      segments: subtypes,
                      active: subtypeAt,
                      cap: capFor(BUTTON_KEYS.subtype),
                      onPick: pickSubtype,
                    }
              }
              filter={filter.value}
              marked={marks.marked.size}
              activity={
                windowSays
                  ? undefined
                  : (cells) => (
                      <ActivityLine
                        line={shownActivity}
                        spinner={shownActivity.tone === 'checking' ? spinner : undefined}
                        width={cells}
                        colors={theme}
                      />
                    )
              }
              urgent={shownActivity !== activityLine}
              buttons={updateButtons}
              roundPills={roundPills}
              colors={theme}
              onClearFilter={(event) => {
                event.stopPropagation();
                clearFilter();
              }}
              onClearMarks={(event) => {
                event.stopPropagation();
                marks.clear();
              }}
            />
            <TableHead
              columns={columns}
              widths={widths}
              showTracked={marksTracked}
              short={short}
              colors={theme}
            />
            {rows.length === 0 ? (
              <Blank
                state={tableBlank({
                  tab: tabId,
                  checks,
                  tracks: tabId !== ALL_TAB && tracks(tabId),
                  view,
                  filter: viewRows.length > 0 ? filter.value : undefined,
                  subtype: subtypeEmpty,
                  everyDisabled,
                })}
                rows={fit.rows}
                width={tableContent}
                colors={theme}
              />
            ) : (
              rows
                .slice(first, first + fit.rows)
                .map((row, i) => (
                  <TableRow
                    key={row.key}
                    row={row}
                    cursor={first + i === at}
                    marked={marks.marked.has(row.key)}
                    changing={row.key === changing ? changingText : undefined}
                    showTracked={marksTracked}
                    short={short}
                    columns={columns}
                    widths={widths}
                    colors={theme}
                    onPress={() => pressRow(first + i)}
                  />
                ))
            )}
          </>
        )}
      </Card>
    </>
  );

  // The Info sidebar's card, or its window where the screen is too narrow
  // (#497): the package's name in its folder tab, or in the window's title,
  // then what its command printed, scrolled by the wheel and its thumb when it
  // is longer than the card.
  const infoTitle = `Info ${infoSubject?.name ?? ''}`.trimEnd();
  const infoEntry = infoKey === undefined ? undefined : infoCache.get(infoKey);
  // The window is as wide as the small windows, and as tall as its lines,
  // short of the top bar and the bottom bar.
  const infoWindowWidth = centredBox(smallWindowWidth(width), 0, screen).width;
  const infoInner = infoFloats ? innerCells(infoWindowWidth) : sideCells - CARD_FRAME_CELLS;
  const infoView = infoLines(infoEntry, infoInner, spinner);
  const infoBox = centredBox(infoWindowWidth, infoWindowRows(infoView.length, height), screen);
  // Docked, the card ends level with the package card, over the Actions row (layout H).
  const infoSize = infoFloats ? Math.max(0, infoBox.height - CARD_BORDER_ROWS) : cardRows;
  const lastInfoTop = Math.max(0, infoView.length - infoSize);
  const infoFirst = Math.min(infoTop, lastInfoTop);
  const infoScroll = scrollable(
    { length: infoView.length, size: infoSize, first: infoFirst, offset: 0 },
    (top) => setInfoTop(Math.max(0, Math.min(lastInfoTop, top))),
  );
  const infoBody = <LinesView lines={infoView} top={infoFirst} rows={infoSize} colors={theme} />;
  // The docked card has no title: its folder tab `✕ INFO <name>` names the
  // package, and its cross closes the card (layout H).
  const infoCard = (
    <>
      <InfoTab
        name={infoSubject?.name ?? ''}
        width={sideCells}
        alt={alt}
        colors={theme}
        onClose={(event) => {
          // The search results stay open under a docked card (#561).
          event.stopPropagation();
          setInfoShown(false);
        }}
      />
      <Card openTop focused={false} rows={infoSize} colors={theme} {...infoScroll}>
        {infoBody}
      </Card>
    </>
  );

  // The bundle card: docked beside the bundle list under its folder tab
  // `✕ INFO <bundle>`, whose cross closes it, or floating over the list
  // where it cannot dock, as the Info window floats. Its package list keeps
  // the cursor in view.
  const cardWindowWidth = centredBox(smallWindowWidth(width), 0, screen).width;
  const bundleInner = bundleDocked ? sideCells - CARD_FRAME_CELLS : innerCells(cardWindowWidth);
  const cardBox = centredBox(
    cardWindowWidth,
    infoWindowRows(
      bundleShown === undefined ? 0 : bundleCardLines(bundleShown, bundleInner),
      height,
    ),
    screen,
  );
  const cardSize = bundleDocked ? cardRows : Math.max(0, cardBox.height - CARD_BORDER_ROWS);
  const cardPage =
    bundleShown === undefined ? 0 : bundleCardPage(bundleShown, cardSize, bundleInner);
  const [cardFirst] = useMovableWindow(
    bundleView.packageAt,
    cardPage,
    bundleShown?.packages.length ?? 0,
  );
  const bundleBody =
    bundleShown === undefined ? null : (
      <BundleCard
        row={bundleShown}
        focus={bundleOpen ? bundleView.packageAt : undefined}
        first={cardFirst}
        rows={cardSize}
        width={bundleInner}
        tracked={trackedKeys}
        colors={theme}
        onPress={bundleTab.placePackage}
      />
    );
  const bundleCard = (
    <>
      <InfoTab
        name={bundleShown?.entry.name ?? ''}
        width={sideCells}
        alt={alt}
        colors={theme}
        onClose={closeBundleCard}
      />
      <Card openTop focused={bundleOpen} rows={cardSize} colors={theme}>
        {bundleBody}
      </Card>
    </>
  );

  const hintLine = (
    <HintLine
      hints={hints}
      width={inner}
      roundPills={roundPills}
      colors={theme}
      onPress={pressHint}
    />
  );

  const dashboard = (
    <box
      width="100%"
      height="100%"
      {...(theme.screen === undefined ? {} : { backgroundColor: theme.screen })}
    >
      <box
        width="100%"
        height="100%"
        flexDirection="column"
        paddingLeft={SCREEN_PADDING}
        paddingRight={SCREEN_PADDING}
        onMouseDown={closeLayer}
      >
        <CrumbBar
          crumbs={[
            { text: 'MACUP', fill: theme.accent },
            ...(onBundles
              ? [
                  {
                    // Every bundle read, whatever the filter keeps.
                    text: `${bundleState.step === 'done' ? `${bundleState.entries.length} ` : ''}BUNDLES`,
                    fill: theme.pillSelected ?? theme.selection,
                  },
                ]
              : [
                  { text: `${plugins.length} PLUGINS`, fill: theme.muted },
                  { text: label, fill: theme.pillSelected ?? theme.selection },
                ]),
          ]}
          buttons={WINDOW_BUTTONS.filter(
            ([, cap]) => cap !== SELF_UPDATE_KEY || newer !== undefined,
          ).map(([label, cap]) => ({
            label,
            cap,
            // Refresh waits for a verb or a check, as its key does (#677).
            ...(cap === REFRESH_KEY ? { live: !busy } : {}),
            // Update macup calls for a press, and waits for a verb (ADR 0098).
            ...(cap === SELF_UPDATE_KEY ? { call: true, live: selfUpdates(mode) } : {}),
            ...(cap === SHORTCUTS ? { on: shortcutsOn } : {}),
            onPress: (event: MouseEvent) => {
              // The toggle changes only how the screen looks, so its click
              // is not one outside the search results that closes them.
              if (cap === SHORTCUTS) {
                event.stopPropagation();
                shortcuts.press();
              } else if (cap === GLYPHS.close) quit();
              else pressButton(cap);
            },
          }))}
          keep={WINDOW_BUTTONS_KEPT}
          width={inner}
          alt={alt}
          roundPills={roundPills}
          colors={theme}
        />
        {docked ? (
          <box flexDirection="row" flexShrink={0}>
            <box flexDirection="column" flexGrow={1}>
              {cards}
            </box>
            <box width={sideCells} marginLeft={INFO_GAP} flexDirection="column" flexShrink={0}>
              {bundleDocked ? bundleCard : infoCard}
            </box>
          </box>
        ) : (
          cards
        )}
        {actionsShown ? (
          <ActionsRow
            buttons={actionButtons}
            cells={actionCells}
            side={actionSide}
            middle={actionsMiddle}
            progress={runFraction(runLog.said, runDone)}
            showsRun={(b) => showsRun(b, running, runShown)}
            alt={alt}
            roundPills={roundPills}
            colors={theme}
            onPress={pressAction}
          />
        ) : null}
        {table || (onBundles && actionsShown) ? null : windowSays ? (
          <box height={ACTIVITY_ROWS} flexShrink={0} />
        ) : (
          <ActivityLine
            line={shownActivity}
            spinner={shownActivity.tone === 'checking' ? spinner : undefined}
            width={inner}
            colors={theme}
          />
        )}
        {shortcutsOn ? hintLine : null}
      </box>
      {barShown && !shortcutsOn ? (
        // Shortcuts is off, so Alt draws the bar over the bottom row and
        // nothing under it moves.
        <box
          position="absolute"
          left={0}
          top={height - HINT_ROWS}
          width={width}
          height={HINT_ROWS}
          zIndex={BAR_Z}
          paddingLeft={SCREEN_PADDING}
          paddingRight={SCREEN_PADDING}
          backgroundColor={theme.screen ?? RGBA.defaultBackground()}
          shouldFill
        >
          {hintLine}
        </box>
      ) : null}
      {openWizard !== undefined && firstRun !== undefined ? (
        <>
          <WizardWindow
            wizard={openWizard}
            glances={wizardHook.glances}
            applistPath={firstRun.applistPath}
            existing={firstRun.existing === true}
            names={wizardNames}
            spinner={spinner}
            screen={screen}
            colors={theme}
            onClose={() => wizardHook.key(KEY_QUIT)}
          />
          {openWizard.asking === undefined ? null : (
            <SkipSetupDialog
              focus={openWizard.asking.focus}
              alt={alt}
              screen={screen}
              colors={theme}
              onYes={() => wizardHook.key(KEY_YES)}
              onNo={() => wizardHook.key(KEY_NO)}
            />
          )}
        </>
      ) : openRescan !== undefined ? (
        <RescanWindow
          rescan={openRescan}
          spinner={spinner}
          screen={screen}
          colors={theme}
          onClose={() => rescanHook.key({ name: 'escape' })}
        />
      ) : (
        window
      )}
      {shownWindow === undefined && bundleFloats && menu === undefined ? (
        <FloatingWindow
          box={cardBox}
          screen={screen}
          title={`Info ${bundleShown?.entry.name ?? ''}`.trimEnd()}
          hintsLive
          colors={theme}
          onClose={() => bundleTab.step({ kind: 'back' }, bundlePage)}
        >
          {bundleBody}
        </FloatingWindow>
      ) : null}
      {shownWindow === undefined && infoFloats ? (
        <FloatingWindow
          box={infoBox}
          screen={screen}
          title={infoTitle}
          colors={theme}
          onClose={closeWindow}
          {...infoScroll}
        >
          {infoBody}
        </FloatingWindow>
      ) : null}
      {menu !== undefined ? (
        <ActionsMenu
          title={
            marks.marked.size > 0 && !onBundles
              ? `Actions for: ${marks.marked.size} marked ${marks.marked.size === 1 ? 'row' : 'rows'}`
              : `Actions for: ${targets()[0]?.name ?? ''}`
          }
          entries={entries}
          keyOf={(entry) => actionKey(entry.id)}
          cursor={menu.cursor}
          alt={alt}
          screen={screen}
          colors={theme}
          onRun={runEntry}
          onClose={() => setMenu(undefined)}
        />
      ) : refreshMenu !== undefined ? (
        <ActionsMenu
          title="Refresh"
          entries={refreshItems}
          keyOf={(entry) => refreshKey(entry.id)}
          cursor={refreshMenu.cursor}
          alt={alt}
          screen={screen}
          colors={theme}
          onRun={(index) => runRefresh(refreshItems[index]?.id)}
          onClose={() => setRefreshMenu(undefined)}
        />
      ) : dialog?.kind === 'confirm-uninstall' ? (
        <UninstallDialog
          rows={dialog.rows}
          focus={dialog.focus}
          alt={alt}
          screen={screen}
          colors={theme}
          onYes={uninstall}
          onNo={() => setDialog(undefined)}
        />
      ) : dialog?.kind === 'confirm-self-update' && newer !== undefined ? (
        <SelfUpdateDialog
          update={newer}
          focus={dialog.focus}
          alt={alt}
          screen={screen}
          colors={theme}
          onYes={selfUpdate}
          onNo={() => setDialog(undefined)}
        />
      ) : dialog?.kind === 'confirm-all' && dialog.rows !== undefined ? (
        <UpdateSelectedDialog
          rows={dialog.rows}
          focus={dialog.focus}
          alt={alt}
          screen={screen}
          colors={theme}
          onYes={updateAll}
          onNo={() => setDialog(undefined)}
        />
      ) : dialog?.kind === 'confirm-quit' && running !== undefined ? (
        <QuitDialog
          doing={RUNNING[running]}
          focus={dialog.focus}
          alt={alt}
          screen={screen}
          colors={theme}
          onYes={quit}
          onNo={() => setDialog(undefined)}
        />
      ) : dialog?.kind === 'confirm-all' ? (
        <UpdateAllDialog
          rows={outdated}
          where={tabId === ALL_TAB ? 'in every plugin' : `in ${label}`}
          focus={dialog.focus}
          alt={alt}
          screen={screen}
          colors={theme}
          onYes={updateAll}
          onNo={() => setDialog(undefined)}
        />
      ) : null}
      {themes.flash === undefined ? null : (
        <ThemeFlash change={themes.flash} screen={screen} colors={theme} />
      )}
    </box>
  );
  // A window with live hints reads whether the bar shows, to leave its row out of the backdrop.
  return <BarShown.Provider value={barShown}>{dashboard}</BarShown.Provider>;
}
