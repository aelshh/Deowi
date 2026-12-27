# Duration-Based Credit Charging — Hands-on Tutorial

**Goal:** Stop charging one flat credit per upload and start charging by the **minutes of media** actually processed. When a user uploads, your app must (1) **verify the real duration by probing the uploaded file itself** — never trust what the browser claims — and (2) atomically deduct `ceil(minutes / 10)` credits, bounded by a per-plan length cap, before the job is enqueued. Then those minutes get reconciled against Deepgram's actual audio duration so nobody games the price.

**How to use this guide:** This is a *muscle-memory* tutorial. Every step follows the same rhythm:

1. **WHY** — the concept, so you understand what you're building.
2. **HOW** — the exact code for *this* repo. **Type it yourself.** Don't copy-paste from memory-dumping tools — typing is what builds the neural pathway. Copy-paste only the parts that are pure boilerplate.
3. **TRY IT** — a small exercise to do *before* reading the next step. If you can do the exercise without looking, you own the material.

At the very end there is a **"Rebuild from scratch"** challenge. Do it in a fresh project a few days later. That is the real test.

> **Prerequisite:** this tutorial builds directly on `docs/stripe-webhook-credits-tutorial.md`. The webhook, `grantCredits`, and the `profiles`/`credit_transactions` tables from that tutorial are assumed to exist. Step 0 will bring the half-finished parts of that tutorial up to date, because **you cannot charge credits that nobody can earn.**

---

## Part 0 — The mental model

You already grant credits when money arrives (tutorial #1). This tutorial is about the *spend* side — and the spend side has one rule above all others:

> **The person paying you is not on your side.**

A browser can tell you anything. The *file* cannot. So the order of operations is: probe the bytes → read the truth → charge the truth.

```
User uploads a file
        │  PUT to Supabase Storage (presigned URL)
        ▼
POST /api/upload-complete   (storagePath + a client-generated idempotency key)
        │
        ▼
1. DOWNLOAD the file to a temp dir and run ffprobe on it   ← server-side truth
2. Validate: 0 < duration ≤ plan's max (Free 30m / Pro 2h / Ent 4h)
3. cost = max(1, ceil(durationSeconds / 600))              ← 1 credit per 10 min
4. Atomic spend RPC → -1 means "not enough credits"        → 402
5. Insert media_posts row (duration stored on it)
6. Enqueue transcribe job
```

### The three truths that shape every design decision

1. **The client's numbers are decorations, not evidence.** The only duration you may charge against is the one ffprobe reads from the file you actually received. A malicious user can POST `durationSeconds: 1` for a 2-hour file; if you trust them, they cost you ~$1.70 of Deepgram for a single credit. **Probe or die.**

2. **"Check balance, then decrement" is a race condition.** Two parallel uploads can both read `credits = 1`, both pass the check, and both decrement → balance goes to `-1`. The check and the deduction must be one atomic statement (`UPDATE ... WHERE credits >= cost`). This is exactly why the spend lives in a SQL function, not in your route.

3. **The same request can arrive twice, and you must not charge twice.** A double-click, a retried fetch, a flaky network — your money move needs an idempotency key. The ledger already has `stripe_event_id UNIQUE` for *grants*; the spend side gets the same protection via a unique `media_post_id` on `credit_transactions`.

### The economics that justify per-minute pricing

Why not keep charging a flat 1 credit per upload? Because your biggest vendor bill scales with **audio minutes**, not file count:

| Cost driver | How it scales | Per-upload ballpark |
|---|---|---|
| Deepgram nova-3 (diarize + smart_format + utterances) | ~$0.012–$0.015 **per minute** | 5 min ≈ $0.07 · 30 min ≈ $0.40 · 120 min ≈ $1.70 |
| LLM (Nemotron-free / Groq / Gemini fallback) | per transcript token | ≈ $0.01–$0.05, mostly free |
| Supabase storage + egress | per GB (Deepgram pulls the file by URL) | ≈ $0.01–$0.05 |
| Redis / BullMQ | per job | negligible |

A flat 1-credit-per-upload charge means a 2-hour file costs you ~30× more than a 4-minute clip but sells for the same credit. That is a margin killer hiding inside a pricing page.

**The bucketing rule this tutorial uses:** `1 credit = 10 minutes of media`.

```
cost(seconds) = max(1, ceil(seconds / 600))
```

Why 10-minute buckets? Look at your own pricing page (`components/pricing/PricingCards.tsx`):

| Plan | Price | Advertised today | Under the bucket rule |
|---|---|---|---|
| Free | $0 | 3 uploads, ≤30 min | `3 credits = exactly 30 min` ✅ |
| Pro | $19 | 50 uploads, ≤2 hr | `49 credits = 490 min` ≈ the old promise |
| Enterprise | $99 | Unlimited | `257 credits = 2,570 min` |

The free tier's `credits` default of `3` and the "up to 30 min" copy line up *perfectly* with 10-minute buckets — that is not an accident, and it's the reason this granularity is the natural fit.

---

## Part 1 — What's already in this codebase

Before writing anything, know what exists. Here's the honest state of this repo relative to tutorial #1 **and** to this tutorial:

| Concern | Where | Status |
|---|---|---|
| Stripe client | `lib/stripe.ts` (`STRIPE_SECRET_KEY`) | Done |
| Checkout session creation | `app/api/checkout_sessions/route.ts` — passes `metadata: { userId }` + `client_reference_id` | Done |
| Payment FE (pricing cards, success page) | `components/pricing/PricingCards.tsx`, `app/success/page.tsx` | Done |
| Admin DB access | `createAdminClient()` in `lib/server.ts` — service-role, bypasses RLS | Done |
| Webhook endpoint | `app/api/webhooks/route.ts` | **Stub — logs body, no verification.** Tutorial #1 Step 5 not done yet |
| Credit grant | `lib/billing/credits.ts` | **Exists but BROKEN** (see below) |
| `fulfillment.ts` | `lib/billing/` | **Missing entirely** |
| Billing tables (`profiles`, `credit_transactions`) + `spend_credit` | Supabase | Verify they were created in tutorial #1 |
| `getUserCredits()` / header badge | `lib/dal.ts`, `components/dashboard/header.tsx` | **Missing** |
| Spend-on-upload | `app/api/upload-complete/route.ts` | **Missing** |
| Duration probe (ffprobe) | anywhere | **Missing — you build it here** |
| `STRIPE_WEBHOOK_SECRET` env | `.env.local`, `.env.example` | **Missing** |

### The landmine sitting in `lib/billing/credits.ts`

Someone started tutorial #1 and then stopped mid-keystroke. The file exists but has **three bugs** that make it dangerous:

```ts
export async function granCredits({           // BUG 1: typo — "granCredits", not "grantCredits"
  ...
  .from("profile")                             // BUG 2: table is "profiles", not "profile"
  .update({ credits: amount, ... })            // BUG 3: NO .eq("id", userId) — updates EVERY row!
```

All three get fixed in Step 0. The typo means nothing else in the codebase can call it; the wrong table name means it throws at runtime; and the missing `.eq()` is the scary one — if it ever ran, **every user in the database would get the same credit balance**. This is exactly the kind of "it compiles, so it must work" bug that only shows up in production.

### Also true, but not your problem today

The media pipeline (BullMQ → Deepgram transcribe → AI generate → save) is already built and solid. `worker/index.ts`, `lib/queue/*`, `lib/deepgram/*`, `lib/media/*` — all done, all working. This tutorial sits on top of it and only touches the **money layer**.

---

## Step 0 — Prerequisites: finish tutorial #1's grant side (and fix the bugs)

### WHY

You cannot charge credits that nobody can earn. The webhook is the only place money becomes credits, and right now it's a `console.log` that verifies nothing. Anyone could POST a fake `invoice.paid` and mint infinite credits — or worse, your real checkout would just sit there granting nothing.

### HOW

**Part A — fix `lib/billing/credits.ts`.** Rename the function, point at the right table, and scope the update to one user:

```ts
export async function grantCredits({   // fixed name — matches tutorial #1
  userId,
  amount,
  stripeEventId,
  invoiceId,
  reason = "subscription payment",
}: GrantParams) {
  // ... ledger upsert unchanged ...

  // BUG 2 fixed: "profiles" plural
  const { error: balanceError } = await supabaseAdmin
    .from("profiles")
    .update({ credits: amount, updated_at: new Date().toISOString() })
    .eq("id", userId);                 // BUG 3 fixed: scope to THIS user

  // ...
}
```

**Part B — create `lib/billing/fulfillment.ts` and the real webhook route.** This is tutorial #1, Steps 4 and 5, verbatim. If you didn't type it then, type it now: `fulfillCheckoutSession`, `handleInvoicePaid`, `syncSubscription`, `revokeAccess` in `lib/billing/fulfillment.ts`, and the signature-verifying `POST` in `app/api/webhooks/route.ts` (`request.text()` — never `.json()` — then `stripe.webhooks.constructEvent`, then dispatch, then 200).

**Part C — env vars.** Add `STRIPE_WEBHOOK_SECRET=whsec_...` to `.env.local` (from `npx stripe listen --forward-to localhost:3000/api/webhooks`) and the empty line to `.env.example`.

**Part D — confirm the schema.** In Supabase SQL Editor, confirm `profiles` and `credit_transactions` exist with the columns from tutorial #1 — you're about to add columns to `credit_transactions` in Step 2, and the RPC in Step 2 replaces the old `spend_credit`.

### TRY IT

Close the file. Say out loud what the missing `.eq("id", userId)` would have done to your whole user base. Then answer: why does the webhook read `request.text()` and not `request.json()`? — Answer: the signature is computed over the **exact raw bytes**; re-serializing breaks the HMAC.

---

## Step 1 — Dependencies and configuration

### WHY

Two new things: a way to read the real duration (`ffprobe`), and a single home for the pricing rules (bucket size, plan caps, credit rate) so the money math lives in one file instead of leaking across the app.

For probing, you'll use **`ffprobe-static`** — an npm package that ships the ffprobe binary. It's the same engine that powers ffmpeg, and it understands every format you currently accept (`mp3`, `mp4`, `wav`, `mov`, `m4a`, `ogg`, `webm` — see `app/api/upload-url/route.ts`).

### HOW

```bash
npm install ffprobe-static
```

**`lib/billing/pricing.ts`** — the single source of truth for the economics. Pure functions, no I/O, unit-testable:

```ts
import "server-only";

// 1 credit per 10 minutes of media. Tune this constant to change the bucket
// size (e.g. 300 → a 1-minute clip costs 1 credit, 30 min costs 6).
export const BUCKET_SECONDS = 600;

// Grants: credits per $1 paid. $19 Pro → floor(19 × 2.6) = 49 credits ≈ 490 min.
// (Tutorial #1's file has 1; this repo's half-finished file has 2.)
export const CREDIT_RATE = 2.6;

// Per-plan hard caps on PROBED duration (seconds). "Unlimited" still needs a
// ceiling — it bounds your worst-case Deepgram bill per upload.
export const PLAN_MAX_DURATION_SECONDS: Record<string, number> = {
  free: 1_800,       // 30 min — matches the free tier copy
  pro: 7_200,        // 2 hr — matches the Pro copy
  enterprise: 14_400, // 4 hr — generous, still bounded
};

export function creditsForDuration(durationSeconds: number): number {
  return Math.max(1, Math.ceil(durationSeconds / BUCKET_SECONDS));
}

export function planMaxDurationSeconds(plan: string | null | undefined): number {
  return PLAN_MAX_DURATION_SECONDS[plan ?? "free"] ?? PLAN_MAX_DURATION_SECONDS.free;
}
```

> **Deployment note:** `ffprobe-static` ships a native binary. Your webhook and `upload-complete` run in the **web** process, so the binary must be present in the web image too — not just the worker. Add it to `docker/Dockerfile.web` (it installs with `npm install`, but confirm the binary path is copied, or run a `probe --version` smoke in the healthcheck) and to `task-definition-web.json` the same way the other Stripe vars are handled. Local dev works because npm installs it into `node_modules`.

### TRY IT

Without looking, write `creditsForDuration` from memory for inputs `300`, `599`, `600`, `601`, `0`. — Answer: `1, 1, 1, 2, 1` (the `max(1, …)` guarantees even a sub-10-minute clip costs something — Deepgram charges you for it, after all).

---

## Step 2 — Database: spend by duration, idempotently

### WHY

The old `spend_credit(user_uuid)` function decrements exactly 1. You need it to (1) compute the cost from the **real** duration, (2) do it atomically, and (3) write the duration into the ledger so the user's transaction history shows *why* they were charged. Plus you need an **idempotency key** on the spend side — the same "the same event can't grant twice" protection the grants already have, applied to "the same upload can't charge twice."

### HOW

Open Supabase → SQL Editor → paste and run:

```sql
-- 1. Extend the ledger with what a charge happened FOR.
alter table public.credit_transactions
  add column duration_seconds integer,
  add column minutes_charged  integer,
  add column media_post_id    uuid;

-- 2. Idempotency: one upload may be charged at most once.
--    (Postgres lets multiple NULLs coexist, so grant rows — which have no
--    media_post_id — are unaffected.)
create unique index credit_transactions_media_post_id_key
  on public.credit_transactions(media_post_id);

-- 3. Also store the probed duration on the post itself, so the worker can
--    reconcile against Deepgram's metadata later.
alter table public.media_posts
  add column duration_seconds integer;
```

Then **replace** the old `spend_credit` with the duration-aware version:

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
  -- The bucketing rule lives HERE so it can never drift from the app.
  cost := greatest(1, ceil(duration_seconds / 600.0));

  -- One atomic statement: either it decrements, or it does nothing.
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

If a duplicate `media_post_id` ever slips through (a retried request racing past the pre-check), the insert throws a `unique_violation` **and the whole function rolls back** — the decrement is undone. That's your atomic backstop.

### TRY IT

Say out loud: *why* does `media_post_id` get a `UNIQUE` index when `stripe_event_id` already has one? — Answer: different lifecycle. `stripe_event_id` stops Stripe's at-least-once webhook deliveries from double-granting; `media_post_id` stops your own clients' at-least-once HTTP retries from double-charging. Both are "the same intent arriving twice must only take effect once."

---

## Step 3 — `lib/media/probe.ts`: read the truth from the file

### WHY

This is the centerpiece of the whole tutorial — the answer to *"how do we charge by duration without trusting the client?"* You download the uploaded bytes to a temp dir and run ffprobe on them. ffprobe reads container metadata (`format.duration`) and returns seconds. For mp3/wav/mp4/mov/webm/ogg it's fast and accurate.

Two production decisions baked in:

1. **Probe the local file, not a URL.** ffprobe can read remote URLs, but a "probe from URL" couples your billing to a third-party range-request quirk. Downloading to `os.tmpdir()` first is deterministic and testable. Your 50MB upload cap (`app/api/upload-url/route.ts`) keeps this cheap.
2. **Reject when there is no answer.** If ffprobe can't produce a positive, finite duration, the file is suspicious (or corrupt) — return a typed error and refuse to charge *anything*. Never fall back to the client's number.

### HOW

`lib/media/probe.ts`:

```ts
import "server-only";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import ffprobeStatic from "ffprobe-static";

const execFileAsync = promisify(execFile);

export class ProbeError extends Error {}

// Downloads the file and returns its REAL duration in seconds.
// Throws ProbeError if the file can't be downloaded or its duration read.
export async function probeMediaDuration(publicUrl: string): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "deowi-probe-"));
  const localPath = join(dir, "media.bin");

  try {
    const res = await fetch(publicUrl);
    if (!res.ok || !res.body) {
      throw new ProbeError(`Failed to download media (HTTP ${res.status})`);
    }
    await pipeline(
      Readable.fromWeb(res.body as never),
      createWriteStream(localPath),
    );

    const { stdout } = await execFileAsync(ffprobeStatic.path, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "json",
      localPath,
    ]);

    const parsed = JSON.parse(stdout) as { format?: { duration?: string } };
    const seconds = Number(parsed.format?.duration);

    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new ProbeError("Could not determine media duration");
    }

    return seconds;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
```

> **Security note:** the temp dir is created with `mkdtempSync` (private, random), and `finally` always deletes it — including on error. Never write probe files to a predictable path, or an attacker can plant a symlink and get your service-role process to read/write arbitrary files.

### TRY IT

What is the *first* thing you do with the downloaded file, and why is `finally` (not `catch`) the right place to clean up? — Answer: probe it; `finally` runs whether the probe throws or succeeds, so a crashed probe can't leak temp files into `/tmp`.

---

## Step 4 — Rewrite `app/api/upload-complete/route.ts`: probe → validate → charge → record → enqueue

### WHY

This route is the choke point between "user uploaded bytes" and "we spend a credit." It must, in order:

1. Prove the user is logged in (already there).
2. **Probe the real duration** — ignoring anything the client sent.
3. Reject files longer than the plan allows (422) — a Free user uploading 31 minutes should never reach the queue.
4. Atomically spend the cost (402 if broke).
5. Record the `media_posts` row *with* the probed duration.
6. Enqueue.

The route also takes an `uploadToken` — the client's `crypto.randomUUID()` from the upload dialog — used as the idempotency key. A retried request with the same token is detected up front (friendly 200), and the DB unique index is the backstop if two requests race.

### HOW

Replace the entire contents of `app/api/upload-complete/route.ts`:

```ts
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient, createClient } from "@/lib/server";
import { enqueueJob } from "@/lib/queue/enqueue";
import { probeMediaDuration, ProbeError } from "@/lib/media/probe";
import { creditsForDuration, planMaxDurationSeconds } from "@/lib/billing/pricing";

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { storagePath, uploadToken } = await request.json();
  if (!storagePath) {
    return NextResponse.json({ error: "Storage path is required" }, { status: 400 });
  }

  const supabaseAdmin = createAdminClient();

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("plan, credits")
    .eq("id", user.id)
    .single();
  const plan = profile?.plan ?? "free";

  // --- 1. The truth comes from the FILE, never the client. ---------------
  const { data: urlData } = supabase.storage
    .from("media-uploads")
    .getPublicUrl(storagePath);

  let durationSeconds: number;
  try {
    durationSeconds = await probeMediaDuration(urlData.publicUrl);
  } catch (err) {
    console.error("Probe failed:", err);
    return NextResponse.json(
      { error: "Could not verify media duration" },
      { status: 422 },
    );
  }

  // --- 2. Plan cap, enforced on the PROBED duration. ---------------------
  const maxSeconds = planMaxDurationSeconds(plan);
  if (durationSeconds > maxSeconds) {
    return NextResponse.json(
      { error: `This plan supports up to ${Math.floor(maxSeconds / 60)} minutes of media` },
      { status: 422 },
    );
  }

  // --- 3. Idempotency: a retried request must not charge twice. ----------
  const token = uploadToken ?? crypto.randomUUID();
  const { data: existing } = await supabaseAdmin
    .from("credit_transactions")
    .select("user_id")
    .eq("media_post_id", token)
    .maybeSingle();

  if (existing) {
    return NextResponse.json({ success: true, duplicate: true });
  }

  // --- 4. Atomic spend. ---------------------------------------------------
  const cost = creditsForDuration(durationSeconds);
  const { data: newBalance, error: rpcError } = await supabaseAdmin.rpc(
    "spend_credit",
    {
      user_uuid: user.id,
      duration_seconds: Math.round(durationSeconds),
      media_post_id: token,
    },
  );

  if (rpcError) {
    console.error("spend_credit failed:", rpcError);
    return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
  }
  if (newBalance === -1) {
    return NextResponse.json(
      { error: "Not enough credits. Upgrade your plan." },
      { status: 402 },
    );
  }

  // --- 5. Record the media row WITH the probed duration. ------------------
  const fileName = storagePath.split("/").pop()?.replace(/^\d+-/, "") || "Untitled";
  const { data: dbData, error: dbError } = await supabase
    .from("media_posts")
    .insert({
      id: token,
      user_id: user.id,
      title: fileName,
      source_type: "upload",
      file_url: urlData.publicUrl,
      storage_path: storagePath,
      status: "pending",
      duration_seconds: Math.round(durationSeconds),
    })
    .select()
    .single();

  if (dbError) {
    console.error("DB insert error:", dbError);
    return NextResponse.json(
      { error: "Failed to save media record" },
      { status: 500 },
    );
  }

  // --- 6. Enqueue. ---------------------------------------------------------
  const result = await enqueueJob({
    postId: dbData.id,
    fileUrl: urlData.publicUrl,
    userId: user.id,
  });

  if (!result.success) {
    console.error("Enqueue failed:", result.error);
  }

  return NextResponse.json({
    success: true,
    mediaId: dbData.id,
    creditsSpent: cost,
    creditsRemaining: newBalance,
  });
}
```

> **Why `id: token` on the insert?** The `media_posts` row is keyed by the *same* idempotency token, so a double-submit can't create two media rows either. The spend RPC and the media row are two halves of one intent, and both are protected by the same key.

### TRY IT

The client sends `{ storagePath, uploadToken: "abc" }`, the request fires twice, and both arrive *before* the first has finished. Walk through what protects you. — Answer: the `maybeSingle` pre-check is the friendly path but it **loses the race** (both calls see nothing) — the real wall is the `media_post_id` UNIQUE index: whichever `spend_credit` wins commits its row, the other throws `unique_violation`, and the whole function (including its decrement) rolls back. Money can't double-move.

---

## Step 5 — The upload dialog: send the token, show an estimate (UI only)

### WHY

Two client-side changes. First, the dialog already generates a `tempId` after the PUT succeeds (`components/dashboard/upload-dialog.tsx:127`) — send it as `uploadToken` so the server's idempotency key is actually populated. Second, show the user what this upload *will* cost — good UX, and the honest framing is "estimate," because the server decides the real number.

### HOW

In `components/dashboard/upload-dialog.tsx`, pass the token in the `upload-complete` call:

```ts
axios.post("/api/upload-complete", { storagePath, uploadToken: tempId }, {
  headers: { "Content-Type": "application/json" },
});
```

For the estimate, read the file's real duration on the client with a tiny helper (this is display-only — the server ignores it for billing):

```ts
export function readMediaDuration(file: File): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(
      file.type.startsWith("video/") ? "video" : "audio",
    );
    el.preload = "metadata";
    el.onloadedmetadata = () => {
      resolve(el.duration);
      URL.revokeObjectURL(url);
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read duration"));
    };
    el.src = url;
  });
}
```

Then show `~${creditsForDuration(duration)} credits` next to the file name when a file is selected. The bucket rule is copied in the client purely for display; the authoritative copy lives in `spend_credit`.

### TRY IT

Why is showing the estimate fine, even though we just spent three steps refusing to trust the client? — Answer: the estimate has **no authority** — it's a hint in a UI, while the server probes the actual file and charges the actual number. Decoration vs. evidence.

---

## Step 6 — Worker reconciliation: settle the truth against Deepgram (advanced, recommended)

### WHY

ffprobe reads container metadata — usually correct, but *container duration* and *decoded audio duration* can differ (variable-bitrate audio, streams with padding, format quirks). Deepgram's transcription response returns the **actual decoded audio duration** in `metadata.duration`. In the worker, right after transcription, cross-check: if Deepgram says the audio was longer than what you charged for, **charge the difference** before continuing. This is the production-grade "settle" half of reserve-and-settle.

### HOW

Add a delta-charge RPC (same atomic pattern, but takes a pre-computed cost instead of recomputing from seconds):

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

Then, in `worker/index.ts`, after `stepTranscribe` succeeds — before chaining to AI generation — reconcile:

```ts
import { creditsForDuration } from "../lib/billing/pricing";
import { createAdminClient } from "../lib/server";

// inside the transcription worker, after result.success:
const actual = result.rawResult.metadata?.duration;
if (typeof actual === "number" && actual > 0) {
  const charged = creditsForDuration(job.data.probedDuration ?? 0);
  const expected = creditsForDuration(actual);

  if (expected > charged) {
    const supabaseAdmin = createAdminClient();
    const { data: balance } = await supabaseAdmin.rpc("spend_credit_delta", {
      user_uuid: userId,
      cost: expected - charged,
      media_post_id: postId,
      reason: `reconciliation (${postId})`,
    });

    if (balance === -1) {
      throw new Error(
        `Insufficient credits for actual duration (${Math.round(actual)}s)`,
      );
    }
  } else if (expected < charged) {
    // Over-charged. Log it now; batch-refund via the ledger after you ship.
    console.warn(
      `OVERCHARGE post=${postId}: charged ${charged}, actual ${expected}`,
    );
  }
}
```

The `probedDuration` needs to travel with the job — pass it through in the enqueue payload and from `media_posts.duration_seconds`:

```ts
// in enqueueJob's job data and the worker's job.data:
probedDuration: job.data.probedDuration
```

> **Refund honesty:** this step protects *you* from undercharging. Overcharging is rarer and safer to fix as a batch: query `credit_transactions` for `reason = 'reconciliation'` rows where `metadata.duration` disagreed, and issue a `grant` row for the difference. An automatic `refund_credit` RPC is a good follow-up exercise — the ledger makes it auditable.

### TRY IT

A user uploads an MP3 whose container says 9 minutes but decodes to 11. Walk through the money. — Answer: ffprobe reads 9 min → `creditsForDuration(540s)` = 1 credit charged. Deepgram reports 660s → `creditsForDuration(660s)` = 2 → delta 1 → `spend_credit_delta` takes a second credit → total 2, which matches reality. Nobody free-loaded 20% of a Deepgram bill.

---

## Step 7 — Show the balance and the transaction history

### WHY

A credit system nobody can see is a support-ticket factory. Users need (1) their current balance in the header, and (2) a ledger view — every grant and every spend, with the minutes and reason. RLS already lets a user read their own `credit_transactions` rows (tutorial #1 set that up), so this is pure read + render.

### HOW

**`lib/dal.ts`** — two reads, both going through the cookie client (RLS scopes them to the user):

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

export type CreditTransaction = {
  id: string;
  amount: number;
  type: "grant" | "spend";
  reason: string | null;
  duration_seconds: number | null;
  minutes_charged: number | null;
  created_at: string;
};

export async function getUserCreditTransactions(): Promise<CreditTransaction[]> {
  const { userId } = await verifySession();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("credit_transactions")
    .select("id, amount, type, reason, duration_seconds, minutes_charged, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) {
    console.error("Failed to fetch credit history:", error);
    return [];
  }

  return data as CreditTransaction[];
}
```

**Header badge** — extend `components/dashboard/header.tsx` with an optional `credits` prop and render `{credits} credits` next to the theme toggle, then pass it from `app/dashboard/page.tsx`:

```ts
const credits = await getUserCredits();
// ...
<DashboardContent ... credits={credits} />
```

**History list** — a small component (`components/dashboard/transaction-history.tsx`) that maps `getUserCreditTransactions()` to rows: `+49` / `−2`, the reason, and for spends `(23 min)`. A `+` amount is a `grant`, a `−` is a `spend`.

### TRY IT

Why do these two functions go through `createClient()` (the cookie client) instead of `createAdminClient()`? — Answer: the reader **is** the logged-in user; RLS guarantees they only ever see their own rows. The admin client bypasses RLS and must stay server-side-only for webhooks and workers.

---

## Step 8 — Make the pricing page tell the truth

### WHY

The copy says "50 uploads" but you now charge by minutes. Free's "3 uploads / up to 30 min" still works under the bucket rule, but Pro's "50 uploads" has no meaning anymore. Words and meter must agree, or your first support email writes itself.

### HOW

In `components/pricing/PricingCards.tsx` and `components/landing/pricing.tsx`, swap the "uploads" lines for minutes:

| Plan | Old feature | New feature |
|---|---|---|
| Free | `3 uploads per month` / `Up to 30 min recordings` | `30 min of processing / month` / `Up to 30 min per upload` |
| Pro | `50 uploads per month` | `~500 min of processing / month` (49 credits × 10 min) |
| Enterprise | `Unlimited uploads` / `Unlimited recording length` | `Unlimited minutes` / `Up to 4 hr per upload` |

Re-run the numbers whenever you touch `CREDIT_RATE` or `BUCKET_SECONDS`: **credits per month = `floor(price × CREDIT_RATE)`**, **minutes per month = credits × 10**.

### TRY IT

With `CREDIT_RATE = 2.6`, how many minutes does Enterprise ($99) get? — Answer: `floor(99 × 2.6) = 257 credits → 2,570 min`. Roughly 43 hours. If that's more generosity than you intend, lower the rate — which is the whole point of having the math in one file.

---

## Step 9 — Test end-to-end

### WHY

You cannot trust duration-billing code you've never watched fail. The good news: this system is testable without Stripe at all — the money is already in `profiles.credits`. Seed a balance, upload, and watch the ledger.

### HOW

1. **Start the stack:**
   ```bash
   npm run dev
   ```
   (Plus Redis + the worker if you want the pipeline to complete.)
2. **Seed a balance** in Supabase: set `profiles.credits = 5` on your test user.
3. **Probe sanity check:** grab any mp3, run `npx ffprobe -v error -show_entries format=duration -of json file.mp3` and note the number. Upload that exact file and confirm `credit_transactions` shows `amount = creditsForDuration(duration)` and `duration_seconds` matches.
4. **Bucket test:** upload an 11-minute file → expect `−2`. Upload a 9-minute file → expect `−1` (the `max(1, …)` floor).
5. **402 test:** drain the balance, upload again → expect HTTP `402 Not enough credits. Upgrade your plan.`
6. **Plan cap test:** with a Free account, upload a 31-minute file → expect HTTP `422 This plan supports up to 30 minutes of media`.
7. **Tamper test (the important one):** upload a 20-minute file but hand-craft the request with `{ storagePath, uploadToken, durationSeconds: 1 }`. The charge must be `−2`, **not** `−1`. The server ignores the client's number entirely.
8. **Idempotency test:** fire the same `uploadToken` request twice. Second call returns `duplicate: true` and the ledger has exactly one `spend` row.
9. **Reconciliation test (if Step 6 is done):** process a VBR mp3 where container duration < decoded duration, and confirm a `reconciliation` spend row appears.
10. **History test:** open the dashboard, confirm the badge balance and the ledger rows (`+grant` from the webhook, `−2 spend 20 min`).

### TRY IT

Which test would catch a regression where someone accidentally reverts `spend_credit` to a flat 1? — Answer: the **tamper test** — a 20-minute file charged `−1` instead of `−2` is the fastest possible signal that the cost model stopped reading duration.

---

## Pitfall checklist (print this mentally)

- [ ] `ffprobe-static` is installed in the **web** process (`Dockerfile.web` / `task-definition-web.json`), not just the worker.
- [ ] The client's reported duration is **never** used for billing — the server probes the file (`probeMediaDuration`) and charges the probed value.
- [ ] Probe temp files use `mkdtempSync` and are deleted in a `finally` block.
- [ ] Probe failure or non-finite duration → **422**, never a fallback to the client's number.
- [ ] Plan caps are enforced on the **probed** duration (Free 1800s / Pro 7200s / Enterprise 14400s).
- [ ] `spend_credit` computes cost inside SQL: `greatest(1, ceil(duration_seconds / 600.0))` — one source of truth for the bucket rule.
- [ ] The decrement is a single atomic `UPDATE ... WHERE credits >= cost`; insufficient funds returns `-1` → 402.
- [ ] `media_post_id` is UNIQUE on `credit_transactions`; the route pre-checks it and the DB enforces it under race.
- [ ] The `media_posts` row is inserted with `id = uploadToken`, so a double-submit can't duplicate media either.
- [ ] `credit_transactions` records `duration_seconds` and `minutes_charged` — the history UI and reconciliation depend on it.
- [ ] `granCredits` → `grantCredits`, `profile` → `profiles`, and `.eq("id", userId)` are fixed in `lib/billing/credits.ts`.
- [ ] Reconciliation (Step 6) undercharges you if skipped; the worker cross-checks Deepgram `metadata.duration`.
- [ ] Pricing copy matches the meter: Free "30 min", Pro "~500 min", Enterprise "unlimited" — rerun the math when you tune `CREDIT_RATE`.
- [ ] History/balance reads go through the cookie client + RLS; the admin client stays in webhooks and workers.

---

## Final challenge — rebuild from scratch

A few days later, in a **fresh Next.js + Supabase project** (no peeking at this repo), build:

1. A `probeMediaDuration` that downloads a file, runs ffprobe, and throws a typed error on any non-positive/finite duration.
2. A `spend_credit` SQL function that takes a duration + idempotency key, computes cost atomically, writes the ledger row, and returns `-1` on insufficient funds.
3. An `upload-complete` route that probes → validates against a plan cap → charges → records the media row → enqueues, in that order, idempotent under double-submit.
4. A client that sends an idempotency token but whose reported duration has zero billing authority.
5. A worker reconciliation that settles the real audio duration against the charged duration.
6. A history view (ledger) using RLS — grants and spends with durations.
7. Prove the tamper test: a hand-crafted `durationSeconds: 1` request still charges by the probed length.

If you can do all seven from a blank page, you own this. If you get stuck, the three truths from **Part 0** are the breadcrumbs back — especially the first one: *the client's numbers are decorations, not evidence.*

---

## Reference

- ffprobe docs: https://ffmpeg.org/ffprobe.html
- `ffprobe-static` (bundled binary): https://www.npmjs.com/package/ffprobe-static
- Deepgram response `metadata.duration`: https://developers.deepgram.com/reference/listen-media
- Supabase RPC / security definer: https://supabase.com/docs/guides/database/functions
- Tutorial #1 (grants, webhook, schema): `docs/stripe-webhook-credits-tutorial.md`
- In-repo map: `lib/billing/pricing.ts`, `lib/media/probe.ts`, `app/api/upload-complete/route.ts`, `lib/dal.ts`, `worker/index.ts`
