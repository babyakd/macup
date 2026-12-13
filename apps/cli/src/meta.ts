/**
 * macup/meta — serializable documentation metadata.
 *
 * The single aggregation point for the docs site's generated reference.
 * Where the CLI has a live data structure — the plugin registry, the
 * completion command/flag tables, the config schema, the outdated arg
 * defs, the bare-word alias list, the version — this module projects it
 * directly, so those parts of the reference cannot drift. Exit codes
 * and env-var reads have no such structure (they are scattered control
 * flow); their tables below are hand-maintained mirrors and CAN drift —
 * update them when the mirrored source changes. Exported via the
 * package's "./meta" entry (dist/meta.mjs) and consumed by
 * apps/docs/scripts/generate-reference.ts.
 *
 * @module
 */

import type { ArgsDef } from 'citty';
import { FLAG_COMMAND_ALIASES } from './cli/argv';
import {
  COMPLETABLE_COMMANDS,
  GLOBAL_FLAGS,
  type SubtypeDefault,
  type SurfaceFlag,
  TOP_LEVEL_COMMANDS,
  VERB_NOUNS,
  defaultSubtypeId,
  nounFlags,
  nounVerbFlags,
  pluginSurface,
} from './cli/surface';
import { COMPOSITE_DECLARATION } from './commands/composite';
import { ApplistKeySchema } from './config/schema';
import { BUILTIN_PLUGINS } from './plugins/registry';
import type { ElevatableOperation, Plugin } from './plugins/types';
import { DEFAULT_THEME, PILL_STYLES, THEME_NAMES } from './ui/theme';
import { getVersion } from './version';

/** One flag and its prose, for the generated reference. */
export interface FlagDoc {
  flag: string;
  /** The name of the value the flag takes (`--interval <interval>`). Absent for a boolean flag. */
  value?: string;
  description: string;
}

/** One positional argument of a command, for its usage line and its table. */
export interface ArgDoc {
  name: string;
  required: boolean;
  /** The command takes any number of these, such as package names. */
  repeatable: boolean;
  description: string;
}

/** One command, with its description, its positionals and its flags. */
export interface CommandDoc {
  name: string;
  description: string;
  args: ArgDoc[];
  flags: FlagDoc[];
}

/** One verb of a plugin, with the subtype it acts on when no flag names one. */
export interface PluginCommandDoc extends CommandDoc {
  /** `every` subtype, the `first` one, or the `flat` entry that covers them all (ADR 0092). */
  subtypeDefault: SubtypeDefault;
  /** The subtype a `first` default picks, such as `formulas`. Absent otherwise. */
  defaultSubtype?: string;
}

/** The verbs that run as root, and which plugins need it, for the password note. */
export interface ElevationDoc {
  /** The verbs that run as root, such as `install` and `update`. */
  verbs: string[];
  /** The plugins whose steps run as root: the plugin itself, or the ones `all` runs. */
  plugins: string[];
}

/** A plugin's manifest, flattened for the docs site. */
export interface PluginDoc {
  id: string;
  displayName: string;
  category?: string;
  subtypes: string[];
  requires: string[];
  configKeys: string[];
  capabilities: {
    list: boolean;
    install: boolean;
    update: boolean;
    track: boolean;
    untrack: boolean;
    outdated: boolean;
    /** Whether the plugin offers `macup <plugin> info` (ADR 0094). */
    info: boolean;
  };
  commands: PluginCommandDoc[];
  /** Present when some verb runs as root and asks for a password. */
  elevation?: ElevationDoc;
  /** Present on `all`: the plugin ids it runs a verb on, in order. */
  constituents?: string[];
}

/** A command that takes verbs of its own, such as `macup bundle`, with each verb and its flags. */
export interface VerbNounDoc {
  name: string;
  description: string;
  /** What follows the name on its usage line, such as `<verb>` or `[disable|enable]`. */
  argHint: string;
  /** Each verb, with its description and the flags it lists. Hidden flags are left out. */
  verbs: CommandDoc[];
}

/** A top-level flag, with its alias and bare-word spelling where one exists. */
export interface GlobalFlagDoc {
  flag: string;
  alias?: string;
  /** Bare command spelling (`macup version`), when one does the same. */
  bareForm?: string;
  /** The name of the value the flag takes (`--applist <path>`). Absent for a boolean flag. */
  value?: string;
  description: string;
}

/** One applist key and what it holds. */
export interface ConfigFieldDoc {
  key: string;
  type: string;
  description: string;
}

/** A process exit code and what it means. */
export interface ExitCodeDoc {
  code: number;
  meaning: string;
}

/** An environment variable macup reads. */
export interface EnvVarDoc {
  name: string;
  description: string;
}

/** The whole projection consumed by the docs generator. @see {@link docsMetadata} */
export interface DocsMetadata {
  version: string;
  plugins: PluginDoc[];
  /** Cross-plugin commands dispatched at the top level (`macup outdated`). */
  topLevelCommands: CommandDoc[];
  /** The top-level commands that take verbs, such as `macup bundle`. */
  verbNouns: VerbNounDoc[];
  globalFlags: GlobalFlagDoc[];
  config: ConfigFieldDoc[];
  exitCodes: ExitCodeDoc[];
  envVars: EnvVarDoc[];
}

// The stable process exit codes. A hand-maintained mirror of the exit
// paths in src/cli/main.ts (0 on success, 130 on SIGINT, 1 otherwise) and of
// the commands that answer with 1 (check, self-update --check, doctor, bundle
// diff, init) — update alongside any change there.
const EXIT_CODES: ExitCodeDoc[] = [
  { code: 0, meaning: 'Success, including `--help` and `--version`.' },
  {
    code: 1,
    meaning:
      'Failure: an error, an unknown flag or command, a usage error, a package that failed, or a command that names a disabled plugin. It is also the "not current" answer: `macup check` when anything is outdated or cannot be checked, `macup self-update --check` when a newer macup exists, and `macup doctor` when a check is an error. Doctor warnings exit `0`. `macup bundle diff` exits `1` for a bundle it cannot find and has no record of, and `macup init` when a bundle in the applist does not resolve.',
  },
  {
    code: 130,
    meaning:
      'Interrupted with `ctrl+c` (SIGINT) at the command line. macup cancels the running subprocesses first. In the Dashboard, `ctrl+c` quits as `esc` does and does not return `130`.',
  },
];

// Environment variables macup reads, with the prose used for the reference.
// A hand-maintained mirror of the reads in src/runtime.ts, src/ui/theme.ts,
// the path resolution (src/config/paths.ts, src/config/runs.ts), the shell
// detection and install-completions, and self-update — update alongside any
// change there. Centralized so the guides can link instead of repeat. The
// variables a terminal sets for the pill guess (TERM_PROGRAM and friends)
// and MACUP_LAUNCHER, which macup sets for itself, are left out.
const ENV_VARS: EnvVarDoc[] = [
  {
    name: 'NO_COLOR',
    description:
      'Set to a non-empty value, it turns colour off: macup prints plain text, and the Dashboard draws in the `mono` theme. An empty value (`NO_COLOR=`) leaves colour on. Output piped to another program has no colour either way.',
  },
  {
    name: 'COLORTERM',
    description:
      '`truecolor` or `24bit` tells macup that the terminal draws 24-bit colour. With any other value, or none, macup draws each theme colour as the nearest of 256 colours. Apple Terminal sets none.',
  },
  {
    name: 'MACUP_PILLS',
    description:
      '`round` or `square`. Sets the ends of the heading pills, over `ui.pills` in the applist. Without either, macup rounds them in terminals known to draw powerline glyphs (iTerm2, Ghostty, WezTerm, kitty, the VS Code terminal) and keeps them square elsewhere.',
  },
  {
    name: 'MACUP_LOG',
    description:
      'Path to a subprocess log file, as `--log` takes. It suits launchd and cron runs. The flag wins when both are set.',
  },
  {
    name: 'MACUP_APPLIST',
    description:
      'Path to the applist file, for when passing `--applist` on every invocation is impractical (launchd, cron). The flag wins when both are set, and a path that does not exist is an error rather than a first run. `~` expands, and a relative path resolves against the working directory.',
  },
  {
    name: 'MACUP_CONFIG',
    description:
      'Path to the applist file, the spelling that predates `--applist`. Loses to `--applist` and `$MACUP_APPLIST`, and creates the file on first write. Give an absolute path, because macup does not expand `~` in it.',
  },
  {
    name: 'MACOS_UPDATETOOL_CONFIG',
    description: 'Legacy applist path. macup reads it and prints a deprecation warning.',
  },
  {
    name: 'XDG_CONFIG_HOME',
    description:
      'Base config directory, `~/.config` when unset. macup reads `$XDG_CONFIG_HOME/macup/applist.yaml` and the bundle files in `$XDG_CONFIG_HOME/macup/bundles`. `macup install-completions` writes fish completions under it.',
  },
  {
    name: 'XDG_DATA_HOME',
    description:
      'Base data directory, `~/.local/share` when unset. `macup install-completions` writes zsh and bash completions under it.',
  },
  {
    name: 'XDG_STATE_HOME',
    description:
      'Base state directory, `~/.local/state` when unset. macup keeps its state in `$XDG_STATE_HOME/macup`: the update-run records that `macup undo --run` reads, what bundles installed, and the logs of `macup schedule`.',
  },
  {
    name: 'XDG_CACHE_HOME',
    description:
      'Base cache directory, `~/.cache` when unset. macup caches fetched remote bundles in `$XDG_CACHE_HOME/macup/bundles`.',
  },
  {
    name: 'SHELL',
    description:
      'Your login shell. `macup completions` and `macup install-completions` read it when you name no shell, and `macup doctor` checks that it is set.',
  },
  {
    name: 'ZDOTDIR',
    description:
      'The zsh config directory. For zsh, `macup install-completions` deletes the `.zcompdump` files in it, so zsh loads the new completions.',
  },
  {
    name: 'ZSH_COMPDUMP',
    description:
      'The path of the zsh completion cache. For zsh, `macup install-completions` deletes the `.zcompdump` files in its directory.',
  },
  {
    name: 'MACUP_CHECKED',
    description:
      'Set by the `macup init <shell>` snippet after its first check, so shells started from that one skip the check. Unset it to check again.',
  },
  {
    name: 'npm_config_registry',
    description:
      'The npm registry `macup self-update` asks for the latest macup version, for an npm, pnpm, bun or yarn install. macup also reads the upper-case `NPM_CONFIG_REGISTRY`. Defaults to the public registry.',
  },
  {
    name: 'MACUP_RELEASES_URL',
    description:
      'Where `macup self-update` reads the latest release when it replaces a downloaded binary, in the shape of the GitHub "latest release" API answer. Defaults to the GitHub API for `jv-k/macup`. For a mirror or a test.',
  },
];

// Prose per applist key. The LIST of package keys comes from ApplistKeySchema
// (src/config/schema.ts). The other keys follow it, in the order of
// ApplistSchema.
const CONFIG_DESCRIPTIONS: Record<string, string> = {
  appstore: 'Mac App Store app names tracked for updates.',
  npm: 'Global npm package names tracked for updates.',
  pnpm: 'Global pnpm package names tracked for updates.',
  pip: 'Global pip (pip3) package names tracked for updates.',
  go: 'Global go (`go install`) binary import paths tracked for updates.',
  cargo: 'Global cargo (Rust) crate names tracked for updates.',
  'brew.formulas': 'Homebrew formula names tracked for updates.',
  'brew.casks': 'Homebrew cask names tracked for updates.',
};

// The positionals a verb reads as a list: every bare word after the verb is
// one (`commands/verb-args.ts` for package names, `commands/plugins.ts` for
// plugin ids). Every other positional is one word.
const REPEATABLE_POSITIONALS: ReadonlySet<string> = new Set(['packages', 'ids']);

// The positionals of an arg def, in declaration order.
function argDocs(args: ArgsDef): ArgDoc[] {
  return Object.entries(args)
    .filter(([, def]) => def.type === 'positional')
    .map(([name, def]) => ({
      name,
      required: def.required === true,
      repeatable: REPEATABLE_POSITIONALS.has(name),
      description: def.description ?? '',
    }));
}

// The flags the surface lists for a command, each with its arg def's own
// prose, so the reference says what `--help` says. A default-on boolean is
// listed as `--no-<name>`, and its def is under `<name>`.
function flagDocs(flags: readonly SurfaceFlag[], args: ArgsDef): FlagDoc[] {
  return flags.map(({ flag }) => {
    const name = flag.replace(/^--/, '');
    const def = args[name] ?? args[name.replace(/^no-/, '')];
    return {
      flag,
      ...(def?.type === 'string' ? { value: name } : {}),
      description: def?.description ?? '',
    };
  });
}

/** What the reference says about one plugin beyond its manifest. */
interface PluginFacts {
  /** It can name the app a package opens, so `update` holds an open one back. */
  readonly holdsOpenApps: boolean;
  /** The operations that run as root (`manifest.elevates`, or its backends' for `all`). */
  readonly elevates: readonly ElevatableOperation[];
  /** The plugins whose steps run as root: the plugin itself, or the backends of `all`. */
  readonly elevatingPlugins: readonly string[];
  /** The backends `all` runs a verb on. Absent on a backend. */
  readonly constituents?: readonly string[];
}

function pluginDoc(plugin: Plugin, facts: PluginFacts): PluginDoc {
  const m = plugin.manifest;
  const subtypes = m.subtypes ?? [];
  const verbs = pluginSurface(m).verbs;
  const verbNames = new Set<string>(verbs.map((v) => v.name));
  const rootVerbs = facts.elevates.filter((v) => v === 'uninstall' || verbNames.has(v));
  return {
    id: m.id,
    displayName: m.displayName,
    category: m.category,
    subtypes: subtypes.map((s) => s.id),
    requires: [...m.requires],
    configKeys: [...m.configKeys],
    capabilities: {
      list: m.capabilities.list,
      install: m.capabilities.install,
      update: m.capabilities.update,
      track: m.capabilities.track,
      untrack: m.capabilities.untrack,
      outdated: m.capabilities.outdated,
      info: m.capabilities.info === true,
    },
    // Every flag the verb accepts, --subtype included: the reference lists
    // what the parser takes, where the shells offer only the shortcuts. The
    // one exception is --no-defer, which a plugin that cannot name an open
    // app accepts and ignores, so its page leaves it out.
    commands: verbs.map((verb) => {
      const defaultSubtype =
        subtypes.length > 1 ? defaultSubtypeId(subtypes, verb.subtypeDefault) : undefined;
      return {
        name: verb.name,
        description: verb.description,
        args: argDocs(verb.args),
        flags: flagDocs(verb.flags, verb.args).filter(
          (f) => facts.holdsOpenApps || f.flag !== '--no-defer',
        ),
        subtypeDefault: verb.subtypeDefault,
        ...(defaultSubtype !== undefined ? { defaultSubtype } : {}),
      };
    }),
    ...(rootVerbs.length > 0
      ? { elevation: { verbs: [...rootVerbs], plugins: [...facts.elevatingPlugins] } }
      : {}),
    ...(facts.constituents ? { constituents: [...facts.constituents] } : {}),
  };
}

// The plugin docs: every backend from its own manifest and methods, then the
// composite `all`, whose facts are its backends' (it runs their steps).
function pluginDocs(): PluginDoc[] {
  const backends = BUILTIN_PLUGINS.map((plugin) =>
    pluginDoc(plugin, {
      holdsOpenApps: plugin.appBundles !== undefined,
      elevates: plugin.manifest.elevates ?? [],
      elevatingPlugins: [plugin.manifest.id],
    }),
  );
  const elevating = BUILTIN_PLUGINS.filter((p) => (p.manifest.elevates ?? []).length > 0);
  const composite = pluginDoc(COMPOSITE_DECLARATION, {
    holdsOpenApps: BUILTIN_PLUGINS.some((p) => p.appBundles !== undefined),
    elevates: [...new Set(elevating.flatMap((p) => p.manifest.elevates ?? []))].filter(
      (v) => v !== 'uninstall',
    ),
    elevatingPlugins: elevating.map((p) => p.manifest.id),
    constituents: BUILTIN_PLUGINS.map((p) => p.manifest.id),
  });
  return [...backends, composite];
}

// Bare spelling for a global flag that a command of the same name does
// (`macup version` for `--version`, `macup help` for `--help`).
function bareFormFor(flag: string): string | undefined {
  const word = flag.replace(/^--/, '');
  const rewritten = (FLAG_COMMAND_ALIASES as readonly string[]).includes(word);
  return rewritten || TOP_LEVEL_COMMANDS.some((c) => c.name === word) ? `macup ${word}` : undefined;
}

/**
 * Project the live CLI structures into a serializable object for the docs site.
 *
 * The parts backed by real data — the registry, the surface's commands, args
 * and their prose, the config schema, the version — cannot drift from the CLI
 * because they are read from it. The exit-code and env-var tables have no such
 * structure behind them and are maintained mirrors, so they can: update them
 * alongside the control flow they describe.
 */
export function docsMetadata(): DocsMetadata {
  return {
    version: getVersion(),
    // BUILTIN_PLUGINS holds only real backends (ADR 0033, ADR 0053); the
    // composite `all` is appended from its own declaration, as withComposite
    // does for the other read-only surfaces.
    plugins: pluginDocs(),
    // The command nouns (ADR 0029), with the args their defs declare and the
    // same prose the shells and `--help` show, so the reference and your tab
    // key can't disagree about what `macup restore` is: the completable set,
    // since `help` is an argv intercept rather than a dispatched subcommand.
    topLevelCommands: COMPLETABLE_COMMANDS.map((c) => ({
      name: c.name,
      description: c.description,
      args: argDocs(c.args ?? {}),
      flags: flagDocs(nounFlags(c), c.args ?? {}),
    })),
    verbNouns: VERB_NOUNS.map((n) => ({
      name: n.name,
      description: n.description,
      argHint: n.argHint ?? '<verb>',
      verbs: n.verbs.map((v) => ({
        name: v.name,
        description: v.description,
        args: argDocs(v.args),
        flags: flagDocs(nounVerbFlags(v), v.args),
      })),
    })),
    globalFlags: GLOBAL_FLAGS.map((f) => {
      const bareForm = bareFormFor(`--${f.name}`);
      const value = f.path ? 'path' : f.value?.hint;
      return {
        flag: `--${f.name}`,
        ...(f.alias ? { alias: `-${f.alias}` } : {}),
        ...(bareForm ? { bareForm } : {}),
        ...(value ? { value } : {}),
        description: f.docs,
      };
    }),
    config: [
      {
        key: 'version',
        type: 'number',
        description: 'Schema version. macup writes it, so you do not need to set it.',
      },
      ...ApplistKeySchema.options.map((key) => ({
        key,
        type: 'list of names',
        description: CONFIG_DESCRIPTIONS[key] ?? '',
      })),
      {
        key: 'pins',
        type: 'map of plugin to package to version',
        description:
          'The highest version to allow for each package. Under a plugin with subtypes, the entry may instead be a map per subtype (`pins.brew.casks`).',
      },
      {
        key: 'skip',
        type: 'map of plugin to list of names',
        description:
          'Packages left out of every update. Under a plugin with subtypes, the entry may instead be a map per subtype (`skip.brew.casks`). `skip.all` lists plugin ids to leave out of `macup all install` and `macup all update`.',
      },
      {
        key: 'bundles',
        type: 'list of names',
        description:
          'The bundles you adopted, by name or reference. `macup bundle install` adds one, and `macup bundle uninstall` removes it.',
      },
      {
        key: 'bundle-definitions',
        type: 'map of name to bundle',
        description:
          'Bundles defined inside the applist, by name. A definition does not adopt the bundle. Only `bundles` does.',
      },
      {
        key: 'notify',
        type: 'true or false',
        description:
          'Send one macOS notification when an install, update or outdated run ends, as `--notify` does. Off when absent.',
      },
      {
        key: 'ui.theme',
        type: 'theme name',
        description: `The colour theme: ${THEME_NAMES.map((n) => `\`${n}\``).join(', ')}. \`${DEFAULT_THEME}\` by default, and \`--theme\` outranks it. A theme sets colours only.`,
      },
      {
        key: 'ui.pills',
        type: 'pill style',
        description: `The ends of the heading pills: ${PILL_STYLES.map((n) => `\`${n}\``).join(', ')}. \`round\` draws powerline caps, \`square\` plain ends, and \`auto\` rounds them only in terminals known to draw the caps. \`$MACUP_PILLS\` outranks it.`,
      },
      {
        key: 'plugins.disabled',
        type: 'list of plugin ids',
        description:
          'Plugin ids to turn off. A disabled plugin has no Dashboard tab, `all` and bundles leave its packages alone, and a command that names it is refused. Its tracked packages stay in the applist. Every plugin is enabled when absent.',
      },
    ],
    exitCodes: EXIT_CODES,
    envVars: ENV_VARS,
  };
}
