import { describe, expect, it } from 'vitest';
import { COMPOSITE_DECLARATION } from '../../src/commands/composite';
import { docsMetadata } from '../../src/meta';
import { BUILTIN_PLUGINS } from '../../src/plugins/registry';

describe('docsMetadata', () => {
  it('includes every builtin plugin, plus the composite `all` from its own declaration', () => {
    const ids = docsMetadata()
      .plugins.map((p) => p.id)
      .sort();
    // BUILTIN_PLUGINS holds only real backends (ADR 0033, ADR 0053); the
    // composite is not one of them, but the docs reference still lists it.
    const expected = [
      ...BUILTIN_PLUGINS.map((p) => p.manifest.id),
      COMPOSITE_DECLARATION.manifest.id,
    ].sort();
    expect(ids).toEqual(expected);
  });

  it('documents brew subtype + list flags on the list command', () => {
    const brew = docsMetadata().plugins.find((p) => p.id === 'brew');
    const list = brew?.commands.find((c) => c.name === 'list');
    const flags = list?.flags.map((f) => f.flag) ?? [];
    expect(flags).toEqual(
      expect.arrayContaining([
        '--only-outdated',
        '--all',
        '--json',
        '--cask',
        '--formula',
        '--subtype',
      ]),
    );
  });

  it('does not document --subtype on single-subtype plugins', () => {
    const npm = docsMetadata().plugins.find((p) => p.id === 'npm');
    const flags = npm?.commands.flatMap((c) => c.flags.map((f) => f.flag)) ?? [];
    expect(flags).not.toContain('--subtype');
  });

  it('gives every documented flag a non-empty description', () => {
    for (const p of docsMetadata().plugins) {
      for (const c of p.commands) {
        for (const f of c.flags) {
          expect(f.description, `${p.id} ${c.name} ${f.flag}`).not.toBe('');
        }
      }
    }
  });

  it('exposes config keys from the applist schema plus pins/skip', () => {
    const keys = docsMetadata().config.map((c) => c.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'appstore',
        'npm',
        'pnpm',
        'brew.formulas',
        'brew.casks',
        'pins',
        'skip',
      ]),
    );
  });

  it('documents the top-level outdated command with --json', () => {
    const outdated = docsMetadata().topLevelCommands.find((c) => c.name === 'outdated');
    expect(outdated?.flags.map((f) => f.flag)).toContain('--json');
    for (const f of outdated?.flags ?? []) {
      expect(f.description, f.flag).not.toBe('');
    }
  });

  it('surfaces the bare command spelling on rewritten global flags', () => {
    const flags = docsMetadata().globalFlags;
    expect(flags.find((f) => f.flag === '--version')?.bareForm).toBe('macup version');
    expect(flags.find((f) => f.flag === '--help')?.bareForm).toBe('macup help');
    expect(flags.find((f) => f.flag === '--debug')?.bareForm).toBeUndefined();
  });

  it('reports a semver-shaped version', () => {
    expect(docsMetadata().version).toMatch(/\d+\.\d+\.\d+/);
  });

  it('documents the stable exit codes 0, 1, and 130', () => {
    const meta = docsMetadata();
    expect(meta.exitCodes.map((e) => e.code)).toEqual([0, 1, 130]);
    for (const e of meta.exitCodes) {
      expect(e.meaning, `exit ${e.code}`).not.toBe('');
    }
  });

  it('documents the color and config environment variables', () => {
    const meta = docsMetadata();
    expect(meta.envVars.map((v) => v.name)).toEqual(
      expect.arrayContaining(['NO_COLOR', 'MACUP_CONFIG', 'XDG_CONFIG_HOME']),
    );
    for (const v of meta.envVars) {
      expect(v.description, v.name).not.toBe('');
    }
  });
});

describe('docsMetadata — --applist (#17)', () => {
  const meta = docsMetadata();

  it('documents --applist as a global flag', () => {
    const flag = meta.globalFlags.find((f) => f.flag === '--applist');
    expect(flag).toBeDefined();
    expect(flag?.description).toBeTruthy();
  });

  it('documents $MACUP_APPLIST alongside the older $MACUP_CONFIG', () => {
    const names = meta.envVars.map((e) => e.name);
    expect(names).toContain('MACUP_APPLIST');
    expect(names).toContain('MACUP_CONFIG');
  });
});

describe('docsMetadata — --log (#16)', () => {
  const meta = docsMetadata();

  it('documents --log as a global flag', () => {
    expect(meta.globalFlags.find((f) => f.flag === '--log')?.description).toBeTruthy();
  });

  it('documents $MACUP_LOG', () => {
    expect(meta.envVars.map((e) => e.name)).toContain('MACUP_LOG');
  });
});

// #146: the flag matrix lists exactly what the command tree accepts.
describe('docsMetadata — per-verb flags match the command tree (#146)', () => {
  const brew = docsMetadata().plugins.find((p) => p.id === 'brew');
  const flagsOf = (verb: string) =>
    brew?.commands.find((c) => c.name === verb)?.flags.map((f) => f.flag) ?? [];

  it('documents no --verbose on install or update', () => {
    expect(flagsOf('install')).not.toContain('--verbose');
    expect(flagsOf('update')).not.toContain('--verbose');
  });

  for (const verb of ['pin', 'unpin', 'skip', 'unskip']) {
    it(`documents the subtype flags on brew ${verb} (ADR 0035)`, () => {
      expect(flagsOf(verb)).toEqual(expect.arrayContaining(['--cask', '--formula', '--subtype']));
    });
  }

  it('documents no subtype flags on npm pin, which has one subtype', () => {
    const npm = docsMetadata().plugins.find((p) => p.id === 'npm');
    expect(npm?.commands.find((c) => c.name === 'pin')?.flags).toEqual([]);
  });
});

// #347: the reference lists each bundle verb with the flags it takes, and not
// the hidden `--names` the shells call.
describe('docsMetadata bundle verbs', () => {
  it('documents every bundle verb with its flags and their prose, and hides --names', () => {
    const bundle = docsMetadata().verbNouns.find((n) => n.name === 'bundle');
    const flags = Object.fromEntries(
      (bundle?.verbs ?? []).map((v) => [v.name, v.flags.map((f) => f.flag)]),
    );
    expect(flags).toEqual({
      list: ['--json'],
      show: [],
      install: ['--no-track', '--refresh', '--dry-run', '--json'],
      uninstall: ['--zap', '--yes', '--dry-run', '--json'],
      create: ['--all', '--description', '--force', '--dry-run'],
      add: ['--formula', '--cask', '--dry-run'],
      remove: ['--formula', '--cask', '--dry-run'],
      fetch: ['--refresh'],
      export: [],
      update: ['--prune', '--refresh', '--yes', '--dry-run', '--json'],
      diff: ['--json'],
    });
    for (const verb of bundle?.verbs ?? []) {
      expect(verb.description, verb.name).not.toBe('');
      for (const f of verb.flags) expect(f.description, `${verb.name} ${f.flag}`).not.toBe('');
    }
    expect(bundle?.verbs.find((v) => v.name === 'uninstall')?.flags[0]?.description).toContain(
      'casks only',
    );
    expect(JSON.stringify(docsMetadata())).not.toContain('--names');
  });
});

// The reference documents every command's arguments and flags with the prose
// `--help` shows, and the facts a manifest alone does not say.
describe('docsMetadata — the complete reference', () => {
  const meta = docsMetadata();
  const plugin = (id: string) => meta.plugins.find((p) => p.id === id);
  const verb = (id: string, name: string) => plugin(id)?.commands.find((c) => c.name === name);

  it('describes every plugin verb, with its positionals', () => {
    for (const p of meta.plugins) {
      for (const c of p.commands) expect(c.description, `${p.id} ${c.name}`).not.toBe('');
    }
    expect(verb('brew', 'pin')?.args.map((a) => [a.name, a.required])).toEqual([
      ['name', true],
      ['version', true],
    ]);
    expect(verb('npm', 'install')?.args).toEqual([
      expect.objectContaining({ name: 'packages', required: false, repeatable: true }),
    ]);
  });

  it("states each brew verb's subtype default, and words --formula from the verb", () => {
    for (const name of ['install', 'update', 'track', 'untrack']) {
      expect(verb('brew', name)?.subtypeDefault, name).toBe('first');
      expect(verb('brew', name)?.defaultSubtype, name).toBe('formulas');
      const formula = verb('brew', name)?.flags.find((f) => f.flag === '--formula');
      expect(formula?.description, name).toContain('This is the default');
    }
    expect(verb('brew', 'list')?.subtypeDefault).toBe('every');
    expect(verb('brew', 'pin')?.subtypeDefault).toBe('flat');
    expect(verb('brew', 'pin')?.defaultSubtype).toBeUndefined();
  });

  it('lists --no-defer only where update can hold back an open app', () => {
    const deferring = meta.plugins
      .filter((p) => p.commands.some((c) => c.flags.some((f) => f.flag === '--no-defer')))
      .map((p) => p.id);
    expect(deferring).toEqual(['brew', 'appstore', 'all']);
  });

  it('names the verbs that run as root', () => {
    expect(plugin('appstore')?.elevation).toEqual({
      verbs: ['install', 'update', 'uninstall'],
      plugins: ['appstore'],
    });
    expect(plugin('system')?.elevation?.verbs).toEqual(['install', 'update']);
    expect(plugin('all')?.elevation).toEqual({
      verbs: ['install', 'update'],
      plugins: ['appstore', 'system'],
    });
    expect(plugin('npm')?.elevation).toBeUndefined();
  });

  it('names the plugins `all` runs, in registry order', () => {
    expect(plugin('all')?.constituents).toEqual(BUILTIN_PLUGINS.map((p) => p.manifest.id));
    expect(plugin('brew')?.constituents).toBeUndefined();
  });

  it("documents every stand-alone command's positionals and flags with their own prose", () => {
    for (const c of meta.topLevelCommands) {
      expect(c.description, c.name).not.toBe('');
      for (const a of c.args) expect(a.description, `${c.name} ${a.name}`).not.toBe('');
      for (const f of c.flags) expect(f.description, `${c.name} ${f.flag}`).not.toBe('');
    }
    const command = (name: string) => meta.topLevelCommands.find((c) => c.name === name);
    expect(command('init')?.args.map((a) => a.name)).toEqual(['shell']);
    expect(command('init')?.flags.find((f) => f.flag === '--dry-run')?.description).toContain(
      'macup init',
    );
    expect(command('undo')?.flags.find((f) => f.flag === '--yes')?.description).toContain(
      'With --run',
    );
    expect(command('schedule')?.flags.find((f) => f.flag === '--interval')?.value).toBe('interval');
    expect(command('logo')?.args.map((a) => a.name)).toEqual(['scale']);
  });

  it('names the value a global flag takes', () => {
    const flag = (name: string) => meta.globalFlags.find((f) => f.flag === name);
    expect(flag('--applist')?.value).toBe('path');
    expect(flag('--log')?.value).toBe('path');
    expect(flag('--theme')?.value).toBe('name');
    expect(flag('--debug')?.value).toBeUndefined();
  });

  it('documents every applist key the schema holds', () => {
    const keys = meta.config.map((c) => c.key);
    expect(keys).toEqual(
      expect.arrayContaining(['bundles', 'bundle-definitions', 'notify', 'ui.theme', 'ui.pills']),
    );
    for (const c of meta.config) expect(c.description, c.key).not.toBe('');
  });

  it('documents the state, cache, colour and shell variables, and NO_COLOR as the code reads it', () => {
    const names = meta.envVars.map((v) => v.name);
    expect(names).toEqual(
      expect.arrayContaining(['XDG_STATE_HOME', 'XDG_CACHE_HOME', 'COLORTERM', 'SHELL']),
    );
    expect(meta.envVars.find((v) => v.name === 'NO_COLOR')?.description).toContain('non-empty');
  });
});
