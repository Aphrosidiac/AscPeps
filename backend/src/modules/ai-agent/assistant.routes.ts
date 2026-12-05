import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendWhatsAppMessage, targetFromChatKey } from '../../utils/whatsapp-send.js';
import { activeRun, actionView, approveAction, declineAction, startTurn, stopRun, subscribe, undoAction, type AgentEvent, type TurnOptions } from './core/run.js';
import { AGENT_MODELS, EFFORTS, agentModelSettings, brainConfigured, saveAgentModelSettings } from './core/models.js';
import { relay, operatorDirectory } from './agent.service.js';
import { ALL_TOOLS, toolsFor } from './registry.js';
import { tierOf, type AgentActor } from './tool-kit.js';
import { deleteMemory, listMemory, readMemory, writeMemory } from './memory.js';
import { runReflection } from './reflect.js';
import { computeMonthEnd, currentMonth, monthEndText, sendMonthEnd } from '../../utils/month-end.js';
import { startDigest } from './digest.js';
import { latestOrderFor, orderNoticeText, testOrderNotice } from '../../utils/order-notify.js';
import { env } from '../../config/env.js';
import { deleteAgentMedia, readAgentMedia } from '../../utils/agent-media-store.js';
import { attachmentFor, ingestFile, MAX_INBOUND_BYTES } from './core/media.js';
import type { Attachment } from './core/run.js';
import { browserEnabled, browserStateFull, ensureBrowser, stopBrowser, viewerInput, watchBrowser, type ViewerInput } from './core/browser.js';

// The Assistant page's API: threads, turns, and a stream of what a turn is
// doing. The stream is plain SSE over a fetch with the normal auth header —
// not EventSource, which cannot carry one — with event ids so a client that
// drops mid-turn picks up where it left off.
//
// Admin-only, like everything under /api/v1/admin. An admin on the dashboard
// is a full-access actor: the dashboard already lets them do everything the
// tools do, with fewer checks.
export default async function assistantRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', fastify.authenticate);

  async function webActor(request: FastifyRequest): Promise<AgentActor> {
    const user = request.user as { id?: string; email?: string };
    const admin = user.id ? await fastify.prisma.adminUser.findUnique({ where: { id: user.id }, select: { name: true, email: true } }) : null;
    return { phone: '', name: admin?.name || admin?.email || user.email || 'Admin', canWrite: true };
  }

  function webOptions(actor: AgentActor, threadId: string): TurnOptions {
    return { actor, channel: 'web', origin: { kind: 'web', chatKey: `web:${threadId}`, label: 'the dashboard' } };
  }

  const fail = (reply: FastifyReply, err: unknown) => {
    const e = err as Error & { statusCode?: number };
    return reply.status(e.statusCode ?? 500).send({ message: e.message });
  };

  // ── Threads ──
  fastify.get('/threads', async (request) => {
    const q = request.query as Record<string, string>;
    const take = Math.min(Math.max(parseInt(q.limit ?? '60', 10) || 60, 1), 200);
    const threads = await fastify.prisma.agentThread.findMany({
      where: q.kind ? { kind: q.kind } : {},
      orderBy: { lastMessageAt: 'desc' },
      take,
      include: { _count: { select: { actions: { where: { status: 'pending' } } } } },
    });
    return {
      threads: threads.map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title,
        chatKey: t.chatKey,
        status: t.status,
        running: !!activeRun(t.id),
        pending: t._count.actions,
        model: t.model,
        inputTokens: t.inputTokens,
        cacheReadTokens: t.cacheReadTokens,
        outputTokens: t.outputTokens,
        costUsd: t.costUsd,
        turns: t.turns,
        lastMessageAt: t.lastMessageAt,
        createdAt: t.createdAt,
      })),
      configured: await brainConfigured(fastify),
      model: (await agentModelSettings(fastify)).model,
    };
  });

  fastify.post('/threads', async (request) => {
    const actor = await webActor(request);
    const thread = await fastify.prisma.agentThread.create({ data: { kind: 'chat', model: (await agentModelSettings(fastify)).model, createdBy: actor.name } });
    return { thread: { ...thread, running: false, pending: 0 } };
  });

  fastify.get<{ Params: { id: string } }>('/threads/:id', async (request, reply) => {
    const thread = await fastify.prisma.agentThread.findUnique({
      where: { id: request.params.id },
      include: { messages: { orderBy: { seq: 'asc' } }, actions: { orderBy: { createdAt: 'asc' } } },
    });
    if (!thread) return reply.status(404).send({ message: 'Conversation not found' });
    return {
      thread: {
        ...thread,
        running: !!activeRun(thread.id),
        pending: thread.actions.filter((a) => a.status === 'pending').length,
        messages: thread.messages.map((m) => ({ id: m.id, seq: m.seq, role: m.role, content: m.content, actorName: m.actorName, createdAt: m.createdAt })),
        actions: thread.actions.map(actionView),
      },
    };
  });

  fastify.put<{ Params: { id: string } }>('/threads/:id', async (request, reply) => {
    const title = String((request.body as Record<string, unknown> | undefined)?.title ?? '').trim().slice(0, 120);
    if (!title) return reply.status(400).send({ message: 'Give it a title' });
    const thread = await fastify.prisma.agentThread.update({ where: { id: request.params.id }, data: { title } });
    return { thread };
  });

  fastify.delete<{ Params: { id: string } }>('/threads/:id', async (request, reply) => {
    if (activeRun(request.params.id)) return reply.status(409).send({ message: 'Stop the assistant first' });
    // A deleted conversation takes its files with it. Anything filed from it
    // lives on in the document store, which holds its own copy.
    const media = await fastify.prisma.agentMedia.findMany({ where: { threadId: request.params.id }, select: { id: true, storedName: true } });
    for (const m of media) if (m.storedName) await deleteAgentMedia(m.storedName);
    await fastify.prisma.agentMedia.deleteMany({ where: { id: { in: media.map((m) => m.id) } } });
    await fastify.prisma.agentThread.delete({ where: { id: request.params.id } });
    return { ok: true };
  });

  // ── Files ──
  //
  // An upload is read straight away — before the admin presses send — so the
  // composer can show the file as read (or say why it could not be) and the
  // turn itself starts without waiting on an OCR call. The turn then names the
  // uploaded files by mediaId.
  fastify.post<{ Params: { id: string } }>('/threads/:id/files', async (request, reply) => {
    const thread = await fastify.prisma.agentThread.findUnique({ where: { id: request.params.id }, select: { kind: true } });
    if (!thread) return reply.status(404).send({ message: 'Conversation not found' });
    if (thread.kind === 'whatsapp') return reply.status(409).send({ message: 'This conversation is over WhatsApp — send files from there.' });
    const part = await request.file({ limits: { fileSize: MAX_INBOUND_BYTES } });
    if (!part) return reply.status(400).send({ message: 'No file uploaded' });
    const bytes = await part.toBuffer().catch(() => null);
    if (!bytes || part.file.truncated) return reply.status(413).send({ message: `That file is over ${env.AGENT_MAX_FILE_MB} MB.` });
    const attachment = await ingestFile(fastify, request.params.id, { base64: bytes.toString('base64'), mimeType: part.mimetype, fileName: part.filename });
    return { attachment };
  });

  // The file itself, for the transcript's download links and previews. Same
  // rule as documents: behind the admin login, never a public URL, and served
  // inline only for types a browser cannot run (PDF and pictures).
  fastify.get<{ Params: { mediaId: string } }>('/media/:mediaId', async (request, reply) => {
    const m = await fastify.prisma.agentMedia.findUnique({ where: { id: request.params.mediaId } });
    if (!m) return reply.status(404).send({ message: 'File not found' });
    if (!m.storedName) return reply.status(410).send({ message: `This file was cleared after ${env.AGENT_MEDIA_RETENTION_DAYS} days.` });
    const bytes = await readAgentMedia(m.storedName).catch(() => null);
    if (!bytes) return reply.status(410).send({ message: 'The file is missing from storage.' });
    const inline = (m.mimeType === 'application/pdf' || /^image\/(jpeg|png|webp|gif|avif)$/.test(m.mimeType)) && (request.query as Record<string, string>).download !== '1';
    const ascii = m.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    return reply
      .header('Content-Type', inline ? m.mimeType : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(m.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
      .send(bytes);
  });

  // ── Turns ──
  fastify.post<{ Params: { id: string } }>('/threads/:id/turns', async (request, reply) => {
    const body = (request.body as Record<string, unknown> | undefined) ?? {};
    const text = String(body.text ?? '').trim().slice(0, 20_000);
    // Files uploaded to THIS thread beforehand, by mediaId.
    const mediaIds = Array.isArray(body.attachments) ? body.attachments.map(String).slice(0, 10) : [];
    const media = mediaIds.length
      ? await fastify.prisma.agentMedia.findMany({ where: { id: { in: mediaIds }, threadId: request.params.id, direction: 'in' } })
      : [];
    const attachments: Attachment[] = mediaIds.map((id) => media.find((m) => m.id === id)).filter((m) => !!m).map(attachmentFor);
    if (!text && !attachments.length) return reply.status(400).send({ message: 'Say something' });
    const thread = await fastify.prisma.agentThread.findUnique({ where: { id: request.params.id }, select: { kind: true } });
    if (!thread) return reply.status(404).send({ message: 'Conversation not found' });
    // A WhatsApp thread belongs to the operator on the phone; typing into it
    // from here would produce a reply they never see.
    if (thread.kind === 'whatsapp') return reply.status(409).send({ message: 'This conversation is over WhatsApp — reply from there, or start a new one here.' });
    if (!(await brainConfigured(fastify))) return reply.status(503).send({ message: 'OpenRouter is not configured (OPENROUTER_API_KEY missing)' });
    const actor = await webActor(request);
    try {
      const { userMessage } = await startTurn(fastify, request.params.id, attachments.length ? { text, attachments } : text, webOptions(actor, request.params.id));
      return { userMessage };
    } catch (err) {
      return fail(reply, err);
    }
  });

  fastify.post<{ Params: { id: string } }>('/threads/:id/stop', async (request) => ({ stopped: stopRun(request.params.id) }));

  // Events of the current (or just-finished) run, from `since` onward.
  fastify.get<{ Params: { id: string } }>('/threads/:id/events', async (request, reply) => {
    const since = Math.max(parseInt((request.query as Record<string, string>).since ?? '0', 10) || 0, 0);
    reply.hijack();
    const raw = reply.raw;
    const origin = request.headers.origin;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      // reply.hijack() bypasses @fastify/cors, so the browser needs these set here.
      ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
    });
    const send = (eventId: number, event: AgentEvent) => {
      if (raw.writableEnded) return;
      raw.write(`id: ${eventId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if (event.type === 'done' || event.type === 'error') raw.end();
    };
    const unsubscribe = subscribe(request.params.id, since, send);
    if (!unsubscribe) {
      raw.write('event: idle\ndata: {}\n\n');
      raw.end();
      return;
    }
    // A finished run past its last event: nothing more will come.
    if (!activeRun(request.params.id) && !raw.writableEnded) raw.end();
    const ping = setInterval(() => {
      if (!raw.writableEnded) raw.write(': ping\n\n');
    }, 15_000);
    request.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // ── The browser's live view ──
  //
  // A CDP screencast of the page Abby is on, as SSE (same auth as the event
  // stream), and the operator's own mouse and keys back as POSTs. Frames are
  // dropped, not queued, while the connection is behind: a live view that
  // buffers is a recording of the past.
  fastify.get('/browser', async () => browserStateFull());

  fastify.get('/browser/live', async (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    const origin = request.headers.origin;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
    });
    let behind = false;
    raw.on('drain', () => (behind = false));
    const unwatch = watchBrowser((e) => {
      if (raw.writableEnded) return;
      if (e.type === 'frame' && behind) return;
      if (!raw.write(`event: ${e.type}\ndata: ${JSON.stringify(e.type === 'frame' ? { data: e.data, width: e.width, height: e.height } : e.state)}\n\n`)) behind = true;
    });
    const ping = setInterval(() => {
      if (!raw.writableEnded) raw.write(': ping\n\n');
    }, 15_000);
    request.raw.on('close', () => {
      clearInterval(ping);
      unwatch();
    });
  });

  fastify.post('/browser/start', async (_request, reply) => {
    if (!browserEnabled()) return reply.status(409).send({ message: 'The browser is switched off on this server (AGENT_BROWSER).' });
    try {
      await ensureBrowser();
    } catch (err) {
      return fail(reply, err);
    }
    return browserStateFull();
  });

  fastify.post('/browser/stop', async () => {
    await stopBrowser();
    return browserStateFull();
  });

  const INPUTS = new Set(['click', 'move', 'wheel', 'key', 'text', 'navigate', 'back', 'forward', 'reload', 'tab', 'newtab', 'closetab']);
  // Its own limit: driving a page is a click, a scroll and a keystroke at a
  // time, and the global 100 a minute would freeze the view mid-sentence.
  fastify.post('/browser/input', { config: { rateLimit: { max: 1200, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = (request.body ?? {}) as ViewerInput;
    if (!INPUTS.has(String(body?.type))) return reply.status(400).send({ message: 'Unknown input' });
    try {
      await viewerInput(body);
    } catch (err) {
      return reply.status(422).send({ message: (err as Error).message });
    }
    return { ok: true };
  });

  // ── The operator's decisions ──
  //
  // On a WhatsApp thread the resumed reply has nowhere to go by itself, so it
  // is relayed to the chat the confirmation came from — the operator on the
  // phone sees the outcome whether they answered there or here.
  async function relayIfWhatsApp(threadId: string) {
    const thread = await fastify.prisma.agentThread.findUnique({ where: { id: threadId }, select: { kind: true, chatKey: true } });
    if (thread?.kind !== 'whatsapp' || !thread.chatKey) return;
    const text = await relay(threadId, await operatorDirectory(fastify));
    try {
      await sendWhatsAppMessage(targetFromChatKey(thread.chatKey), text);
    } catch (err) {
      fastify.log.error({ err, threadId }, 'could not relay a dashboard decision to WhatsApp');
    }
  }

  fastify.post<{ Params: { id: string } }>('/actions/:id/approve', async (request, reply) => {
    const actor = await webActor(request);
    const action = await fastify.prisma.agentAction.findUnique({ where: { id: request.params.id }, select: { threadId: true } });
    if (!action) return reply.status(404).send({ message: 'Action not found' });
    try {
      const view = await approveAction(fastify, request.params.id, webOptions(actor, action.threadId));
      void relayIfWhatsApp(action.threadId);
      return { action: view };
    } catch (err) {
      return fail(reply, err);
    }
  });

  fastify.post<{ Params: { id: string } }>('/actions/:id/decline', async (request, reply) => {
    const actor = await webActor(request);
    const action = await fastify.prisma.agentAction.findUnique({ where: { id: request.params.id }, select: { threadId: true } });
    if (!action) return reply.status(404).send({ message: 'Action not found' });
    const reason = String((request.body as Record<string, unknown> | undefined)?.reason ?? '').trim() || undefined;
    try {
      const view = await declineAction(fastify, request.params.id, webOptions(actor, action.threadId), reason);
      void relayIfWhatsApp(action.threadId);
      return { action: view };
    } catch (err) {
      return fail(reply, err);
    }
  });

  fastify.post<{ Params: { id: string } }>('/actions/:id/undo', async (request, reply) => {
    const actor = await webActor(request);
    const action = await fastify.prisma.agentAction.findUnique({ where: { id: request.params.id }, select: { threadId: true } });
    if (!action) return reply.status(404).send({ message: 'Action not found' });
    try {
      return await undoAction(fastify, request.params.id, webOptions(actor, action.threadId));
    } catch (err) {
      return fail(reply, err);
    }
  });

  // ── Memory ──
  //
  // The directory the assistant reads and writes, readable and editable here.
  // Nothing it knows about how to work with you is hidden from you; an admin's
  // edit is attributed to them like any other write.
  fastify.get('/memory', async () => ({
    files: (await listMemory(fastify.prisma)).map((f) => ({ ...f, updatedAt: f.updatedAt.toISOString() })),
  }));

  fastify.get<{ Params: { '*': string } }>('/memory/*', async (request, reply) => {
    const path = decodeURIComponent(request.params['*']);
    const file = await readMemory(fastify.prisma, path);
    if (!file) return reply.status(404).send({ message: 'No such memory file' });
    return { path, content: file.content, updatedBy: file.updatedBy, updatedAt: file.updatedAt.toISOString() };
  });

  fastify.put<{ Params: { '*': string } }>('/memory/*', async (request, reply) => {
    const path = decodeURIComponent(request.params['*']);
    const content = (request.body as Record<string, unknown> | undefined)?.content;
    if (typeof content !== 'string') return reply.status(400).send({ message: 'Send { content }' });
    const actor = await webActor(request);
    try {
      const r = await writeMemory(fastify.prisma, path, content, actor.name);
      return { path: r.path, chars: r.chars };
    } catch (err) {
      return reply.status(400).send({ message: err instanceof Error ? err.message : String(err) });
    }
  });

  fastify.delete<{ Params: { '*': string } }>('/memory/*', async (request, reply) => {
    const path = decodeURIComponent(request.params['*']);
    const r = await deleteMemory(fastify.prisma, path);
    if (!r.deleted) return reply.status(404).send({ message: 'No such memory file' });
    return { ok: true };
  });

  // ── Model ──
  //
  // Which model answers, which one takes over when it fails, and how much it
  // thinks. Stored in settings; the environment is the fallback.
  fastify.get('/settings', async () => ({
    settings: await agentModelSettings(fastify),
    models: AGENT_MODELS,
    efforts: EFFORTS,
  }));

  fastify.put('/settings', async (request, reply) => {
    const body = (request.body ?? {}) as Partial<{ model: string; escalationModel: string | null; effort: string }>;
    try {
      return { settings: await saveAgentModelSettings(fastify, body) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // ── Order notice ──
  //
  // Both notices as they would read for real orders — the latest manual
  // order as "placed", the latest paid order as "paid" — and a test send of
  // the latest order's notice as it stands, to whoever is switched on, so the
  // routine is checked before the first real order arrives at 2am.
  fastify.get('/order-notify/preview', async () => {
    const [placed, paid] = await Promise.all([latestOrderFor(fastify, 'created'), latestOrderFor(fastify, 'paid')]);
    return {
      placed: placed ? await orderNoticeText(fastify, placed.id, 'created') : null,
      paid: paid ? await orderNoticeText(fastify, paid.id, 'paid') : null,
    };
  });

  fastify.post('/order-notify/test', async (_request, reply) => {
    const result = await testOrderNotice(fastify);
    if (result.skipped === 'no-order') return reply.status(404).send({ message: 'No order to send a notice for' });
    return result;
  });

  // ── Month-end wrap ──
  //
  // The wrap for any month (default: this month so far) as it would be sent,
  // and a send of it to whoever is switched on — so the routine can be
  // checked, and a month re-sent, without waiting for the 1st.
  const monthOf = (q: unknown) => {
    const m = (q as { month?: string } | undefined)?.month;
    return typeof m === 'string' && m ? m : currentMonth();
  };
  fastify.get('/month-end/preview', async (request, reply) => {
    try {
      return { text: monthEndText(await computeMonthEnd(fastify, monthOf(request.query))) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  fastify.post('/month-end/send', async (request, reply) => {
    try {
      return await sendMonthEnd(fastify, monthOf(request.body));
    } catch (err) {
      return fail(reply, err);
    }
  });

  // ── Housekeeping ──
  fastify.post('/reflect', async (request, reply) => {
    if (!(await brainConfigured(fastify))) return reply.status(503).send({ message: 'OpenRouter is not configured' });
    const actor = await webActor(request);
    return { threadId: await runReflection(fastify, actor) };
  });

  // Answers as soon as the brief's thread exists; the page opens it and
  // watches it being written, and the send happens when the run ends.
  fastify.post('/digest', async (request, reply) => {
    if (!(await brainConfigured(fastify))) return reply.status(503).send({ message: 'OpenRouter is not configured' });
    const actor = await webActor(request);
    const { threadId, finished } = await startDigest(fastify, actor);
    void finished.catch((err) => fastify.log.error({ err, threadId }, 'morning brief failed'));
    return { threadId };
  });

  fastify.get('/tools', async () => {
    const offered = new Set(toolsFor(true).map((t) => t.name));
    return {
      tools: ALL_TOOLS.map((t) => ({ name: t.name, tier: tierOf(t), description: t.description, undoable: !!t.undo, offered: offered.has(t.name) })),
    };
  });

}
