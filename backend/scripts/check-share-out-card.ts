/**
 * The share-out approval card must say exactly what the payout pays.
 *
 * 15 Nov 2026: Asywa asked to include paid pre-orders; the card for 19 orders
 * summed only the 5 delivered ones (RM 637.20 / RM 495.60) while the payout
 * itself would have paid all 19. Runs against a COPY of prod, never prod:
 *
 *   DATABASE_URL in backend/.env → a local copy, then
 *   npx tsx scripts/check-share-out-card.ts ASC2611/0001 ASC2611/0002 …
 *
 * Writes one share-out and undoes it.
 */
import Fastify from 'fastify';
import prismaPlugin from '../src/plugins/prisma.js';
import { env } from '../src/config/env.js';
import { financeTools } from '../src/modules/ai-agent/tools/finance.tools.js';
import { validateToolInput } from '../src/modules/ai-agent/registry.js';

if (!/localhost|127\.0\.0\.1/.test(env.DATABASE_URL)) throw new Error('Refusing: DATABASE_URL is not local.');

const fastify: any = Fastify({ logger: false });
await fastify.register(prismaPlugin);
await fastify.ready();
const prisma = fastify.prisma;
const ctx: any = { fastify, prisma, actor: { name: 'check', phone: 'check', canWrite: true } };
const tool = (n: string) => financeTools.find((t) => t.name === n)!;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fail++;
};

const refs = process.argv.slice(2);
const ready: any = await tool('ready_to_share').run(ctx, {});
console.log('ready:', JSON.stringify(ready.totals));
console.log('not delivered:', JSON.stringify(ready.notReady.notDeliveredYet.totals), 'pre-orders', ready.notReady.notDeliveredYet.preOrders.length);
console.log('with not delivered:', JSON.stringify(ready.withNotDelivered));

const cents = (xs: any[], name: string) => xs.find((x) => x.name === name)?.amount.cents ?? 0;
for (const name of ['Asywa', 'Fakhrul']) {
  check(`withNotDelivered = ready + not delivered for ${name}`,
    cents(ready.withNotDelivered.payTo, name) === cents(ready.totals.payTo, name) + cents(ready.notReady.notDeliveredYet.totals.payTo, name));
}

const share = tool('share_out_profit');
const plain = await share.summarize!(ctx, {});
console.log('card (ready only):', plain);
check('ready-only card names nothing undelivered', !/not delivered yet/.test(plain));

const all = await share.summarize!(ctx, { includeNotDelivered: true });
console.log('card (includeNotDelivered):', all);
check('includeNotDelivered card counts every order', all.includes(`for ${ready.withNotDelivered.orders} orders`));

const pre = await share.summarize!(ctx, { includePreOrders: true });
console.log('card (includePreOrders):', pre);
check('includePreOrders card = withPreOrders', pre.includes(`for ${ready.withPreOrders.orders} orders`) && ready.withPreOrders.payTo.every((p: any) => pre.includes(`${p.name} ${p.amount.display}`)));
check('includePreOrders adds only pre-orders', !/ASC\d{4}\/\d{4}(?! pre-order)[,)]/.test(pre.split('not delivered yet')[1] ?? ''));
const asString = await share.summarize!(ctx, validateToolInput("share_out_profit", { orderRefs: JSON.stringify(refs.length ? refs : ["ASC2611/0001"]) }).value as any);
check('orderRefs sent as a JSON string still works', /for \d+ order/.test(asString));

const input = refs.length ? { orderRefs: refs, note: 'check' } : { includeNotDelivered: true, note: 'check' };
const card = await share.summarize!(ctx, input);
console.log('card (asked):', card);
const result: any = await share.run(ctx, input);
console.log('paid:', JSON.stringify(result.paid), 'kept', result.ascendKept.display);
for (const p of result.paid) check(`card shows what ${p.name} was paid`, card.includes(`${p.name} ${p.amount.display}`), p.amount.display);
check('card shows what Ascend kept', card.includes(`Ascend keeps ${result.ascendKept.display}`));

const after: any = await tool('ready_to_share').run(ctx, {});
check('shared orders left the queue', after.withNotDelivered.orders === ready.withNotDelivered.orders - result.orders);
await tool('undo_share_out').run(ctx, { shareOutId: result.shareOutId });
const back: any = await tool('ready_to_share').run(ctx, {});
check('undo puts them back', back.withNotDelivered.orders === ready.withNotDelivered.orders);

await fastify.close();
console.log(fail ? `${fail} FAILED` : 'all passed');
process.exit(fail ? 1 : 0);
