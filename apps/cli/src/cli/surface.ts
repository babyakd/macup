/**
 * The CLI surface as data: the stand-alone nouns with their descriptions and
 * args, the verbs a plugin's manifest admits with the args each takes, and the
 * global flags with their aliases (#148, ADR 0059).
 *
 * The command tree (`commands/from-manifest.ts`, `commands/composite.ts`), the
 * three shell completion generators, the help screen,
 * and the docs reference (`meta.ts`) all project from here, so a verb or a flag
 * is declared once and a test fails when any projection disagrees with the
 * tree. This module imports nothing from those renderers, so any of them can
 * read it without a cycle.
 *
 * The composite `all` is not in `BUILTIN_PLUGINS` (ADR 0053); its verbs come
 * from `pluginSurface(COMPOSITE_MANIFEST)` the same way a backend's do.
 *
 * @module
 */

import type { ArgDef, ArgsDef } from 'citty';
import { SUPPORTED_SHELLS } from '../commands/shell';
import { BUILTIN_PLUGINS } from '../plugins/registry';
import type { PluginManifest, SubtypeEntry } from '../plugins/types';
import { DEFAULT_THEME, THEME_NAMES } from '../ui/theme';

// ─── Global flags ────────────────────────────────────────────────────────────

/**
 * A global flag, with every phrasing the renderers show for it. Three
 * phrasings because the shells, the help screen, and the reference each have
 * their own voice, and this ticket changes none of them.
 */
export interface GlobalFlag {
  /** Spelling without the dashes: `verbose`. */
  readonly name: string;
  /** One-letter alias without the dash: `V`. */
  readonly alias?: string;
  /** The terse phrase the shells show beside the flag. */
  readonly description: string;
  /** The row on `macup --help`; absent for a flag the screen does not list. */
  readonly help?: string;
  /** The prose on the docs reference's global flags page. */
  readonly docs: string;
  /** Present when the flag takes a path: how zsh names the value, and the extensions it offers. */
  readonly path?: { readonly hint: string; readonly extensions?: readonly string[] };
  /** Present when the flag takes one of a fixed set of words: how the help names the value, and the words the shells offer. */
  readonly value?: { readonly hint: string; readonly choices: readonly string[] };
}

/**
 * The global flags, in the order the shells offer them. `--help` and
 * `--version` end a run rather than modify it, so the help screen leaves them
 * off GLOBAL OPTIONS; the rest are stripped from argv at bootstrap
 * (`cli/argv.ts`), which is why a subtype shortcut can never take one of these
 * names (see {@link reservedFlagNames}).
 */
export const GLOBAL_FLAGS: readonly GlobalFlag[] = [
  { name: 'help', alias: 'h', description: 'Show help', docs: 'Show the help screen.' },
  { name: 'version', alias: 'v', description: 'Show version', docs: 'Print the version.' },
  {
    name: 'verbose',
    alias: 'V',
    description: 'Reserved for extra detail',
    help: 'Reserved for extra detail (same as default today)',
    docs: 'Accepted for future use. It has no effect yet.',
  },
  {
    name: 'debug',
    alias: 'D',
    description: 'Trace every shell call to stderr',
    help: 'Trace every shell call to stderr (dev mode)',
    docs: 'Print a full trace of every shell call to stderr.',
  },
  {
    name: 'applist',
    description: 'Use an alternate applist file',
    help: 'Read and write an alternate applist file',
    docs: 'Path to the applist this run reads and writes, instead of the default. Relative paths resolve against the working directory and `~` expands.',
    path: { hint: 'applist', extensions: ['yaml', 'yml'] },
  },
  {
    name: 'log',
    description: 'Append a subprocess log to a file',
    help: 'Append a subprocess log to a file (JSON lines)',
    docs: 'Append a record per subprocess to this file, as JSON lines: the command, its exit code, how long it took, and its output. The terminal output does not change.',
    path: { hint: 'logfile' },
  },
  {
    name: 'theme',
    description: 'Colour theme for this run',
    help: `Colour theme for this run (default ${DEFAULT_THEME})`,
    docs: `The colour theme for this run: ${THEME_NAMES.map((n) => `\`${n}\``).join(', ')}. Outranks \`ui.theme\` in the applist. A theme sets colours only, and \`NO_COLOR\` or a piped stdout still prints without colour.`,
    value: { hint: 'name', choices: THEME_NAMES },
  },
];

// ─── Nouns ───────────────────────────────────────────────────────────────────

/**
 * The positional a shell-taking noun declares: `completions` and
 * `install-completions` on their entries below. `init` has its own, because
 * bare `init` is the scaffolder rather than an auto-detect.
 */
export const SHELL_POSITIONAL: ArgDef = {
  type: 'positional',
  required: false,
  description: `Shell to target: ${SUPPORTED_SHELLS.join(' | ')}. Omit to auto-detect from $SHELL.`,
};

/** `macup logo [scale]`: how large to draw the logo. */
export const LOGO_SCALE_POSITIONAL: ArgDef = {
  type: 'positional',
  required: false,
  description: 'Scale: a number in (0, 1], such as 0.25, 0.5, 0.75 or 1. Omit for 1.',
};

/**
 * `--notify`, on `outdated` and on the `install` and `update` verbs: one
 * macOS notification when the run ends (#88, ADR 0079).
 */
const NOTIFY_ARG = {
  type: 'boolean',
  description:
    'Send one macOS notification with the totals when the run ends. A dry run sends none.',
} as const;

/** `macup outdated`'s args, read by its command factory and the reference. */
export const OUTDATED_ARGS = {
  json: {
    type: 'boolean',
    description: 'Emit JSON instead of formatted text.',
  },
  changes: {
    type: 'boolean',
    description: 'List each outdated package with its version step and where to read what changed.',
  },
  notify: NOTIFY_ARG,
} as const;

/** `macup diff`'s args, read by its command factory and the reference. */
export const DIFF_ARGS = {
  json: {
    type: 'boolean',
    description: 'Emit the report as JSON instead of text.',
  },
} as const;

/** `macup check`'s args, read by its command factory and the reference. */
export const CHECK_ARGS = {
  quiet: {
    type: 'boolean',
    description: 'Print nothing. The exit code is the only answer.',
  },
} as const;

/**
 * `macup init`'s args: the shell positional, and the scaffolder's flags (#14).
 * Read by its command factory and the reference.
 */
export const INIT_ARGS = {
  shell: {
    type: 'positional',
    required: false,
    description: 'Shell to emit integration code for: zsh | bash | fish.',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Print what bare `macup init` would track, without writing.',
  },
  force: {
    type: 'boolean',
    description:
      'Answer yes in advance to the prompts of bare `macup init`: the merge into a populated applist, and the prune.',
  },
  prune: {
    type: 'boolean',
    description:
      'Also untrack packages the scan did not find, under the keys it covered. Asks first, unless --force.',
  },
} as const;

/** `macup doctor`'s args, on its entry below. */
export const DOCTOR_ARGS = {
  json: {
    type: 'boolean',
    description: 'Emit the report as JSON instead of text.',
  },
} as const;

/** `macup self-update`'s args, on its entry below. */
export const SELF_UPDATE_ARGS = {
  check: {
    type: 'boolean',
    description: 'Report whether a newer macup exists, and install nothing. Exits 1 when one does.',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Print the commands that would run, and run none of them.',
  },
} as const;

/**
 * `macup undo`'s args, on its entry below. `--run` selects the update-run
 * history (ADR 0078); the other two apply to it alone, and plain `undo`
 * refuses them.
 */
export const UNDO_ARGS = {
  run: {
    type: 'boolean',
    description:
      'Put the packages of the most recent update run back to the versions they had before it.',
  },
  'dry-run': {
    type: 'boolean',
    description: 'With --run: print the commands that would run, and run none of them.',
  },
  yes: {
    type: 'boolean',
    description: 'With --run: ask nothing, and put the packages back.',
  },
  json: {
    type: 'boolean',
    description: 'With --run: print the report as JSON on stdout, and the preview on stderr.',
  },
} as const;

/**
 * `macup schedule`'s args, on its entry below (#88). The action positional
 * picks install or remove, and bare `schedule` reports the status.
 * `--interval` and `--update` apply to install alone, and the other actions
 * refuse them.
 */
export const SCHEDULE_ARGS = {
  action: {
    type: 'positional',
    required: false,
    description: 'install | remove. Omit to show the schedule.',
  },
  interval: {
    type: 'string',
    description:
      'With install: daily (the default) or weekly. The job runs at 09:00, on Monday when weekly.',
  },
  update: {
    type: 'boolean',
    description:
      'With install: the job runs `macup all update --yes --notify` instead of `macup outdated --notify`.',
  },
  'dry-run': {
    type: 'boolean',
    description: 'With install or remove: print the plist and the commands, and write nothing.',
  },
} as const;

/**
 * Every command noun's name, one per {@link TOP_LEVEL_COMMANDS} entry. Written
 * by hand, as {@link VerbName} is, so the factory map in `commands/nouns.ts`
 * can be keyed by it and a noun with no factory fails the typecheck.
 */
export type NounName =
  | 'outdated'
  | 'check'
  | 'diff'
  | 'init'
  | 'setup'
  | 'doctor'
  | 'self-update'
  | 'config'
  | 'plugins'
  | 'cleanup'
  | 'restore'
  | 'undo'
  | 'schedule'
  | 'bundle'
  | 'completions'
  | 'install-completions'
  | 'version'
  | 'logo'
  | 'help';

/** One command that sits where a plugin id would go: `macup restore`, not `macup --restore` (ADR 0029). */
export interface TopLevelCommand {
  readonly name: NounName;
  /** One terse line. The single description used by help, completions, and docs. */
  readonly description: string;
  /** Positional hint shown after the name in the help label, e.g. `<shell>`. */
  readonly argHint?: string;
  /** Offered by shell completion. Defaults to true; `help` is not a subcommand. */
  readonly inCompletions?: boolean;
  /**
   * The flags and positionals the noun takes beyond its name. Absent when it
   * takes none. The subcommand's citty definition reads the same object, so
   * what the shells offer and the reference lists is what the parser accepts.
   */
  readonly args?: ArgsDef;
  /** The verbs of a noun that takes one, such as `bundle`. @see {@link NounVerb} */
  readonly verbs?: readonly NounVerb[];
}

// ─── Nouns with verbs ────────────────────────────────────────────────────────

/**
 * A command the shells run at TAB time, offering each line it prints as a
 * completion (ADR 0082 decision 9). A failed call offers nothing.
 */
export interface NameLookup {
  /** A shell-safe word for the helper each script defines around the call. */
  readonly id: string;
  /** The macup arguments that print one name per line and nothing else. */
  readonly argv: readonly string[];
}

/** The lookup that lists every bundle name the ladder reaches (ADR 0062). */
export const BUNDLE_NAME_LOOKUP: NameLookup = {
  id: 'bundle_names',
  argv: ['bundle', 'list', '--names'],
};

/**
 * One verb of a noun that takes verbs, such as `macup bundle show <name>`.
 * The noun's citty subcommands read `args` as they are, and the shells, the
 * help and the reference list the same flags.
 */
export interface NounVerb {
  /** The verb word. */
  readonly name: string;
  /** One terse line, used by the shells, the subcommand's help and the reference. */
  readonly description: string;
  /** The positionals and flags citty parses and every renderer lists. */
  readonly args: ArgsDef;
  /**
   * Flags the parser accepts and no renderer lists. citty keeps a flag it was
   * not told about, so the command reads these without declaring them.
   */
  readonly hidden?: ArgsDef;
  /** Where the shells get the values for the verb's first positional. Absent: they offer none. */
  readonly names?: NameLookup;
  /** The verb takes several names, so the shells offer the lookup at every slot after it, not only the first. */
  readonly repeatNames?: boolean;
}

/** The verbs of `macup bundle`. */
export type BundleVerbName =
  | 'list'
  | 'show'
  | 'install'
  | 'uninstall'
  | 'create'
  | 'add'
  | 'remove'
  | 'fetch'
  | 'export'
  | 'update'
  | 'diff';

/** A verb of `macup bundle`, named by {@link BundleVerbName}. */
export interface BundleVerb extends NounVerb {
  readonly name: BundleVerbName;
}

const BUNDLE_NAME_ARG = {
  type: 'positional',
  required: true,
  description: 'The bundle name.',
} as const;

const BUNDLE_JSON_ARG = {
  type: 'boolean',
  description: 'Emit the result as JSON instead of text.',
} as const;

const BUNDLE_DRY_RUN_ARG = {
  type: 'boolean',
  description: 'Print what would happen, and change nothing.',
} as const;

const BUNDLE_REFRESH_ARG = {
  type: 'boolean',
  description: 'Fetch a remote bundle even when the cache holds it.',
} as const;

const BUNDLE_YES_ARG = {
  type: 'boolean',
  description: 'Ask nothing: skip the confirmation.',
} as const;

// The subtype shortcuts of the bundle targets, `--formula` and `--cask`, as
// a plugin verb whose Subtype default is `first` declares them, so a new
// subtyped target needs no edit here. `add` and `remove` act on the first
// subtype when given no shortcut, and take no `--subtype`.
const BUNDLE_SUBTYPE_ARGS: ArgsDef = Object.fromEntries(
  BUILTIN_PLUGINS.filter((p) => p.manifest.capabilities.track).flatMap((p) =>
    Object.entries(subtypeArgsFor(p.manifest, 'first')).filter(([name]) => name !== 'subtype'),
  ),
);

// `add` and `remove` edit one bundle file: the bundle, then the package.
const BUNDLE_PACKAGE_ARGS = {
  name: BUNDLE_NAME_ARG,
  plugin: { type: 'positional', required: true, description: 'The plugin id, such as brew.' },
  pkg: {
    type: 'positional',
    required: true,
    description: 'The package name, or an App Store app id.',
  },
  ...BUNDLE_SUBTYPE_ARGS,
  'dry-run': BUNDLE_DRY_RUN_ARG,
} as const;

/**
 * The verbs of `macup bundle`, in the order the shells and the help list
 * them (ADR 0059). Every verb that takes the name of an existing bundle
 * completes it from {@link BUNDLE_NAME_LOOKUP}. `create` takes a new name and
 * `fetch` a reference, so they complete none.
 */
export const BUNDLE_VERBS: readonly BundleVerb[] = [
  {
    name: 'list',
    description: 'List every bundle macup can reach by name, with its source',
    args: { json: BUNDLE_JSON_ARG },
    hidden: {
      names: { type: 'boolean', description: 'Print one bundle name per line, for the shells.' },
    },
  },
  {
    name: 'show',
    description: 'Print a bundle as written, and what it resolves to',
    args: {
      name: BUNDLE_NAME_ARG,
    },
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'install',
    description: 'Install the packages of a bundle and adopt it in the applist',
    args: {
      name: BUNDLE_NAME_ARG,
      track: {
        type: 'boolean',
        default: true,
        description:
          'Install the packages only, and do not add the bundle to `bundles` in the applist.',
      },
      refresh: BUNDLE_REFRESH_ARG,
      'dry-run': BUNDLE_DRY_RUN_ARG,
      json: BUNDLE_JSON_ARG,
    },
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'uninstall',
    description: 'Remove the packages macup installed for a bundle, and drop it',
    args: {
      name: BUNDLE_NAME_ARG,
      zap: {
        type: 'boolean',
        description: "Also remove each app's settings and support files (casks only).",
      },
      yes: BUNDLE_YES_ARG,
      'dry-run': BUNDLE_DRY_RUN_ARG,
      json: BUNDLE_JSON_ARG,
    },
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'create',
    description: 'Write a bundle file from what the applist tracks',
    args: {
      name: {
        type: 'positional',
        required: true,
        description: 'The new bundle name: lowercase letters, digits, - and _.',
      },
      all: {
        type: 'boolean',
        description:
          'Capture every installed package that init would detect, not only tracked ones.',
      },
      description: { type: 'string', description: 'One line about what the bundle is for.' },
      force: {
        type: 'boolean',
        description: 'Overwrite a bundle file, or shadow an inline definition, without asking.',
      },
      'dry-run': {
        type: 'boolean',
        description: 'Print the YAML and the summary, and write nothing.',
      },
    },
  },
  {
    name: 'add',
    description: 'Add a package to a bundle file',
    args: BUNDLE_PACKAGE_ARGS,
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'remove',
    description: 'Remove a package from a bundle file',
    args: BUNDLE_PACKAGE_ARGS,
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'fetch',
    description: 'Fetch a remote bundle into the cache',
    args: {
      ref: {
        type: 'positional',
        required: true,
        description: 'A URL, or a GitHub spec such as owner/repo/path.',
      },
      refresh: BUNDLE_REFRESH_ARG,
    },
  },
  {
    name: 'export',
    description: 'Print a bundle as a standalone bundle file',
    args: { name: BUNDLE_NAME_ARG },
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'update',
    description: 'Bring an adopted bundle up to its current definition',
    args: {
      name: BUNDLE_NAME_ARG,
      prune: {
        type: 'boolean',
        description: 'Also remove what macup installed that the bundle no longer lists.',
      },
      refresh: BUNDLE_REFRESH_ARG,
      yes: BUNDLE_YES_ARG,
      'dry-run': BUNDLE_DRY_RUN_ARG,
      json: BUNDLE_JSON_ARG,
    },
    names: BUNDLE_NAME_LOOKUP,
  },
  {
    name: 'diff',
    description: 'Compare a bundle with what is installed',
    args: { name: BUNDLE_NAME_ARG, json: BUNDLE_JSON_ARG },
    names: BUNDLE_NAME_LOOKUP,
  },
];

/** The verbs of `macup plugins`. */
export type PluginsVerbName = 'disable' | 'enable';

/** A verb of `macup plugins`, named by {@link PluginsVerbName}. */
export interface PluginsVerb extends NounVerb {
  readonly name: PluginsVerbName;
}

/** The lookup that lists the plugin ids `plugins disable` can turn off: every enabled one. */
export const ENABLED_PLUGIN_LOOKUP: NameLookup = {
  id: 'enabled_plugins',
  argv: ['plugins', 'disable', '--names'],
};

/** The lookup that lists the plugin ids `plugins enable` can turn on: every disabled one. */
export const DISABLED_PLUGIN_LOOKUP: NameLookup = {
  id: 'disabled_plugins',
  argv: ['plugins', 'enable', '--names'],
};

// The ids are checked by the verb, not by citty, so a missing one is refused
// with the valid ids named, and `--names` runs with none.
const pluginsVerbArgs = (turn: 'on' | 'off'): ArgsDef => ({
  ids: {
    type: 'positional',
    required: false,
    description: `One or more plugin ids to turn ${turn}.`,
  },
  'dry-run': {
    type: 'boolean',
    description: 'Print the edit to the applist, and write nothing.',
  },
  json: { type: 'boolean', description: 'Emit the ids changed as JSON instead of text.' },
});

const PLUGINS_NAMES_ARG = {
  type: 'boolean',
  description: 'Print one plugin id per line, for the shells.',
} as const;

/**
 * The verbs of `macup plugins`, which edit `plugins.disabled` in the applist
 * (ADR 0099). Each completes the ids it can act on: the enabled ones after
 * `disable`, the disabled ones after `enable`.
 */
export const PLUGINS_VERBS: readonly PluginsVerb[] = [
  {
    name: 'disable',
    description: 'Turn plugins off, by listing them in plugins.disabled',
    args: pluginsVerbArgs('off'),
    hidden: { names: PLUGINS_NAMES_ARG },
    names: ENABLED_PLUGIN_LOOKUP,
    repeatNames: true,
  },
  {
    name: 'enable',
    description: 'Turn disabled plugins back on, by taking them out of plugins.disabled',
    args: pluginsVerbArgs('on'),
    hidden: { names: PLUGINS_NAMES_ARG },
    names: DISABLED_PLUGIN_LOOKUP,
    repeatNames: true,
  },
];

/**
 * The stand-alone commands, and the single source for their descriptions. Help,
 * the shells' completions, and the docs reference all project from this list, so
 * your tab key and the website cannot disagree about what `macup restore` is
 * (ADR 0029).
 */
export const TOP_LEVEL_COMMANDS: readonly TopLevelCommand[] = [
  {
    name: 'outdated',
    description: 'Show outdated packages across every plugin in one pane',
    args: OUTDATED_ARGS,
  },
  {
    name: 'check',
    description: 'Exit 0 if everything is current, 1 if anything is outdated or uncheckable',
    args: CHECK_ARGS,
  },
  {
    name: 'diff',
    description: 'Show packages installed but not tracked, and tracked but not installed',
    args: DIFF_ARGS,
  },
  {
    name: 'init',
    description: 'Scaffold an applist from what is installed, or emit shell integration',
    argHint: '[shell]',
    args: INIT_ARGS,
  },
  {
    name: 'setup',
    description:
      'Open the first-run wizard again: track what is installed, install starter bundles',
  },
  {
    name: 'doctor',
    description:
      'Check the environment, applist, plugins, data integrity, bundles, shell integration and cache',
    args: DOCTOR_ARGS,
  },
  {
    name: 'self-update',
    description: 'Update macup itself through the package manager that installed it',
    args: SELF_UPDATE_ARGS,
  },
  {
    name: 'config',
    description: 'Show the applist path, whether it is valid, and its pin and skip counts',
  },
  {
    name: 'plugins',
    description: 'List the built-in plugins and whether each is available, or turn them off and on',
    argHint: '[disable|enable]',
    verbs: PLUGINS_VERBS,
  },
  { name: 'cleanup', description: 'Delete all backup files, after you confirm' },
  { name: 'restore', description: 'Pick a backup and restore the applist from it' },
  {
    name: 'undo',
    description:
      'Put the applist back to its last backup, or with --run, put back the packages of the last update run',
    args: UNDO_ARGS,
  },
  {
    name: 'schedule',
    description: 'Run macup on a schedule through launchd, with a log and a notification',
    argHint: '[install|remove]',
    args: SCHEDULE_ARGS,
  },
  {
    name: 'bundle',
    description: 'Inspect, share and install bundles of packages',
    argHint: '<verb>',
    verbs: BUNDLE_VERBS,
  },
  {
    name: 'completions',
    description: 'Emit shell completions to stdout',
    argHint: '<shell>',
    args: { shell: SHELL_POSITIONAL },
  },
  {
    name: 'install-completions',
    description: 'Install shell completions to the standard XDG path (auto-detects shell)',
    args: { shell: SHELL_POSITIONAL },
  },
  { name: 'version', description: 'Show version with logo' },
  {
    name: 'logo',
    description: 'Print the Apple logo',
    argHint: '[scale]',
    args: { scale: LOGO_SCALE_POSITIONAL },
  },
  { name: 'help', description: 'Show this help screen', inCompletions: false },
];

/** The subset the shells complete: every top-level command except `help`. */
export const COMPLETABLE_COMMANDS: readonly TopLevelCommand[] = TOP_LEVEL_COMMANDS.filter(
  (c) => c.inCompletions !== false,
);

/**
 * The nouns whose one positional is a shell name, so the shells offer
 * `zsh | bash | fish` after them. Read off the arg defs: a noun takes a shell
 * when it declares a positional named `shell`.
 */
export const SHELL_ARG_COMMANDS: readonly string[] = TOP_LEVEL_COMMANDS.filter(
  (c) => c.args?.shell?.type === 'positional',
).map((c) => c.name);

// ─── Flags, as the shells and the reference list them ────────────────────────

/** One `--`-spelled flag a command accepts, and whether the shells offer it. */
export interface SurfaceFlag {
  /** With its dashes: `--json`. */
  readonly flag: string;
  /**
   * False only for `--subtype`: it takes a value, and the shortcut flags are
   * its ergonomic spelling, so completion offers those instead. The reference
   * still lists it.
   */
  readonly inCompletions: boolean;
}

// The non-positional entries of an arg def, `--`-spelled, in declaration order.
// A boolean that is on by default is typed in its negated form, `--no-defer`,
// which is the spelling citty parses into `defer: false` and prints in help.
function flagsOf(args: ArgsDef): SurfaceFlag[] {
  return Object.entries(args)
    .filter(([, def]) => def.type !== 'positional')
    .map(([name, def]) => ({
      flag: def.type === 'boolean' && def.default === true ? `--no-${name}` : `--${name}`,
      inCompletions: true,
    }));
}

/** A noun's flags, for the shells and the reference; positionals excluded. */
export function nounFlags(command: TopLevelCommand): SurfaceFlag[] {
  return flagsOf(command.args ?? {});
}

/** A noun verb's flags, for the shells, the help and the reference. Hidden flags are left out. */
export function nounVerbFlags(verb: NounVerb): SurfaceFlag[] {
  return flagsOf(verb.args);
}

/** The top-level commands that take verbs of their own, such as `bundle`. */
export const VERB_NOUNS: readonly (TopLevelCommand & { verbs: readonly NounVerb[] })[] =
  TOP_LEVEL_COMMANDS.filter(
    (c): c is TopLevelCommand & { verbs: readonly NounVerb[] } => c.verbs !== undefined,
  );

/**
 * The name lookups the shells call, each once, in the order the verbs first
 * name them. Every generator defines one helper per entry.
 */
export function nameLookups(): NameLookup[] {
  const seen = new Map<string, NameLookup>();
  for (const noun of VERB_NOUNS) {
    for (const verb of noun.verbs) if (verb.names) seen.set(verb.names.id, verb.names);
  }
  return [...seen.values()];
}

// ─── Verbs ───────────────────────────────────────────────────────────────────

/** The verbs a plugin can offer, in the order the shells and the help screen list them. */
export type VerbName =
  | 'list'
  | 'install'
  | 'update'
  | 'track'
  | 'untrack'
  | 'pin'
  | 'unpin'
  | 'skip'
  | 'unskip'
  | 'info';

/**
 * What in a manifest admits a verb: a declared capability of the same name
 * (`list`, `install`, `update`, `track`, `untrack`, `info`), or the presence of applist
 * keys (`pin`, `unpin`, `skip`, `unskip`, available to any plugin that tracks
 * packages). The help screen's PLUGINS rows list the first kind; the PIN / SKIP
 * section covers the second once for every plugin.
 */
export type VerbAdmission = 'capability' | 'configKeys';

/**
 * The subtype a verb acts on when its command line names none (ADR 0092):
 * `every` subtype, the `first` declared one, or the `flat` entry that covers
 * every subtype. A fact about the verb, the same for every plugin, so the
 * argument reader (`commands/verb-args.ts`) reads it here rather than
 * re-deriving it from a plugin's flag names.
 */
export type SubtypeDefault = 'every' | 'first' | 'flat';

/**
 * The subtype a verb acts on when its command line names none: the first
 * declared one under a `first` default, and none under `every` or `flat`,
 * which leave the operation to apply its own meaning. The one statement of the
 * rule (#501), read by the argument reader (`commands/verb-args.ts`) and by
 * the `--help` copy that calls a shortcut the default.
 */
export function defaultSubtypeId(
  subtypes: readonly Pick<SubtypeEntry, 'id'>[],
  subtypeDefault: SubtypeDefault,
): string | undefined {
  return subtypeDefault === 'first' ? subtypes[0]?.id : undefined;
}

// One verb as the catalogue declares it, before a manifest is applied.
interface VerbSpec {
  readonly name: VerbName;
  readonly admittedBy: VerbAdmission;
  readonly subtypeDefault: SubtypeDefault;
  readonly description: (manifest: PluginManifest) => string;
  /** The verb's own args; a subtyped plugin's subtype args precede them. */
  readonly args: ArgsDef;
}

/**
 * The verb catalogue: every verb macup has, with the args each takes, in the
 * order they are offered. `pluginSurface` selects from it per manifest.
 */
const VERBS: readonly VerbSpec[] = [
  {
    name: 'list',
    admittedBy: 'capability',
    subtypeDefault: 'every',
    description: () => 'List packages and their versions.',
    args: {
      'only-outdated': {
        type: 'boolean',
        description: 'Only show outdated packages.',
      },
      all: {
        type: 'boolean',
        description: 'Show all installed packages, not just tracked ones.',
      },
      json: {
        type: 'boolean',
        description:
          'Print JSON: an array of packages, or `{ error, packages }` when a query fails.',
      },
    },
  },
  {
    name: 'install',
    admittedBy: 'capability',
    subtypeDefault: 'first',
    description: () => 'Install packages.',
    args: {
      'dry-run': {
        type: 'boolean',
        description: 'Print what would run without installing anything.',
      },
      packages: {
        type: 'positional',
        required: false,
        description: 'The packages to install. Name none to install every tracked package.',
      },
      json: {
        type: 'boolean',
        description: 'Emit the end-of-run report as JSON instead of text.',
      },
      yes: {
        type: 'boolean',
        description: 'Ask nothing: skip the confirmation.',
      },
      notify: NOTIFY_ARG,
    },
  },
  {
    name: 'update',
    admittedBy: 'capability',
    subtypeDefault: 'first',
    description: () => 'Upgrade outdated packages to their latest version.',
    args: {
      'dry-run': {
        type: 'boolean',
        description: 'Print what would run without upgrading anything.',
      },
      all: {
        type: 'boolean',
        description: 'Upgrade every outdated package, not just tracked ones.',
      },
      packages: {
        type: 'positional',
        required: false,
        description: 'Optional package names to restrict the update to.',
      },
      json: {
        type: 'boolean',
        description: 'Emit the end-of-run report as JSON instead of text.',
      },
      defer: {
        type: 'boolean',
        default: true,
        description:
          'Update a package even while its app is open. On a terminal, asks first whether to quit the app.',
      },
      yes: {
        type: 'boolean',
        description: 'Ask nothing: skip the confirmation, and quit no open app.',
      },
      notify: NOTIFY_ARG,
    },
  },
  {
    name: 'track',
    admittedBy: 'capability',
    subtypeDefault: 'first',
    description: () => 'Add packages to the applist, without installing them.',
    args: {
      packages: {
        type: 'positional',
        required: true,
        description: 'One or more package names to track.',
      },
    },
  },
  {
    name: 'untrack',
    admittedBy: 'capability',
    subtypeDefault: 'first',
    description: () => 'Remove packages from the applist, without uninstalling them.',
    args: {
      packages: {
        type: 'positional',
        required: true,
        description: 'One or more package names to untrack.',
      },
    },
  },
  {
    name: 'pin',
    admittedBy: 'configKeys',
    subtypeDefault: 'flat',
    description: () => 'Pin a package to a maximum version.',
    args: {
      name: { type: 'positional', required: true, description: 'Package name.' },
      version: { type: 'positional', required: true, description: 'Maximum version.' },
    },
  },
  {
    name: 'unpin',
    admittedBy: 'configKeys',
    subtypeDefault: 'flat',
    description: () => 'Remove a version pin.',
    args: {
      name: { type: 'positional', required: true, description: 'Package name.' },
    },
  },
  {
    name: 'skip',
    admittedBy: 'configKeys',
    subtypeDefault: 'flat',
    description: () => 'Leave packages out of future updates.',
    args: {
      packages: { type: 'positional', required: true, description: 'Package name(s).' },
    },
  },
  {
    name: 'unskip',
    admittedBy: 'configKeys',
    subtypeDefault: 'flat',
    description: () => 'Remove packages from the skip list.',
    args: {
      packages: { type: 'positional', required: true, description: 'Package name(s).' },
    },
  },
  {
    name: 'info',
    admittedBy: 'capability',
    // With no subtype flag, the backend's own command finds the name in any
    // subtype, as `brew info` finds a cask.
    subtypeDefault: 'every',
    description: (m) => `Show what ${m.displayName} says about one package.`,
    args: {
      name: { type: 'positional', required: true, description: 'Package name.' },
      json: {
        type: 'boolean',
        description: 'Print JSON: `{ name, command, lines }`.',
      },
    },
  },
];

/** One verb a manifest admits, with everything a renderer shows for it. */
export interface Verb {
  readonly name: VerbName;
  /** The citty subcommand description. */
  readonly description: string;
  readonly admittedBy: VerbAdmission;
  /** The subtype the verb acts on when its command line names none. */
  readonly subtypeDefault: SubtypeDefault;
  /**
   * The citty arg definitions, in the order citty renders them: the plugin's
   * subtype args (`--subtype` and one shortcut per table entry that declares
   * one), then the verb's own. The command factory hands these to
   * `defineCommand` as they are.
   */
  readonly args: ArgsDef;
  /**
   * Every flag the verb accepts, in the order the shells and the reference
   * list them: the verb's own, then the subtype shortcuts, then `--subtype`.
   */
  readonly flags: readonly SurfaceFlag[];
}

/** The `meta` and `args` a verb's `defineCommand` takes, as the surface declares them; the command factory and the composite spread this and add only `run`. */
export function commandDefOf(verb: Verb): {
  meta: { name: string; description: string };
  args: ArgsDef;
} {
  return { meta: { name: verb.name, description: verb.description }, args: verb.args };
}

/**
 * The `meta` and `args` a command noun's `defineCommand` takes, as its
 * {@link TOP_LEVEL_COMMANDS} entry declares them. Each noun's factory spreads
 * this and adds only `run`, as a verb's spreads {@link commandDefOf}, so
 * citty's per-noun `--help` shows the one description the help screen, the
 * shells and the reference show.
 * @throws Error when the table has no entry for `name`, a wiring error that
 * fails at build rather than rendering an empty description.
 */
export function nounCommandDef(name: NounName): {
  meta: { name: string; description: string };
  args: ArgsDef;
} {
  const entry = TOP_LEVEL_COMMANDS.find((c) => c.name === name);
  if (!entry) throw new Error(`\`${name}\` is missing from TOP_LEVEL_COMMANDS`);
  return { meta: { name, description: entry.description }, args: entry.args ?? {} };
}

/** What one plugin presents on the command line. @see {@link pluginSurface} */
export interface PluginSurface {
  readonly manifest: PluginManifest;
  /** The verbs the manifest admits, in the order the shells offer them. */
  readonly verbs: readonly Verb[];
}

// The copy of one subtype shortcut, projected from the verb's Subtype default
// so `--help` never calls a subtype the default on a verb whose default is
// every subtype or the flat entry (#437, ADR 0092). The default is
// `defaultSubtypeId`'s, the one `readVerbArgs` applies, flag or not, so a
// table whose first entry has no shortcut calls none of them the default (#487).
function shortcutCopy(id: string, isDefault: boolean, subtypeDefault: SubtypeDefault): string {
  switch (subtypeDefault) {
    case 'first':
      return isDefault
        ? `Operate on ${id}. This is the default.`
        : `Operate on ${id} instead of the default.`;
    case 'every':
      return `Operate on ${id} only. With no subtype flag, the verb acts on every subtype.`;
    case 'flat':
      return `Act on the ${id} entry only. With no subtype flag, the verb acts on the flat entry, which covers every subtype.`;
  }
}

// The subtype args a plugin with more than one subtype spreads into every
// verb: the explicit `--subtype`, then one boolean per table entry that
// declares a shortcut (`flag`), so a new subtyped plugin's shortcuts appear
// with no edit here, only in its own manifest table (#138, ADR 0049).
function subtypeArgsFor(manifest: PluginManifest, subtypeDefault: SubtypeDefault): ArgsDef {
  const subtypes = manifest.subtypes ?? [];
  if (subtypes.length <= 1) return {};
  const defaultId = defaultSubtypeId(subtypes, subtypeDefault);
  return {
    subtype: {
      type: 'string',
      description: `Subtype: ${subtypes.map((e) => e.id).join(' | ')}.`,
    },
    ...Object.fromEntries(
      subtypes
        .filter((e): e is typeof e & { flag: string } => e.flag !== undefined)
        .map((e) => [
          e.flag,
          {
            type: 'boolean' as const,
            description: shortcutCopy(e.id, e.id === defaultId, subtypeDefault),
          },
        ]),
    ),
  };
}

/**
 * A verb's args for one manifest. `--all` widens the tracked set to every
 * installed package, so a plugin with no applist keys (`xcode`, `system`, the
 * composite `all`) already acts on everything and is not offered the flag: it
 * would be accepted and do nothing (`plugins/operations.ts`).
 */
function scopedArgs(args: ArgsDef, manifest: PluginManifest): ArgsDef {
  if (manifest.configKeys.length > 0 || !('all' in args)) return args;
  const { all: _all, ...rest } = args;
  return rest;
}

function admits(spec: VerbSpec, manifest: PluginManifest): boolean {
  if (spec.admittedBy === 'configKeys') return manifest.configKeys.length > 0;
  // The capability verbs share their name with the capability that admits
  // them. `info` is optional in a manifest, and absent means false.
  return manifest.capabilities[spec.name as keyof PluginManifest['capabilities']] === true;
}

/**
 * The surface one manifest presents: only the verbs it admits, each with the
 * args it accepts, so the manifest is the input and the CLI surface is the
 * output. Pure over the manifest, which is what lets the composite's
 * declaration and a synthetic test plugin pass through unchanged.
 */
export function pluginSurface(manifest: PluginManifest): PluginSurface {
  const verbs = VERBS.filter((spec) => admits(spec, manifest)).map((spec): Verb => {
    const subtypeArgs = subtypeArgsFor(manifest, spec.subtypeDefault);
    const shortcuts = flagsOf(subtypeArgs).filter((f) => f.flag !== '--subtype');
    const subtypeFlag: SurfaceFlag[] =
      'subtype' in subtypeArgs ? [{ flag: '--subtype', inCompletions: false }] : [];
    const args = scopedArgs(spec.args, manifest);
    return {
      name: spec.name,
      description: spec.description(manifest),
      admittedBy: spec.admittedBy,
      subtypeDefault: spec.subtypeDefault,
      args: { ...subtypeArgs, ...args },
      flags: [...flagsOf(args), ...shortcuts, ...subtypeFlag],
    };
  });
  return { manifest, verbs };
}

/**
 * The flag names a subtype shortcut cannot take: every flag a verb declares,
 * `subtype` itself, and every global flag's spelling with its alias, because
 * argv strips those before citty parses and a shortcut so named could never
 * fire (#146, #154). The conformance suite holds every built-in's table to it.
 */
export function reservedFlagNames(): ReadonlySet<string> {
  const names = new Set<string>(['subtype']);
  for (const spec of VERBS) {
    for (const f of flagsOf(spec.args)) names.add(f.flag.slice(2));
  }
  for (const f of GLOBAL_FLAGS) {
    names.add(f.name);
    if (f.alias) names.add(f.alias);
  }
  return names;
}
