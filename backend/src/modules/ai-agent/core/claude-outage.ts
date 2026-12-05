import type { FastifyInstance } from 'fastify';
import { sendWhatsAppMessage, targetFromChatKey } from '../../../utils/whatsapp-send.js';
import type { ChatOrigin } from '../tool-kit.js';
import { modelInfo } from './models.js';

// Telling the chat when Abby is not on her own brain.
//
// When Claude Code cannot answer (the plan's usage limit, a signed-out
// server, the service down) the turn is answered by the OpenRouter fallback
// model instead — which is the model the team stopped trusting. Nobody
// should have to guess which one wrote a reply, so the chat the reply is
// going to gets an automated notice, written here and not by any model:
//
//   - once when the outage starts for that chat (again only if the reason
//     changes), not before every reply while it lasts;
//   - once when a Claude Code turn next succeeds there.
//
// WhatsApp chats only. On the dashboard the same thing is a row in the
// transcript, written where the fallback happens (run.ts).
//
// Kept in memory: a restart forgets an outage, and the worst that does is
// say it once more.

export type OutageReason = 'auth' | 'limit' | 'error';
const down = new Map<string, OutageReason>();

type Sender = (chatKey: string, text: string) => Promise<void>;
const realSender: Sender = (chatKey, text) => sendWhatsAppMessage(targetFromChatKey(chatKey), text);
let sender: Sender = realSender;
/** Tests only: capture the notices instead of sending them. */
export function setOutageSender(fn: Sender | null): void {
  sender = fn ?? realSender;
  down.clear();
}

export function outageNotice(why: string, fallbackModel: string): string {
  const label = modelInfo(fallbackModel)?.label ?? fallbackModel;
  return `⚠️ Automated notice: Abby's main brain (Claude Code) is down — ${why}. Until it is back, replies here come from the fallback model (${label}), which is weaker. Double-check anything important.`;
}
export const BACK_NOTICE = "✅ Automated notice: Abby's main brain (Claude Code) is back. Replies here are from it again.";

export async function noteClaudeDown(fastify: FastifyInstance, origin: ChatOrigin, reason: OutageReason, why: string, fallbackModel: string): Promise<void> {
  if (origin.kind === 'web' || down.get(origin.chatKey) === reason) return;
  down.set(origin.chatKey, reason);
  await sender(origin.chatKey, outageNotice(why, fallbackModel)).catch((err) => fastify.log.error({ err, chatKey: origin.chatKey }, 'could not send the Claude Code outage notice'));
}

export async function noteClaudeBack(fastify: FastifyInstance, origin: ChatOrigin): Promise<void> {
  if (origin.kind === 'web' || !down.has(origin.chatKey)) return;
  down.delete(origin.chatKey);
  await sender(origin.chatKey, BACK_NOTICE).catch((err) => fastify.log.error({ err, chatKey: origin.chatKey }, 'could not send the Claude Code recovery notice'));
}
