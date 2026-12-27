# Stripe Webhook Fulfillment + Credit System — Task-Based Build

**Goal (the big problem):** When Stripe confirms a successful payment — first checkout *and* every renewal — your app must (1) grant the product access the user paid for and (2) allocate credits proportional to the money paid. Then those credits get **spent** when the user uploads media.

One system, two halves:

```
MONEY IN            MONEY OUT
stripe → webhook    upload → spend_credit
      └──► credits on profiles ──► credits drain as user uploads
```

This guide is **not** a copy-paste tutorial. It's a list of missions and micro-tasks. You complete one small task at a time, verify its **Definition of Done**, and tick the box. The full answers exist at the bottom — **don't read them until you've attempted the task** (or been stuck for ~15 minutes). Typing the code yourself is the point. That's how you build the neurons instead of the habit of copy-pasting.

---

## The mental model (60-second version)

- Stripe can't touch your database. It only *pushes* signed events to your endpoint. You pull what you need from it via API calls.
- The webhook has **no logged-in user**, so you must write with the **admin client** (`createAdminClient()` — service role, bypasses RLS). Never the cookie client.

**Three truths that shape every decision:**

1. **Anybody can POST to your webhook URL.** Stripe signs every event with HMAC-SHA256 using a secret only you and Stripe know. **Verify or die** — otherwise anyone can mint infinite free credits with a fake `invoice.paid`.
2. **Stripe delivers at-least-once, not exactly-once.** The same event can arrive twice. Your handler must be **idempotent** — running it twice must equal running it once. Otherwise a duplicate event double-credits.
3. **Events don't arrive in order.** `invoice.paid` for a renewal can beat `customer.subscription.updated` for the same sub. When you need current state, **refetch the object from the Stripe API** and write *that* down.

**The two events that matter for credits:**

| Event | When | What it means |
|---|---|---|
| `checkout.session.completed` | First subscription payment succeeds | Grant access + credits for the initial period |
| `invoice.paid` | **Every** successful payment, incl. renewals | Grant access + credits for the next period |

Plus lifecycle: `customer.subscription.updated` (sync status/tier) and `customer.subscription.deleted` (revoke access).

**Why `request.text()` and not `request.json()`:** the signature is computed over the **exact raw bytes** Stripe sent. If you parse to JSON and re-serialize, whitespace/ordering can differ and the HMAC fails. Read raw text, verify, then parse if needed.

---

## Where you are right now (the honest audit)

I read the actual code so you don't guess. This is the truth:

| Concern | Where | Status |
|---|---|---|
| Stripe client | `lib/stripe.ts` (`STRIPE_SECRET_KEY`) | ✅ Done |
| Checkout session creation | `app/api/checkout_sessions/route.ts` (passes `metadata.userId` + `client_reference_id`) | ✅ Done |
| Admin DB access | `createAdminClient()` in `lib/server.ts` | ✅ Done |
| Grant credits | `lib/billing/credits.ts` (`grantCredits`) | ✅ Done — correct name, correct table, `.eq("id", userId)` present. `CREDIT_RATE = 2` here (leave it — economics are not this tutorial's job) |
| `fulFillCheckoutSession` (first-payment path) | `lib/billing/fulfillment.ts` | ✅ Done |
| `handleInvoicePaid` (renewal path) | `lib/billing/fulfillment.ts` | ⚠️ **Half-finished** — stops after the customer check. No skip of the first invoice, no profile lookup, no grant |
| `syncSubscription`, `revokeAccess` | `lib/billing/fulfillment.ts` | ❌ Missing entirely |
| Webhook endpoint | `app/api/webhooks/route.ts` | ❌ Stub — `request.json()`, no verification |
| Billing tables + `spend_credit` | Supabase | ✅ You ran the SQL already — verify only (M0.2) |
| Spend-on-upload | `app/api/upload-complete/route.ts` | ❌ Missing |
| `getUserCredits()` + header badge | `lib/dal.ts`, `components/dashboard/header.tsx` | ❌ Missing |
| `STRIPE_WEBHOOK_SECRET` env | `.env.local` | ⚠️ **Misspelled** — see M0.1 |

### Start here

> **Task 0.1 is your starting line.** The webhook secret env var is misspelled in `.env.local`, so `constructEvent` would get an empty secret and *every* real webhook would 400. Fix that first, then Mission 1.

The helpers you need already exist in `lib/billing/fulfillment.ts` — `upsertProfile`, `subscriptionPeriodEnd`, `getPlanFromPriceId`, `getSubscriptionIdFromInvoice`, `getCustomerId`. Read that file top-to-bottom before you write anything. Your job is to fill the *gaps*, not rebuild.

---

## How to use this guide (read once)

1. Do one micro-task at a time. Tick the box when its **Definition of Done** passes.
2. **Type the code.** Only the SQL is copy-paste (boilerplate you run in Supabase).
3. Answers are at the bottom, keyed by task. Attempt first. Check after.
4. If a task says "verify" — verify, don't build.

---

## Mission 0 — Ground truth (10 minutes, no code)

### M0.1 — Fix the env-var typo

- [ ] Goal: `process.env.STRIPE_WEBHOOK_SECRET` actually holds your webhook secret.
- **Where:** `.env.local` (and `.env.example`).
- **Hints:**
  - There's a variable in `.env.local` whose name is **missing one letter** from `STRIPE_WEBHOOK_SECRET`. Find it, rename it. That's the whole bug — and it would silently break every webhook.
  - To get a real value: `npx stripe listen --forward-to localhost:3000/api/webhooks` → copy the printed `whsec_...`.
  - `.env.example` is missing *all* the Stripe vars (secret key, webhook secret, 4 price IDs). Add them as empty lines so future teammates know they exist.
- **Definition of Done:** `.env.local` contains `STRIPE_WEBHOOK_SECRET=whsec_...` with no typo'd twin left behind. `.env.example` lists the Stripe block.

### M0.2 — Verify the database schema

- [ ] Goal: `profiles`, `credit_transactions`, the trigger, and `spend_credit` actually exist and match the plan.
- **Where:** Supabase → SQL Editor (run a check, not a build).
- **Hints:**
  - `select * from public.profiles limit 1;` — expect columns `id, email, plan, stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end, credits, created_at, updated_at`.
  - `select * from public.credit_transactions limit 1;` — expect `stripe_event_id` (the idempotency key).
  - `select proname from pg_proc where proname = 'spend_credit';` — the atomic RPC must be there.
  - If anything's missing, paste the reference SQL from **Answer M0.2** — it's safe to run twice.
- **Definition of Done:** You can confirm every table/function from memory, and you know **why** `stripe_event_id` has a `UNIQUE` constraint (say it out loud before moving on).

---

## Mission 1 — Money in: webhook → credits (the core)

### M1.1 — Complete `handleInvoicePaid` in `lib/billing/fulfillment.ts`

- [ ] Goal: every renewal payment grants the next period's credits; the first payment does **not** double-grant.
- **Why:** `invoice.paid` fires on *every* successful payment. But the very first invoice fires **both** `checkout.session.completed` *and* `invoice.paid` — and your completed checkout handler already granted those credits.
- **Hints (the exact order of operations):**
  1. Early-return if the invoice has no subscription id (already written).
  2. **Skip** the invoice where `invoice.billing_reason === "subscription_create"` — that's the first invoice, already handled by `fulFillCheckoutSession`. This is the most commonly missed line in all of Stripe billing.
  3. Refetch the live subscription with `stripe.subscriptions.retrieve(subscriptionId)` — webhook order isn't guaranteed.
  4. Find the user: query `profiles` by `stripe_customer_id` (admin client), `.maybeSingle()`. Throw if none.
  5. `upsertProfile(...)` with the fresh plan/status/period-end (helper exists).
  6. `credits = amountToCredits(invoice.amount_paid)` → if `> 0`, `grantCredits` with `stripeEventId: "invoice:" + invoice.id`.
- **Definition of Done:** compile passes; a renewal `invoice.paid` grants credits; the first invoice (`subscription_create`) logs and skips; a duplicate delivery can't grant twice (the ledger's unique `stripe_event_id` + `ignoreDuplicates` short-circuit).

### M1.2 — Add `syncSubscription` to `lib/billing/fulfillment.ts`

- [ ] Goal: when Stripe changes a subscription's status/tier, `profiles` mirrors it.
- **Hints:**
  - Handler signature: `export async function syncSubscription(subscription: Stripe.Subscription)`.
  - Find the profile by `stripe_subscription_id` (admin client, `.maybeSingle()`). If none, log and return (it may be an unrelated sub).
  - Refetch the sub (truth > snapshot), derive `plan` via `getPlanFromPriceId`.
  - `.update({ plan, subscription_status, current_period_end, updated_at })` scoped to that profile id. Throw on error.
- **Definition of Done:** a `customer.subscription.updated` event updates the profile row; unknown subs are logged, not crashed.

### M1.3 — Add `revokeAccess` to `lib/billing/fulfillment.ts`

- [ ] Goal: a canceled/expired subscription revokes access *and* zeroes credits.
- **Hints:**
  - Handler signature: `export async function revokeAccess(subscription: Stripe.Subscription)`.
  - Single admin `.update(...)` scoped by `stripe_subscription_id`. Set `plan: "free"`, `subscription_status: "canceled"`, `credits: 0`, touch `updated_at`. Throw on error.
  - No profile lookup needed — the `.eq("stripe_subscription_id", ...)` targets the right row.
- **Definition of Done:** `customer.subscription.deleted` flips the profile to free/canceled/0.

### M1.4 — Rewrite `app/api/webhooks/route.ts`

- [ ] Goal: the front door that verifies authenticity first, dispatches to your handlers, and answers 400 / 500 / 200 correctly.
- **Hints (the muscle memory: raw body, header, secret):**
  1. `const body = await request.text();` — never `.json()`.
  2. `const signature = request.headers.get("stripe-signature");` → 400 if missing.
  3. `stripe.webhooks.constructEvent(body, signature, process.env.STRIPE_WEBHOOK_SECRET ?? "")` → 400 if it throws.
  4. `switch (event.type)` → your four handlers. Import them by whatever name you exported (`fulFillCheckoutSession` as it currently exists, `handleInvoicePaid`, `syncSubscription`, `revokeAccess`).
  5. Wrap the dispatch in try/catch → **500** on handler failure (Stripe retries with backoff for up to ~72h — that's your safety net).
  6. 200 `{ received: true }` on success.
- **Definition of Done:** response codes are exactly 400 (bad/missing signature), 500 (handler error), 200 (success). `request.text()` is used. All four events dispatch.

---

## Mission 2 — Money out: spend + visibility

### M2.1 — Spend a credit in `app/api/upload-complete/route.ts`

- [ ] Goal: a successful upload costs one credit; a broke user gets a 402.
- **Why:** a credit system is only real when credits get spent. The atomic `spend_credit` RPC (already in your DB) does check-and-decrement in one statement — no race.
- **Hints:**
  - Import `createAdminClient` alongside the existing `createClient`.
  - Call `supabaseAdmin.rpc("spend_credit", { user_uuid: user.id })` → returns the new balance, or `-1` when there aren't enough credits.
  - If `spendError || newBalance === -1` → respond `402` with a "Not enough credits" message.
  - **Place it after the enqueue succeeds** (check `result.success`) so a failed enqueue doesn't eat a credit. If enqueue fails, don't spend — and consider responding 500 instead of silently 200 (your call, note it).
- **Definition of Done:** upload decrements `profiles.credits` by 1 *and* writes a `credit_transactions` row with `type: 'spend'`; at balance 0 the route returns 402.

### M2.2 — Expose the balance in `lib/dal.ts`

- [ ] Goal: a `getUserCredits()` helper the dashboard can call.
- **Hints:**
  - `export async function getUserCredits(): Promise<number>`.
  - Reuse `verifySession()` to get the user, then `createClient()`, `.from("profiles").select("credits").eq("id", userId).single()`.
  - Return `0` on error — a broken read shouldn't 500 the dashboard.
- **Definition of Done:** the function returns the real balance and `0` when something fails.

### M2.3 — Show the badge in the header

- [ ] Goal: the user can *see* their credits.
- **Why:** invisible credits might as well not exist.
- **Hints (this repo differs from the old tutorial — follow the real wiring):**
  - `app/dashboard/page.tsx` is the **server** component → fetch credits there with `getUserCredits()`.
  - Header is rendered by `components/dashboard/dashboard-content.tsx` (a client component) at line ~94 — so thread the prop through: `page.tsx → DashboardContent → Header`.
  - Add an optional `credits?: number` to `HeaderProps` in `components/dashboard/header.tsx` and render a small badge next to `<ThemeToggle />`. Exact styling is yours.
- **Definition of Done:** logged-in dashboard shows the credit count that matches Supabase.

---

## Mission 3 — Prove it end-to-end (the real test)

### M3.1 — Real checkout

- [ ] `npm run dev`, then `npx stripe listen --forward-to localhost:3000/api/webhooks` in a second terminal.
- [ ] Open `/dashboard/pricing`, pick a plan → pay with test card `4242 4242 4242 4242`, future expiry, any CVC.
- [ ] Watch the `stripe listen` terminal print `checkout.session.completed` then `invoice.paid`. Check Supabase: `profiles.credits` = dollars paid × 2 (your `CREDIT_RATE`).

### M3.2 — Idempotency (the important one)

- [ ] Stripe Dashboard → Events → find the `invoice.paid` → **Resend**.
- [ ] Log line `grantCredits: skipping duplicate event` appears; credits do **not** double.

### M3.3 — Spend until 402

- [ ] Upload files until balance hits 0 → the 402 response shows and the upload is rejected.
- [ ] `credit_transactions` shows matching `spend` rows.

---

## Mission 4 — Stretch: production wiring

- [ ] Goal: webhooks and checkout work on ECS, not just localhost.
- **Hints:**
  - `task-definition-web.json` needs `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and the 4 price IDs (secrets → SSM, like the existing entries).
  - Same for `Dockerfile.web`'s image if env vars are baked at build; prefer runtime env/secrets.
  - `STRIPE_WEBHOOK_SECRET` for production comes from Stripe Dashboard → Webhooks → your endpoint's signing secret — **not** the `whsec_` from the CLI.
- **Definition of Done:** webhook signature verification passes in production (check your Stripe dashboard's recent-deliveries log).

---

## Answers — check AFTER you attempt

### Answer M0.1 — env vars

`.env.local` had the typo `STRPE_WEBHOOK_SECRET` — missing the **I**. Rename to:

```
STRIPE_WEBHOOK_SECRET=whsec_...
```

`.env.example` should carry the whole Stripe block (empty values):

```
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
PRO_PLAN_MONTHLY_PRICE_ID=
PRO_PLAN_YEARLY_PRICE_ID=
ENTERPRISE_PLAN_MONTHLY_PRICE_ID=
ENTERPRISE_PLAN_YEARLY_PRICE_ID=
```

### Answer M0.2 — the schema (safe to run twice)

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

> `stripe_event_id` is `UNIQUE` so two deliveries of the same event can never create two grant rows → no double credits. That's the idempotency mechanism on the grant side.

### Answer M1.1 — completed `handleInvoicePaid`

The existing helpers (`upsertProfile`, `subscriptionPeriodEnd`, `getPlanFromPriceId`, `getSubscriptionIdFromInvoice`, `getCustomerId`) are already correct — leave them. The function that's half-written gets finished like this:

```ts
export async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const customerId = getCustomerId(invoice.customer);
  const subscriptionId = getSubscriptionIdFromInvoice(invoice);

  if (!subscriptionId) {
    console.log(`invoice ${invoice.id} has no subscription; skipping;`);
    return;
  }

  // The FIRST invoice fires BOTH checkout.session.completed AND invoice.paid
  // (billing_reason "subscription_create"). checkout.session.completed already
  // granted the initial credits — skip so the same payment isn't credited twice.
  if (invoice.billing_reason === "subscription_create") {
    console.log(
      `invoice ${invoice.id} is the initial invoice; checkout.session.completed already handled it`,
    );
    return;
  }

  if (!customerId) {
    throw new Error(`invoice: ${invoice.id}: no customer id`);
  }

  // Refetch the live subscription — webhook order is not guaranteed.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const plan = getPlanFromPriceId(subscription.items.data[0].price.id);

  const supabaseAdmin = createAdminClient();
  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("stripe_customer_id", customerId)
    .limit(1)
    .maybeSingle();

  if (!profile) {
    throw new Error(
      `invoice ${invoice.id}: no profile for customer ${customerId}`,
    );
  }

  await upsertProfile({
    userId: profile.id,
    plan,
    customerId,
    subscriptionId,
    status: subscription.status,
    currentPeriodEnd: subscriptionPeriodEnd(subscription),
  });

  const credits = amountToCredits(invoice.amount_paid);
  if (credits > 0) {
    await grantCredits({
      userId: profile.id,
      amount: credits,
      stripeEventId: `invoice:${invoice.id}`,
      invoiceId: invoice.id,
      reason: `renewal (${plan})`,
    });
  }
}
```

### Answer M1.2 — `syncSubscription`

```ts
export async function syncSubscription(subscription: Stripe.Subscription) {
  const supabaseAdmin = createAdminClient();
  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("stripe_subscription_id", subscription.id)
    .limit(1)
    .maybeSingle();

  if (!profile) {
    console.log(`subscription ${subscription.id} not linked to a profile`);
    return;
  }

  // Refetch to be safe, then mirror current state.
  const fresh = await stripe.subscriptions.retrieve(subscription.id);
  const plan = getPlanFromPriceId(fresh.items.data[0].price.id);

  const { error } = await supabaseAdmin
    .from("profiles")
    .update({
      plan,
      subscription_status: fresh.status,
      current_period_end: subscriptionPeriodEnd(fresh)?.toISOString() ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", profile.id);

  if (error) {
    throw new Error(`syncSubscription failed: ${error.message}`);
  }
}
```

### Answer M1.3 — `revokeAccess`

```ts
export async function revokeAccess(subscription: Stripe.Subscription) {
  const supabaseAdmin = createAdminClient();
  const { error } = await supabaseAdmin
    .from("profiles")
    .update({
      plan: "free",
      subscription_status: "canceled",
      credits: 0,
      updated_at: new Date().toISOString(),
    })
    .eq("stripe_subscription_id", subscription.id);

  if (error) {
    throw new Error(`revokeAccess failed: ${error.message}`);
  }
}
```

### Answer M1.4 — the webhook route

```ts
import { NextResponse } from "next/server";
import type Stripe from "stripe";

import { stripe } from "@/lib/stripe";
import {
  fulFillCheckoutSession,
  handleInvoicePaid,
  revokeAccess,
  syncSubscription,
} from "@/lib/billing/fulfillment";

export async function POST(request: Request) {
  // 1. RAW body — never request.json() here, or the signature check fails.
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  // 2. Verify this really came from Stripe.
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET ?? "",
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // 3. Dispatch.
  try {
    switch (event.type) {
      case "checkout.session.completed":
        await fulFillCheckoutSession(
          event.data.object as Stripe.Checkout.Session,
        );
        break;
      case "invoice.paid":
        await handleInvoicePaid(event.data.object as Stripe.Invoice);
        break;
      case "customer.subscription.updated":
        await syncSubscription(event.data.object as Stripe.Subscription);
        break;
      case "customer.subscription.deleted":
        await revokeAccess(event.data.object as Stripe.Subscription);
        break;
      default:
        console.log(`Unhandled event type: ${event.type}`);
    }
  } catch (err) {
    // Returning non-2xx tells Stripe to retry this delivery later.
    console.error(`Webhook handler failed for ${event.id}:`, err);
    return NextResponse.json(
      { error: "Webhook handler failed" },
      { status: 500 },
    );
  }

  return NextResponse.json({ received: true });
}
```

### Answer M2.1 — spend on upload

Import `createAdminClient` alongside the existing client. Then, after `enqueueJob` succeeds:

```ts
const supabaseAdmin = createAdminClient();

const { data: newBalance, error: spendError } = await supabaseAdmin.rpc(
  "spend_credit",
  {
    user_uuid: user.id,
  },
);

if (spendError || newBalance === -1) {
  return NextResponse.json(
    { error: "Not enough credits. Upgrade your plan." },
    { status: 402 },
  );
}
```

### Answer M2.2 — `getUserCredits` in `lib/dal.ts`

```ts
export async function getUserCredits(): Promise<number> {
  const { userId } = await verifySession();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("profiles")
    .select("credits")
    .eq("id", userId)
    .single();

  if (error || !data) return 0;
  return data.credits as number;
}
```

### Answer M2.3 — the badge

`app/dashboard/page.tsx` (server): fetch + thread the prop:

```ts
const credits = await getUserCredits();
// ...
<DashboardContent
  initialItems={media}
  userId={user.id}
  userEmail={email}
  userName={userName}
  credits={credits}
/>
```

`components/dashboard/dashboard-content.tsx`: accept `credits` and pass it on:

```tsx
<Header title="Media" userEmail={userEmail} userName={userName} credits={credits} />
```

`components/dashboard/header.tsx`: add the prop and render a badge beside `<ThemeToggle />` (styling is yours — this is the shape):

```tsx
type HeaderProps = {
  title: string;
  userEmail?: string;
  userName?: string;
  credits?: number;
};

export function Header({ title, userEmail, userName, credits }: HeaderProps) {
  // ...
  <div className="flex items-center gap-1">
    <span className="rounded-full bg-surface-hover px-2 py-1 text-xs font-medium text-muted-foreground">
      {credits} credits
    </span>
    <ThemeToggle />
    {/* ... */}
  </div>
}
```

---

## Pitfall checklist (print this mentally)

- [ ] Webhook reads `request.text()`, **not** `request.json()`. Parsing first = broken HMAC.
- [ ] Signature verified before ANY business logic.
- [ ] `400` bad signature, `500` handler failure, `200` only on success.
- [ ] Grants idempotent: `upsert` + `onConflict: "stripe_event_id"` + `ignoreDuplicates: true`.
- [ ] `defaultToNull: false` on profile upserts — otherwise omitted columns (`credits`, `created_at`) get nulled.
- [ ] Refetch Stripe objects before writing state (arrival order isn't guaranteed).
- [ ] Admin client in the webhook — never the cookie client (no session there).
- [ ] Amounts are in **cents**. `Math.floor((cents / 100) * CREDIT_RATE)`.
- [ ] `checkout.session.completed` = first payment; `invoice.paid` = renewals.
- [ ] `invoice.paid` skips `billing_reason === "subscription_create"`.
- [ ] `spend_credit` is a SQL function so check-and-decrement is one atomic statement.
- [ ] Env var names are spelled right: `STRIPE_WEBHOOK_SECRET`, not `STRPE_WEBHOOK_SECRET`.

---

## Rebuild-from-scratch challenge (a few days later)

In a **fresh Next.js + Supabase project** (no peeking), build:

1. A webhook route that verifies a signature and returns 400/500/200 correctly.
2. A `profiles` table with a credit balance + a ledger with an idempotency-unique column.
3. A `grantCredits` provably safe to call twice.
4. An atomic spend function.
5. Wire `checkout.session.completed` and `invoice.paid` to allocate credits proportional to `amount_paid`.
6. Prove it with the Stripe CLI + a real test-card checkout.

Blank-page fluency is the test. Stuck? The three truths at the top are the breadcrumbs back.

---

## Reference

- Stripe webhooks: https://docs.stripe.com/webhooks
- Subscriptions + webhooks: https://docs.stripe.com/billing/subscriptions/webhooks
- Checkout fulfillment: https://docs.stripe.com/checkout/fulfillment
- Stripe CLI: `npx stripe` / `stripe listen` / `stripe trigger`
- In-repo map: `lib/stripe.ts`, `app/api/webhooks/route.ts`, `app/api/checkout_sessions/route.ts`, `lib/billing/credits.ts`, `lib/billing/fulfillment.ts`, `lib/server.ts`, `lib/dal.ts`
- **Next tutorial (builds on this):** `docs/duration-based-credits-tutorial.md` — charges credits by *minutes of media* instead of a flat 1 per upload. Do this one first.
