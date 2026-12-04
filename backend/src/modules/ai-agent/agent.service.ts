import type { FastifyInstance } from 'fastify';
import { normalizePhone } from '../../utils/phone.js';
import type { AgentActor } from './tool-kit.js';
import { activeRun, approveAction, awaitTurn, declineAction, livePendingActions, startTurn, type Attachment, type QuotedMessage, type TurnOptions } from './core/run.js';
import { ingestFile, type InboundFile } from './core/media.js';
import { env } from '../../config/env.js';

// The WhatsApp door onto the assistant.
//
// Everything model-facing — the loop, the tools, the guards, the transcript —
// lives in core/run.ts and is shared with the dashboard's Assistant page.
// This file is what is specific to a phone: who may talk (the allowlist and
// the group gate), what a "yes" means (a parked action), and how the answer
// has to be written (WhatsApp's own formatting). One thread per chat key,
// same as before; a WhatsApp thread shows on the Assistant page like any
// other, read-only, with the same cards and the same undo.

export { CLAIMS_COMPLETION, claimsCompletion } from './core/run.js';

export interface InboundMessage {
  // 'dm' | 'group'
  kind: 'dm' | 'group';
  // Sender's phone as digits from the JID (60...). Normalized here. Empty when
  // WhatsApp only gave us a LID.
  senderPhone: string;
  // WhatsApp's privacy identifier, when that is all the message carried. Many
  // direct messages now arrive this way with no phone number at all, so this is
  // the primary identity for those senders — see WhatsAppOperator.lid.
  senderLid?: string;
  senderName: string | null;
  text: string;
  // Set by the worker when the message carried media: what kind. A picture
  // or a document arrives with `file` and is read for the model (see
  // core/media.ts); audio, video and the rest with no caption are gated
  // exactly like text and, if they pass, answered with a fixed notice (or,
  // for a sticker, nothing).
  media?: MediaKind;
  file?: InboundFile;
  // The worker saw a file but refused to download it (over its size cap).
  fileOversized?: { fileName?: string; sizeMb: number };
  // Before October 2026 the worker relayed pictures only, as `image`. Still
  // accepted so a worker and an API deployed a minute apart keep working.
  image?: InboundFile;
  imageOversized?: boolean;
  // The message this one replies to, as WhatsApp carried it.
  quoted?: InboundQuoted;
  // Group only.
  groupJid?: string;
  groupSubject?: string;
  // Whether the message mentioned/replied to the bot. Groups with
  // requireMention set only act on messages where this is true.
  mentionsBot?: boolean;
}

export interface InboundQuoted {
  text: string;
  media?: MediaKind;
  // The quoted author's JID as WhatsApp gave it (phone or LID form).
  participantJid?: string | null;
  // The quoted message was the bot's own.
  fromBot?: boolean;
  file?: InboundFile;
  fileOversized?: { fileName?: string; sizeMb: number };
  image?: InboundFile;
  imageOversized?: boolean;
}

export type MediaKind = 'image' | 'video' | 'voice message' | 'audio' | 'file' | 'sticker' | 'contact' | 'location' | 'poll';
export const MEDIA_KINDS: readonly MediaKind[] = ['image', 'video', 'voice message', 'audio', 'file', 'sticker', 'contact', 'location', 'poll'];

// What an allowed sender hears for something the assistant cannot read. A
// sticker gets nothing: nobody sends a sticker expecting an answer, and a
// reply to every sticker in an operators' group is noise.
export function mediaNotice(kind: MediaKind): string | null {
  switch (kind) {
    case 'sticker':
      return null;
    case 'voice message':
    case 'audio':
      return "I can't listen to audio yet — type what you need and I'll act on it.";
    case 'contact':
      return "I can't read a shared contact — type the name or number and what to do with it.";
    case 'location':
      return "I can't read a shared location — type the address and what to do with it.";
    case 'poll':
      return "I can't read polls — ask me directly.";
    case 'image':
      return "I couldn't read that picture — could you send it again, or type what's in it?";
    case 'file':
      return "I couldn't download that file — could you send it again?";
    default:
      return `I can only read text right now — send that ${kind}'s details as a message and I'll act on it.`;
  }
}

// ------------------------------------------------------------- attachments
//
// A picture or a document is read here, before the turn — stored, read once
// (a picture by the vision model, a document by the extractors), and its
// text goes on the operator's row. See core/media.ts.

const MEDIA_UNREADABLE: Partial<Record<MediaKind, string>> = {
  video: 'you cannot watch video',
  'voice message': 'you cannot listen to audio',
  audio: 'you cannot listen to audio',
  contact: 'a shared contact card',
  location: 'a shared location',
  poll: 'a poll',
};

async function attachmentsFor(
  fastify: FastifyInstance,
  threadId: string,
  media: MediaKind | undefined,
  file: InboundFile | undefined,
  oversized: { fileName?: string; sizeMb: number } | undefined
): Promise<Attachment[]> {
  const kind = media === 'image' ? 'image' : 'file';
  if (file) return [await ingestFile(fastify, threadId, file)];
  if (oversized) {
    return [{ kind, name: oversized.fileName, unreadable: `it is ${oversized.sizeMb} MB, over the ${media === 'image' ? 10 : env.AGENT_MAX_FILE_MB} MB I take in, and was not downloaded; ask for a smaller file or just the part that matters` }];
  }
  if (!media || media === 'sticker') return [];
  if (media === 'image' || media === 'file') return [{ kind, unreadable: 'it could not be downloaded from WhatsApp; ask for it to be sent again' }];
  return [{ kind: media, unreadable: MEDIA_UNREADABLE[media] }];
}

// The file a message (or a quoted message) carried, whichever field the
// worker used.
function fileOf(m: { file?: InboundFile; image?: InboundFile }): InboundFile | undefined {
  return m.file ?? m.image;
}
function oversizeOf(m: { fileOversized?: { fileName?: string; sizeMb: number }; imageOversized?: boolean }) {
  return m.fileOversized ?? (m.imageOversized ? { sizeMb: 10 } : undefined);
}

// Who a quoted message came from, by name where the directory knows the
// digits — the same rule as a mention, and for the same reason: the model
// must never see a raw LID as something to look up or repeat.
function quotedFrom(q: InboundQuoted, dir: Directory): string {
  if (q.fromBot) return 'you';
  const digits = (q.participantJid ?? '').replace(/@.*$/, '').split(':')[0].replace(/\D/g, '');
  if (!digits) return 'someone';
  const hit = dir.find((d) => d.digits === digits);
  return hit ? hit.name : `someone (${digits})`;
}

export type AgentOutcome =
  | { action: 'ignore'; reason: string }
  | { action: 'reply'; text: string };

// ---------------------------------------------------------------- turn locking

/**
 * One turn at a time per conversation.
 *
 * `handleMessage` is re-entrant and, until this, nothing stopped two messages
 * on the same thread being processed at once. In a group with two operators
 * that is the normal case, not an edge case: on 17 Aug at 09:30:39 and 09:30:44
 * two people asked about the same order, both turns ran concurrently, and the
 * group got two overlapping replies six seconds apart that disagreed with each
 * other. Worse, each turn loaded history that did not contain the other's
 * message, so neither could see it was duplicating work.
 *
 * Queueing rather than dropping: the second message is a real question and
 * deserves an answer — it just deserves one written with the first turn's
 * result already in the thread.
 *
 * In-process is sufficient because the API runs under PM2 in fork mode (one
 * process). If it is ever moved to cluster mode this must become a Postgres
 * advisory lock (`pg_advisory_xact_lock` on a hash of the chatKey), or the
 * guarantee silently disappears while the code still looks correct.
 */
const turnQueues = new Map<string, Promise<unknown>>();

function withConversationLock<T>(chatKey: string, run: () => Promise<T>): Promise<T> {
  const previous = turnQueues.get(chatKey) ?? Promise.resolve();
  // `then(run, run)` so a turn that threw still releases the queue — otherwise
  // one failure would wedge that conversation permanently.
  const result = previous.then(run, run);
  // The stored tail never rejects; the caller gets the real error from `result`.
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  turnQueues.set(chatKey, tail);
  // Drop the entry once this is the last turn in the queue, so a long-lived
  // process does not accumulate one promise per conversation forever.
  void tail.then(() => {
    if (turnQueues.get(chatKey) === tail) turnQueues.delete(chatKey);
  });
  return result;
}

// A confirmation is a WHOLE message, not a prefix.
//
// These were anchored but open-ended (`/^(no|...)\b/`), which meant any
// instruction that merely began with one of these words was swallowed by the
// confirmation machinery and never reached the model at all. On 17 Aug
// "No the latest order ab, try again" — a real request, mid-conversation —
// matched `^no\b` and was answered with the canned "Nothing was pending, so
// nothing has changed", while the operator sat there having asked a question.
//
// AFFIRMATIVE had the same shape and the worse failure mode: "ok what's the
// latest order" would have been treated as a bare yes and pushed the model to
// carry out whatever it thought it had last proposed.
//
// Trailing punctuation and a short courtesy tail ("yes please", "no thanks")
// still count — anything longer is a sentence and belongs to the model.
export const AFFIRMATIVE =
  /^(y|ya|yes|yep|yeah|yup|ok|okay|okey|k|confirm|confirmed|approve|approved|go|go ahead|do it|proceed|betul|boleh|sure)(\s+(please|pls|boss|ab|abby|thanks|tq))?\s*[.!]*$/i;
const NEGATIVE =
  /^(n|no|nope|nah|cancel|stop|abort|jangan|tak|tidak|nevermind|never mind)(\s+(thanks|thank you|tq|please|pls|boss|ab|abby))?\s*[.!]*$/i;
// A sentence that starts with a yes: "Yes paid on waldo only". Not a bare yes,
// but not moving on either — 22 Oct 2026 it was read as moving on, the
// parked mark-paid was cancelled, and Abby asked a second time. Quoting the
// confirmation and saying yes approves it; otherwise it is asked once, in
// code, rather than dropped.
// "yes to all", "just do it": a yes said as a sentence. Narrow on purpose —
// "do all today's orders" is a new request, not an answer. Swearing around it is fine (11 Nov 2026:
// "Bodo ape just fucking do it yes to all" was read as a new request).
// "approve all" too: 4 Dec 2026 "Just fucking approve all" was read as moving
// on and the parked affiliate approval it meant was cancelled.
export const ALL_OF_THEM =
  /\byes\b[^?]{0,20}\b(all|semua|both|everything)\b|\bjust\b(\s+\w+){0,2}\s+do it\b|\b(approve|lulus(kan)?)\b[^?]{0,20}\b(all|semua|both|everything|them)\b/i;
const YES_LED = /^(y|ya|yes|yep|yeah|yup|ok|okay|okey|confirm|confirmed|go ahead|do it|proceed|betul|boleh|sure)\b/i;

// ------------------------------------------------------------- mentions
//
// WhatsApp puts a mention into the message TEXT as "@" + the person's raw
// identifier — the phone digits, or increasingly the LID — and the app
// renders it as a name. The model sees the digits. Two failures followed in
// production: it treated "@67615754068059" as something to look up, and it
// wrote the same token back in its replies ("Right — @67615754068059, what
// do you think?"), which on a phone is a string of digits, because a real
// mention needs metadata the worker never sends.
//
// Both directions are fixed by naming people. Inbound, a mention of an
// operator becomes "@Name"; anyone else keeps the number in brackets, since a
// customer's phone tagged in a group can be a legitimate lookup target.
// Outbound, any "@digits" the model still produces becomes the operator's
// name, or is dropped.

const MENTION = /@(\d{8,20})\b/g;

type Directory = { digits: string; name: string }[];

export async function operatorDirectory(fastify: FastifyInstance): Promise<Directory> {
  const ops = await fastify.prisma.whatsAppOperator.findMany({ where: { active: true }, select: { name: true, phone: true, lid: true } });
  const out: Directory = [];
  for (const o of ops) {
    const phone = o.phone.replace(/\D/g, '');
    if (phone) out.push({ digits: phone, name: o.name });
    // "0139078710" arrives from WhatsApp as "60139078710".
    if (phone.startsWith('0')) out.push({ digits: `6${phone}`, name: o.name });
    if (o.lid) out.push({ digits: o.lid, name: o.name });
  }
  return out;
}

export function humaniseMentions(text: string, dir: Directory, direction: 'in' | 'out'): string {
  return text.replace(MENTION, (whole, digits: string) => {
    const hit = dir.find((d) => d.digits === digits);
    if (hit) return direction === 'in' ? `@${hit.name}` : hit.name;
    return direction === 'in' ? `@someone (${digits})` : '';
  }).replace(/[ \t]{2,}/g, ' ');
}

// Converts the markdown the model reaches for into WhatsApp's own formatting.
//
// WhatsApp uses *single* asterisks for bold; **double** renders as literal
// asterisks around the word. Telling the model this in the prompt helps but
// does not hold — it is trained on markdown and slips back constantly — and
// every slip is visible in the operator's chat. Fixing it in code is
// deterministic and costs nothing.
//
// Applied to the final reply only, never to tool arguments.
function toWhatsAppText(text: string): string {
  return (
    text
      // ### Heading -> *Heading* (WhatsApp has no headings at all)
      .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*$/gm, '*$1*')
      // **bold** / __bold__ -> *bold*
      .replace(/\*\*(.+?)\*\*/gs, '*$1*')
      .replace(/__(.+?)__/gs, '*$1*')
      // ~~strike~~ -> ~strike~
      .replace(/~~(.+?)~~/gs, '~$1~')
      // Markdown links: keep the text and the URL, drop the syntax.
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)')
      // Tables. WhatsApp has no table rendering at all, so a markdown table
      // arrives as a wall of pipe characters on a phone screen. Stripping only
      // the |---|---| separator (the first attempt at this) was worse than
      // useless: it left the pipe rows behind and added a blank line where the
      // separator had been. Drop separators with their newline, then flatten
      // each remaining row into a readable line.
      .replace(/^[ \t]*\|?[\s:|-]{6,}\|?[ \t]*\r?\n/gm, '')
      .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_m, row: string) =>
        row
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(' · ')
      )
      // Collapse the runs of blank lines the substitutions can leave behind.
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

// ------------------------------------------------------------------ access

export async function resolveActor(
  fastify: FastifyInstance,
  rawPhone: string,
  lid?: string
): Promise<AgentActor | null> {
  // LID first. When WhatsApp sends a LID there is no phone number in the
  // message at all, so this is the only identity available — and it is a
  // stronger one, because it was bound to this operator by an admin rather
  // than inferred.
  if (lid) {
    const byLid = await fastify.prisma.whatsAppOperator.findFirst({ where: { lid, active: true } });
    return byLid ? { phone: byLid.phone, name: byLid.name, canWrite: byLid.canWrite } : null;
  }

  if (!rawPhone) return null;
  const phone = normalizePhone(rawPhone);
  const op = await fastify.prisma.whatsAppOperator.findFirst({ where: { phone, active: true } });
  if (!op) return null;
  return { phone: op.phone, name: op.name, canWrite: op.canWrite };
}

// Records a sender we could not resolve, so the dashboard can offer to bind
// them. Without this the LID case is invisible: the operator messages, nothing
// happens, and the only trace is a line in the PM2 log.
//
// Recording grants nothing — the sender is still ignored.
async function noteUnknownSender(fastify: FastifyInstance, msg: InboundMessage) {
  const identifier = msg.senderLid || normalizePhone(msg.senderPhone);
  if (!identifier) return;
  try {
    await fastify.prisma.whatsAppUnknownSender.upsert({
      where: { identifier },
      create: {
        identifier,
        isLid: !!msg.senderLid,
        pushName: msg.senderName,
        lastMessage: msg.text.slice(0, 200),
      },
      update: {
        pushName: msg.senderName,
        lastMessage: msg.text.slice(0, 200),
        lastSeenAt: new Date(),
        messageCount: { increment: 1 },
      },
    });
  } catch (err) {
    fastify.log.error({ err }, 'failed to record unknown WhatsApp sender');
  }
}

// Decide whether a message should be acted on at all. Runs before any LLM call,
// so an unknown sender costs nothing and — importantly — gets no reply. A
// refusal would confirm the number is live and that there is an admin bot
// behind it; silence gives a stranger nothing.
export async function shouldHandle(
  fastify: FastifyInstance,
  msg: InboundMessage
): Promise<{ ok: false; reason: string } | { ok: true; actor: AgentActor }> {
  // The ROOM is checked before the person, and before anything is recorded.
  //
  // Order matters here. The connected number sits in supplier, customer and
  // unrelated project groups, and every participant in all of them is an
  // unresolvable sender. Resolving the person first meant every one of those
  // strangers got written to the unknown-senders table — turning a recovery
  // aid into a log of other people's group chatter, and burying the one entry
  // that actually needs binding.
  if (msg.kind === 'group') {
    if (!msg.groupJid) return { ok: false, reason: 'group message without a group jid' };
    const group = await fastify.prisma.whatsAppGroup.findFirst({
      where: { groupJid: msg.groupJid, active: true },
    });
    // Both gates must pass in a group: the person AND the room. A group is
    // never a way around the operator allowlist — it is an additional
    // restriction on top of it.
    if (!group) return { ok: false, reason: 'group is not allowlisted' };
    if (group.requireMention && !msg.mentionsBot) {
      return { ok: false, reason: 'group requires an explicit mention' };
    }
  }

  const actor = await resolveActor(fastify, msg.senderPhone, msg.senderLid);
  if (!actor) {
    // Only reached in a DM, or in a group the agent was actually addressed in —
    // i.e. somewhere a real operator plausibly just tried to talk to it.
    await noteUnknownSender(fastify, msg);
    return {
      ok: false,
      reason: msg.senderLid
        ? `sender arrived as a WhatsApp LID (${msg.senderLid}) that is not bound to any operator — bind it on the admin Agent page`
        : 'sender is not an allowlisted operator',
    };
  }

  return { ok: true, actor };
}


// ------------------------------------------------------------- the thread

// The tail of every confirmation this adapter sends. What the operator is
// agreeing to is the action's summary, built from the RESOLVED arguments.
export const CONFIRM_SUFFIX = 'Reply *yes* to go ahead, or *no* to cancel.';

export function confirmationPrompt(summary: string): string {
  return `About to ${summary}.\n\n${CONFIRM_SUFFIX}`;
}

// One thread per chat key, keyed on the RESOLVED operator for a DM rather
// than the raw sender: the same person can reach us by phone JID one day and
// by LID the next, and keying on whatever the transport sent would split
// their history in two.
export async function whatsappThread(fastify: FastifyInstance, msg: InboundMessage, actor: AgentActor) {
  const chatKey = msg.kind === 'group' ? `group:${msg.groupJid}` : `dm:${actor.phone}`;
  const title = msg.kind === 'group' ? `${msg.groupSubject ?? 'Group'} · WhatsApp` : `${actor.name} · WhatsApp`;
  return fastify.prisma.agentThread.upsert({
    where: { chatKey },
    create: { chatKey, kind: 'whatsapp', title },
    update: { title },
  });
}

export function turnOptionsFor(msg: InboundMessage, actor: AgentActor, chatKey: string, title: string): TurnOptions {
  return {
    actor,
    channel: msg.kind,
    origin: {
      kind: msg.kind,
      chatKey,
      label: msg.kind === 'group' ? `this group — ${title.replace(/ · WhatsApp$/, '')}` : `${actor.name} (DM)`,
    },
  };
}

// --------------------------------------------------------------- main entry

export async function handleMessage(fastify: FastifyInstance, msg: InboundMessage): Promise<AgentOutcome> {
  const gate = await shouldHandle(fastify, msg);
  if (!gate.ok) return { action: 'ignore', reason: gate.reason };
  const actor = gate.actor;

  // Media the assistant cannot read, from someone it answers, with nothing
  // else to go on: say so plainly. Nothing is stored and no model runs. A
  // picture that was downloaded, or media under a caption or a reply, goes
  // on to the turn — the model is told what was attached.
  const readable = !!fileOf(msg) || !!(msg.quoted && fileOf(msg.quoted));
  if (msg.media && !msg.text.trim() && !readable && !msg.quoted) {
    const notice = mediaNotice(msg.media);
    return notice ? { action: 'reply', text: notice } : { action: 'ignore', reason: `${msg.media} — nothing to answer` };
  }

  // The gate is deliberately OUTSIDE the lock: an unknown sender must never be
  // able to make a real operator queue behind them.
  const chatKey = msg.kind === 'group' ? `group:${msg.groupJid}` : `dm:${actor.phone}`;
  return withConversationLock(chatKey, () => runWhatsAppTurn(fastify, msg, actor));
}

async function runWhatsAppTurn(fastify: FastifyInstance, msg: InboundMessage, actor: AgentActor): Promise<AgentOutcome> {
  const thread = await whatsappThread(fastify, msg, actor);
  const opts = turnOptionsFor(msg, actor, thread.chatKey!, thread.title);
  // Mentions become names before the model, or a reader, sees them.
  const directory = await operatorDirectory(fastify);
  const text = humaniseMentions(msg.text.trim(), directory, 'in');

  // A dashboard approval may have this thread mid-resume; a WhatsApp message
  // waits its turn rather than colliding with it.
  if (activeRun(thread.id)) await awaitTurn(thread.id);

  // ---- 1. Resolve any parked action first.
  //
  // Deliberately handled in code, not by the model. Asking the LLM to remember
  // "you were waiting for a yes" across turns is exactly the kind of state it
  // loses, and the failure mode is executing a delete that was never confirmed.
  const pending = await livePendingActions(fastify, thread.id);
  // Every confirmation goes out in one message, so one answer settles all of
  // them. On 11 Nov 2026 three pre-order switches were parked together, a
  // "yes" ran one, the next message cancelled one and the third was lost.
  // Your own first; with none, a yes or no from any operator who can write
  // answers what is waiting in the chat (Fakhrul answering for Asywa —
  // before, his "yes to all" was not even seen as an answer). Moving on only
  // drops your own, never what someone else is still deciding.
  const own = pending.filter((p) => p.actorPhone === actor.phone);
  const answering = own.length ? own : actor.canWrite ? pending : [];
  const mine = answering[0] ?? null;
  const oldestFirst = [...answering].reverse();
  let droppedPending: string | null = null;

  const approveAll = async (): Promise<AgentOutcome> => {
    const failed: string[] = [];
    for (const [i, p] of oldestFirst.entries()) {
      try {
        await approveAction(fastify, p.id, opts, i === oldestFirst.length - 1);
      } catch (err: any) {
        failed.push(`${p.summary ?? p.tool}: ${err?.message ?? String(err)}`);
      }
    }
    if (failed.length === oldestFirst.length) return { action: 'reply', text: `Couldn't do it: ${failed.join('; ')}` };
    const text = await relay(thread.id, directory);
    return { action: 'reply', text: failed.length ? `${text}\n\nCouldn't do: ${failed.join('; ')}` : text };
  };

  if (mine) {
    if (AFFIRMATIVE.test(text) || (ALL_OF_THEM.test(text) && !text.includes("?"))) return approveAll();
    if (YES_LED.test(text) && !text.includes('?')) {
      const quotesIt = !!msg.quoted?.fromBot && answering.some((p) => msg.quoted!.text.includes(`About to ${p.summary ?? p.tool}`));
      if (quotesIt) return approveAll();
      const what = answering.map((p) => p.summary ?? p.tool).join('; ');
      return { action: 'reply', text: `Is that a yes to: ${what}?\n\n${CONFIRM_SUFFIX}` };
    }
    if (NEGATIVE.test(text)) {
      // No model turn on a decline: "Cancelled" needs no narration, and the
      // operator on a phone wants the acknowledgement, not a paragraph.
      for (const p of answering) await declineAction(fastify, p.id, opts, undefined, false);
      return { action: 'reply', text: 'Cancelled — nothing was changed.' };
    }
    // Neither yes nor no: they have moved on. Decline their own rather than
    // leaving them armed for a later, unrelated "ok" — and tell the model, so
    // the reply can say so instead of leaving the operator to assume they are
    // still queued.
    for (const p of own) await declineAction(fastify, p.id, opts, 'the operator moved on without answering', false);
    if (own.length) droppedPending = own.map((p) => p.summary ?? p.tool).join('; ');
  } else if (NEGATIVE.test(text)) {
    return { action: 'reply', text: "Nothing was pending, so nothing has changed. Tell me what you'd like me to do." };
  }

  // A bare "yes" with nothing parked. This happens when the model wrote its own
  // "are you sure?" instead of calling the tool. Left alone the operator hits a
  // dead end: they confirmed something that was never armed. So push the model
  // to actually act — it still cannot shortcut the safety model: a destructive
  // tool parks for a real confirmation as usual, and the write guard stops it
  // claiming success without having called anything.
  //
  // But "ok" is also how people say "understood". The note therefore turns on
  // what the assistant last said: a proposal awaiting a yes is carried out; an
  // explanation that happened to end the previous turn is not an instruction
  // to go and change something.
  const notes: string[] = [];
  if (!mine && AFFIRMATIVE.test(text)) {
    notes.push(
      'The operator replied with a bare confirmation. If your previous message proposed ONE specific action and asked whether to do it, carry it out now by calling the tool — do not ask again and do not describe it as already done. If your previous message was an answer or an explanation rather than a proposal, this is an acknowledgement: reply briefly and change nothing.'
    );
  }
  if (droppedPending) {
    notes.push(`The action you parked earlier — ${droppedPending} — was cancelled because the operator moved on without answering it. Mention that in one short line if it is still relevant; do not redo it unless asked.`);
  }
  const systemNote = notes.length ? notes.join('\n') : undefined;

  // ---- 2. What came with the message: the replied-to message, and any
  // picture or document, read before the turn so its text is on the
  // operator's row from the start.
  let quoted: QuotedMessage | undefined;
  if (msg.quoted) {
    const qAttachments = await attachmentsFor(fastify, thread.id, msg.quoted.media, fileOf(msg.quoted), oversizeOf(msg.quoted));
    quoted = {
      from: quotedFrom(msg.quoted, directory),
      text: humaniseMentions(msg.quoted.text.trim(), directory, 'in'),
      ...(qAttachments.length ? { attachments: qAttachments } : {}),
    };
  }
  const attachments = await attachmentsFor(fastify, thread.id, msg.media, fileOf(msg), oversizeOf(msg));

  // ---- 3. The turn.
  try {
    await startTurn(fastify, thread.id, { text, quoted, attachments }, { ...opts, systemNote });
  } catch (err: any) {
    return { action: 'reply', text: `Something went wrong on my side: ${err?.message ?? 'unknown error'}. Nothing was changed by this message.` };
  }
  return { action: 'reply', text: await relay(thread.id, directory) };
}

// Waits for the thread's run to finish and turns its outcome into one
// WhatsApp message: the assistant's answer, then a confirmation prompt for
// each action it parked. One place every reply passes through, so nothing
// can bypass the formatter.
export async function relay(threadId: string, directory: Directory = []): Promise<string> {
  const outcome = await awaitTurn(threadId);
  const parts: string[] = [];
  if (outcome.error) {
    // Only claim "nothing changed" when that is true. A turn that fails at
    // step four has already done steps one to three.
    parts.push(
      outcome.writes.length
        ? `Something went wrong partway: ${outcome.error}. Before it failed, these did go through: ${[...new Set(outcome.writes)].join(', ')} — check the dashboard before asking again.`
        : `Something went wrong on my side: ${outcome.error}. Nothing was changed by this message.`
    );
  }
  else if (outcome.aborted) parts.push('Stopped before I could finish.');
  else if (outcome.text) parts.push(humaniseMentions(toWhatsAppText(outcome.text), directory, 'out'));
  for (const p of outcome.pending) parts.push(confirmationPrompt(p.summary ?? p.tool));
  if (!parts.length) parts.push('I ran that but have nothing to report back — try asking again more specifically.');
  return parts.join('\n\n');
}
