// #148: every renderer of the CLI surface is a projection of the one module.
// For every registered plugin, the composite, and a synthetic subtyped plugin,
// the citty tree's arg definitions are the surface's, and the help screen and
// the docs reference list exactly the surface's verbs and flags. A projection
// that disagrees with the tree fails here, not on a user's screen. The shells
// read the completion model, which `test/unit/completions/model.test.ts`
// holds to the surface (#438).

import type { CommandDef } from 'citty';
import { describe, expect, it } from 'vitest';
import { buildHelp } from '../../../src/cli/help';
import {
  BUNDLE_VERBS,
  GLOBAL_FLAGS,
  type NounName,
  type PluginSurface,
  TOP_LEVEL_COMMANDS,
  pluginSurface,
} from '../../../src/cli/surface';
import type { CliDeps } from '../../../src/cli/types';
import {
  COMPOSITE_DECLARATION,
  buildCompositeCommand,
  withComposite,
} from '../../../src/commands/composite';
import { commandsFromManifest } from '../../../src/commands/from-manifest';
import { nounCommands } from '../../../src/commands/nouns';
import { FixtureExecRunner } from '../../../src/exec/fixtures';
import { docsMetadata } from '../../../src/meta';
import { BUILTIN_PLUGINS } from '../../../src/plugins/registry';
import type { Plugin } from '../../../src/plugins/types';

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const deps = {
  exec: new FixtureExecRunner({ fixtures: [], onPath: [] }),
  log: silentLog,
  getStore: async () => ({}) as never,
  suppressBar: true,
  signal: new AbortController().signal,
};

// A subtyped plugin no built-in resembles, so the projections are shown to
// read the manifest table rather than to know brew (#138).
const widget: Plugin = {
  manifest: {
    id: 'widget',
    displayName: 'Widget',
    supportedOS: ['darwin'],
    requires: [],
    configKeys: ['npm', 'pnpm'],
    subtypes: [
      { id: 'alpha', displayName: 'Alpha', kind: 'alpha', configKey: 'npm', flag: 'alpha' },
      { id: 'beta', displayName: 'Beta', kind: 'beta', configKey: 'pnpm', flag: 'beta' },
    ],
    capabilities: {
      list: true,
      install: true,
      update: false,
      track: true,
      untrack: false,
      outdated: false,
    },
  },
  check: async () => {},
  list: async () => [],
};

const backends: readonly Plugin[] = [...BUILTIN_PLUGINS, widget];
const surfaces = new Map<string, PluginSurface>(
  withComposite(backends).map((p) => [p.manifest.id, pluginSurface(p.manifest)]),
);
const surfaceOf = (id: string): PluginSurface => surfaces.get(id) as PluginSurface;

function treeOf(plugin: Plugin): Record<string, CommandDef> {
  const tree =
    plugin.manifest.id === COMPOSITE_DECLARATION.manifest.id
      ? buildCompositeCommand(backends, deps)
      : commandsFromManifest(plugin, deps);
  return tree.subCommands as Record<string, CommandDef>;
}

describe("the citty tree's arg definitions are the surface's (#148)", () => {
  for (const plugin of withComposite(backends)) {
    const id = plugin.manifest.id;
    it(`${id}: the tree registers exactly the surface's verbs, in order`, () => {
      expect(Object.keys(treeOf(plugin))).toEqual(surfaceOf(id).verbs.map((v) => v.name));
    });

    it(`${id}: every verb's args and description are the surface's`, () => {
      const tree = treeOf(plugin);
      for (const verb of surfaceOf(id).verbs) {
        const cmd = tree[verb.name] as CommandDef;
        expect(cmd.args, `${id} ${verb.name}`).toEqual(verb.args);
        expect((cmd.meta as { description?: string }).description, `${id} ${verb.name}`).toBe(
          verb.description,
        );
      }
    });
  }
});

describe('every command noun is its surface entry, and only that (#432)', () => {
  const nouns = nounCommands(deps as unknown as CliDeps) as Record<string, CommandDef>;
  // `version` and `help` are entries citty never dispatches: argv maps the
  // first onto `--version`, and main intercepts the second.
  const dispatched = TOP_LEVEL_COMMANDS.filter((c) => c.name !== 'version' && c.name !== 'help');

  it("dispatches exactly the table's nouns, each with its entry's description and args", () => {
    expect(Object.keys(nouns).sort()).toEqual(dispatched.map((c) => c.name).sort());
    for (const entry of dispatched) {
      const cmd = nouns[entry.name] as CommandDef;
      expect((cmd.meta as { description?: string }).description, entry.name).toBe(
        entry.description,
      );
      expect(cmd.args ?? {}, entry.name).toEqual(entry.args ?? {});
    }
  });

  // Catches a bundle factory whose verbs drift from the surface's list.
  it('bundle registers the surface verbs, in order', () => {
    const verbs = (nouns.bundle as CommandDef).subCommands as Record<string, CommandDef>;
    expect(Object.keys(verbs)).toEqual(BUNDLE_VERBS.map((v) => v.name));
  });

  // Catches a NounName member with no table entry: the union types each
  // entry's name, but nothing else makes every member appear.
  it('the table holds every NounName member', () => {
    const every: Record<NounName, true> = {
      outdated: true,
      check: true,
      diff: true,
      init: true,
      setup: true,
      doctor: true,
      'self-update': true,
      config: true,
      plugins: true,
      cleanup: true,
      restore: true,
      undo: true,
      schedule: true,
      bundle: true,
      completions: true,
      'install-completions': true,
      version: true,
      logo: true,
      help: true,
    };
    expect(TOP_LEVEL_COMMANDS.map((c) => c.name).sort()).toEqual(Object.keys(every).sort());
  });
});

describe('the help screen lists the surface (#148)', () => {
  // Wide enough that no PLUGINS row wraps, so each is one line to match. The
  // help is rendered once here, then the real width is put back so later
  // files in this worker do not inherit it.
  const saved = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'columns', { value: 200, configurable: true });
  const screen = buildHelp({ registry: backends, color: false } as unknown as CliDeps);
  if (saved) Object.defineProperty(process.stdout, 'columns', saved);
  else Reflect.deleteProperty(process.stdout, 'columns');

  for (const plugin of withComposite(backends)) {
    const id = plugin.manifest.id;
    it(`${id}: the PLUGINS row names the capability verbs, in order`, () => {
      const s = surfaceOf(id);
      const verbs = s.verbs.filter((v) => v.admittedBy === 'capability').map((v) => v.name);
      const row = screen.split('\n').find((l) => new RegExp(`^\\s*${esc2(id)}\\s`).test(l));
      expect(row, id).toBeDefined();
      // The column formatter collapses the two spaces the row is built with.
      expect(row).toContain(`${plugin.manifest.displayName} ${verbs.join(', ')}`);
    });
  }

  it('the PIN / SKIP section names exactly the config verbs, which stay prose', () => {
    // These rows carry copy no projection could produce ("Pin to max
    // version"), so they are written by hand and held to the surface here.
    const configVerbs = surfaceOf('brew')
      .verbs.filter((v) => v.admittedBy === 'configKeys')
      .map((v) => v.name);
    const section = screen.slice(screen.indexOf('PIN / SKIP'), screen.indexOf('GLOBAL OPTIONS'));
    const named = [...section.matchAll(/macup <plugin> (\S+)/g)].map((m) => m[1]);
    expect(named).toEqual(configVerbs);
  });

  it('GLOBAL OPTIONS lists exactly the flags the surface gives help copy', () => {
    for (const f of GLOBAL_FLAGS) {
      const label = f.alias
        ? `--${f.name}, -${f.alias}`
        : `--${f.name} <${f.value?.hint ?? 'path'}>`;
      if (f.help) expect(screen).toContain(label);
      else expect(screen).not.toContain(label);
    }
  });
});

const esc2 = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('the docs reference lists the surface (#148)', () => {
  const meta = docsMetadata();

  for (const plugin of withComposite(BUILTIN_PLUGINS)) {
    const id = plugin.manifest.id;
    // --no-defer is the one flag left out: a backend that cannot name an open
    // app accepts it and ignores it. `all` keeps it for its backends that can.
    const holdsOpenApps = BUILTIN_PLUGINS.includes(plugin) ? plugin.appBundles !== undefined : true;
    it(`${id}: documents exactly the surface's verbs and, per verb, every flag`, () => {
      const doc = meta.plugins.find((p) => p.id === id);
      const s = surfaceOf(id);
      expect(doc?.commands.map((c) => c.name)).toEqual(s.verbs.map((v) => v.name));
      for (const verb of s.verbs) {
        const flags = doc?.commands.find((c) => c.name === verb.name)?.flags.map((f) => f.flag);
        const expected = verb.flags
          .map((f) => f.flag)
          .filter((f) => holdsOpenApps || f !== '--no-defer');
        expect(flags, `${id} ${verb.name}`).toEqual(expected);
      }
    });
  }

  it('documents exactly the global flags, with their aliases', () => {
    expect(meta.globalFlags.map((f) => [f.flag, f.alias])).toEqual(
      GLOBAL_FLAGS.map((f) => [`--${f.name}`, f.alias ? `-${f.alias}` : undefined]),
    );
  });
});
