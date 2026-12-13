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

import { FLAG_COMMAND_ALIASES } from './cli/argv';
import {
  COMPLETABLE_COMMANDS,
  GLOBAL_FLAGS,
  VERB_NOUNS,
  nounFlags,
  nounVerbFlags,
  pluginSurface,
} from './cli/surface';
import { withComposite } from './commands/composite';
import { ApplistKeySchema } from './config/schema';
import { BUILTIN_PLUGINS } from './plugins/registry';
import type { Plugin } from './plugins/types';
import { DEFAULT_THEME, PILL_STYLES, THEME_NAMES } from './ui/theme';
import { getVersion } from './version';

/** One flag and its prose, for the generated reference. */
export interface FlagDoc {
  flag: string;
  description: string;
}

/** One command, its flags, and (for stand-alone commands) its description. */
export interface CommandDoc {
  name: string;
  flags: FlagDoc[];
  /** Present for stand-alone commands; per-plugin commands are described by their plugin. */
  description?: string;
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
  commands: CommandDoc[];
}

/** A command that takes verbs of its own, such as `macup bundle`, with each verb and its flags. */
export interface VerbNounDoc {
  name: string;
  description: string;
  /** Each verb, with its description and the flags it lists. Hidden flags are left out. */
  verbs: CommandDoc[];
}

/** A top-level flag, with its alias and bare-word spelling where one exists. */
export interface GlobalFlagDoc {
  flag: string;
  alias?: string;
  /** Bare command spelling (`macup version`), when argv rewrites it. */
  bareForm?: string;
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

// Prose per per-command flag. The LIST of flags for each command comes from
// the surface (src/cli/surface.ts); only the reference's own words for a flag
// live here, one entry per flag whatever verb carries it.
const FLAG_DESCRIPTIONS: Record<string, string> = {
  '--only-outdated': 'Restrict the listing to outdated packages.',
  '--all': 'Widen the scope to every package, not just tracked ones.',
  '--json': 'Emit machine-readable JSON instead of formatted output.',
  '--dry-run': 'Print the commands that would run without executing them.',
  '--cask': 'Scope the command to Homebrew casks.',
  '--formula': 'Scope the command to Homebrew formulas.',
  '--subtype': 'Scope the command to one subtype by name (e.g. `--subtype=casks`).',
  '--force': 'Proceed without the confirmation prompts, for unattended use.',
  '--no-defer':
    'Update a cask or App Store app even while its app is open. On a terminal, macup first asks whether to quit the open apps.',
  '--yes':
    'Ask nothing, for unattended use: skip the confirmation, and quit no open app under `update --no-defer`.',
  '--notify':
    'Send one macOS notification when the run ends, with what it changed or found and how many failed. A dry run sends none.',
};

// The stable process exit codes. A hand-maintained mirror of the exit
// paths in src/cli/main.ts (0 on success, 130 on SIGINT, 1 otherwise) —
// update alongside any change there.
const EXIT_CODES: ExitCodeDoc[] = [
  { code: 0, meaning: 'Success, including `--help` and `--version`.' },
  {
    code: 1,
    meaning:
      'Failure: any error, an unknown top-level flag, a usage error, or a failed subprocess. Also the "yes" answer of `macup check` and `macup self-update --check`, and a failing `macup doctor` check.',
  },
  {
    code: 130,
    meaning: 'Interrupted with Ctrl-C (SIGINT). In-flight subprocesses are cancelled first.',
  },
];

// Environment variables macup reads, with the prose used for the reference.
// A hand-maintained mirror of the reads in src/runtime.ts and the config
// path resolution — update alongside any change there. Centralized so the
// guides can link instead of repeat.
const ENV_VARS: EnvVarDoc[] = [
  { name: 'NO_COLOR', description: 'When set to any value, disables colored output.' },
  {
    name: 'MACUP_PILLS',
    description:
      '`round` or `square`. Sets the ends of the heading pills, over `ui.pills` in the applist. Without either, macup rounds them in terminals known to draw powerline glyphs (iTerm2, Ghostty, WezTerm, kitty, the VS Code terminal) and keeps them square elsewhere.',
  },
  {
    name: 'MACUP_LOG',
    description:
      'Path to a subprocess log file, equivalent to `--log`. Useful for launchd and cron runs; the flag wins when both are set.',
  },
  {
    name: 'MACUP_APPLIST',
    description:
      'Path to the applist file, for when passing `--applist` on every invocation is impractical (launchd, cron). The flag wins when both are set, and a path that does not exist is an error rather than a first run.',
  },
  {
    name: 'MACUP_CONFIG',
    description:
      'Explicit path to the applist file, the spelling that predates `--applist`. Loses to `--applist` and `$MACUP_APPLIST`, and still creates the file on first write.',
  },
  {
    name: 'MACOS_UPDATETOOL_CONFIG',
    description: 'Legacy applist path. Honored with a deprecation warning.',
  },
  {
    name: 'XDG_CONFIG_HOME',
    description: 'Base config directory. macup reads `$XDG_CONFIG_HOME/macup/applist.yaml`.',
  },
  {
    name: 'XDG_DATA_HOME',
    description:
      'Base data directory. Sets where `macup install-completions` writes completion files.',
  },
  {
    name: 'MACUP_CHECKED',
    description:
      'Set by the `macup init <shell>` snippet after its first check, so shells started from that one skip the check. Unset it to check again.',
  },
  {
    name: 'npm_config_registry',
    description:
      'The npm registry `macup self-update` asks for the latest macup version, for an npm, pnpm, bun or yarn install. Defaults to the public registry.',
  },
  {
    name: 'MACUP_RELEASES_URL',
    description:
      'Where `macup self-update` reads the latest release when it replaces a downloaded binary, in the shape of the GitHub "latest release" API answer. Defaults to the GitHub API for `jv-k/macup`. For a mirror or a test.',
  },
];

// Prose per applist key. The LIST of list-keys comes from ApplistKeySchema
// (src/config/schema.ts); pins/skip are appended explicitly.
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

function pluginDoc(plugin: Plugin): PluginDoc {
  const m = plugin.manifest;
  return {
    id: m.id,
    displayName: m.displayName,
    category: m.category,
    subtypes: (m.subtypes ?? []).map((s) => s.id),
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
    // what the parser takes, where the shells offer only the shortcuts.
    commands: pluginSurface(m).verbs.map((verb) => ({
      name: verb.name,
      flags: verb.flags.map(({ flag }) => ({
        flag,
        description: FLAG_DESCRIPTIONS[flag] ?? '',
      })),
    })),
  };
}

// Bare spelling for flags argv rewrites (`macup version` → `--version`),
// derived from the same list the entry point rewrites with.
function bareFormFor(flag: string): string | undefined {
  const word = flag.replace(/^--/, '');
  return (FLAG_COMMAND_ALIASES as readonly string[]).includes(word) ? `macup ${word}` : undefined;
}

/**
 * Project the live CLI structures into a serializable object for the docs site.
 *
 * The parts backed by real data — the registry, the completion flag tables, the
 * config schema, the version — cannot drift from the CLI because they are read
 * from it. The exit-code and env-var tables have no such structure behind them
 * and are maintained mirrors, so they can: update them alongside the control
 * flow they describe.
 */
export function docsMetadata(): DocsMetadata {
  return {
    version: getVersion(),
    // BUILTIN_PLUGINS holds only real backends (ADR 0033, ADR 0053); the
    // composite `all` is appended from its own declaration so the docs
    // reference keeps listing it exactly as it did before that split.
    plugins: withComposite(BUILTIN_PLUGINS).map(pluginDoc),
    // The command nouns (ADR 0029), with the flags their arg defs declare
    // and the same description the shells complete from, so the reference
    // and your tab key can't disagree about what `macup restore` is: the
    // completable set, since `help` is an argv intercept rather than a
    // dispatched subcommand. A flag with no reference prose of its own keeps
    // its arg def's.
    topLevelCommands: COMPLETABLE_COMMANDS.map((c) => ({
      name: c.name,
      description: c.description,
      flags: nounFlags(c).map(({ flag }) => ({
        flag,
        description:
          FLAG_DESCRIPTIONS[flag] ??
          (c.args?.[flag.slice(2)] as { description?: string } | undefined)?.description ??
          '',
      })),
    })),
    // A noun's verbs keep their arg defs' prose: `--yes` on a bundle verb
    // means something narrower than the reference's shared sentence for it.
    verbNouns: VERB_NOUNS.map((n) => ({
      name: n.name,
      description: n.description,
      verbs: n.verbs.map((v) => ({
        name: v.name,
        description: v.description,
        flags: nounVerbFlags(v).map(({ flag }) => {
          const name = flag.replace(/^--(no-)?/, '');
          const def = v.args[name] as { description?: string } | undefined;
          return { flag, description: def?.description ?? FLAG_DESCRIPTIONS[flag] ?? '' };
        }),
      })),
    })),
    globalFlags: GLOBAL_FLAGS.map((f) => ({
      flag: `--${f.name}`,
      ...(f.alias ? { alias: `-${f.alias}` } : {}),
      description: f.docs,
      bareForm: bareFormFor(`--${f.name}`),
    })),
    config: [
      {
        key: 'version',
        type: 'number',
        description: 'Schema version. macup writes it; you do not need to set it.',
      },
      ...ApplistKeySchema.options.map((key) => ({
        key,
        type: 'string[]',
        description: CONFIG_DESCRIPTIONS[key] ?? '',
      })),
      {
        key: 'pins',
        type: 'Record<plugin, Record<pkg, version>>',
        description:
          'Per-package maximum version pins. A plugin entry may instead be a per-subtype map (`pins.brew.casks`).',
      },
      {
        key: 'skip',
        type: 'Record<plugin, string[]>',
        description:
          'Packages excluded from all updates, and never counted as outdated by `macup outdated` or `macup check`. A plugin entry may instead be a per-subtype map (`skip.brew.casks`). `skip.all` lists plugin ids to leave out of `macup all install`, `macup all update`, `macup outdated` and `macup check`.',
      },
      {
        key: 'plugins.disabled',
        type: 'string[]',
        description:
          'Plugin ids to turn off. A disabled plugin has no Dashboard tab, `all` and bundles leave its packages alone, and a command that names it is refused. Its tracked packages stay in the applist. Every plugin is enabled when absent.',
      },
      {
        key: 'notify',
        type: 'boolean',
        description:
          'Send one macOS notification when an install, update or outdated run ends, as `--notify` does. Off when absent.',
      },
      {
        key: 'ui.theme',
        type: 'string',
        description: `The colour theme: ${THEME_NAMES.map((n) => `\`${n}\``).join(', ')}. \`${DEFAULT_THEME}\` by default, and \`--theme\` outranks it. A theme sets colours only.`,
      },
      {
        key: 'ui.pills',
        type: 'string',
        description: `The ends of the heading pills: ${PILL_STYLES.map((n) => `\`${n}\``).join(', ')}. \`round\` draws powerline caps, \`square\` plain ends, and \`auto\` rounds them only in terminals known to draw the caps. \`$MACUP_PILLS\` outranks it.`,
      },
    ],
    exitCodes: EXIT_CODES,
    envVars: ENV_VARS,
  };
}
