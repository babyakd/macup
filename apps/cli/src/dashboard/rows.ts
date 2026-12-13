/**
 * The dashboard's package table as data (ADR 0064, Behaviour and Layout).
 * Tracked packages come from the applist at once, before any backend answers,
 * and each backend's {@link BackendCheck} is merged into its rows as it lands.
 * A backend with no applist keys (Xcode, macOS) tracks nothing, so its rows are
 * what its check reports. The tab marks and the activity line are read from the
 * same checks, so the three never disagree.
 *
 * A tab shows one of two views (#331): the tracked packages, or everything
 * the backend has installed, where a tracked row keeps its pin and an
 * untracked one is tracked under the subtype of its kind.
 *
 * Imports nothing from OpenTUI, so it is tested under vitest (ADR 0066).
 *
 * @module
 */

import type { ConfigStore } from '../config/store';
import { type TrackedStore, identityRule, sameTracked } from '../plugins/operations';
import { pinFor } from '../plugins/selection';
import { kindForConfigKey } from '../plugins/subtype-table';
import type { PackageKind, PackageStatus, Plugin, SubtypeEntry } from '../plugins/types';
import { GLYPHS, type Role } from '../ui/theme';
import { clipToWidth, visualWidth } from '../ui/width';
import { type BackendCheck, CHECKING, type CheckedPackage } from './checks';
import { COLUMN_GAP, spaces } from './layout';
import { ALL_TAB } from './tabs';

/** One package the applist tracks, as the table needs it before any check. */
export interface TrackedPackage {
  /** The plugin id of its backend. */
  readonly backend: string;
  readonly name: string;
  /** Its PackageKind, to match it against the backend's listing. */
  readonly kind: PackageKind;
  /** The subtype whose applist key holds it, for a backend with subtypes. */
  readonly subtype?: string;
  /** The version ceiling the applist pins it at. */
  readonly pin?: string;
  /** The App Store id an adopted bundle gives it, to match the listed app by (ADR 0090). */
  readonly id?: string;
}

/** Whether a backend can track packages: it declares the verb and has an applist key to write. */
export const canTrack = (plugin: Plugin): boolean =>
  plugin.manifest.capabilities.track && plugin.manifest.configKeys.length > 0;

/** The applist reads the table makes: the tracked names and the pins. */
export type TableStore = TrackedStore & Pick<ConfigStore, 'selectionFor'>;

/** Every package `store` tracks for these backends, in registry order, then key and file order. */
export function trackedPackages(plugins: readonly Plugin[], store: TableStore): TrackedPackage[] {
  const out: TrackedPackage[] = [];
  for (const plugin of plugins) {
    const { manifest } = plugin;
    if (manifest.configKeys.length === 0) continue;
    const policy = store.selectionFor(manifest.id);
    const identity = identityRule(manifest);
    for (const key of manifest.configKeys) {
      const subtype = manifest.subtypes?.find((s) => s.configKey === key)?.id;
      const kind = kindForConfigKey(manifest, key);
      for (const name of store.list(key)) {
        // The id the tracked view gives a bundle label, so a pin on the app id holds its row (#485).
        const id = store.id?.(key, name);
        const pin = pinFor(policy, { name, subtype, id }, identity);
        out.push({
          backend: manifest.id,
          name,
          kind,
          ...(subtype === undefined ? {} : { subtype }),
          ...(pin === undefined ? {} : { pin }),
          ...(id === undefined ? {} : { id }),
        });
      }
    }
  }
  return out;
}

/** What the state column says about one row. */
export type RowState =
  | 'checking'
  | 'current'
  | 'outdated'
  | 'pinned'
  | 'skipped'
  | 'uncheckable'
  | 'not-installed'
  | 'unavailable'
  | 'failed'
  | 'timed-out';

/** How each row state reads in the state column. */
export const STATES: Readonly<
  Record<RowState, readonly [glyph: string, word: string, role: Role]>
> = {
  checking: [GLYPHS.activity, 'Checking', 'muted'],
  current: [GLYPHS.success, 'Current', 'good'],
  outdated: [GLYPHS.down, 'Outdated', 'accent'],
  pinned: [GLYPHS.bullet, 'Pinned', 'muted'],
  skipped: [GLYPHS.bullet, 'Skipped', 'muted'],
  uncheckable: [GLYPHS.question, 'Uncheckable', 'muted'],
  'not-installed': [GLYPHS.bullet, 'Not installed', 'muted'],
  unavailable: [GLYPHS.warning, 'Unavailable', 'warning'],
  failed: [GLYPHS.error, 'Failed', 'bad'],
  'timed-out': [GLYPHS.timeout, 'Timed out', 'warning'],
};

/** A row state as the state column says it: its glyph, then its word. */
export const stateText = (state: RowState): string => `${STATES[state][0]} ${STATES[state][1]}`;

/** Which packages a tab shows: the ones the applist tracks, or everything installed. */
export type TableView = 'tracked' | 'installed';

/** One row of the package table. */
export interface Row {
  /** Unique across the table. */
  readonly key: string;
  readonly backend: string;
  readonly name: string;
  readonly subtype?: string;
  /** Whether the applist tracks it. False for every row of a backend with no applist keys. */
  readonly tracked: boolean;
  /** The version on disk, once the backend says. */
  readonly installed?: string;
  /** The newest version the backend offers, once it says. */
  readonly latest?: string;
  readonly pin?: string;
  readonly state: RowState;
  /** Why the backend's check did not load. */
  readonly reason?: string;
}

const STATUS_STATE: Readonly<Record<PackageStatus['updateStatus'], RowState>> = {
  current: 'current',
  outdated: 'outdated',
  unknown: 'uncheckable',
};

// An update on offer is outdated even with nothing of it installed yet, as a
// softwareupdate label is: the backend's update status wins over `installed`.
function fromStatus(base: Omit<Row, 'state'>, status: CheckedPackage | undefined): Row {
  if (status === undefined) return { ...base, state: 'not-installed' };
  if (!status.installed && status.updateStatus !== 'outdated') {
    return { ...base, state: 'not-installed' };
  }
  return {
    ...base,
    ...(status.installedVersion === undefined ? {} : { installed: status.installedVersion }),
    ...(status.latestVersion === undefined ? {} : { latest: status.latestVersion }),
    state: status.held ?? STATUS_STATE[status.updateStatus],
  };
}

/** A row's key: a backend may list one name under two kinds (a formula and a cask). */
export const rowKey = (backend: string, kind: PackageKind, name: string): string =>
  `${backend}:${kind}:${name}`;

function rowsFor(
  plugin: Plugin,
  tracked: readonly TrackedPackage[],
  check: BackendCheck,
  view: TableView,
): Row[] {
  const { id: backend, configKeys, subtypes } = plugin.manifest;
  if (configKeys.length === 0) {
    if (check.state !== 'loaded') return [];
    return check.statuses.map((status) =>
      fromStatus(
        {
          key: rowKey(backend, status.ref.kind, status.ref.name),
          backend,
          name: status.ref.name,
          tracked: false,
        },
        status,
      ),
    );
  }
  const mine = tracked.filter((t) => t.backend === backend);
  // A row's identity, and its subtype and pin when it has them.
  const base = (
    kind: PackageKind,
    name: string,
    t: TrackedPackage | undefined,
    subtype: string | undefined,
  ): Omit<Row, 'state'> => ({
    key: rowKey(backend, kind, name),
    backend,
    name,
    tracked: t !== undefined,
    ...(subtype === undefined ? {} : { subtype }),
    ...(t?.pin === undefined ? {} : { pin: t.pin }),
  });
  const identity = identityRule(plugin.manifest);
  // Until the check answers, the installed view can name only the tracked rows.
  if (view === 'installed' && check.state === 'loaded') {
    // A listed row is tracked as the tracked view finds it, through
    // `sameTracked` (#486): by id where both carry one, so a bundle's
    // relabelled App Store app is tracked, else by Package identity, so brew's
    // `foo` is the tracked `user/tap/foo` (#268). The row takes the id match,
    // else the entry `untrack` names first: the same spelling, else the first
    // in file order, whose untrack asks for the full spelling. Untrack names
    // the listed name either way.
    return check.statuses.map((status) => {
      const { kind, name, id } = status.ref;
      const matches = mine.filter((p) => p.kind === kind && sameTracked(p, status.ref, identity));
      const t =
        matches.find((p) => p.id !== undefined && p.id === id) ??
        matches.find((p) => p.name === name) ??
        matches[0];
      const subtype =
        t?.subtype ?? status.ref.subtype ?? subtypes?.find((s) => s.kind === kind)?.id;
      return fromStatus(base(kind, name, t, subtype), status);
    });
  }
  // A tracked row finds its listed row as `list` scopes to it (#429): by id
  // for an App Store app a bundle labels, else by Package identity.
  return mine.map(
    (t): Row =>
      judgedRow(
        base(t.kind, t.name, t, t.subtype),
        check,
        (s) => s.ref.kind === t.kind && sameTracked(t, s.ref, identity),
      ),
  );
}

/**
 * One package's row as `check` judges it: checking until the check answers,
 * the check's problem and its reason when it did not load, and otherwise the
 * status `find` picks from its listing, or not installed when it picks none.
 */
export function judgedRow(
  base: Omit<Row, 'state'>,
  check: BackendCheck,
  find: (status: PackageStatus) => boolean,
): Row {
  if (check.state === 'checking') return { ...base, state: 'checking' };
  if (check.state !== 'loaded') return { ...base, state: check.state, reason: check.reason };
  return fromStatus(base, check.statuses.find(find));
}

/**
 * The rows the tab `tab` holds in `view`: every backend's on the ALL tab, one
 * backend's on its own tab, none on any other. `checks` holds one entry for
 * each backend in `plugins`.
 */
export function tableRows(
  plugins: readonly Plugin[],
  tracked: readonly TrackedPackage[],
  checks: ReadonlyMap<string, BackendCheck>,
  tab: string,
  view: TableView = 'tracked',
): Row[] {
  return plugins
    .filter((p) => tab === ALL_TAB || p.manifest.id === tab)
    .flatMap((p) => rowsFor(p, tracked, checks.get(p.manifest.id) ?? CHECKING, view));
}

/**
 * The marker after a tab's label (#445): checking while its check runs, the
 * count of the Tracked section's packages with an update, or a check when
 * every one is current.
 */
export type TabMark =
  | { readonly kind: 'checking' }
  | { readonly kind: 'outdated'; readonly count: number }
  | { readonly kind: 'current' };

/**
 * A backend tab reads its own check, and the ALL tab every backend's. The tab
 * shows checking while one runs, then how many rows of its Tracked section
 * have an update, then a check when every one is current. That section holds
 * every row of a backend with no applist keys, as Xcode, so the ALL tab
 * counts what Update all and the activity line count (#447). A tab whose
 * check failed, or whose section is empty, shows no marker, and nor do the
 * tabs with no check.
 */
export function tabMark(
  tab: string,
  plugins: readonly Plugin[],
  tracked: readonly TrackedPackage[],
  checks: ReadonlyMap<string, BackendCheck>,
): TabMark | undefined {
  const own =
    tab === ALL_TAB
      ? [...checks.values()]
      : [checks.get(tab)].filter((c): c is BackendCheck => c !== undefined);
  if (own.length === 0) return undefined;
  if (own.some((c) => c.state === 'checking')) return { kind: 'checking' };
  const rows = tableRows(plugins, tracked, checks, tab);
  if (rows.length === 0) return undefined;
  const count = rows.filter((r) => r.state === 'outdated').length;
  if (count > 0) return { kind: 'outdated', count };
  return rows.every((r) => r.state === 'current') ? { kind: 'current' } : undefined;
}

/** The activity line: what the checks are doing or did, and how it reads. */
export interface Activity {
  readonly tone: 'checking' | 'good' | 'warning';
  readonly text: string;
}

/** The activity line for `checks`, counting outdated packages over `rows`. */
export function activity(
  checks: ReadonlyMap<string, BackendCheck>,
  rows: readonly Row[],
): Activity {
  const all = [...checks.entries()];
  const inState = (state: BackendCheck['state']) => all.filter(([, c]) => c.state === state);
  const checking = inState('checking').length;
  if (checking > 0) {
    return {
      tone: 'checking',
      text: `Checking ${checking} of ${all.length} plugins${GLYPHS.ellipsis}`,
    };
  }
  const outdated = rows.filter((r) => r.state === 'outdated').length;
  const unavailable = inState('unavailable').length;
  const failed = inState('failed').map(([id]) => id);
  const timedOut = inState('timed-out').map(([id]) => id);
  const loaded = inState('loaded').length;
  const counts = [
    `Checked ${loaded} ${loaded === 1 ? 'plugin' : 'plugins'}`,
    `${outdated} outdated`,
  ];
  if (unavailable > 0) counts.push(`${unavailable} unavailable`);
  // Each list of names is a sentence of its own, so one list never reads on into the next.
  const sentences = [counts.join(', ')];
  if (failed.length > 0) sentences.push(`${failed.length} failed: ${failed.join(', ')}`);
  if (timedOut.length > 0) sentences.push(`${timedOut.length} timed out: ${timedOut.join(', ')}`);
  const tone = failed.length > 0 || timedOut.length > 0 ? 'warning' : 'good';
  return { tone, text: `${sentences.join('. ')}.` };
}

/** `text` in a table column `width` cells wide, the column gap last unless the column is. */
export const columnText = (text: string, width: number, last: boolean): string =>
  last ? fitCell(text, width) : `${fitCell(text, width - COLUMN_GAP)}${spaces(COLUMN_GAP)}`;

/** Where a row's package comes from: its backend, and its subtype when it has one. */
export const targetText = (row: Pick<Row, 'backend' | 'subtype'>): string =>
  row.subtype === undefined ? row.backend : `${row.backend} ${row.subtype}`;

/** One choice of the subtype control: a subtype's id, or none for All, its name and its rows. */
export interface SubtypeChoice {
  readonly id: string | undefined;
  readonly label: string;
  readonly count: number;
}

/** The rows of `rows` in the subtype `subtype`, by the row's subtype field, or every row for none. */
export const ofSubtype = (rows: readonly Row[], subtype: string | undefined): readonly Row[] =>
  subtype === undefined ? rows : rows.filter((r) => r.subtype === subtype);

/**
 * The subtype control's choices over `rows` (layout H): All, then each of
 * `subtypes` by the name its manifest gives, each with its count. None for a
 * plugin without subtypes, so the control does not show.
 */
export function subtypeChoices(
  subtypes: readonly SubtypeEntry[] | undefined,
  rows: readonly Row[],
): SubtypeChoice[] {
  if (subtypes === undefined || subtypes.length === 0) return [];
  return [
    { id: undefined, label: 'All', count: rows.length },
    ...subtypes.map((s) => ({
      id: s.id,
      label: s.displayName,
      count: ofSubtype(rows, s.id).length,
    })),
  ];
}

/**
 * `text` in exactly `width` terminal cells: padded with spaces, or cut with an
 * ellipsis. A wide character (CJK, emoji) counts two cells, and a cut that
 * would split one ends a cell short and pads it, so the column stays in line.
 */
export function fitCell(text: string, width: number): string {
  const cells = Math.max(0, width);
  const fitted = clipToWidth(text, cells);
  return `${fitted}${spaces(cells - visualWidth(fitted))}`;
}

/**
 * `text` in `width` cells or fewer: all of it where it fits, else its end
 * after an ellipsis, so the end of a long filter stays in view as it grows.
 */
export function fitEnd(text: string, width: number): string {
  if (visualWidth(text) <= width) return text;
  let tail = '';
  for (const char of [...text].reverse()) {
    if (visualWidth(`${GLYPHS.ellipsis}${char}${tail}`) > width) break;
    tail = `${char}${tail}`;
  }
  return `${GLYPHS.ellipsis}${tail}`;
}

/**
 * `text` in exactly `width` cells, as {@link fitCell} fits it, but a cut ends
 * at a word: the words that fit, without the comma or stop after the last,
 * then the ellipsis. A first word too long for the line is cut where the
 * cells run out.
 */
export function fitWords(text: string, width: number): string {
  if (visualWidth(text) <= width) return fitCell(text, width);
  const kept = clipToWidth(text, width).slice(0, -GLYPHS.ellipsis.length);
  // `kept` is a prefix of `text`, so the character after it says whether the cut fell between words.
  const end = text[kept.length] === ' ' ? kept.length : kept.lastIndexOf(' ');
  if (end <= 0) return fitCell(text, width);
  return fitCell(`${kept.slice(0, end).replace(/[\s,.:;]+$/, '')}${GLYPHS.ellipsis}`, width);
}
