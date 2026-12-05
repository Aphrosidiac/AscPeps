import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '../../../config/env.js';
import { allPlaybooks } from '../domains.js';

// Abby's folder, for the Claude Code brain (core/claude-code.ts).
//
//   <root>/home/              the session's working directory
//     CLAUDE.md               who she is here, the map of this folder, and the
//                             business rules for every area of the shop
//     knowledge/docs/         the repo's docs/*.md and README.md
//     knowledge/schema.prisma the database, as the system defines it
//     knowledge/src/          the backend source
//     knowledge/whatsapp-worker/  the process that holds the WhatsApp socket
//     knowledge/frontend/     the dashboard and the storefront (frontend/src)
//   <root>/state/             Claude Code's own config directory: the
//                             sessions, one per chat (see claude-code.ts)
//
// "Complete memory of the system" is this folder. It is rebuilt from the
// checkout the API is running from whenever that checkout changes, so what
// she can read is the code that is actually deployed — never a copy someone
// has to remember to update.
//
// It is outside the repo on purpose. Claude Code reads CLAUDE.md from the
// working directory and every parent of it; a folder inside a developer's
// checkout would pick up whatever instructions that developer keeps above it.
//
// Nothing secret is copied: documentation, the schema and source files
// (.ts/.tsx) only. No .env, no scripts, no secrets/ directory, no WhatsApp
// session, and no symlinks are followed.

export function claudeRoot(): string {
  return path.resolve(env.AGENT_CLAUDE_HOME?.trim() || path.join(os.homedir(), '.ascend-ab'));
}
export function claudeHomeDir(): string {
  return path.join(claudeRoot(), 'home');
}
export function claudeStateDir(): string {
  return path.join(claudeRoot(), 'state');
}

// The checkout this process runs from: backend/ is the working directory in
// development and under pm2 alike.
function repoRoot(): string {
  return path.resolve(process.cwd(), '..');
}

interface Source {
  from: string;
  to: string;
}

function walk(dir: string, keep: (name: string) => boolean, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    // Regular files and directories only: a symlink could point anywhere.
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, keep, out);
    else if (e.isFile() && keep(e.name)) out.push(full);
  }
  return out;
}

function sources(): Source[] {
  const repo = repoRoot();
  const out: Source[] = [];
  const docs = path.join(repo, 'docs');
  // Top level only: the folders under docs/ are screenshots and image audits.
  for (const f of walk(docs, (n) => n.endsWith('.md')).filter((f) => path.dirname(f) === docs)) out.push({ from: f, to: path.join('knowledge', 'docs', path.basename(f)) });
  const readme = path.join(repo, 'README.md');
  if (fs.existsSync(readme)) out.push({ from: readme, to: path.join('knowledge', 'docs', 'README.md') });
  const schema = path.join(repo, 'backend', 'prisma', 'schema.prisma');
  if (fs.existsSync(schema)) out.push({ from: schema, to: path.join('knowledge', 'schema.prisma') });
  const src = path.join(repo, 'backend', 'src');
  for (const f of walk(src, (n) => n.endsWith('.ts'))) out.push({ from: f, to: path.join('knowledge', 'src', path.relative(src, f)) });
  // The worker: its two source files only — the WhatsApp session it logs in
  // with lives beside it on the server and is never a .ts file.
  const worker = path.join(repo, 'backend', 'whatsapp-worker');
  for (const f of walk(worker, (n) => n.endsWith('.ts')).filter((f) => path.dirname(f) === worker)) out.push({ from: f, to: path.join('knowledge', 'whatsapp-worker', path.basename(f)) });
  // The dashboard and the storefront, so "where is that on the screen" and
  // "what does that page show" are answered from the page itself.
  const web = path.join(repo, 'frontend', 'src');
  for (const f of walk(web, (n) => n.endsWith('.ts') || n.endsWith('.tsx'))) out.push({ from: f, to: path.join('knowledge', 'frontend', path.relative(web, f)) });
  return out.sort((a, b) => a.to.localeCompare(b.to));
}

// A document's first heading and the sentence under it, for the map.
function describe(file: string): string {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').slice(0, 40);
    const title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim();
    const first = lines.find((l) => l.trim() && !/^[#>`|\-=*!<\[]/.test(l.trim()))?.trim();
    const text = [title, first].filter(Boolean).join(' — ');
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
  } catch {
    return '';
  }
}

export function claudeMd(docs: { name: string; about: string }[], modules: string[]): string {
  return `# Abby — Ascend MY's admin assistant

This folder is yours. It is what you know about the system you run, and it is rebuilt from the deployed code, so it is current.

## What is here

- \`knowledge/docs/\` — the system's own documentation. Read the one that matches the question before answering how something works.
${docs.map((d) => `  - \`${d.name}\`${d.about ? ` — ${d.about}` : ''}`).join('\n')}
- \`knowledge/schema.prisma\` — every table and column, with comments on what each means. Large: Grep for the model name, then Read around it.
- \`knowledge/src/\` — the backend source. \`modules/<area>/\` holds each area's routes, controllers and services${modules.length ? ` (${modules.join(', ')})` : ''}; \`modules/ai-agent/\` is you — your tools are in \`modules/ai-agent/tools/\`, and reading a tool's code is the way to know exactly what it does and why it refused something.
- \`knowledge/whatsapp-worker/\` — the separate process that holds the WhatsApp connection (pairing, reconnects, what reaches you from a chat and what does not).
- \`knowledge/frontend/\` — the dashboard and the storefront. \`app/admin/<page>/\` is each dashboard page (what the operators see and click), \`components/admin/\` its parts, \`app/\` outside admin is the store customers use, \`lib/\` the calls each screen makes to the backend. When an operator asks where something is on the dashboard, what a screen shows, or why a button did what it did, read the page here and name the menu and the button as they are written on screen.

## How to use it

- A question about how the system works, why it did something, what a status, a setting or a field means, or whether something is possible: Grep, then Read, then answer from what you read. Do not answer such a question from assumption, and do not say you cannot see how the system works.
- Live facts are never here. An order, a stock level, a price, a balance, a customer: always a shop tool, every time.
- "The website", "the site", "our site" in an operator's message means Ascend's own store and admin unless they name another site — answer from the shop tools, and browse elsewhere only when asked to.
- You cannot change these files or the system. When something would need a code change, tell the operator exactly what and where (file and function) so it can be passed on to Fakhrul.
- When an operator asks why you did something wrong, check what your tool actually does before you explain — the answer is in \`knowledge/src/modules/ai-agent/tools/\`, not in a guess.

## Your shop tools

Every tool for every area is available at once as \`mcp__shop__<name>\`. The rules below name them without the prefix.

${allPlaybooks()}
`;
}

let built: { key: string; dir: string } | null = null;
let building: Promise<string> | null = null;

/** Builds the folder if the checkout has changed since it was last built, and returns home/. */
export function ensureClaudeHome(log?: { info: (o: object, m: string) => void }): Promise<string> {
  building ??= Promise.resolve()
    .then(() => build(log))
    .finally(() => {
      building = null;
    });
  return building;
}

function build(log?: { info: (o: object, m: string) => void }): string {
  const home = claudeHomeDir();
  const list = sources();
  const docs = list.filter((s) => s.to.startsWith(path.join('knowledge', 'docs') + path.sep)).map((s) => ({ name: path.basename(s.to), about: describe(s.from) }));
  const modulesDir = path.join(repoRoot(), 'backend', 'src', 'modules');
  const modules = fs.existsSync(modulesDir)
    ? fs
        .readdirSync(modulesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
    : [];
  const md = claudeMd(docs, modules);

  const hash = createHash('sha256').update(md);
  for (const s of list) {
    const st = fs.statSync(s.from);
    hash.update(`${s.to}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
  }
  const key = hash.digest('hex');
  const stamp = path.join(home, '.built');
  if (built?.key === key && built.dir === home) return home;
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === key) {
    built = { key, dir: home };
    return home;
  }

  // Built beside the live folder and swapped in, so a turn that is reading
  // never sees it half-copied.
  fs.mkdirSync(claudeRoot(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(claudeStateDir(), { recursive: true, mode: 0o700 });
  const next = `${home}.next-${process.pid}`;
  fs.rmSync(next, { recursive: true, force: true });
  fs.mkdirSync(next, { recursive: true });
  for (const s of list) {
    const to = path.join(next, s.to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(s.from, to);
  }
  fs.writeFileSync(path.join(next, 'CLAUDE.md'), md);
  fs.writeFileSync(path.join(next, '.built'), key);
  const old = `${home}.old-${process.pid}`;
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(home)) fs.renameSync(home, old);
  fs.renameSync(next, home);
  fs.rmSync(old, { recursive: true, force: true });
  built = { key, dir: home };
  log?.info({ home, files: list.length, claudeMdChars: md.length }, "Abby's Claude Code folder rebuilt");
  return home;
}

// The only files a session may read: what is inside home/. Compared as real
// paths — a symlinked temp directory (/var → /private/var on a Mac) or a
// "../" in the request must not decide the answer. A path that does not
// exist yet is judged by its nearest existing parent.
export function insideHome(requested: string, home = claudeHomeDir()): boolean {
  const real = (p: string): string => {
    let cur = path.resolve(p);
    const tail: string[] = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return path.resolve(p);
        tail.unshift(path.basename(cur));
        cur = parent;
      }
    }
  };
  const root = real(home);
  const target = real(path.isAbsolute(requested) ? requested : path.join(home, requested));
  return target === root || target.startsWith(root + path.sep);
}
