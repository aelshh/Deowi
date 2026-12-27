# Deowi Credit System — Build It Yourself

**Goal:** Build a complete credit system where users earn credits when they pay (via Stripe webhooks) and spend credits when they upload media (charged by duration). The system must be idempotent, atomic, and distrust the client.

**How to use this guide:** This is a muscle-memory tutorial. Every step follows the same rhythm:

1. **WHY** — the concept, so you understand what you're building.
2. **WHERE** — exact file path and what exists there now.
3. **YOUR TASK** — constraints, invariants, and anti-patterns. Type the code yourself.
4. **VERIFY** — how to know you got it right.
5. **CHECKPOINT** — answer from memory before moving on.

Answers are folded at the bottom of each phase. **Don't read them until you've attempted the task** (or been stuck for ~15 minutes).

---

## Part 0 — The Architecture (read this first, no code)

Before writing anything, understand how the pieces fit together. This is the map. Every step below is a coordinate on this map.

### The Money Cycle

```
MONEY IN (credits earned)              MONEY OUT (credits spent)
═══════════════════════                ═════════════════════════

User pays on Stripe                    User uploads a recording
       │                                      │
       ▼                                      ▼
Stripe fires a webhook                 POST /api/upload-complete
       │                                      │
       ▼                                      ▼
app/api/webhooks/route.ts              ffprobe reads the REAL duration
  (verify signature)                         │
       │                                      ▼
       ▼                              charge ceil(minutes/10) credits
lib/billing/fulfillment.ts                   │
  ├── fulFillCheckoutSession                 ▼
  ├── handleInvoicePaid               BullMQ worker pipeline
  ├── syncSubscription                (transcribe → AI → save)
  └── revokeAccess
       │
       ▼
lib/billing/credits.ts
  (grantCredits → profiles.credits + ledger)
```

### Two Supabase Clients — Know Which One to Use

This is the most common mistake. There are **two** clients in `lib/server.ts`:

| Client | How it works | Use it when |
|--------|-------------|-------------|
| `createClient()` | Uses cookies, respects RLS | Logged-in user reads (dashboard, credit balance) |
| `createAdminClient()` | Service-role key, bypasses RLS | Webhooks, workers, any place with no session |

**The rule:** If there's a logged-in user making the request, use `createClient()`. If there's no session (webhook from Stripe, background worker), use `createAdminClient()`. Mixing them up = broken RLS or broken webhook.

### Trust Hierarchy — Who Decides the Duration?

Three levels of truth, and the system reconciles against each:

```
Browser reports  →  decorations (can lie)
Server probes (ffprobe)  →  evidence (what we charge against)
Deepgram decoded audio  →  final truth (reconcile in worker)
```

A malicious user can POST `durationSeconds: 1` for a 2-hour file. The server ignores it completely and probes the file itself. This is the single most important design decision in the whole system.

### Idempotency — The Same Intent Twice Must Only Take Effect Once

Stripe delivers at-least-once. Users can double-click. The system handles both:

| Mechanism | Protects against | How |
|-----------|-----------------|-----|
| `stripe_event_id UNIQUE` on `credit_transactions` | Stripe webhook retries double-granting credits | `upsert` with `onConflict` + `ignoreDuplicates` |
| `media_post_id UNIQUE` on `credit_transactions` | User double-submitting an upload double-charging | SQL unique index + route pre-check |

### Atomicity — The Spend Cannot Race

`UPDATE profiles SET credits = credits - cost WHERE id = X AND credits >= cost` is one SQL statement. It either succeeds (balance was sufficient) or does nothing (insufficient). No gap between "check" and "decrement" where a parallel request could sneak in.

This lives in a SQL function (`spend_credit`) because SQL functions execute as a single transaction.

### The Existing Pipeline (already built, don't touch)

```
Upload → GET /api/upload-url (presigned URL) → PUT directly to Supabase Storage
    → POST /api/upload-complete → enqueue BullMQ job
    → Worker: stepTranscribe → stepAiGenerate → stepSave
    → SSE at /api/events pushes status to dashboard
```

The credit system sits **on top** of this pipeline. You're adding a money layer, not rebuilding the processing layer.

### Where Things Live (file map)

```
lib/
├── billing/
│   ├── credits.ts          ← grantCredits, amountToCredits, CREDIT_RATE
│   ├── fulfillment.ts      ← 4 Stripe event handlers (already complete)
│   └── pricing.ts          ← YOU BUILD: creditsForDuration, plan caps
├── media/
│   └── probe.ts            ← YOU BUILD: download + ffprobe duration
├── dal.ts                  ← YOU BUILD: getUserCredits, getUserCreditTransactions
├── server.ts               ← createClient + createAdminClient
├── stripe.ts               ← Stripe SDK client
└── queue/
    └── enqueue.ts          ← enqueueJob (needs probedDuration added)

app/api/
├── webhooks/route.ts       ← YOU BUILD: signature verify + dispatch
└── upload-complete/route.ts ← YOU BUILD: probe → charge → record → enqueue

components/dashboard/
├── header.tsx              ← YOU BUILD: credit badge
├── dashboard-content.tsx   ← YOU BUILD: thread credits prop
├── upload-dialog.tsx       ← YOU BUILD: send uploadToken + estimate
└── transaction-history.tsx ← YOU BUILD: ledger display

worker/
└── index.ts                ← YOU BUILD: Deepgram reconciliation
```

---

## Phase 1 — Wire the Webhook

The fulfillment logic is already written in `lib/billing/fulfillment.ts`. All four handlers exist: `fulFillCheckoutSession`, `handleInvoicePaid`, `syncSubscription`, `revokeAccess`. Your job is to wire the front door that calls them.

---

### Step 1 — Rewrite the webhook route

**WHY:** The current `app/api/webhooks/route.ts` is a stub — it just logs the body. Anyone can POST a fake `invoice.paid` and mint infinite credits. This is the most security-critical file in the system.

**WHERE:** `app/api/webhooks/route.ts` (14 lines, currently a stub)

**Read first:** Read `lib/billing/fulfillment.ts` to see the handler names. Read `lib/stripe.ts` to see the stripe client export.

**YOUR TASK:** Replace the entire file. The invariants you must hit:

1. Read the body with `request.text()` — **never** `request.json()`. The signature is computed over the exact raw bytes. Parsing to JSON and re-serializing can change whitespace/ordering and break the HMAC.
2. Read the `stripe-signature` header. Return 400 if missing.
3. Call `stripe.webhooks.constructEvent(body, signature, secret)`. Return 400 if it throws.
4. Switch on `event.type` and dispatch to your four handlers. Cast `event.data.object` to the correct Stripe type for each.
5. Wrap the dispatch in try/catch. Return **500** on handler failure (Stripe retries with backoff for ~72h). Return **200** `{ received: true }` on success.
6. Import handlers from `@/lib/billing/fulfillment` and `stripe` from `@/lib/stripe`.

**VERIFY:** `npx tsc --noEmit` passes. The response codes are exactly 400 (bad signature), 500 (handler error), 200 (success). `request.text()` is used, not `request.json()`.

**CHECKPOINT:** Why does the webhook read `request.text()` instead of `request.json()`?

<details>
<summary>Answer</summary>

The Stripe signature is computed over the **exact raw bytes** Stripe sent. If you parse to JSON (`request.json()`), the whitespace and key ordering may change when you re-serialize, and the HMAC-SHA256 verification fails. `request.text()` preserves the original bytes exactly.

</details>

---

### Step 2 — Verify the database schema

**WHY:** The SQL tables, trigger, and `spend_credit` RPC must exist before anything can grant or spend credits. Verify now, don't guess.

**WHERE:** Supabase SQL Editor (run checks, not builds)

**YOUR TASK:** Run these three queries and confirm the results:

1. `SELECT column_name FROM information_schema.columns WHERE table_name = 'profiles' ORDER BY ordinal_position;`
   - Expect: `id, email, plan, stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end, credits, created_at, updated_at`

2. `SELECT column_name FROM information_schema.columns WHERE table_name = 'credit_transactions' ORDER BY ordinal_position;`
   - Expect: `id, user_id, amount, type, reason, stripe_event_id, invoice_id, created_at`

3. `SELECT proname FROM pg_proc WHERE proname = 'spend_credit';`
   - Expect: one row with `spend_credit`

If anything is missing, refer to the answer below for the reference SQL.

**VERIFY:** You can list every column of both tables and the RPC from memory.

**CHECKPOINT:** Why does `stripe_event_id` have a `UNIQUE` constraint?

<details>
<summary>Answer</summary>

Stripe delivers at-least-once. The same `invoice.paid` event can arrive twice. The `UNIQUE` constraint on `stripe_event_id` means the `upsert` with `ignoreDuplicates: true` silently skips the second delivery — no double credits. The constraint is the database-level backstop; the `ignoreDuplicates` flag is the application-level short-circuit.

</details>

<details>
<summary>Reference SQL (run if anything is missing)</summary>

```sql
create table public.profiles (
  id                     uuid primary key references auth.users(id) on delete cascade,
  email                  text,
  plan                   text not null default 'free',
  stripe_customer_id     text unique,
  stripe_subscription_id text,
  subscription_status    text default 'active',
  current_period_end     timestamptz,
  credits                integer not null default 3,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create table public.credit_transactions (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.profiles(id) on delete cascade,
  amount           integer not null,
  type             text not null check (type in ('grant', 'spend')),
  reason           text,
  stripe_event_id  text unique,
  invoice_id       text,
  created_at       timestamptz not null default now()
);

create index credit_transactions_user_id_idx on public.credit_transactions(user_id);

alter table public.profiles enable row level security;
alter table public.credit_transactions enable row level security;

create policy "profiles_select_own"
  on public.profiles for select
  using (auth.uid() = id);

create policy "credit_transactions_select_own"
  on public.credit_transactions for select
  using (auth.uid() = user_id);

create function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email)
  values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.spend_credit(user_uuid uuid)
returns integer
language plpgsql
security definer set search_path = public
as $$
declare
  new_balance integer;
begin
  update public.profiles
     set credits = credits - 1,
         updated_at = now()
   where id = user_uuid and credits >= 1
   returning credits into new_balance;

  if not found then
    return -1;
  end if;

  insert into public.credit_transactions (user_id, amount, type, reason)
  values (user_uuid, -1, 'spend', 'media upload');

  return new_balance;
end;
$$;
```

</details>

---

### Step 3 — Smoke test the webhook

**WHY:** If the webhook doesn't work end-to-end, nothing downstream matters. Prove it now.

**WHERE:** Terminal + Stripe CLI + browser

**YOUR TASK:**

1. Start the dev server: `npm run dev`
2. In a second terminal: `npx stripe listen --forward-to localhost:3000/api/webhooks`
3. Copy the `whsec_...` signing secret from the output and ensure it matches `STRIPE_WEBHOOK_SECRET` in `.env.local`
4. Open `/dashboard/pricing`, pick a plan, pay with test card `4242 4242 4242 4242`, future expiry, any CVC
5. Watch the `stripe listen` terminal print `checkout.session.completed` then `invoice.paid`
6. Check Supabase: `profiles.credits` should equal `dollars_paid × 2` (your `CREDIT_RATE`)

**VERIFY:** The credit balance in `profiles` matches the expected amount. The `credit_transactions` table has a `grant` row with the correct `stripe_event_id`.

**CHECKPOINT:** What happens if you resend the `invoice.paid` event from the Stripe Dashboard?

<details>
<summary>Answer</summary>

The `upsert` in `grantCredits` hits the `UNIQUE` constraint on `stripe_event_id`. `ignoreDuplicates: true` means it silently skips. The console logs `grantCredits: skipping duplicate event: invoice:...`. Credits do not double.

</details>

---

## Phase 2 — Duration-Based Charging

The current system charges a flat 1 credit per upload. This phase changes it to charge by the **minutes of media** actually processed, using server-side ffprobe to read the real duration.

---

### Step 4 — Install ffprobe-static

**WHY:** You need to read the real duration of uploaded files. `ffprobe-static` ships the ffprobe binary with npm — no system dependency needed.

**YOUR TASK:** Run `npm install ffprobe-static`

**VERIFY:** `ls node_modules/ffprobe-static/bin/` shows the ffprobe binary for your platform.

**Deployment note:** This binary must be present in the **web** Docker image (not just the worker), because the upload-complete route runs in the web process. Confirm `docker/Dockerfile.web` installs it.

---

### Step 5 — Create the pricing module

**WHY:** A single source of truth for the money math. Bucket size, plan caps, credit rate — all in one file, all pure functions, zero I/O, unit-testable.

**WHERE:** `lib/billing/pricing.ts` (does not exist yet — create it)

**Read first:** Read `lib/billing/credits.ts` to see `CREDIT_RATE` and `amountToCredits`.

**YOUR TASK:** Create `lib/billing/pricing.ts`. The invariants:

1. Import `"server-only"` at the top (same pattern as `credits.ts`).
2. Export `BUCKET_SECONDS = 600` (10 minutes per credit).
3. Export `CREDIT_RATE = 2.6` (credits per dollar — different from the `2` in `credits.ts` because we're refining the economics).
4. Export `PLAN_MAX_DURATION_SECONDS` — a Record mapping plan names to their max allowed duration in seconds: `free: 1_800` (30min), `pro: 7_200` (2hr), `enterprise: 14_400` (4hr).
5. Export `creditsForDuration(durationSeconds: number): number` — returns `Math.max(1, Math.ceil(durationSeconds / BUCKET_SECONDS))`. The `max(1, ...)` floor means even a 1-minute clip costs 1 credit (Deepgram charges you for it).
6. Export `planMaxDurationSeconds(plan: string | null | undefined): number` — looks up the plan in the record, defaults to `free`.

**VERIFY:** For inputs `300, 599, 600, 601, 0`, `creditsForDuration` returns `1, 1, 1, 2, 1`.

**CHECKPOINT:** Why does a 0-second file cost 1 credit instead of 0?

<details>
<summary>Answer</summary>

Deepgram charges you for every file they process, even if it's empty or corrupt. If you allow 0-credit uploads, you eat the Deepgram bill for free. The `max(1, ...)` floor ensures you never process a file without charging at least 1 credit.

</details>

---

### Step 6 — Extend the database schema

**WHY:** The current `spend_credit` RPC decrements exactly 1. You need it to compute cost from duration, write the duration into the ledger, and be idempotent under double-submit.

**WHERE:** Supabase SQL Editor

**YOUR TASK:** Run these SQL statements in order:

**Part A — Add columns to `credit_transactions`:**
```sql
alter table public.credit_transactions
  add column duration_seconds integer,
  add column minutes_charged  integer,
  add column media_post_id    uuid;
```

**Part B — Idempotency index:**
```sql
create unique index credit_transactions_media_post_id_key
  on public.credit_transactions(media_post_id);
```

**Part C — Add duration to `media_posts`:**
```sql
alter table public.media_posts
  add column duration_seconds integer;
```

**Part D — Replace the old `spend_credit` with the duration-aware version.** The new function takes three parameters: `user_uuid`, `duration_seconds`, and `media_post_id`. The cost computation lives inside the SQL: `greatest(1, ceil(duration_seconds / 600.0))`. The decrement is a single atomic `UPDATE ... WHERE credits >= cost`. On insufficient funds, returns `-1`. On success, inserts a ledger row and returns the new balance.

**VERIFY:** Run `SELECT proname FROM pg_proc WHERE proname = 'spend_credit';` — it should still be there (replaced, not removed). Run `SELECT column_name FROM information_schema.columns WHERE table_name = 'credit_transactions' AND column_name IN ('duration_seconds', 'minutes_charged', 'media_post_id');` — should show all three.

**CHECKPOINT:** Why does `media_post_id` get a `UNIQUE` index when `stripe_event_id` already has one?

<details>
<summary>Answer</summary>

Different lifecycle. `stripe_event_id` protects against Stripe's at-least-once webhook deliveries (external, out of your control). `media_post_id` protects against your own clients' at-least-once HTTP retries (internal, your control). Both enforce "the same intent arriving twice must only take effect once" — but for different intents (grant vs spend).

</details>

<details>
<summary>Reference SQL for Part D</summary>

```sql
create or replace function public.spend_credit(
  user_uuid       uuid,
  duration_seconds integer,
  media_post_id   uuid
)
returns integer
language plpgsql
security definer set search_path = public
as $$
declare
  cost         integer;
  new_balance  integer;
begin
  cost := greatest(1, ceil(duration_seconds / 600.0));

  update public.profiles
     set credits = credits - cost,
         updated_at = now()
   where id = user_uuid and credits >= cost
   returning credits into new_balance;

  if not found then
    return -1;
  end if;

  insert into public.credit_transactions
    (user_id, amount, type, reason, duration_seconds, minutes_charged, media_post_id)
  values
    (user_uuid, -cost, 'spend', 'media upload', duration_seconds,
     ceil(duration_seconds / 60.0), media_post_id);

  return new_balance;
end;
$$;
```

</details>

---

### Step 7 — Create the media probe

**WHY:** This is the centerpiece. You download the uploaded file and run ffprobe on it to read the REAL duration. The browser's reported duration is ignored entirely.

**WHERE:** `lib/media/probe.ts` (does not exist yet — create it)

**Read first:** Read `lib/server.ts` to see the import style. Read any existing file in `lib/media/` to see conventions.

**YOUR TASK:** Create `lib/media/probe.ts`. The invariants:

1. Import `"server-only"` at the top.
2. Export a class `ProbeError extends Error` for typed errors.
3. Export `probeMediaDuration(publicUrl: string): Promise<number>`.
4. Create a temp dir with `mkdtempSync(join(tmpdir(), "deowi-probe-"))`.
5. Download the file to `{dir}/media.bin` using `fetch()` + `Readable.fromWeb()` + `pipeline()` into `createWriteStream()`.
6. Run `execFile(ffprobeStatic.path, ["-v", "error", "-show_entries", "format=duration", "-of", "json", localPath])`.
7. Parse stdout as JSON, read `format.duration`, convert to `Number`.
8. If the number is not finite or <= 0, throw `ProbeError`.
9. In a `finally` block, `rmSync(dir, { recursive: true, force: true })` — always clean up, even on error.
10. Return the seconds.

**VERIFY:** Grab any mp3 file, run `npx ffprobe -v error -show_entries format=duration -of json file.mp3` in a terminal to get the expected seconds. Then call `probeMediaDuration` with that file's Supabase public URL and confirm the returned number matches.

**CHECKPOINT:** Why is `finally` (not `catch`) the right place for cleanup?

<details>
<summary>Answer</summary>

`finally` runs whether the probe succeeds or throws. If you use `catch`, a successful probe leaks the temp dir. If the probe throws and you re-throw, `catch` runs but you have to remember to re-throw — easy to forget. `finally` is the safety net that guarantees cleanup regardless of outcome.

</details>

---

### Step 8 — Rewrite the upload-complete route

**WHY:** This is the choke point between "user uploaded bytes" and "we spend a credit." It must probe, validate, charge, record, and enqueue — in that order, idempotent under double-submit.

**WHERE:** `app/api/upload-complete/route.ts` (77 lines, needs full rewrite)

**Read first:** Read the current file to see the existing auth check and enqueue call. Read `lib/queue/enqueue.ts` to see the `EnqueType` shape.

**YOUR TASK:** Replace the entire file. The invariants:

1. **Auth** — keep the existing pattern: `createClient()` → `getUser()` → 401 if not authenticated.
2. **Parse body** — read `{ storagePath, uploadToken }`. If `uploadToken` is missing, generate one with `crypto.randomUUID()`.
3. **Get plan** — query `profiles` with the admin client to get the user's `plan`. Default to `"free"`.
4. **Probe** — get the public URL from storage, call `probeMediaDuration()`. On failure, return **422** — never fall back to the client's duration.
5. **Plan cap** — compare probed duration against `planMaxDurationSeconds(plan)`. Return **422** with a message like "This plan supports up to X minutes" if exceeded.
6. **Idempotency pre-check** — query `credit_transactions` for a row with `media_post_id = uploadToken`. If found, return `{ success: true, duplicate: true }` — friendly early exit.
7. **Atomic spend** — call `supabaseAdmin.rpc("spend_credit", { user_uuid, duration_seconds, media_post_id })`. If the result is `-1`, return **402** "Not enough credits."
8. **Record** — insert into `media_posts` with `id = uploadToken` (so the same token can't create two media rows). Include `duration_seconds`.
9. **Enqueue** — call `enqueueJob()`. If it fails, log but don't return an error (the media row is already recorded).
10. Return `{ success: true, mediaId, creditsSpent: cost, creditsRemaining: newBalance }`.

**VERIFY:** Upload a file. Check `credit_transactions` for a `spend` row with the correct `duration_seconds` and `media_post_id`. Check `media_posts` for a row with `id = uploadToken` and the probed `duration_seconds`.

**CHECKPOINT:** The client sends `{ storagePath, uploadToken: "abc" }`, the request fires twice, and both arrive before the first finishes. What protects you?

<details>
<summary>Answer</summary>

The `maybeSingle` pre-check is the friendly path but it **loses the race** (both calls see nothing). The real wall is the `media_post_id` UNIQUE index on `credit_transactions`: whichever `spend_credit` call commits first wins. The second one throws `unique_violation` and the entire SQL function rolls back — including the decrement. Money can't double-move.

</details>

---

## Phase 3 — Visibility

A credit system nobody can see is a support-ticket factory. This phase adds the balance badge, the transaction history, and updates the UI to reflect duration-based pricing.

---

### Step 9 — Add `getUserCredits()` to the DAL

**WHY:** The dashboard needs to show the user's balance. This function reads it.

**WHERE:** `lib/dal.ts` (70 lines, add to existing file)

**Read first:** Read `lib/dal.ts` to see the existing pattern (`verifySession()` → `createClient()` → query).

**YOUR TASK:** Add `getUserCredits()` at the bottom of `lib/dal.ts`. The invariants:

1. `export async function getUserCredits(): Promise<number>`
2. Call `verifySession()` to get `userId`.
3. Create the **cookie client** (not admin) with `createClient()`.
4. Query `profiles` for `credits` where `id = userId`, `.single()`.
5. Return `data.credits` as a number. On error, return `0` — a broken read shouldn't crash the dashboard.

**VERIFY:** Log in, call `getUserCredits()` from a server component, and confirm it returns the same number as `SELECT credits FROM profiles WHERE id = 'your-user-id'` in Supabase.

**CHECKPOINT:** Why does this use `createClient()` (cookie client) instead of `createAdminClient()`?

<details>
<summary>Answer</summary>

The reader **is** the logged-in user. RLS guarantees they only ever see their own row. The admin client bypasses RLS and must stay in webhooks and workers where there's no session.

</details>

---

### Step 10 — Add `getUserCreditTransactions()` to the DAL

**WHY:** Users need to see their transaction history — every grant and every spend, with durations.

**WHERE:** `lib/dal.ts` (append after `getUserCredits`)

**YOUR TASK:** Add a type and a function. The invariants:

1. Define `CreditTransaction` type: `{ id, amount, type: "grant" | "spend", reason, duration_seconds, minutes_charged, created_at }`.
2. `export async function getUserCreditTransactions(): Promise<CreditTransaction[]>`
3. Call `verifySession()` → `createClient()` (cookie client, RLS scoped).
4. Query `credit_transactions` for the user's rows: select the relevant columns, `.eq("user_id", userId)`, `.order("created_at", { ascending: false })`, `.limit(50)`.
5. On error, return `[]` — log the error, don't crash.

**VERIFY:** Call the function and confirm it returns rows matching `SELECT * FROM credit_transactions WHERE user_id = 'your-id' ORDER BY created_at DESC LIMIT 50`.

---

### Step 11 — Thread credits through the component tree

**WHY:** The page is a server component. The header is a client component. Credits must cross the boundary as a prop.

**WHERE:** Three files:
- `app/dashboard/page.tsx` (server component — fetch credits here)
- `components/dashboard/dashboard-content.tsx` (client component — pass through)
- `components/dashboard/header.tsx` (client component — display)

**Read first:** Read all three files to see the current prop chain: `page.tsx` → `<DashboardContent>` → `<Header>`.

**YOUR TASK:**

1. In `app/dashboard/page.tsx`: call `getUserCredits()` and add `credits={credits}` to `<DashboardContent>`.
2. In `components/dashboard/dashboard-content.tsx`: add `credits?: number` to the props type. Pass `credits={credits}` to `<Header>`.
3. In `components/dashboard/header.tsx`: add `credits?: number` to `HeaderProps`. Don't render it yet — that's Step 12.

**VERIFY:** Run `npx tsc --noEmit`. No type errors. The `credits` value flows from the server component through to the header.

---

### Step 12 — Render the credit badge in the header

**WHY:** Invisible credits might as well not exist. Show a small badge.

**WHERE:** `components/dashboard/header.tsx` (64 lines)

**YOUR TASK:** Inside the `Header` component, add a credit badge next to `<ThemeToggle />`. The invariants:

1. Render a small pill/badge: `{credits} credits` in a rounded-full container.
2. Only show it when `credits` is defined (optional prop).
3. Match the existing styling: `rounded-full bg-surface-hover px-2 py-1 text-xs font-medium text-muted-foreground`.
4. Place it inside the existing `<div className="flex items-center gap-1">` that already contains `<ThemeToggle />`.

**VERIFY:** Log in to the dashboard. The header shows "X credits" next to the theme toggle. The number matches Supabase.

---

### Step 13 — Create the transaction history component

**WHY:** Users need to see where their credits went — grants from payments, spends from uploads, with durations.

**WHERE:** `components/dashboard/transaction-history.tsx` (does not exist yet — create it)

**Read first:** Read `lib/dal.ts` to see `getUserCreditTransactions` and the `CreditTransaction` type.

**YOUR TASK:** Create a client component that fetches and displays the credit ledger. The invariants:

1. It receives `userId` as a prop (to trigger a server-side fetch, or it can use `useEffect` + fetch to an API — your choice, but keep it simple).
2. For each transaction, display: the amount (green `+X` for grants, red `-X` for spends), the reason, and for spends, the duration in parentheses (e.g., "−2 (23 min)").
3. Order: most recent first.
4. Empty state: "No transactions yet."
5. Keep styling minimal — a simple list, no complex UI needed.

**VERIFY:** Upload a file, check the history shows a `spend` row. Make a test payment, check a `grant` row appears.

---

## Phase 4 — Polish and Reconciliation

---

### Step 14 — Update the upload dialog

**WHY:** Two things: (1) send the `uploadToken` so the server's idempotency key is populated, (2) show the user an estimate of what this upload will cost.

**WHERE:** `components/dashboard/upload-dialog.tsx` (267 lines)

**Read first:** Read the file. Find the `tempId = crypto.randomUUID()` at line 127 and the `axios.post("/api/upload-complete", { storagePath })` at line 140.

**YOUR TASK:**

1. **Send the token:** Change the `upload-complete` call to include `uploadToken: tempId`. The `tempId` is already generated at line 127 — just pass it.
2. **Show an estimate:** After a file is selected, read its duration on the client using the browser's `HTMLMediaElement.duration` (create a temporary `<audio>` or `<video>` element, set `preload = "metadata"`, read `el.duration` on `loadedmetadata`). Show `~X credits` next to the file name. This is display-only — the server ignores it for billing.

**VERIFY:** Select a file. The dialog shows "~X credits" based on the file's duration. The `upload-complete` request body includes `uploadToken`.

**CHECKPOINT:** Why is showing the estimate fine, even though we spent three steps refusing to trust the client?

<details>
<summary>Answer</summary>

The estimate has **no authority** — it's a hint in a UI. The server probes the actual file and charges the actual number. The client's duration is decoration; ffprobe's duration is evidence. Showing "estimated ~2 credits" is good UX; using that number for billing would be a security hole.

</details>

---

### Step 15 — Update the pricing page copy

**WHY:** The copy says "50 uploads" but you now charge by minutes. Words and meter must agree.

**WHERE:** Two files:
- `components/pricing/PricingCards.tsx` (line 17: `"3 uploads per month"`, line 31: `"50 uploads per month"`, line 48: `"Unlimited uploads"`)
- `components/landing/pricing.tsx` (same strings)

**YOUR TASK:** Replace the feature strings:

| Plan | Old | New |
|------|-----|-----|
| Free | `3 uploads per month` / `Up to 30 min recordings` | `30 min of processing / month` / `Up to 30 min per upload` |
| Pro | `50 uploads per month` / `Up to 2hr recordings` | `~500 min of processing / month` (49 credits × 10 min) / `Up to 2 hr per upload` |
| Enterprise | `Unlimited uploads` / `Unlimited recording length` | `Unlimited minutes` / `Up to 4 hr per upload` |

The math: credits per month = `floor(price × CREDIT_RATE)`. Minutes per month = `credits × 10`.

**VERIFY:** With `CREDIT_RATE = 2.6`: Pro ($19) = `floor(19 × 2.6)` = 49 credits = 490 min. Enterprise ($99) = `floor(99 × 2.6)` = 257 credits = 2,570 min.

---

### Step 16 — Worker reconciliation (Deepgram vs ffprobe)

**WHY:** ffprobe reads container metadata. Deepgram reads decoded audio. They can differ (VBR audio, padding, format quirks). If Deepgram says the audio was longer than what you charged, charge the difference.

**WHERE:** Two locations:
- Supabase SQL Editor (new RPC)
- `worker/index.ts` (after transcription, before AI generation)

**Read first:** Read `worker/index.ts` to see the transcription worker. Read `lib/deepgram/transcribe.ts` to see that `rawResult` is the full Deepgram response (which includes `metadata.duration`).

**YOUR TASK:**

**Part A — Create `spend_credit_delta` SQL function.** Same atomic pattern as `spend_credit`, but takes a pre-computed `cost` instead of recomputing from seconds:

```sql
create or replace function public.spend_credit_delta(
  user_uuid     uuid,
  cost          integer,
  media_post_id uuid,
  reason        text
)
returns integer
language plpgsql
security definer set search_path = public
as $$
declare
  new_balance integer;
begin
  update public.profiles
     set credits = credits - cost,
         updated_at = now()
   where id = user_uuid and credits >= cost
   returning credits into new_balance;

  if not found then
    return -1;
  end if;

  insert into public.credit_transactions
    (user_id, amount, type, reason, media_post_id)
  values
    (user_uuid, -cost, 'spend', reason, media_post_id);

  return new_balance;
end;
$$;
```

**Part B — Add reconciliation to the worker.** In the transcription worker, after `stepTranscribe` succeeds and before chaining to AI generation:

1. Read `result.rawResult.metadata?.duration` — this is Deepgram's actual decoded audio duration in seconds.
2. Compare: `creditsForDuration(actual)` vs `creditsForDuration(job.data.probedDuration)`.
3. If Deepgram's duration is longer (more credits owed), call `spend_credit_delta` with the difference.
4. If Deepgram's duration is shorter (overcharged), log a warning for now.

**Part C — Pass `probedDuration` through the job data.** In `lib/queue/enqueue.ts`, add `probedDuration` to `EnqueType` and pass it through. In `app/api/upload-complete/route.ts`, pass the probed duration when calling `enqueueJob`. In the worker, read it from `job.data.probedDuration`.

**VERIFY:** Process a VBR mp3 where container duration < decoded duration. Confirm a `reconciliation` spend row appears in `credit_transactions`.

**CHECKPOINT:** A user uploads an MP3 whose container says 9 minutes but decodes to 11. Walk through the money.

<details>
<summary>Answer</summary>

ffprobe reads 9 min → `creditsForDuration(540s)` = 1 credit charged at upload. Deepgram reports 660s → `creditsForDuration(660s)` = 2 → delta = 1 → `spend_credit_delta` takes a second credit. Total: 2 credits, which matches reality. Nobody free-loaded 20% of a Deepgram bill.

</details>

---

## Testing Checklist

Do these in order. Each test proves a specific invariant.

1. **Seed a balance:** In Supabase, set `profiles.credits = 5` on your test user.
2. **Upload + charge:** Upload a file. Check `credit_transactions` shows `amount = -creditsForDuration(duration)` and `duration_seconds` matches.
3. **Bucket test:** Upload an 11-minute file → expect −2. Upload a 9-minute file → expect −1 (the `max(1, ...)` floor).
4. **402 test:** Drain the balance to 0. Upload again → expect HTTP 402 "Not enough credits."
5. **Plan cap test:** With a Free account, upload a 31-minute file → expect HTTP 422 "This plan supports up to 30 minutes."
6. **Tamper test (the important one):** Upload a 20-minute file but hand-craft the request with `{ storagePath, uploadToken, durationSeconds: 1 }`. The charge must be −2, not −1. The server ignores the client's number.
7. **Idempotency test:** Fire the same `uploadToken` request twice. Second call returns `duplicate: true`. Ledger has exactly one spend row.
8. **Webhook idempotency:** From Stripe Dashboard → Events, resend an `invoice.paid`. Credits do not double. Console shows "skipping duplicate event."
9. **Reconciliation test:** Process a VBR mp3 where container duration < decoded duration. Confirm a `reconciliation` spend row appears.
10. **History test:** Open the dashboard. Confirm the badge balance matches Supabase. Confirm the ledger shows grants (+X) and spends (−X with minutes).

---

## Pitfall Checklist

- [ ] `request.text()`, not `request.json()` in the webhook route.
- [ ] Signature verified before ANY business logic.
- [ ] 400 bad signature, 500 handler failure, 200 only on success.
- [ ] Grants idempotent: `upsert` + `onConflict: "stripe_event_id"` + `ignoreDuplicates: true`.
- [ ] `defaultToNull: false` on profile upserts — otherwise omitted columns get nulled.
- [ ] Refetch Stripe objects before writing state (webhook arrival order isn't guaranteed).
- [ ] Admin client in the webhook — never the cookie client (no session there).
- [ ] Amounts are in **cents**. `Math.floor((cents / 100) * CREDIT_RATE)`.
- [ ] `invoice.paid` skips `billing_reason === "subscription_create"`.
- [ ] The client's reported duration is **never** used for billing.
- [ ] Probe temp files use `mkdtempSync` and are deleted in a `finally` block.
- [ ] `spend_credit` computes cost inside SQL — one source of truth.
- [ ] The decrement is atomic: `UPDATE ... WHERE credits >= cost`.
- [ ] `media_post_id` UNIQUE on `credit_transactions` — idempotency for spend.
- [ ] The `media_posts` row uses `id = uploadToken` — can't duplicate media either.
- [ ] `ffprobe-static` is installed in the web Docker image, not just the worker.
- [ ] History/balance reads use cookie client + RLS; admin client stays in webhooks/workers.

---

## Rebuild-from-Scratch Challenge

A few days later, in a **fresh Next.js + Supabase project** (no peeking), build:

1. A webhook route that verifies a Stripe signature and returns 400/500/200 correctly.
2. A `profiles` table with a credit balance + a ledger with an idempotency-unique column.
3. A `grantCredits` provably safe to call twice.
4. A `probeMediaDuration` that downloads a file, runs ffprobe, and throws a typed error on non-positive/finite duration.
5. A `spend_credit` SQL function that takes duration + idempotency key, computes cost atomically, and returns -1 on insufficient funds.
6. An `upload-complete` route that probes → validates against plan cap → charges → records → enqueues, idempotent under double-submit.
7. A worker reconciliation that settles the real audio duration against the charged duration.
8. A history view using RLS — grants and spends with durations.
9. Prove the tamper test: a hand-crafted `durationSeconds: 1` request still charges by the probed length.

If you can do all nine from a blank page, you own this. If you get stuck, the three truths from Part 0 are the breadcrumbs back — especially the first one: *the client's numbers are decorations, not evidence.*

---

## Reference

- Stripe webhooks: https://docs.stripe.com/webhooks
- Subscriptions + webhooks: https://docs.stripe.com/billing/subscriptions/webhooks
- ffprobe docs: https://ffmpeg.org/ffprobe.html
- `ffprobe-static`: https://www.npmjs.com/package/ffprobe-static
- Deepgram `metadata.duration`: https://developers.deepgram.com/reference/listen-media
- Supabase RPC / security definer: https://supabase.com/docs/guides/database/functions
- In-repo map: `lib/billing/pricing.ts`, `lib/media/probe.ts`, `app/api/upload-complete/route.ts`, `lib/dal.ts`, `worker/index.ts`, `app/api/webhooks/route.ts`, `lib/billing/fulfillment.ts`, `lib/billing/credits.ts`
