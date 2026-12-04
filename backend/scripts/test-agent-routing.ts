/**
 * Routing unit tests: which areas' tools a turn gets, and which answers settle
 * a parked action. No API, no model.
 *
 *   npx tsx scripts/test-agent-routing.ts
 *
 * The conversation below is the Ascend MY group on 4 Dec 2026, names and
 * contact details removed: Abby loaded the affiliate tools for "Theres a
 * previous application right", lost them on "Approve all 3", and spent eight
 * minutes calling order tools instead.
 */
import { routeTurn, type MessageContent } from '../src/modules/ai-agent/core/run.js';
import { AFFIRMATIVE, ALL_OF_THEM } from '../src/modules/ai-agent/agent.service.js';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++;
  else fail++;
  console.log(`   ${ok ? '\x1b[32mPASS' : '\x1b[31mFAIL'}\x1b[0m ${name}${!ok && detail ? ` — ${detail}` : ''}`);
}

type Row = { role: string; content: MessageContent };
const op = (text: string, quoted?: string): Row => ({ role: 'user', content: { text, sender: 'Op', ...(quoted ? { quoted: { from: 'you', text: quoted } } : {}) } });
const calls = (...c: [string, unknown?][]): Row => ({ role: 'assistant', content: { toolCalls: c.map(([name, input], i) => ({ id: `c${i}`, name, input: input ?? {} })) } });
const said = (text: string): Row => ({ role: 'assistant', content: { text } });
const results = (...names: string[]): Row => ({ role: 'tool', content: { toolResults: names.map((name, i) => ({ id: `c${i}`, name, output: {}, isError: false, ms: 1 })) } });

const NOTICE = '🤝 *New affiliate application*\nA · 0120000000\na@example.test\nCode AA0001\n\nApprove in Admin → Affiliates.';
const LISTED = "Yes — A's isn't the only one waiting. 3 applications pending, all APPLIED, none approved yet:\n\n- A · AA0001\n- B · BB0002\n- C · CC0003\n\nWant me to approve any of them?";

const morning: Row[] = [
  op('Ab mark the 4 orders shipped'),
  calls(['update_order', { orderRef: 'ASC2612/0001' }]),
  results('update_order'),
  said('Done ✅'),
  op('Theres a previous application right', NOTICE),
  calls(['load_context', { areas: ['affiliates'] }]),
  results('load_context'),
  calls(['list_affiliates', {}]),
  results('list_affiliates'),
  said(LISTED),
];

console.log('\n── routing');
{
  const d = routeTurn([...morning, op('Approve all 3', LISTED)]);
  check('"Approve all 3" after Abby loaded affiliates keeps the affiliate tools', d.has('affiliates'), [...d].join(','));
}
{
  // Without the quote: the area Abby worked in still holds.
  const d = routeTurn([...morning, op('Approve all 3')]);
  check('…also when the reply quotes nothing', d.has('affiliates'), [...d].join(','));
}
{
  // The notice itself carries the subject: replying to it routes there even
  // before Abby has touched anything.
  const d = routeTurn([op('Theres a previous application right', NOTICE)]);
  check('replying to an "affiliate application" notice routes to affiliates', d.has('affiliates'), [...d].join(','));
}
{
  // Three newer operator messages on something else and the area lets go.
  const later = [...morning, op('Approve all 3', LISTED), calls(['set_affiliate', { code: 'AA0001' }]), results('set_affiliate'), op('stock on bpc'), op('and reta'), op('ok what about glow')];
  const d = routeTurn(later);
  check('an area falls away once the operator has moved on', !d.has('affiliates'), [...d].join(','));
}
{
  // Core tools are always on — using one is no reason to hold its area.
  const without = routeTurn([op('hi'), said('…'), op('thanks')]);
  const d = routeTurn([op('hi'), calls(['list_orders', {}]), results('list_orders'), said('…'), op('thanks')]);
  check('a core tool does not hold its area', [...d].join(',') === [...without].join(','), `${[...d]} vs ${[...without]}`);
}
{
  const d = routeTurn([op('x'), calls(['load_context', { areas: ['nonsense', 'finance'] }]), results('load_context'), said('…'), op('go on')]);
  check('load_context areas hold; unknown names are ignored', d.has('finance') && !(d as Set<string>).has('nonsense'), [...d].join(','));
}

console.log('\n── answering a parked action');
const yesAll = (t: string) => AFFIRMATIVE.test(t) || (ALL_OF_THEM.test(t) && !t.includes('?'));
for (const t of ['Just fucking approve all', 'approve all', 'Approve all 3', 'approve them', 'Approve', 'approved', 'yes to all', 'just do it', 'luluskan semua'])
  check(`"${t}" approves`, yesAll(t));
for (const t of ['Approve all 3?', 'which ones should I approve', 'do all today\'s orders', 'Details on him?', 'approve the payout for AA0001 tomorrow'])
  check(`"${t}" is not an answer`, !yesAll(t));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
