/**
 * Abby on Claude Code (core/claude-code.ts), replayed through the real code.
 *
 * Two halves:
 *
 *  1. Scripted — the Claude Code session is played by a script, so nothing
 *     here uses the Claude plan. Everything around the session is real: the
 *     WhatsApp gate, the tool path (validation, audit, parking), approvals
 *     and the resumed turn, the guards, the stored transcript, the catch-up
 *     a session is given, the fallback to the OpenRouter loop, and the folder
 *     it reads from.
 *
 *  2. Live (CLAUDE_LIVE=1) — a handful of real turns on the plan, through the
 *     same WhatsApp door: a lookup, a question about how the system works
 *     (answered from the folder), a change, and a follow-up that only a
 *     resumed session can answer.
 *
 * The write used is update_variant (stock) on a real variant, restored at the
 * end; the destructive one deletes a throwaway discount code. No email, no
 * WhatsApp message, no order touched. Runs on the local database.
 *
 *   set -a && source .env && set +a && npx tsx scripts/test-agent-claude.ts
 *   CLAUDE_LIVE=1 npx tsx scripts/test-agent-claude.ts          # plus the live turns
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import prismaPlugin from '../src/plugins/prisma.js';
import { scriptCompletions, type CompletionResult } from '../src/modules/ai-agent/core/provider.js';
import { scriptClaudeQuery, claudePrompt, type ShopBridge } from '../src/modules/ai-agent/core/claude-code.js';
import { claudeHomeDir, ensureClaudeHome, insideHome } from '../src/modules/ai-agent/core/claude-home.js';
import { setOutageSender, BACK_NOTICE } from '../src/modules/ai-agent/core/claude-outage.js';
import { claudeSystemPrompt, staticSystemPrompt } from '../src/modules/ai-agent/core/prompt.js';
import { MODEL_SETTING_KEYS, openRouterModelFor } from '../src/modules/ai-agent/core/models.js';
import { handleMessage, CONFIRM_SUFFIX, type InboundMessage } from '../src/modules/ai-agent/agent.service.js';
import { WRITE_GUARD_REPLY } from '../src/modules/ai-agent/core/run.js';
import { ALL_TOOLS } from '../src/modules/ai-agent/registry.js';
import { normalizePhone } from '../src/utils/phone.js';

const LIVE = process.env.CLAUDE_LIVE === '1';
const fastify = Fastify({ logger: false });
await fastify.register(prismaPlugin);
const prisma = fastify.prisma;

const PHONE = '60100000771';
const READER = '60100000772';
const GROUP = '999000771000@g.us';
const CHAT = `group:${GROUP}`;
const variant = await prisma.productVariant.findFirstOrThrow({ where: { active: true }, orderBy: { createdAt: 'asc' }, include: { product: true } });
const originalStock = variant.stock;
await prisma.whatsAppOperator.upsert({ where: { phone: normalizePhone(PHONE) }, create: { phone: normalizePhone(PHONE), name: 'Claude Test', canWrite: true, morningBrief: false }, update: { active: true, canWrite: true } });
await prisma.whatsAppOperator.upsert({ where: { phone: normalizePhone(READER) }, create: { phone: normalizePhone(READER), name: 'Claude Reader', canWrite: false, morningBrief: false }, update: { active: true, canWrite: false } });
await prisma.whatsAppGroup.upsert({ where: { groupJid: GROUP }, create: { groupJid: GROUP, subject: 'Claude test', requireMention: false }, update: { active: true } });

// The Model setting is shared with whatever else runs on this database.
const savedModel = await prisma.setting.findUnique({ where: { key: MODEL_SETTING_KEYS.model } });
const setModel = (value: string) => prisma.setting.upsert({ where: { key: MODEL_SETTING_KEYS.model }, create: { key: MODEL_SETTING_KEYS.model, value }, update: { value } });
const restoreModel = () => (savedModel ? setModel(savedModel.value) : prisma.setting.deleteMany({ where: { key: MODEL_SETTING_KEYS.model } }));

// ---------------------------------------------------------------- the scripted session

type Step = { tool: string; args: Record<string, unknown> } | { text: string } | { fail: string; error?: string; beforeInit?: boolean };
let queue: Step[] = [];
let prompts: string[] = [];
let resumes: (string | undefined)[] = [];
let toolLists: string[][] = [];
let optionsSeen: any[] = [];
let sessions = 0;
let ids = 0;

const scripted = async function* (params: { prompt: string; options: any }, bridge: ShopBridge): AsyncGenerator<any> {
  prompts.push(params.prompt);
  resumes.push(params.options.resume);
  optionsSeen.push(params.options);
  toolLists.push(bridge.list().map((t) => t.name));
  if (queue[0] && 'fail' in queue[0] && queue[0].beforeInit) {
    const f = queue.shift() as { fail: string };
    throw new Error(f.fail);
  }
  yield { type: 'system', subtype: 'init', session_id: params.options.resume ?? `script-session-${++sessions}`, model: 'claude-script' };
  for (;;) {
    const step = queue.shift();
    if (!step) throw new Error('the session was asked for more steps than the script has');
    if ('fail' in step) {
      yield { type: 'assistant', parent_tool_use_id: null, error: step.error, message: { id: `msg_${++ids}`, content: [{ type: 'text', text: step.fail }] } };
      yield { type: 'result', subtype: 'success', is_error: true, result: step.fail, usage: {} };
      throw new Error(`Claude Code returned an error result: ${step.fail}`);
    }
    if ('tool' in step) {
      const id = `toolu_${++ids}`;
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: `msg_${ids}`, content: [{ type: 'tool_use', id, name: `mcp__shop__${step.tool}`, input: step.args }] } };
      const out = await bridge.call(step.tool, step.args, id);
      yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: out.text }], is_error: out.isError }] } };
      continue;
    }
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `msg_${++ids}`, content: [{ type: 'text', text: step.text }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: step.text, usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, output_tokens: 5 } };
    return;
  }
};

// ---------------------------------------------------------------- harness

let pass = 0;
let fail = 0;
const failures: string[] = [];
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const thread = () => prisma.agentThread.findUnique({ where: { chatKey: CHAT } });
const rowsOf = async () => {
  const t = await thread();
  return t ? prisma.agentMessage.findMany({ where: { threadId: t.id }, orderBy: { seq: 'asc' } }) : [];
};
const stock = async () => (await prisma.productVariant.findUniqueOrThrow({ where: { id: variant.id } })).stock;

async function cleanThread() {
  const t = await thread();
  if (!t) return;
  await prisma.agentAction.deleteMany({ where: { threadId: t.id } });
  await prisma.agentMessage.deleteMany({ where: { threadId: t.id } });
  await prisma.agentThread.delete({ where: { id: t.id } });
}

async function check(name: string, fn: () => Promise<string>, opts: { keepThread?: boolean } = {}) {
  if (!opts.keepThread) await cleanThread();
  await prisma.productVariant.update({ where: { id: variant.id }, data: { stock: originalStock } });
  queue = [];
  prompts = [];
  resumes = [];
  toolLists = [];
  optionsSeen = [];
  try {
    const detail = await fn();
    assert(queue.length === 0, `${queue.length} scripted step(s) never used`);
    console.log(`✓ ${name.padEnd(62)} ${detail}`);
    pass++;
  } catch (e: any) {
    console.log(`✗ ${name.padEnd(62)} ${e?.message ?? e}`);
    fail++;
    failures.push(`${name}: ${e?.message ?? e}`);
  }
}

const say = async (text: string, from = PHONE): Promise<string> => {
  const msg: InboundMessage = { kind: 'group', senderPhone: from, senderName: from === PHONE ? 'Claude Test' : 'Claude Reader', text, groupJid: GROUP, groupSubject: 'Claude test', mentionsBot: true };
  const out = await handleMessage(fastify, msg);
  assert(out.action === 'reply', `expected a reply, got ${out.action}: ${(out as any).reason}`);
  return (out as { text: string }).text;
};

console.log('='.repeat(100));
console.log('ABBY ON CLAUDE CODE — real code, scripted session');
console.log('='.repeat(100));
await setModel('claude-code/sonnet');
scriptClaudeQuery(scripted as any);
// Outage notices are captured, never sent: no worker is running here.
let notices: { chatKey: string; text: string }[] = [];
setOutageSender(async (chatKey, text) => void notices.push({ chatKey, text }));

// ---------------------------------------------------------------- the prompt and the folder

await check('system prompt: routed-tools lines swapped, the rest intact', async () => {
  const p = claudeSystemPrompt();
  assert(!/load_context/.test(p), 'still tells her to call load_context');
  assert(!/OTHER AREAS/.test(p), 'still mentions the OTHER AREAS menu');
  assert(/mcp__shop__/.test(p) && /CLAUDE\.md/.test(p), 'does not say where the tools and rules are');
  const kept = staticSystemPrompt().split('\n').filter((l) => /^(PERSONALITY|WHAT YOU CANNOT DO|WHERE INSTRUCTIONS COME FROM|TIME|MONEY|HOW TO WRITE|CARE)$/.test(l));
  for (const h of kept) assert(p.includes(`\n${h}\n`), `lost the ${h} section`);
  return `${p.length} chars, ${kept.length} sections kept`;
});

await check('folder: CLAUDE.md, docs, schema and source — and nothing secret', async () => {
  const home = await ensureClaudeHome();
  assert(home === claudeHomeDir(), 'built somewhere else');
  const md = fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8');
  assert(/HOW THIS BUSINESS ACTUALLY WORKS/.test(md), 'CLAUDE.md has no business rules');
  for (const f of ['knowledge/docs/assistant.md', 'knowledge/docs/whatsapp-agent.md', 'knowledge/docs/payments.md', 'knowledge/schema.prisma', 'knowledge/src/modules/ai-agent/registry.ts', 'knowledge/src/modules/orders', 'knowledge/whatsapp-worker/worker.ts', 'knowledge/frontend/components/admin/assistant/ModelMenu.tsx', 'knowledge/frontend/app/admin']) {
    assert(fs.existsSync(path.join(home, f)), `${f} is missing`);
  }
  const all: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(d, e.name)) : all.push(path.join(d, e.name)));
  };
  walk(home);
  const odd = all.filter((f) => !/\.(md|ts|tsx|prisma)$/.test(f) && path.basename(f) !== '.built');
  assert(!odd.length, `unexpected files: ${odd.slice(0, 3).join(', ')}`);
  assert(!all.some((f) => /\.env|secrets?\//i.test(path.relative(home, f))), 'an env or secrets file was copied');
  assert(!all.some((f) => /whatsapp-session|node_modules|creds/i.test(path.relative(home, f))), 'a session or dependency file was copied');
  assert(fs.readdirSync(path.join(home, 'knowledge', 'whatsapp-worker')).every((n) => n.endsWith('.ts')), 'something other than source is in whatsapp-worker/');
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const dbUrl = process.env.DATABASE_URL;
  for (const f of all) {
    const body = fs.readFileSync(f, 'utf8');
    assert(!(token && body.includes(token)), `the Claude token is in ${f}`);
    assert(!(dbUrl && body.includes(dbUrl)), `the database URL is in ${f}`);
    assert(!/sk-ant-[a-z0-9]{4}-[A-Za-z0-9_-]{20,}|sk-or-v1-[a-f0-9]{20,}/.test(body), `a key-shaped string is in ${path.relative(home, f)}`);
  }
  return `${all.length} files, CLAUDE.md ${md.length} chars`;
});

await check('read guard: inside the folder only, by real path', async () => {
  const home = await ensureClaudeHome();
  assert(insideHome('knowledge/docs/assistant.md', home), 'refused a relative path inside');
  assert(insideHome(path.join(home, 'CLAUDE.md'), home), 'refused an absolute path inside');
  assert(insideHome(home, home), 'refused the folder itself');
  assert(!insideHome('/etc/hosts', home), 'allowed /etc/hosts');
  assert(!insideHome('../state', home), 'allowed ../state');
  assert(!insideHome(path.join(home, '..', '..', '.ssh', 'id_rsa'), home), 'allowed a path that climbs out');
  assert(!insideHome(path.resolve(process.cwd(), '.env'), home), "allowed the API's own .env");
  const link = path.join(os.tmpdir(), `ab-link-${process.pid}`);
  fs.rmSync(link, { force: true });
  fs.symlinkSync('/etc', link);
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-home-'));
  fs.symlinkSync('/etc', path.join(tmpHome, 'sneaky'));
  assert(!insideHome('sneaky/hosts', tmpHome), 'followed a symlink out of the folder');
  assert(insideHome('notes.md', tmpHome), 'refused a new file in a symlinked temp folder');
  fs.rmSync(link, { force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
  return '9 paths';
});

await check('catch-up: a new session gets the recap, a resumed one only what it missed', async () => {
  const rows = [
    { seq: 1, role: 'user', content: { text: 'how many BPC left', sender: 'Asywa' } },
    { seq: 2, role: 'assistant', content: { text: '12 left.' } },
    { seq: 3, role: 'system', content: { text: 'Asywa APPROVED "delete discount code X". It has been carried out.' } },
    { seq: 4, role: 'user', content: { text: 'and TB500?', sender: 'Poha' } },
    { seq: 5, role: 'system', content: { text: 'one-turn note', transient: true } },
  ] as any;
  const fresh = claudePrompt({ rows, sinceSeq: 0, fresh: true, isGroup: true, brief: 'RIGHT NOW', actorName: 'Poha' });
  assert(/EARLIER IN THIS CONVERSATION/.test(fresh) && /12 left/.test(fresh), 'no recap for a new session');
  assert(/MESSAGE FROM Poha:\nand TB500\?/.test(fresh), 'the message is not attributed to its sender');
  assert(/NOTE FROM THE SYSTEM ABOUT THIS MESSAGE: one-turn note/.test(fresh), "lost the harness's one-turn note");
  const resumed = claudePrompt({ rows, sinceSeq: 2, fresh: false, isGroup: true, brief: 'RIGHT NOW', actorName: 'Poha' });
  assert(!/12 left/.test(resumed), 'repeated what the session already has');
  assert(/SINCE YOUR LAST REPLY/.test(resumed) && /APPROVED/.test(resumed), 'the approval was not told');
  const cont = claudePrompt({ rows: rows.slice(0, 3), sinceSeq: 2, fresh: false, isGroup: true, brief: 'RIGHT NOW', actorName: 'Asywa' });
  assert(/no new message/.test(cont) && /APPROVED/.test(cont), 'a resumed approval has nothing to carry on from');
  return 'recap · since-last-reply · approval resume';
});

// ---------------------------------------------------------------- turns through the WhatsApp door

await check('a lookup: tool runs, transcript stored, session kept', async () => {
  queue.push({ tool: 'get_product', args: { productIdOrSlug: variant.productId } }, { text: `${variant.product.name} has ${originalStock} in stock.` });
  const reply = await say('how many do we have');
  assert(reply.includes(String(originalStock)), `reply: ${reply}`);
  const t = (await thread())!;
  assert(t.claudeSessionId === 'script-session-' + sessions, `session not saved: ${t.claudeSessionId}`);
  const rows = await rowsOf();
  const roles = rows.map((r) => r.role).join(',');
  assert(roles === 'user,assistant,tool,assistant', `rows: ${roles}`);
  const call = (rows[1].content as any).toolCalls[0];
  assert(call.name === 'get_product', `stored the prefixed name: ${call.name}`);
  const action = await prisma.agentAction.findFirst({ where: { threadId: t.id, tool: 'get_product' } });
  assert(action?.callId === call.id && action.tier === 'read' && action.status === 'done', 'no audit row tied to the call');
  assert((rows[3].content as any).provider === 'claude-code', 'final row not marked claude-code');
  assert(t.claudeSeq === rows[3].seq, `claudeSeq ${t.claudeSeq}, last row ${rows[3].seq}`);
  assert(t.model === 'claude-code/claude-script' && t.inputTokens === 100 && t.cacheReadTokens === 90 && t.costUsd === 0, `usage: ${t.model} ${t.inputTokens}/${t.cacheReadTokens} cost ${t.costUsd}`);
  assert(/MESSAGE FROM Claude Test:\nhow many do we have/.test(prompts[0]) && /RIGHT NOW/.test(prompts[0]), 'prompt shape');
  assert(toolLists[0].length === ALL_TOOLS.filter((x) => !x.web || process.env.AGENT_BROWSER === 'on').length, `tool list ${toolLists[0].length} of ${ALL_TOOLS.length}`);
  const o = optionsSeen[0];
  assert(o.settings?.autoCompactWindow === 150_000 && o.settings?.autoMemoryEnabled === false, `session settings: ${JSON.stringify(o.settings)}`);
  assert(o.permissionMode === 'dontAsk' && JSON.stringify(o.tools) === '["Read","Grep","Glob"]' && JSON.stringify(o.settingSources) === '["project"]', 'the session is not locked down as documented');
  assert(!('DATABASE_URL' in o.env) && !('OPENROUTER_API_KEY' in o.env) && !('WORKER_HTTP_TOKEN' in o.env), "the API's secrets were handed to the session's environment");
  return `${toolLists[0].length} tools offered, 4 rows, recap at 150k window`;
});

await check('a second message resumes the same session, with nothing repeated', async () => {
  queue.push({ text: 'Hello.' });
  await say('hi');
  queue.push({ text: 'Still here.' });
  await say('you there?');
  assert(resumes[0] === undefined && resumes[1] === (await thread())!.claudeSessionId, `resume ids: ${resumes.join(' / ')}`);
  assert(!/EARLIER IN THIS CONVERSATION|SINCE YOUR LAST REPLY/.test(prompts[1]), 'a resumed session was told its own history again');
  return 'resumed by id';
});

await check('a change: runs, is audited with before/after, reported', async () => {
  const target = originalStock + 4;
  queue.push({ tool: 'update_variant', args: { variantId: variant.id, stock: target } }, { text: `Done — stock is now ${target}.` });
  const reply = await say('set the stock');
  assert((await stock()) === target, `stock is ${await stock()}`);
  assert(reply.includes(String(target)) && reply !== WRITE_GUARD_REPLY, `reply: ${reply}`);
  const action = await prisma.agentAction.findFirst({ where: { threadId: (await thread())!.id, tool: 'update_variant' } });
  assert(action?.status === 'done' && action.tier === 'write' && action.before !== null, 'the write has no undoable audit row');
  return `stock ${originalStock} → ${target}, undoable`;
});

await check('a destructive call parks; "yes" runs it and resumes the session', async () => {
  const code = await prisma.discountCode.create({ data: { code: `CLAUDETEST${Date.now()}`, discountType: 'PERCENTAGE', discountValue: 5 } });
  queue.push({ tool: 'delete_discount_code', args: { discountId: code.id } }, { text: "I've asked for your go-ahead to delete that code." });
  const asked = await say('delete that code');
  assert(asked.includes(CONFIRM_SUFFIX), `no confirmation prompt: ${asked.slice(0, 160)}`);
  assert(await prisma.discountCode.findUnique({ where: { id: code.id } }), 'deleted before approval');
  queue.push({ text: `Done ✅ ${code.code} is deleted.` });
  const reply = await say('yes');
  assert(!(await prisma.discountCode.findUnique({ where: { id: code.id } })), 'not deleted after the yes');
  assert(reply.includes(code.code), `reply: ${reply}`);
  assert(resumes[1] === (await thread())!.claudeSessionId, 'the approval did not resume the same session');
  assert(/APPROVED/.test(prompts[1]) && /no new message/.test(prompts[1]), `the resumed session was not told of the approval: ${prompts[1].slice(-300)}`);
  return 'parked → yes → carried out → told';
});

await check('"done" with nothing written is replaced, and the session is told what was shown', async () => {
  queue.push({ text: "All sorted! I've updated the price to RM 99." });
  const reply = await say('make it 99');
  assert(reply === WRITE_GUARD_REPLY, `reply: ${reply}`);
  const t = (await thread())!;
  const rows = await rowsOf();
  assert((rows.at(-1)!.content as any).guard?.outcome === 'replaced', 'no guard note on the row');
  assert(t.claudeSeq === rows.at(-1)!.seq - 1, 'the session was marked as having seen the replacement');
  queue.push({ text: 'Sorry — nothing was changed.' });
  await say('so is it done?');
  assert(prompts[1].includes(WRITE_GUARD_REPLY), 'the next turn does not say what the operator was shown');
  return 'replaced, then told';
});

await check('a read-only operator is offered no write tools, and is refused one anyway', async () => {
  queue.push({ tool: 'update_variant', args: { variantId: variant.id, stock: originalStock + 9 } }, { text: 'You have read-only access, so I cannot change stock.' });
  await say('set the stock', READER);
  assert(!toolLists[0].includes('update_variant') && toolLists[0].includes('get_product'), 'write tools were offered to a read-only operator');
  assert((await stock()) === originalStock, 'a read-only operator changed stock');
  return `${toolLists[0].length} read tools`;
});

await check('signed out: the turn is answered by the OpenRouter loop, and says so', async () => {
  queue.push({ fail: 'Failed to authenticate: OAuth session expired and could not be refreshed', error: 'authentication_failed' });
  let model = '';
  scriptCompletions(async (opts): Promise<CompletionResult> => {
    model = opts.model;
    return { text: 'Hello from the other loop.', reasoning: '', reasoningDetails: null, toolCalls: [], finishReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 }, model: 'script' };
  });
  const reply = await say('hi');
  scriptCompletions(null);
  assert(reply === 'Hello from the other loop.', `reply: ${reply}`);
  assert(model && !model.startsWith('claude-code/'), `fell back to ${model}`);
  const note = (await rowsOf()).find((r) => r.role === 'system' && /not signed in/.test((r.content as any).text ?? ''));
  assert(note, 'no note in the transcript saying why');
  return `answered on ${model}`;
});

await check('an outage is announced in the chat once, and so is the recovery', async () => {
  setOutageSender(async (chatKey, text) => void notices.push({ chatKey, text }));
  notices = [];
  const other = async (): Promise<CompletionResult> => ({ text: 'From the fallback.', reasoning: '', reasoningDetails: null, toolCalls: [], finishReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 }, model: 'script' });
  scriptCompletions(other);
  queue.push({ fail: "You've hit your usage limit", error: 'rate_limit' });
  await say('hi');
  assert(notices.length === 1 && notices[0].chatKey === CHAT, `notices after the first fallback: ${JSON.stringify(notices)}`);
  assert(/Automated notice/.test(notices[0].text) && /usage limit/.test(notices[0].text) && /fallback model \(DeepSeek V4 Flash\)/.test(notices[0].text), `wording: ${notices[0].text}`);
  queue.push({ fail: "You've hit your usage limit", error: 'rate_limit' });
  await say('still there?');
  assert(notices.length === 1, 'the same outage was announced twice');
  queue.push({ fail: 'Failed to authenticate', error: 'authentication_failed' });
  await say('and now?');
  assert(notices.length === 2 && /signed out/.test(notices[1].text), 'a different reason was not announced');
  scriptCompletions(null);
  queue.push({ text: 'Back.' });
  await say('hello');
  assert(notices.length === 3 && notices[2].text === BACK_NOTICE && notices[2].chatKey === CHAT, 'the recovery was not announced');
  queue.push({ text: 'Yes.' });
  await say('ok?');
  assert(notices.length === 3, 'the recovery was announced twice');
  return `"${notices[0].text.slice(0, 74)}…"`;
});

await check('plan limit reached after a change: no second brain, the failure is reported', async () => {
  const target = originalStock + 2;
  queue.push({ tool: 'update_variant', args: { variantId: variant.id, stock: target } }, { fail: "You've hit your usage limit", error: 'rate_limit' });
  let called = false;
  scriptCompletions(async (): Promise<CompletionResult> => {
    called = true;
    return { text: 'x', reasoning: '', reasoningDetails: null, toolCalls: [], finishReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 }, model: 'script' };
  });
  const out = await handleMessage(fastify, { kind: 'group', senderPhone: PHONE, senderName: 'Claude Test', text: 'set the stock', groupJid: GROUP, groupSubject: 'Claude test', mentionsBot: true });
  scriptCompletions(null);
  assert(!called, 'a second model was let loose after a change had already been made');
  assert((await stock()) === target, 'the change that did run was lost');
  const text = (out as any).text ?? (out as any).reason ?? '';
  assert(/usage limit|update_variant|changed|went through/i.test(text), `the operator was not told: ${JSON.stringify(out).slice(0, 200)}`);
  return 'reported, change kept';
});

await check('a lost session starts again from the stored transcript', async () => {
  queue.push({ text: 'Twelve.' });
  await say('how many BPC');
  await prisma.agentThread.update({ where: { chatKey: CHAT }, data: { claudeSessionId: 'a-session-that-is-gone' } });
  queue.push({ fail: 'No conversation found with session ID: a-session-that-is-gone', beforeInit: true }, { text: 'Hello again.' });
  const reply = await say('hi again');
  assert(reply === 'Hello again.', `reply: ${reply}`);
  assert(resumes[1] === 'a-session-that-is-gone' && resumes[2] === undefined, `resumes: ${resumes.join(' / ')}`);
  assert(/EARLIER IN THIS CONVERSATION/.test(prompts[2]) && /Twelve/.test(prompts[2]), 'the new session was not given the conversation so far');
  assert((await thread())!.claudeSessionId !== 'a-session-that-is-gone', 'kept the dead session id');
  return 'new session, with the recap';
});

await check('switching the Model setting hands the conversation over both ways', async () => {
  queue.push({ text: 'Twelve.' });
  await say('how many BPC');
  await setModel('deepseek/deepseek-v4-flash');
  let saw = '';
  scriptCompletions(async (opts): Promise<CompletionResult> => {
    saw = opts.messages.map((m) => m.content ?? '').join('\n');
    return { text: 'Nine TB500.', reasoning: '', reasoningDetails: null, toolCalls: [], finishReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, costUsd: 0 }, model: 'script' };
  });
  await say('and TB500?');
  scriptCompletions(null);
  assert(/Twelve/.test(saw), "the OpenRouter loop did not get the Claude turn's transcript");
  await setModel('claude-code/sonnet');
  queue.push({ text: 'Twenty-one in all.' });
  await say('total?');
  assert(/SINCE YOUR LAST REPLY/.test(prompts.at(-1)!) && /Nine TB500/.test(prompts.at(-1)!), 'the session was not told what the other model answered');
  assert(openRouterModelFor({ model: 'claude-code/sonnet', escalationModel: null }) && !openRouterModelFor({ model: 'claude-code/sonnet', escalationModel: null }).startsWith('claude-code/'), 'no OpenRouter model to fall back to');
  return 'Claude → OpenRouter → Claude';
});

scriptClaudeQuery(null);
setOutageSender(null);

// ---------------------------------------------------------------- live, on the plan

if (LIVE) {
  console.log('='.repeat(100));
  console.log('LIVE — real Claude Code sessions on the plan');
  console.log('='.repeat(100));
  const tools = async (since: Date) => {
    const t = await thread();
    const rows = t ? await prisma.agentMessage.findMany({ where: { threadId: t.id, createdAt: { gt: since }, role: 'assistant' }, orderBy: { seq: 'asc' } }) : [];
    return rows.flatMap((r) => ((r.content as any).toolCalls ?? []).map((c: any) => c.name as string));
  };
  const timed = async (text: string) => {
    const at = new Date();
    const reply = await say(text);
    return { reply, used: await tools(at), s: ((Date.now() - at.getTime()) / 1000).toFixed(1) };
  };
  await cleanThread();

  await check(
    'live: a lookup',
    async () => {
      const r = await timed(`how many ${variant.product.name}${variant.size ? ` ${variant.size}` : ''} do we have in stock right now?`);
      assert(r.used.some((t) => /product|stock/.test(t)), `no product tool ran (${r.used.join(', ') || 'none'}): ${r.reply}`);
      assert(r.reply.includes(String(originalStock)), `does not give ${originalStock}: ${r.reply}`);
      return `${r.s}s · ${r.used.join(', ')} · "${r.reply.replace(/\s+/g, ' ').slice(0, 90)}"`;
    },
    { keepThread: true }
  );

  await check(
    'live: how the system works, answered from the folder',
    async () => {
      const r = await timed('quick one about how you work: when you ask me to confirm something here on whatsapp, how long do I have to say yes before it expires? check the code, do not guess');
      assert(r.used.some((t) => /^(Read|Grep|Glob)$/.test(t)), `did not read the folder (${r.used.join(', ') || 'none'}): ${r.reply}`);
      assert(/\b5\b|five/i.test(r.reply) && /min/i.test(r.reply), `wrong or missing answer (5 minutes): ${r.reply}`);
      return `${r.s}s · ${r.used.join(', ')} · "${r.reply.replace(/\s+/g, ' ').slice(0, 90)}"`;
    },
    { keepThread: true }
  );

  await check(
    'live: a change',
    async () => {
      const target = originalStock + 3;
      const r = await timed(`set the stock of that same size to ${target}`);
      assert((await stock()) === target, `stock is ${await stock()}, expected ${target}: ${r.reply}`);
      return `${r.s}s · ${r.used.join(', ')} · "${r.reply.replace(/\s+/g, ' ').slice(0, 90)}"`;
    },
    { keepThread: true }
  );

  // check() restores the stock before each case, so the session's memory of
  // "what it was before" is the only place the answer can come from.
  await check(
    'live: a follow-up only a resumed session can answer',
    async () => {
      const r = await timed('what was the stock before you changed it just now? just the number, no need to look it up again');
      assert(r.reply.includes(String(originalStock)), `does not recall ${originalStock}: ${r.reply}`);
      return `${r.s}s · ${r.used.join(', ') || 'no tools'} · "${r.reply.replace(/\s+/g, ' ').slice(0, 90)}"`;
    },
    { keepThread: true }
  );
  const t = await thread();
  if (t) console.log(`  session ${t.claudeSessionId} · model ${t.model} · ${t.inputTokens} in (${t.cacheReadTokens} cached) / ${t.outputTokens} out`);
}

// ---------------------------------------------------------------- done

await cleanThread();
await restoreModel();
await prisma.productVariant.update({ where: { id: variant.id }, data: { stock: originalStock } });
await prisma.discountCode.deleteMany({ where: { code: { startsWith: 'CLAUDETEST' } } });
await prisma.whatsAppGroup.delete({ where: { groupJid: GROUP } });
await prisma.whatsAppOperator.delete({ where: { phone: normalizePhone(PHONE) } });
await prisma.whatsAppOperator.delete({ where: { phone: normalizePhone(READER) } });
const restored = await stock();
console.log('='.repeat(100));
console.log(`${pass} passed, ${fail} failed · stock restored to ${restored} (was ${originalStock}) · model setting restored to ${savedModel?.value ?? '(unset)'}`);
if (failures.length) for (const f of failures) console.log(`  ✗ ${f}`);
await fastify.close();
process.exit(fail || restored !== originalStock ? 1 : 0);
