import { z } from 'zod';
import dotenv from 'dotenv';

// .env is the source of truth and must win over the process environment. pm2
// snapshots env at first start and re-applies it on every restart, and plain
// dotenv never overrides a variable that is already set — so an edited .env
// was silently ignored. On 2026-10-19 that kept live on stale sandbox Billplz
// keys after the live ones were written to .env.
dotenv.config({ override: true });

// z.coerce.boolean() is WRONG for string env vars: Boolean("false") === true,
// so any non-empty value (incl. "false") becomes true. Parse the string instead.
const envBool = (def: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .default(def)
    .transform((v) => (typeof v === 'boolean' ? v : ['true', '1', 'yes'].includes(v.trim().toLowerCase())));

const envSchema = z.object({
  DATABASE_URL: z.string(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  PORT: z.coerce.number().default(3105),
  HOST: z.string().default('0.0.0.0'),
  FRONTEND_URL: z.string().default('http://localhost:3000'),
  CORS_ORIGINS: z.string().default(''),
  // In production, nginx proxies the ENTIRE /api/ prefix on FRONTEND_URL's
  // public domain to this backend — so a request to `${FRONTEND_URL}/api/revalidate`
  // never reaches the Next.js server at all, it loops back here as a 404.
  // This must point directly at the Next.js process's own internal port,
  // bypassing nginx. Falls back to FRONTEND_URL for local dev, where the
  // frontend dev server IS already reachable directly (no nginx in front).
  FRONTEND_INTERNAL_URL: z.string().optional(),
  // Ascend Affiliate's own host, for links in the affiliate emails. Defaults to
  // the subdomain, or the /affiliate pages on FRONTEND_URL when that is local.
  AFFILIATE_URL: z.string().optional(),
  // Origin the EMAIL templates point their images at. Defaults to the live
  // site, which is the only correct answer for real mail: a client rendering
  // an email has no origin to resolve a relative path against, so every asset
  // URL has to be absolute and public.
  //
  // The cost of that is local development, where the admin's Template Preview
  // renders the real template and therefore fetches every image from
  // production — so any asset added but not yet deployed shows as a broken
  // box, and it looks like the template is wrong when it is only undeployed.
  // Point this at the frontend dev server (http://localhost:3099) to preview
  // against local assets; it proxies /uploads to this backend, so one origin
  // covers both images and product photos, exactly as nginx does in prod.
  //
  // Leave it UNSET in production. If it is ever set there, real customers get
  // emails full of unreachable image URLs.
  EMAIL_ASSET_BASE_URL: z.string().optional(),
  // Shared with the frontend's /api/revalidate route. Optional so a missing
  // secret degrades to "storefront stays cached until the next full deploy
  // or the 1hr window elapses" rather than crashing product saves.
  REVALIDATE_SECRET: z.string().optional(),
  WHATSAPP_NUMBER: z.string().default('601161092723'),
  BILLPLZ_API_KEY: z.string().optional(),
  BILLPLZ_COLLECTION_ID: z.string().optional(),
  BILLPLZ_SIGNATURE_KEY: z.string().optional(),
  BILLPLZ_SANDBOX: envBool(true),
  TOYYIBPAY_SECRET_KEY: z.string().optional(),
  TOYYIBPAY_CATEGORY_CODE: z.string().optional(),
  TOYYIBPAY_SANDBOX: envBool(true),
  // Offers DuitNow QR alongside FPX on the hosted bill page. On by default
  // because the account is approved for it and FPX-only is a dead end for
  // anyone without Malaysian online banking. Set to false to fall back to
  // FPX-only without a code change if the account ever loses approval —
  // createBill rejects enableDuitNowQR on a non-approved account.
  TOYYIBPAY_DUITNOW_QR: envBool(true),
  // Self-hosted BTCPay Server instance (Bitcoin / Lightning). No sandbox flag
  // like the fiat gateways above — there's no third party approving a
  // merchant account here, so getActiveGateway only needs to check that all
  // three are set, not guard against a leftover sandbox toggle in prod.
  BTCPAY_URL: z.string().optional(),
  BTCPAY_API_KEY: z.string().optional(),
  BTCPAY_STORE_ID: z.string().optional(),
  // Store settings -> Webhooks -> Add webhook -> https://ascendpeptides.my/api/v1/webhooks/btcpay
  // -> select "An invoice has been settled", "An invoice has expired", "An
  // invoice became invalid" -> copy the signing secret here.
  BTCPAY_WEBHOOK_SECRET: z.string().optional(),
  // Server-side analytics. This is the SAME project token the frontend uses
  // (PostHog project tokens are write-only, not a secret in the credential
  // sense) — but it lives here unprefixed because it must never be inlined
  // into the client bundle from this side. Absent key = analytics off.
  POSTHOG_API_KEY: z.string().optional(),
  // US to match the live project's region. A region mismatch does not error,
  // it silently drops events — keep in step with NEXT_PUBLIC_POSTHOG_HOST.
  POSTHOG_HOST: z.string().default('https://us.i.posthog.com'),
  POSTHOG_ENABLED: envBool(false),

  // ---- WhatsApp AI agent ----
  // The agent runs in its own PM2 process (whatsapp-worker/worker.ts) holding
  // the baileys socket; this API process only ever proxies to its localhost
  // control plane. Both read the same .env independently.
  WORKER_HTTP_PORT: z.coerce.number().default(3106),
  WORKER_HTTP_TOKEN: z.string().default('ascend-worker-token'),
  // Redis backs message dedup. Without it a worker restart re-processes the
  // messages baileys replays on reconnect — which for an agent with write
  // tools means re-running real mutations, not just a duplicate reply.
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  // Master kill-switch for ALL outbound WhatsApp traffic. Off by default so a
  // fresh deploy can pair the number and watch inbound traffic land before the
  // agent is allowed to speak (or act) in a real chat.
  WHATSAPP_AGENT_ENABLED: envBool(false),
  // OpenRouter (OpenAI-compatible). Absent key = agent disabled, worker still
  // connects and records inbound messages.
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_MODEL: z.string().default('deepseek/deepseek-v4-flash'),
  // Where a turn goes when the main model fails: a provider error is retried
  // here once, and two consecutive steps of schema-breaking tool calls hand
  // the turn over. Unset = no escalation, the error reaches the operator.
  OPENROUTER_ESCALATION_MODEL: z.string().optional(),
  // Visible reasoning for the assistant. 'none' matches what production ran
  // before the streamed harness: DeepSeek V4 with reasoning at its default
  // can spend the whole max_tokens budget thinking and hand back nothing
  // usable (verified on HarvestGrow with a 20-token budget). Raise it once
  // the budget is generous and the Thinking disclosure is wanted.
  AGENT_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).default('none'),
  // OpenRouter upstream providers never to route to, comma-separated slugs.
  // inference-net (GLM 5.3 Flash, fp4) never emits an optional enum tool
  // argument: update_order arrived notes-only — no status, no paymentStatus —
  // every time, while every other GLM endpoint set it (forced-provider test,
  // 14 Oct 2026). Set to an empty string to allow every provider.
  AGENT_PROVIDER_IGNORE: z.string().default('inference-net'),
  // Upstream providers to try first, in order; anyone else only if all of
  // these are down. Left to itself OpenRouter routes GLM 5.3 Flash to the
  // cheapest host, and the cheapest was the slowest: OpenInference took
  // 12–29 s per step against 2.5–4 s on Fireworks, Friendli and Together for
  // the same ~20k-token browsing step (3 runs each, 20 Oct 2026) — a browsing
  // turn spent 60 of its 66 seconds waiting on the model. ~3x the price per
  // token, still a fraction of a cent a turn. Empty = cheapest first.
  AGENT_PROVIDER_ORDER: z.string().default('fireworks,friendli,together'),
  // The model that reads pictures operators send over WhatsApp. The everyday
  // model (DeepSeek V4 Flash) is text-only on OpenRouter, so a picture is
  // transcribed here first and the transcript goes on the operator's message,
  // where it stays for later turns and shows on the Assistant page. GLM 5.3
  // Flash was the pick from a side-by-side on an order-chat screenshot: the
  // only cheap model that names who said what and flags cut-off text, ~2 s,
  // about USD 0.0003 a picture. Any OpenRouter model with image input works.
  AGENT_VISION_MODEL: z.string().default('z-ai/glm-5.3-flash'),
  // The largest file the assistant will take in, over WhatsApp or from the
  // dashboard. The worker checks it against the message's own fileLength
  // before downloading, so a bigger file is never buffered at all. Pictures
  // keep their own 10 MB cap in the worker.
  AGENT_MAX_FILE_MB: z.coerce.number().min(1).max(64).default(20),
  // Abby's web browser (docs/assistant.md, "The browser"). A headless Chromium
  // reached over CDP, started on first use and stopped when idle. On the VPS it
  // is the abby-browser systemd unit — its own user, a hard memory cap, and a
  // firewall that keeps it off localhost and the private ranges; the start and
  // stop commands are the two sudo lines deploy/abby-browser/sudoers allows.
  // Empty BROWSER_START_CMD = the browser is expected to be running already.
  AGENT_BROWSER: z.enum(['on', 'off']).default('off'),
  // Group Buy is built but not launched: off = its public and admin routes are
  // not registered, its notice sweep doesn't run and checkout refuses a
  // groupBuyId. The frontend's NEXT_PUBLIC_GROUP_BUY_ENABLED matches it.
  GROUP_BUY_ENABLED: envBool(false),
  BROWSER_CDP_URL: z.string().default('http://127.0.0.1:9222'),
  BROWSER_START_CMD: z.string().default(''),
  BROWSER_STOP_CMD: z.string().default(''),
  BROWSER_IDLE_MINUTES: z.coerce.number().min(1).max(120).default(5),
  // How long a file sent to or by the assistant keeps its bytes. The row, its
  // extracted text and its place in the transcript stay; only the file goes.
  // Anything worth keeping is filed into the document store, which copies it.
  AGENT_MEDIA_RETENTION_DAYS: z.coerce.number().min(1).default(90),
  // Claude Code as Abby's brain (docs/assistant.md "Claude Code"). Used only
  // while the Model setting is a claude-code/… id.
  //
  // The token is the Claude subscription's, made with `claude setup-token` on
  // any machine signed in to the plan and valid for a year. Absent, a turn
  // falls back to whatever login the server's own `claude` CLI has — which is
  // how it runs on a developer's machine, and never what production relies on.
  CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),
  // Abby's folder: home/ (CLAUDE.md and knowledge/, rebuilt from the repo at
  // boot — the session's working directory, and the only files it can read)
  // and state/ (the sessions themselves, one per chat). Outside the repo so
  // no CLAUDE.md of a developer's is picked up from a parent directory.
  // Default: ~/.ascend-ab
  AGENT_CLAUDE_HOME: z.string().optional(),
  // A turn is one Claude Code process of roughly 1 GiB while it runs. More
  // turns than this wait their turn — WhatsApp chats and the dashboard share
  // the limit.
  AGENT_CLAUDE_MAX_CONCURRENT: z.coerce.number().min(1).max(8).default(2),
  // The longest one turn may run before it is stopped and reported.
  AGENT_CLAUDE_TURN_TIMEOUT_S: z.coerce.number().min(30).default(300),
  // How large a chat's session may grow, in tokens, before Claude Code recaps
  // the older part of it (it does so a little before this: 150,000 compacts
  // at about 117,000). Left to itself Claude Code uses a 400,000 window for
  // Sonnet and compacts at about 367,000 — and every step re-sends the whole
  // session, uncached after a quiet hour, which is what uses up the plan.
  // Claude Code accepts nothing under 100,000.
  AGENT_CLAUDE_COMPACT_WINDOW: z.coerce.number().min(100_000).default(150_000),
  // Downtime alerting. A dropped baileys socket is invisible from outside:
  // PM2 stays green (the process never dies, only the socket does) and the
  // site keeps returning 200. These are the out-of-band signal.
  ALERT_DOWN_AFTER_MINUTES: z.coerce.number().default(10),
  ALERT_TELEGRAM_BOT_TOKEN: z.string().optional(),
  ALERT_TELEGRAM_CHAT_ID: z.string().optional(),
  ALERT_WEBHOOK_URL: z.string().optional(),
});

export const env = envSchema.parse(process.env);

// Mirrors the production guard the worker applies to itself. Kept here too so
// a misconfigured API process fails at boot rather than silently proxying to a
// control plane protected by a publicly-known default token.
if (process.env.NODE_ENV === 'production' && env.WORKER_HTTP_TOKEN === 'ascend-worker-token') {
  throw new Error(
    "WORKER_HTTP_TOKEN must be set to a non-default value in production (openssl rand -base64 24), matching the value in the worker's environment."
  );
}
