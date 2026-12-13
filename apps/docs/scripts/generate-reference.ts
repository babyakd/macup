// Generates the reference section of the docs site from the CLI's own
// metadata (macup/meta). Runs before `next build`/`next dev`. Output is
// gitignored and rebuilt every time, so the reference cannot drift from
// the shipped CLI.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ArgDoc,
  type CommandDoc,
  type DocsMetadata,
  docsMetadata,
  type FlagDoc,
  type PluginCommandDoc,
  type PluginDoc,
} from 'macup/meta';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'content', 'docs', 'reference');

/** Where the plugin pages live, under the reference. */
const PLUGINS_DIR = 'plugins';
const PLUGINS_URL = `/docs/reference/${PLUGINS_DIR}`;

// JSON.stringify yields a valid double-quoted YAML scalar (escapes quotes and
// backslashes), so titles/descriptions containing ": " do not break the
// frontmatter parser.
function frontmatter(title: string, description: string): string {
  return `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---\n\n`;
}

// The CLI's prose is written for a terminal: a help line has no full stop,
// and it names flags and applist keys without code spans. This turns one
// such line into MDX: a sentence that ends in a full stop, with each bare
// `--flag` and dotted applist key in a code span, and the characters MDX
// reads as syntax escaped outside code spans.
function prose(text: string, keys: readonly string[] = []): string {
  const trimmed = text.trim();
  const sentence = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  return sentence
    .split(/(`[^`]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      let out = part
        .replace(/[{}]/g, (c) => `\\${c}`)
        .replace(/</g, '&lt;')
        .replace(/(^|[\s(])(--[a-z][a-z-]*)/g, '$1`$2`');
      for (const key of keys) {
        out = out.replace(new RegExp(`(^|[\\s(])(${key.replace(/\./g, '\\.')})(?=[\\s,.)]|$)`, 'g'), '$1`$2`');
      }
      return out;
    })
    .join('');
}

// A table cell: no line breaks, and a `|` escaped so it does not end the cell.
function cell(text: string): string {
  return text.replace(/\n/g, ' ').replace(/\|/g, '\\|');
}

function argLabel(a: ArgDoc): string {
  const name = a.repeatable ? `${a.name}...` : a.name;
  return a.required ? `<${name}>` : `[${name}]`;
}

function flagLabel(f: Pick<FlagDoc, 'flag' | 'value'>): string {
  return f.value ? `${f.flag} <${f.value}>` : f.flag;
}

function usage(words: string, c: Pick<CommandDoc, 'args' | 'flags'>): string {
  const parts = [`macup ${words}`];
  if (c.flags.length > 0) parts.push('[options]');
  parts.push(...c.args.map(argLabel));
  return `\`\`\`text\n${parts.join(' ')}\n\`\`\`\n\n`;
}

function argTable(args: readonly ArgDoc[], keys: readonly string[]): string {
  if (args.length === 0) return '';
  const rows = args.map((a) => `| \`${argLabel(a)}\` | ${cell(prose(a.description, keys))} |`);
  return `| Argument | Description |\n| --- | --- |\n${rows.join('\n')}\n\n`;
}

function flagTable(flags: readonly FlagDoc[], keys: readonly string[]): string {
  if (flags.length === 0) return '';
  const rows = flags.map((f) => `| \`${flagLabel(f)}\` | ${cell(prose(f.description, keys))} |`);
  return `| Flag | Description |\n| --- | --- |\n${rows.join('\n')}\n\n`;
}

// One command's section body: how to type it, what it does, and its
// positionals and flags.
function commandBody(words: string, c: CommandDoc, keys: readonly string[], extra = ''): string {
  return (
    usage(words, c) +
    `${prose(c.description, keys)}${extra}\n\n` +
    argTable(c.args, keys) +
    flagTable(c.flags, keys)
  );
}

function list(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

const code = (s: string): string => `\`${s}\``;

// The subtype a verb acts on when no flag names one, for a plugin with more
// than one subtype.
function subtypeDefaultLine(c: PluginCommandDoc): string {
  switch (c.subtypeDefault) {
    case 'first':
      return c.defaultSubtype ? ` With no subtype flag, it acts on ${c.defaultSubtype}.` : '';
    case 'every':
      return ' With no subtype flag, it acts on every subtype.';
    case 'flat':
      return ' With no subtype flag, it acts on the entry that covers every subtype.';
  }
}

function pluginIntro(p: PluginDoc): string {
  if (p.constituents) {
    return (
      `\`all\` runs a verb on every plugin that is on your PATH and enabled, in this order: ` +
      `${list(p.constituents.map(code))}. Plugin ids listed under \`skip.all\` in the applist ` +
      `are left out of \`install\` and \`update\`. It tracks no packages of its own.\n\n`
    );
  }
  let out = `\`macup --help\` lists the \`${p.id}\` plugin as ${p.displayName}. `;
  out += p.requires.length
    ? `It needs ${list(p.requires.map(code))} on your PATH.`
    : 'It is always available.';
  out += '\n\n';
  if (p.configKeys.length > 1) {
    out += `It tracks packages under the applist keys ${list(p.configKeys.map(code))}.\n\n`;
  } else if (p.configKeys.length === 1) {
    out += `It tracks packages under the applist key \`${p.configKeys[0]}\`.\n\n`;
  } else {
    out += 'It tracks no packages, so it has no `track`, `pin` or `skip` verbs.\n\n';
  }
  return out;
}

function elevationNote(p: PluginDoc): string {
  const e = p.elevation;
  if (!e) return '';
  const verbs = e.verbs.filter((v) => v !== 'uninstall');
  let out = '## Password\n\n';
  if (verbs.length > 0) {
    const commands = list(verbs.map((v) => code(`macup ${p.id} ${v}`)));
    out += p.constituents
      ? `${commands} run the ${list(e.plugins.map(code))} steps as root. `
      : `${commands} run as root. `;
  }
  if (e.verbs.includes('uninstall')) {
    out += '`macup bundle uninstall` also runs as root when it removes one of its packages. ';
  }
  out +=
    'At a terminal, macup asks for your password once, before anything runs. ' +
    'Without a terminal, these steps run only when sudo already holds your credentials. ' +
    'A dry run never asks.\n\n';
  return out;
}

function pluginPage(p: PluginDoc, keys: readonly string[]): string {
  let out = frontmatter(p.id, `Commands and flags for the ${p.id} plugin.`);
  out += `# ${p.id}\n\n${pluginIntro(p)}${elevationNote(p)}## Commands\n\n`;
  for (const c of p.commands) {
    const extra = p.subtypes.length > 1 ? subtypeDefaultLine(c) : '';
    out += `### \`macup ${p.id} ${c.name}\`\n\n${commandBody(`${p.id} ${c.name}`, c, keys, extra)}`;
  }
  return out;
}

function pluginsOverview(meta: DocsMetadata): string {
  const plugins = meta.plugins;
  const backends = plugins.filter((p) => !p.constituents).length;
  let out = frontmatter('Plugins', 'Every built-in macup plugin at a glance.');
  out += `# Plugins\n\nmacup has ${backends} built-in plugins. \`all\` runs a command on every one of them. `;
  out += "Each plugin's page lists its verbs with their arguments and flags.\n\n";
  out += `| Plugin | Manages | Verbs | Requires |\n| --- | --- | --- | --- |\n`;
  for (const p of plugins) {
    const verbs = p.commands.map((c) => c.name).join(', ');
    const req = p.requires.length ? p.requires.map(code).join(', ') : 'nothing';
    const manages = p.constituents ? 'Every plugin above' : p.displayName;
    out += `| [\`${p.id}\`](${PLUGINS_URL}/${p.id}) | ${cell(manages)} | ${verbs} | ${req} |\n`;
  }
  return out;
}

function commandsPage(meta: DocsMetadata, keys: readonly string[]): string {
  let out = frontmatter('Commands', 'Every stand-alone macup command, with its arguments and flags.');
  out += `# Commands\n\n`;
  out += '```text\nmacup\nmacup <plugin> <verb> [options] [packages...]\nmacup <command> [options]\n```\n\n';
  out += 'With no arguments, `macup` opens the Dashboard. ';
  out += 'Without a terminal, it prints a one-line summary instead.\n\n';
  out += `The verbs of each plugin are on its [plugin page](${PLUGINS_URL}). `;
  out += 'The commands below run on their own, as `macup <command>`. ';
  out += '[Global flags](/docs/reference/global-flags) work with every command.\n\n';
  out += `| Command | Description |\n| --- | --- |\n`;
  for (const c of meta.topLevelCommands) {
    out += `| [\`macup ${c.name}\`](#macup-${c.name}) | ${cell(prose(c.description, keys))} |\n`;
  }
  out += '\n';
  for (const c of meta.topLevelCommands) {
    const noun = meta.verbNouns.find((n) => n.name === c.name);
    out += `## \`macup ${c.name}\`\n\n`;
    if (!noun) {
      out += commandBody(c.name, c, keys);
      continue;
    }
    out += `\`\`\`text\nmacup ${noun.name} ${noun.argHint}\n\`\`\`\n\n${prose(noun.description, keys)}\n\n`;
    out += `| Verb | Description |\n| --- | --- |\n`;
    for (const v of noun.verbs) {
      out += `| \`${v.name}\` | ${cell(prose(v.description, keys))} |\n`;
    }
    out += '\n';
    for (const v of noun.verbs) {
      out += `### \`macup ${noun.name} ${v.name}\`\n\n${commandBody(`${noun.name} ${v.name}`, v, keys)}`;
    }
  }
  return out;
}

function globalFlagsPage(meta: DocsMetadata, keys: readonly string[]): string {
  let out = frontmatter('Global flags', 'The flags that work with every macup command.');
  out += `# Global flags\n\n`;
  out += 'Global flags change how any command runs. You can put them anywhere on the command line.\n\n';
  out += '```sh\nmacup brew list --applist ~/work/applist.yaml\nmacup --theme nord outdated\n```\n\n';
  out += `| Flag | Alias | Also as | Description |\n| --- | --- | --- | --- |\n`;
  for (const f of meta.globalFlags) {
    const alias = f.alias ? code(f.alias) : ' ';
    const bare = f.bareForm ? code(f.bareForm) : ' ';
    out += `| \`${flagLabel(f)}\` | ${alias} | ${bare} | ${cell(prose(f.description, keys))} |\n`;
  }
  return out;
}

function configPage(meta: DocsMetadata, keys: readonly string[]): string {
  let out = frontmatter('Config schema', 'The applist.yaml keys macup reads and writes.');
  out += `# Config schema\n\n`;
  out += 'By default macup keeps the applist at `~/.config/macup/applist.yaml`. ';
  out += 'See [resolution order](/docs/guides/configuration#resolution-order) ';
  out += 'for the flags and variables that change it.\n\n';
  out += `| Key | Type | Description |\n| --- | --- | --- |\n`;
  for (const c of meta.config) {
    out += `| \`${c.key}\` | ${cell(c.type)} | ${cell(prose(c.description, keys))} |\n`;
  }
  out += '\n## Pins and skips\n\n';
  out += 'A pin or a skip under a plugin applies to every subtype. ';
  out += 'Under a plugin with subtypes, a map keyed by subtype narrows it to one.\n\n';
  out += '```yaml\npins:\n  npm:\n    typescript: 5.3.3\n  brew:\n    casks:\n      firefox: 120.0.1\n';
  out += 'skip:\n  npm: [eslint]\n  brew:\n    casks: [docker]\n  all: [system]\n```\n\n';
  out += 'Here `skip.all` leaves the `system` plugin out of `macup all install` and `macup all update`.\n\n';
  out += '## Keys macup does not know\n\n';
  out += 'macup ignores a key it does not know, and it gives no warning. ';
  out += 'It leaves the key in the file. ';
  out += 'When a package you tracked does not appear, check the spelling of its key.\n\n';
  out += '## Settings window\n\n';
  out += 'The Dashboard\'s [Settings window](/docs/dashboard/windows) (`alt+,`) edits ';
  out += '`plugins.disabled`, `skip.all`, `notify`, `ui.theme` and `ui.pills` for you.\n';
  return out;
}

function exitCodesPage(meta: DocsMetadata, keys: readonly string[]): string {
  let out = frontmatter('Exit codes', 'The status codes macup returns, for scripts and CI.');
  out += `# Exit codes\n\nmacup returns a small, stable set of exit codes.\n\n`;
  out += `| Code | Meaning |\n| --- | --- |\n`;
  for (const e of meta.exitCodes) {
    out += `| \`${e.code}\` | ${cell(prose(e.meaning, keys))} |\n`;
  }
  return out;
}

function envVarsPage(meta: DocsMetadata, keys: readonly string[]): string {
  let out = frontmatter('Environment variables', 'The environment variables macup reads.');
  out += `# Environment variables\n\nmacup reads these environment variables.\n\n`;
  out += `| Variable | Effect |\n| --- | --- |\n`;
  for (const v of meta.envVars) {
    out += `| \`${v.name}\` | ${cell(prose(v.description, keys))} |\n`;
  }
  return out;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Every generated file, by its path under the reference folder. The sidebar
 * lists what readers look up most first, then folds the plugin pages into a
 * group of their own, whose index is the overview.
 */
function referencePages(meta: DocsMetadata): Map<string, string> {
  // The dotted applist keys, so prose can put them in code spans.
  const keys = meta.config.map((c) => c.key).filter((k) => k.includes('.'));
  const pages = new Map<string, string>();
  pages.set('commands.mdx', commandsPage(meta, keys));
  pages.set('global-flags.mdx', globalFlagsPage(meta, keys));
  pages.set('config-schema.mdx', configPage(meta, keys));
  pages.set('environment-variables.mdx', envVarsPage(meta, keys));
  pages.set('exit-codes.mdx', exitCodesPage(meta, keys));
  pages.set(
    'meta.json',
    json({
      title: 'Reference',
      pages: ['commands', 'global-flags', 'config-schema', 'environment-variables', 'exit-codes', PLUGINS_DIR],
    }),
  );
  pages.set(`${PLUGINS_DIR}/index.mdx`, pluginsOverview(meta));
  for (const p of meta.plugins) pages.set(`${PLUGINS_DIR}/${p.id}.mdx`, pluginPage(p, keys));
  pages.set(
    `${PLUGINS_DIR}/meta.json`,
    json({ title: 'Plugins', pages: meta.plugins.map((p) => p.id) }),
  );
  return pages;
}

function main(): void {
  const pages = referencePages(docsMetadata());
  rmSync(OUT, { recursive: true, force: true });
  for (const [path, content] of pages) {
    const file = join(OUT, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const count = [...pages.keys()].filter((p) => p.endsWith('.mdx')).length;
  console.log(`generated ${count} reference pages -> ${OUT}`);
}

main();
