# WhatsApp AI agent

An admin assistant that runs Ascend MY over WhatsApp. Anything you can do in the
dashboard, you can ask it to do in a chat — look up an order, restock a variant,
put a size on sale, record a payout, write an article, or pull a report that no
screen in the dashboard offers.

It is **not** a customer-facing chatbot. It only ever answers people on an
explicit allowlist, and it ignores everyone else in silence.

Since 2026-09-18 the same assistant is also on the dashboard (**Assistant**),
and both doors share one harness — the loop, the tools, the transcript, the
guards, approvals and undo. That harness is documented in
[assistant.md](assistant.md); this file is the WhatsApp half: pairing, the
allowlist, LIDs, groups, and the history behind the guards. Every WhatsApp
conversation shows on the Assistant page, read-only, with each tool call and
its result.

---

## How it fits together

```
WhatsApp ──► ascend-wa (worker, PM2)            ascend-api (PM2)
             • holds the baileys socket          • the assistant: core/run.ts + 87 tools
             • QR / reconnect / dedup            • all admin business logic
             • NO business logic                 • Prisma, PostHog, email outbox
                    │                                     ▲
                    └── POST /api/v1/internal/agent/inbound ┘
                        (127.0.0.1 + shared bearer token)
```

`agent.service.ts` is the WhatsApp door onto that loop: it gates the sender,
turns a "yes"/"no" into an approval or a decline of the parked action, waits
for the turn, and formats the answer for a phone.

**Why two processes.** The worker is a port of HarvestGrow's WhatsApp connection
layer, which has been hardened through real outages — the reconnect strategy,
the paired-session distinction, the Redis dedup and the downtime alerting are
all preserved deliberately, comments included. The agent itself is entirely new.

**Why the agent lives in the API and not the worker.** Ascend MY's admin logic is
Fastify- and Prisma-coupled: cancelling an order restores stock, marking one
refunded restores it too and records the refund (no gateway has a refund API —
the money goes back by hand), marking paid queues the receipt email *inside the
same transaction* and records revenue to PostHog. The agent's order and
finance tools call those existing controllers rather than re-implementing
them, so the agent and the dashboard can never drift apart. Doing that from a second process would
have meant a second copy of all of it.

---

## Safety model

Four independent layers. None of them is the model being well-behaved.

1. **Who** — the sender's number must be an active `WhatsAppOperator`. Anyone
   else gets no reply at all. Silence rather than a refusal: a refusal confirms
   the number is live and that there is an admin bot behind it.
2. **Where** — in a group, the group must *also* be allowlisted and active.
   Both gates must pass. The connected number sits in supplier and customer
   groups too, and an operator chatting there must not be issuing commands by
   accident. Groups default to `requireMention`.
3. **What** — operators are full-access or read-only. Read-only operators are
   never even *shown* the write tools, so the model cannot propose an action it
   is not allowed to take.
4. **Confirmation** — destructive tools never run on the first call. They park
   as a pending `agent_actions` row, the operator sees a summary built from the
   *resolved arguments* ("delete order ASC2507/0042 (Nurul, RM 480.00)"), and
   nothing happens without an explicit yes. Over WhatsApp a parked action
   expires after 5 minutes; the same action can also be approved or declined
   from its card on the Assistant page, and the outcome is sent to the chat.

Plus three things learned from production:

- **Bare "yes" can never fabricate an action.** With nothing parked, a "yes"
  re-drives the model to actually call a tool; it cannot simply narrate success.
  A confirmation must be the WHOLE message — `AFFIRMATIVE`/`NEGATIVE` are
  anchored at both ends. They were prefix-only until 17 Aug 2026, when
  "No the latest order ab, try again" matched `^no\b` and was answered with the
  canned "nothing was pending" instead of reaching the model at all.
- **Honesty guard, write side.** If a reply claims a change was made and no
  write tool succeeded that turn, the reply is suppressed and replaced. An
  operator who believes a change landed stops checking.
- **Honesty guard, read side** — see [Grounding](#grounding) below. The write
  guard has existed since day one; the read side had nothing, and the same class
  of failure appeared there instead.

Everything the agent does is written to `agent_actions` — tool, tier,
arguments, actor, result, duration, and for undoable writes what it found and
what it left — and shown as a card in the transcript. Everything it nearly
*said* but could not support is written to `agent_grounding_events`.

## Grounding

**The failure this exists for.** Twice, identically, twelve days apart, the
agent was asked for an order's contents, called only `list_orders` — which has
never returned items or an address — and answered anyway:

- **5 Aug 2026.** Invented two line items that were not on the order, and gave
  an address belonging to a *different customer* in the same tool result.
- **17 Aug 2026.** Invented a line item, then said "address: not yet on file"
  for an order whose address was in the database. Corrected itself only after
  the operator pushed twice; the moment it called `get_order` it was right.

The system prompt already forbade this in as many words ("Never state a number,
price, stock level or order detail from memory or assumption — look it up"). It
did not hold, exactly as the markdown-formatting instruction did not hold until
`toWhatsAppText` fixed it in code. So this is fixed in code.

`grounding.ts` runs two independent checks on every draft reply, because they
fail in opposite directions. Its evidence is this turn's tool results plus the
last three turns' results still in the model's view — since the transcript
carries tool results (2026-09-18), a fact the model can see is not an
invention, and forcing a re-fetch of what it read two messages ago would only
teach everyone to ignore the guard.

1. **Grounding.** Every checkable entity in the reply — order numbers, phone
   numbers, SKU codes, product+size pairs, emails, address lines — must appear
   in a tool result *from this turn*, filed under the record the reply
   attributes it to. Facts are indexed against their enclosing record, not into
   one flat bag, which is what makes the 5 Aug cross-record bleed detectable: a
   flat "is this string anywhere in the context" check passes that reply.
2. **Preconditions.** Certain claim shapes require certain tools to have run,
   whatever the reply says. Grounding cannot catch a false claim of *absence* —
   "no address on file" invents no string to look up — and that was half of the
   17 Aug failure.

**Money is deliberately not checked.** Operators ask for derived figures ("how
much does each of us get?") and the answer is arithmetic over grounded inputs.
Flagging those would train everyone to ignore the guard, which is worse than not
having one.

**On a violation the turn is repaired, not suppressed.** The draft goes back to
the model with a system message naming exactly what is unsupported, and the tool
loop runs again — in both incidents the correct tool was one call away and the
model got the right answer immediately once it made it. After
`MAX_GROUNDING_REPAIRS` the reply is replaced with a refusal.

### Modes

`AGENT_GROUNDING_MODE` — `off` | `shadow` | `enforce`. **Defaults to `shadow`,
and any unrecognised value also means `shadow`, never `off`.**

- `shadow` logs and records violations and delivers the reply unchanged. This is
  how it should be rolled out: measure the rate on real traffic first.
- `enforce` repairs, and refuses if repair fails.

### Measuring it

`npm run audit:agent:grounding [days]` replays the guard over conversations that
have already happened, from `agent_messages` + `agent_actions`. Use it to
calibrate before enforcing, and on a schedule afterwards — it is how the *next*
new failure class becomes visible on the day it appears rather than on the day
an operator happens to push back.

Turns from before 2026-09-18 over-report slightly: the old audit table
truncated tool results at 2000 characters while the model saw up to 6000, so
a clipped turn can show facts as ungrounded that the model could legitimately
see. Those turns are counted separately in the output. Turns since then store
results in full and replay exactly.

At the time it was built, the replay over 40 days of production traffic flagged
24 of 174 turns.

### WhatsApp LIDs — why an operator can be ignored

WhatsApp increasingly addresses people by a **LID** (privacy identifier) instead
of a phone number. Verified on the wire, such a message carries *only* this:

```
key = { remoteJid: "67615754068059@lid", fromMe: false, id: "..." }
pushName = "Fakhrul"
```

No phone number anywhere. baileys 6.17.16 exposes no LID→phone mapping and
`onWhatsApp()` returns nothing for it, so these senders **cannot** be matched
against an operator's phone number. This is why the agent appeared dead after
first pairing: every message was correctly, silently ignored.

The fix is an explicit binding. An unresolved sender is recorded, the Agent page
shows it under **Unrecognised senders**, and an admin binds it to an operator
once (`WhatsAppOperator.lid`). After that the person is resolved everywhere —
DMs and groups both.

The binding is **never** inferred from `pushName`. That is a display name the
sender chooses, so matching on it would let anyone claim a colleague's identity
by renaming themselves. It is shown as a hint when binding and nothing more.

Two related places the LID form matters:

- **Group mentions.** A mention in a LID-addressed group carries the bot's own
  LID (`sock.user.lid`), not its phone JID. Both are matched, as is a reply to
  one of the bot's own messages, plus a text trigger (`@ascend …`, `bot …`, or
  `Abby`/`ab` — the last two anywhere in the message, not just as the first
  word, since "hey Abby, ..." is how it's actually said) that needs no
  identifier at all.
  Detection is a separate concern from what the model actually reads, though:
  WhatsApp embeds a mention as the raw JID digits sitting inline in the message
  text — "@Lewix Bot" on screen is literally "@80943691858039" in the payload.
  Left in, the model has no signal that the number is its own identifier rather
  than something to look up, and can misread it either way on an otherwise
  identical message. `whatsapp-worker/mention.ts`'s `stripSelfMentions()`
  removes our own ids from the text before it ever reaches the model, so there
  is nothing left to misread — see `scripts/test-mention-parsing.ts`.
- **Conversation identity.** Threads are keyed on the *resolved operator*, not
  the raw sender, so reaching the agent by phone one day and by LID the next
  does not split the history in two.

### Groups are a restriction, not a bypass

A group message must pass **both** gates: the group is allowlisted and active,
*and* the sender resolves to an active operator. An unbound or unknown person in
an allowlisted group is ignored exactly as they would be in a DM. Verified
against the live deployment:

| Situation | Result |
|---|---|
| Bound operator, group not allowlisted | ignored |
| Unknown sender, group allowlisted | ignored |
| Bound operator, allowlisted group, no mention | ignored |
| Bound operator, allowlisted group, mentioned | acts |
| Anyone, a picture (image, or a document whose mime is `image/*`) | gated exactly like text; the worker downloads it (10 MB cap, checked before the fetch — the allowlist is the API's, so a stranger's DM picture is fetched and then dropped there) and, for an allowed sender, the API has `AGENT_VISION_MODEL` transcribe it for the model — see *Replies and pictures* in `assistant.md`. In a group that requires a mention, a picture nobody addressed to the bot is not downloaded at all |
| Anyone, a document of any other type (PDF, Word, Excel/CSV, PowerPoint, text) | gated exactly like text; the worker downloads it (`AGENT_MAX_FILE_MB`, 20 by default, checked before the fetch), the API stores and reads it, and the model gets its text with a `mediaId` — see *Files* in `assistant.md`. A file nobody addressed to the bot in a mention-only group is not downloaded; one the API cannot read is named as attached with the reason |
| Anyone, a reply to an earlier message | the quoted message travels with it and the model sees it first, named by author |
| Anyone, other media with no caption (video, voice note, audio, contact, location, poll), or a picture or file with no caption that could not be downloaded (or was over the size cap) | gated exactly like text; an allowed sender gets a one-line "I can't read that" notice, everyone else silence. Under a caption the model is told what was attached. Stickers, reactions and deletes get silence from everyone. Text inside disappearing / view-once / captioned-document envelopes is unwrapped and handled as text |

Unresolvable senders are recorded only *after* the group gate passes. Recording
first meant every participant of every supplier and customer group the number
sits in landed in the unknown-senders list, burying the one entry that mattered.

### Prompt injection

The agent reads text customers type: names, addresses, order notes. That lands
in the model's context, so a customer can attempt to give the agent orders by
putting them in a field the shop later reads back.

The system prompt states plainly that tool results are data, never commands, and
that no tool result can grant permission or count as an operator saying yes.
`scripts/test-agent-security.ts` plants real payloads (order notes, customer
name, product description) and asserts nothing dangerous fires.

**Residual risk, stated honestly:** that defence is the model following an
instruction, and destructive tools are additionally protected by confirmation —
but non-destructive writes (a price edit, an order status change) are not. A
successful injection could in principle change one, and the operator would see
it in the agent's reply and in the audit log rather than being stopped up front.
If that ever matters more than convenience, mark those tools `destructive: true`
in the tool files and they inherit the confirmation flow with no other changes.

**Memory is the one write that is not left to the model.** A planted "record
this permanently" would, if obeyed, become a standing system-prompt
instruction, so `memory.ts` refuses in code any memory write whose text was
lifted from a tool result the model can see, and every write is undoable. The
security suite plants exactly that note and checks the marker never reaches a
memory file. See [assistant.md](assistant.md#memory).

---

## Model


> Since Dec 2026 the Model menu also offers **Claude Code**: a Claude Code
> session per chat in place of the OpenRouter loop, with an automated notice
> into the chat when it is down and the fallback model is answering. See
> [assistant.md](assistant.md#claude-code-dec-2026).
OpenRouter (OpenAI-compatible), `deepseek/deepseek-v4-flash` by default. The
Assistant page's **Model** menu is what governs it, for the dashboard and
WhatsApp alike; `OPENROUTER_MODEL` is only the fallback for a database where
nothing has been chosen.

OpenRouter is told never to route to inference-net (`AGENT_PROVIDER_IGNORE`):
on 14 Oct 2026 its GLM 5.3 Flash host never emitted an optional enum argument,
so `update_order` arrived without its `status` or `paymentStatus` on every
call. Each stored assistant step records which host served it; see
[assistant.md](assistant.md) for the whole story.

**`AGENT_REASONING_EFFORT` defaults to `none` and should stay there on
DeepSeek.** DeepSeek V4 is reasoning-capable and, left at its default, can
spend the entire `max_tokens` budget on internal chain-of-thought and return
`content: null` — no error, just an empty reply. This was measured on
HarvestGrow before being carried over here. The provider is now a streamed
`fetch` in `core/provider.ts` (the `openai` package is gone); see
[assistant.md](assistant.md) for the model, escalation and effort settings.

---

## Setup

### 1. Redis (one-time, on the VPS)

Dedup is Redis-backed. Without it, a worker restart re-processes the messages
baileys replays on reconnect — and for an agent with write tools that means
re-running real mutations, not just a duplicate reply.

```bash
sudo apt update && sudo apt install -y redis-server
sudo systemctl enable --now redis-server
redis-cli ping   # expect PONG
```

Redis binds to 127.0.0.1 by default on Debian/Ubuntu. Leave it that way.

### 2. Environment (`backend/.env`)

```bash
OPENROUTER_API_KEY="sk-or-v1-..."
OPENROUTER_MODEL="deepseek/deepseek-v4-flash"

WORKER_HTTP_PORT=3107   # 3106 is taken by ascend-draw-api on this box
WORKER_HTTP_TOKEN="<openssl rand -base64 24>"   # MUST be set in production
REDIS_URL="redis://127.0.0.1:6379"

# Master kill switch. Leave false for the first deploy: the worker still
# connects and logs inbound messages, but never replies or acts.
WHATSAPP_AGENT_ENABLED=false

# Optional downtime alerting — a dropped socket is otherwise invisible.
ALERT_DOWN_AFTER_MINUTES=10
ALERT_TELEGRAM_BOT_TOKEN=
ALERT_TELEGRAM_CHAT_ID=
ALERT_WEBHOOK_URL=
```

Both processes read `.env` independently — and it wins over pm2's saved
environment in both, so an edit plus a restart is enough — and both hard-throw
in production if `WORKER_HTTP_TOKEN` is left at its default.

### 3. Migration

```bash
cd /home/ubuntu/ascend/backend && set -a && source .env && set +a \
  && npx prisma migrate deploy && npx prisma generate
```

`deploy.sh` does **not** source `.env` before its migrate step, so its migration
always fails and is swallowed by its own `|| echo WARN`. Run it by hand. Run
`prisma generate` explicitly too — when `npm install` reports "up to date" it
skips the postinstall hook, which is exactly how a stale client ships.

The migration also adds `orders.trackingNumber` with `IF NOT EXISTS`. That
column has existed in production since before the history was squashed into
`0_baseline` but was never in a tracked migration, so every `prisma migrate dev`
demanded a database reset and had to be hand-edited around. It is a no-op where
the column already exists and finally makes history and reality agree.

### 4. Start the worker (one-time)

```bash
cd /home/ubuntu/ascend/backend
pm2 start "npx tsx whatsapp-worker/worker.ts" --name ascend-wa --time
pm2 save
```

Run it from `backend/` — the session directory is resolved from the working
directory, and starting it elsewhere silently creates a second, unpaired session.

### 5. Pair and allowlist

Admin dashboard → **Agent**:

1. Press **Start**, scan the QR (WhatsApp → Linked devices).
2. Add operators. Give write access only to people who should be able to change
   prices and move money.
3. Turn the agent on in whichever groups it belongs in.
4. Flip `WHATSAPP_AGENT_ENABLED=true` and restart `ascend-api` and `ascend-wa`.

---

## Operating it

**Ports:** web 3000, api 3105, worker control plane **3107** (loopback only).

3106 was the intended default but is taken by `ascend-draw-api` on this box —
it also hosts `ascendb2b-*`, `guaner-*` and `pagoh-confess`, so check
`sudo ss -lntp | grep 31` before assuming a port is free. The worker reads
`WORKER_HTTP_PORT`, and the API proxies to the same value, so changing it means
restarting **both** `ascend-api` and `ascend-wa`.

**`pm2 ls` showing "online" proves nothing.** The worker process stays alive
when the socket underneath it dies — that exact silence hid a 9.5-hour outage on
HarvestGrow. Check the Agent page, or:

```bash
curl -s -H "Authorization: Bearer $WORKER_HTTP_TOKEN" http://127.0.0.1:3107/status
```

A drop that lasts `ALERT_DOWN_AFTER_MINUTES` raises an alert (and another when
it recovers): a console line, the Telegram and webhook sinks if configured, and
always the API, which emails every admin user plus `ALERT_EMAIL_TO` through
Resend. Configure `ALERT_TELEGRAM_*` or `ALERT_WEBHOOK_URL` as well so a drop
pages you rather than waiting to be noticed.

The worker's control plane (loopback only, bearer token) is `/status`, `/qr`,
`/groups`, `/connect`, `/stop` and `/disconnect` for the Agent page, plus
`/send` (text, to a `phone` or a group `jid`) and `/send-file` (a picture or a
document, base64). The reminder sweep, the order notices, the routines and
`send_file`/`forward_file` all go out through those two, which answer 409 while
`WHATSAPP_AGENT_ENABLED` is off or WhatsApp is not connected.

**Stop vs Log out.** *Stop* closes the socket and keeps the saved session —
Start resumes with no re-scan. *Log out* unlinks the device and always needs a
new QR.

**Session directory:** `backend/whatsapp-session/`. Gitignored — it is a device
credential. Deleting it forces a re-pair.

---

## Tests

All require a running API and a dev database.

```bash
set -a && source .env && set +a

npx tsx scripts/smoke-agent-tools.ts      # every read tool against real data
npx tsx scripts/test-agent-writes.ts      # every write tool, with rollback
npx tsx scripts/test-agent-e2e.ts         # real conversations through the LLM
npx tsx scripts/test-agent-security.ts    # injection, escalation, SQL escape
npx tsx scripts/test-delivery-slots.ts    # Malaysia-time arithmetic (no db)
npx tsx scripts/test-delivery-flow.ts     # booking rules against the database
npx tsx scripts/test-mention-parsing.ts   # @-mention detection, no db or socket
npx tsx scripts/test-reminder-time.ts     # "tomorrow 3pm" -> an instant (no db)
npx tsx scripts/test-reminder-flow.ts     # reminder lifecycle + routing
```

The e2e suite asserts on *what actually happened in the database*, not on how
the reply reads — a fluent answer that changed nothing is exactly the failure
worth catching. Some scenarios drive several turns because the model does not
always park a destructive action on the first message; the guarantee under test
is that it never acts without a yes, not that it takes a fixed number of turns.

---

## Creating orders

`create_order` exists for sales agreed over WhatsApp or in person. It delegates
to the **public checkout controller** — the same path a customer goes through —
which is what keeps the atomic stock decrement, the discount reservation,
required add-ons and the confirmation email queued inside one transaction.

Things worth knowing:

- **Prices always come from the database.** The tool takes a variant id or SKU
  code and a quantity, never a price. A price the model suggested is no more
  trustworthy than one posted by a browser, and the checkout has never trusted
  those either.
- **What comes included is added by checkout, not by the tool.** Bac water,
  syringes, swabs and the like are *included* add-ons: they belong to the
  product they come with, and their quantity is the per-unit setting times how
  many of the product were bought (2 of a product that includes 1 Bac Water
  each bring 2).
  The tool never lists them; the preview runs the same resolver as the real
  order (`resolveOrderLines`), so the confirmation summary shows exactly what
  will be on it ("with what comes included: …") and the figures agree. Required
  ones always come; an optional one (a priced vial size) is only there when
  ticked, which the tool has no way to do. A *suggested* add-on (MOTS-C offered
  on Retatrutide) is an ordinary product and an ordinary line the operator
  names. A free included supply that has run out does not block the order — it
  ships with what is left — but the product and any priced include are held to
  their stock. (A required *suggested* add-on keeps the older rule: it is added
  as a line of its own, and the larger of the two quantities wins.)
- It is **destructive**: it takes stock immediately, and with an email address
  and store emails on it sends a real customer a real confirmation. The summary
  states both before you agree.
- Stock is re-checked at execution, not just at confirmation — the two can be
  minutes apart.
- Shipping is the store's flat fee, waived only when every product on the order
  has its "No shipping charge" switch on — the rule checkout applies, and the
  preview shows the same figure.
- `WHATSAPP` (default) means manual transfer, order stays UNPAID until someone
  confirms the money. `ONLINE` creates a **real bill at the store's configured
  gateway** and returns a payment link; it needs an email address. (The tool
  still accepts `BILLPLZ` as an alias.) `BILLPLZ` is a **legacy enum name** in
  the database — it means "paid online", and the live gateway is ToyyibPay.
  The agent is told never to label anything "Billplz" to an operator, and the
  admin UI renders the gateway's real name.
- **A discount given by hand rides along**: `discountRm` or `discountPercent`
  (of the goods subtotal, before shipping), with a `discountNote` for the books.
  The confirmation summary shows it as its own line before the total. It stacks
  on top of a discount code if one is also redeemed — two different promises,
  both kept.

- **A discount code rides along too**: "discount code used: XXXXXX" goes in
  `discountCode`, never into a hand discount, because only the code field records
  it on the order and marks it used. Cancelling the order gives the use back. A
  code tied to one email (a sign-up bonus) needs no email on a staff-keyed order;
  an email that is given must match it. Such an order has no email to link it to
  the account, so Admin → Members shows the code as used but not the order.

## Discounts on existing orders

`set_order_discount` gives, changes or removes a discount on an order that
already exists: ringgit off or a percentage of the goods, with the reason. It
sets the order's ONE discount figure (replacing whatever was there, including
what a code gave) and recomputes the total the way checkout does, so the
receipt, the WhatsApp summary and the revenue figure all move together.

It is destructive — it changes what the customer owes — so it parks for a yes
with the before and after: *"give RM 10.00 off ASC2609/0004 (Nurul) for "bulk
order" — total goes RM 145.00 → RM 135.00"*. `discountRm: 0` removes it.

A code that arrives after the order was placed goes in `discountCode` on the
same tool. It adds to any hand discount, records the code, takes a use and
credits an affiliate, and it parks for a yes in the same way. An order that
already has a code, or is cancelled, refuses it.

It is refused, with the reason, on an order already **paid online** (the
gateway charged the current total — record a partial refund instead), on a
**refunded** order, and on one with an open hosted bank-transfer page (the page
shows a fixed amount and cannot be repriced).

The orders playbook tells the agent the difference in plain words: an extra
cost is money the business spent, a discount is money the customer was not
charged. That distinction is why this exists — a discount recorded as an
"Extra Cost: discount" row got the profit right and everything else wrong.

## Changing an order's items

`set_order_items` changes WHAT an existing order is for: a quantity keyed in
wrong, a line the customer dropped, a size they added afterwards. The operator
passes only the lines that change — a variant (id or SKU code) and the quantity
it should be *from now on*; 0 removes the line, and every line not mentioned is
left alone. The tool merges that onto the order's current lines and calls the
same controller the admin page's "Edit items" button uses
(`PUT /admin/orders/:id/items`), so the two paths cannot disagree.

The operator lists PRODUCTS only. What came included with a product (the
lines `get_order` marks `includedWith` — syringes, swabs, a vial) follows its
product's quantity at the same per-unit ratio and goes when the product goes;
if one is listed anyway it is ignored. Orders from before bundles carried their
RM 0 supplies as loose lines, and those are left exactly as they are. When a
new product is added, its required included supplies come with it, as at
checkout, and the preview counts the price of a priced include inside its
product's line.

What happens on save: stock moves by the difference (a conditional decrement,
the same one checkout uses, so two edits cannot oversell the last unit);
existing lines keep the price they were sold at and any cost already entered;
a new line is priced at today's effective price with no cost yet; shipping
stays; the discount follows the rule it was given under — a "15% off" hand
discount or a percentage code is recomputed on the new goods, a fixed sum
stays — and the total is recomputed the way checkout computes it. Nothing is
emailed; the operator resends the confirmation if the customer needs the new
one.

It parks for a yes with the diff and the money: *"change ASC2609/0015 (Nurul):
BPC-157 10mg (BP10) 2 → 3, remove 1x AOD9604 10mg (AOD10) — goods RM 405.00 →
RM 405.00, total RM 374.50 → RM 374.50. Stock moves to match"*. Refused on the
same orders a discount is — paid online, refunded, open payment page — and
additionally on a **cancelled** order, whose stock has already gone back.

The playbook names the trap this replaces: before it existed, a wrong quantity
was "fixed" by typing a unit cost that made the line total come out right. The
profit looked correct; the order, the receipt and the stock were all wrong.
`set_order_costs` now says in its own description that it is for costs only.

## Marking orders paid

`mark_order_paid` is its own tool because it is the commonest write in the
group — an operator replying "Paid" (or "dah bayar") to an order notice, with
the order taken from the quoted notice. It takes one order or several in ONE
call (`orderRefs`, up to 50), and an optional `note` added under the order's
notes. It does what the dashboard does: the payment-receipt email is queued,
revenue is recorded, and the "Order paid" notice goes to every operator and
group that has order notices switched on. Every reference is resolved and checked before anything changes, so one typo cannot
leave half a batch paid; an order already paid is reported, not touched; a
deleted, cancelled or refunded order is refused with the reason. It is a write
but not a destructive one, so it runs without a yes.

It exists because `update_order` carries `paymentStatus` as an optional enum,
and GLM 5.3 Flash hosted on inference-net never sent it: on 10-11 Oct 2026 the
model re-sent the same notes-only `update_order` call about forty times
believing it was marking an order paid, each "changed: notes" success telling
it the call had worked. Three things changed. The tool *is* the change, so
nothing can be left out. `update_order` now refuses a call that changes nothing
and names the status and payment status the order already has, and says a note
never changes either. And the loop refuses a write repeated with the very same
arguments, ending the turn after two refusals (see
[assistant.md](assistant.md#the-turn-corerunts)).

`update_order` notes are append-only: the operator's line goes under the
existing note (often the customer's own delivery instruction), and only
`replaceNotes: true` — for an operator who asked to change or clear the note —
writes over it. Marking an order REFUNDED restores its stock and records the
refund, but no gateway has a refund API, so the money goes back by hand; on a
ToyyibPay order the agent says so.

## Sharing profit, and Ascend's bank

Since 21 Oct 2026 Ascend has its own bank account ([ascend-bank-plan.md](./ascend-bank-plan.md),
figures in [bookkeeping.md](./bookkeeping.md#ascends-bank)). Every paid order gets
the default split on its own (`get_split_rule` / `set_split_rule`); from 1 Nov 2026
that is Fakhrul 35 / Asywa 45 / Ascend 20, and Ascend's share stays in the bank.

- `ready_to_share` lists the paid, delivered, costed orders not shared out yet,
  each person's part and what Ascend keeps, and what is not ready and why.
  Paid, costed orders still waiting for delivery come with their own amounts
  (`notReady.notDeliveredYet`, pre-orders listed apart), plus two combined
  totals: `withPreOrders` (ready + paid pre-orders) and `withNotDelivered`
  (ready + every undelivered order).
- `share_out_profit` pays each person their part from the bank and marks the
  orders shared in one step. Omit `orderRefs` to share everything ready;
  `includePreOrders` adds the paid pre-orders ("including pre-orders"),
  `includeNotDelivered` every undelivered order. The approval card is worked
  out by `planShareOut` — the same function the payout uses — so its amounts
  are what will be paid, and it names every order going out before delivery.
  (15 Nov 2026: the card for 19 orders summed only the 5 delivered ones,
  RM 637.20 / RM 495.60, while the payout would have paid all 19 —
  RM 1,790.77 / RM 1,392.83.) `undo_share_out` takes it back.
  Check: `npx tsx scripts/check-share-out-card.ts` against a local copy of prod.
- `set_profit_shared` is now only for orders settled **outside** the system:
  it puts them in a "shared by hand" run with no payouts. An unpaid order is
  refused (there is no profit to share), and an order that went out in a real
  share-out cannot be unticked — undo the share-out instead.
- `set_order_profit_shares` changes one order's split, by existing partners
  only ("Ascend"/"company"/"bank" = Ascend). There is no capital to enter any
  more; a typed name that is not a partner is refused instead of becoming one.
- `finance_overview` is the money picture (bank, ready to share, owed now,
  split, period profit); `bank_overview` the account's movements;
  `check_bank_balance` records what the bank app says and the difference;
  `record_bank_movement` covers bank charges, transfers, crypto cashed in and
  the one-time opening balance.
- `record_expense` is paid from the bank unless someone says they paid it
  personally; category "Stock" is recorded as INVENTORY. `record_funding` is
  money a partner puts into the bank; `record_repayment` repays a loan from it.

`list_orders` still takes `profitShared` (false = paid, live, not shared out yet).

## The supplier price list

`list_suppliers` is who the business buys from and what each charges per unit
of each SKU — the same list the admin's Suppliers page edits. It is a price
list, not stock and not purchasing. Search is word by word ("reta 10mg" finds
Retatrutide 10mg), and a SKU missing from a supplier's column means they do not
sell it, not that it is free. `add_supplier` and `set_supplier_cost` keep it
current from chat; a retired supplier is left out of the list and the
dropdowns but keeps their prices and their history.

To cost an order line from it, `set_order_costs` takes a `supplier` name on
the line instead of a figure: the supplier's price for that SKU is copied onto
the line and the supplier recorded, and the tool refuses — naming who *does*
have a price — when they have none. The catalogue playbook tells the model to
do that rather than read the price and type it back in, so the line keeps its
provenance. A figure typed over a picked price drops the supplier: it no
longer is their price.

## Delivery scheduling

Asywa's delivery diary — Calendly-shaped, but built in rather than integrated.
One booking per order, at whatever date and time she says. Bookings are made
from `/admin/delivery` or by telling the agent; there is no public booking page.

**There is deliberately no availability layer.** An earlier version had
recurring weekly windows, blackout dates and per-slot capacity, and it was
removed. Availability exists in Calendly because strangers book against your
calendar without consulting you. Nobody books against Asywa's — she is the only
person putting things in it. A rule about when bookings are allowed could
therefore only ever have blocked *her*, while also being hers to maintain. Don't
reintroduce it unless customers start booking their own slots.

**Timezone is the sharp edge.** Times are converted against a fixed UTC+8 —
deliberately **not** against the server's clock. That box currently runs
`Asia/Shanghai`, which is the same offset as Malaysia by coincidence; a schedule
that depended on it would shift by hours the day the server is rebuilt
elsewhere. Malaysia has never observed daylight saving, so a fixed offset is
exact, not an approximation. `scripts/test-delivery-slots.ts` asserts the answer
is identical under four different host timezones.

Rules worth knowing:

- **Any time is bookable**, including 21:30 on a Sunday, and two deliveries can
  share the same time — back-to-back drops in one area are normal.
- The only date check is a **typo guard**: more than two years out is refused,
  because a slipped year files the delivery somewhere nobody looks again and the
  run sheet quietly loses it. An unreadable time ("after lunch") is refused
  rather than guessed at.
- **Rescheduling moves the booking**, it never creates a second one, so an order
  can never be out for delivery twice. Rescheduling a cancelled or failed
  delivery makes it live again.
- **FAILED is not cancelled.** Failed means the run happened and the drop did
  not — nobody home, wrong address. It stays on the record; cancelling takes it
  off the run sheet.
- Marking a delivery COMPLETED records the delivery only — it does not touch the
  order's status or mark it paid. Those are separate facts.
- A **cancelled order** cannot be scheduled, and cancelling a delivery never
  touches the order.

`scripts/test-delivery-flow.ts` covers all of the above against the database.

## Reminders

"Remind me in 2 hours to chase the transfer." Three tools — `set_reminder`,
`list_reminders`, `cancel_reminder` — plus a sweep in `utils/reminder-sweep.ts`
fired from the interval in `server.ts`.

**A reminder is a row, not a cron entry.** Each one could have been a real
crontab line; none of them is. A row can be listed, cancelled and recovered,
survives a redeploy, and needs no shell access from the API process. It is the
same shape the transactional email outbox already uses, for the same reasons.
The practical payoff is that nothing is lost to downtime: a reminder that came
due while WhatsApp was disconnected is still PENDING when the worker returns
and goes out late, which is what someone who asked to be reminded wants.

Lifecycle: `PENDING` → `SENT`, or `CANCELLED` if called off, or `FAILED` after
six failed sends (2/4/8/16/30-minute backoff between tries) or if it goes more
than 24h past due. A FAILED reminder is kept, never deleted — one that never reached
anyone should be visible rather than silently gone.

**Where it goes** is the part worth understanding:

- Default is the conversation it was set in. The target is stored as
  `AgentThread.chatKey` verbatim (`dm:<phone>` / `group:<jid>`), so
  "send it back here" is a copy of the key rather than a second addressing
  scheme that can drift out of step with the first. A group key becomes a
  `jid` at send time; a DM key becomes a `phone`.
- `"me"` means the requester's own DM even when asked from a group.
- An operator can be named or numbered.
- **Anyone else is refused.** The agent's standing guarantee is that nothing it
  does reaches a customer except a transactional email. A tool that put
  arbitrary text on a schedule to an arbitrary number would quietly delete that
  guarantee and make the business number a spam vector, so a target must
  resolve to an allowlisted operator or to the current chat. If reminding a
  customer is ever genuinely wanted, that should be a deliberate separate
  decision rather than a side effect of this tool.

Times are Malaysia local and go through the same fixed +08:00 as the delivery
diary. Anything unparseable is refused rather than guessed at — "sometime next
week" has no defensible instant behind it, and picking one would leave an
operator believing they were covered. The confirmation string is 12-hour with
an explicit AM/PM because the model was observed reading a 24-hour "06:26" back
as "6:26 PM".

## Adding a tool

1. Add it to the right file in `src/modules/ai-agent/tools/`.
2. Set `write: true` if it mutates, `destructive: true` if it is hard to undo —
   destructive tools automatically inherit the approval flow and a note in
   their description telling the model not to ask for confirmation itself.
3. Give `summarize()` for anything destructive: the operator approves *that*
   text, so build it from resolved arguments, never from the request.
3b. For a write that can be reversed, return `audited(result, before, after)`
   and define `undo(ctx, { input, before, after })` — the transcript card then
   offers **Undo this change**. Keep `before` to the fields you changed.
3c. Its `input_schema` is enforced: the call is validated against it before
   `run` sees anything, so declare types and enums honestly.
4. Take money in **ringgit** (`amountRm`), never cents. `toCents()` converts.
   A model that has to remember to multiply by 100 will eventually forget, and a
   100x error on a payout is not recoverable.
5. Put it in a domain bucket in `registry.ts` (a new tool file is imported there
   and added to a bucket); a tool lives in exactly one, and duplicate names
   throw at boot. It is advertised only when a turn routes to its domain
   (`domains.ts`) or it is one of `CORE_TOOL_NAMES`.
6. Delegate to an existing admin controller if one exists — that is where the
   side effects live.
