import Stripe from "stripe";
import { stripe } from "../stripe";
import { createAdminClient } from "../server";
import { amountToCredits, grantCredits } from "./credits";

const supabaseAdmin = createAdminClient();

const PLAN_BY_PRICE_ID: Record<string, string> = {
  [process.env.PRO_PLAN_MONTHLY_PRICE_ID ?? ""]: "pro",
  [process.env.PRO_PLAN_YEARLY_PRICE_ID ?? ""]: "pro",
  [process.env.ENTERPRISE_PLAN_MONTHLY_PRICE_ID ?? ""]: "enterprise",
  [process.env.ENTERPRISE_PLAN_YEARLY_PRICE_ID ?? ""]: "enterprise",
};

function getPlanFromPriceId(priceId?: string | null) {
  return (priceId && PLAN_BY_PRICE_ID[priceId]) || "free";
}

function getSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  if (invoice.parent?.type !== "subscription_details") return null;

  const details = invoice.parent?.subscription_details;

  if (!details) return null;

  return typeof details.subscription === "string"
    ? details.subscription
    : (details.subscription.id ?? null);
}

function getSubscriptionId(session: Stripe.Checkout.Session) {
  return typeof session.subscription == "string"
    ? session.subscription
    : (session.subscription?.id ?? null);
}

function getCustomerId(
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null,
): string | null {
  return typeof customer === "string" ? customer : (customer?.id ?? null);
}

async function upsertProfile({
  userId,
  email,
  plan,
  customerId,
  subscriptionId,
  status,
  currentPeriodEnd,
}: {
  userId: string;
  email?: string | null;
  plan: string;
  customerId: string | null;
  subscriptionId: string | null;
  status: string | null;
  currentPeriodEnd: Date | null;
}) {
  const { error } = await supabaseAdmin.from("profiles").upsert(
    {
      id: userId,
      email: email ?? undefined,
      plan,
      stripe_customer_id: customerId ?? undefined,
      stripe_subscription_id: subscriptionId ?? undefined,
      subscription_status: status ?? undefined,
      current_period_end: currentPeriodEnd ?? undefined,
      updated_at: new Date().toISOString(),
    },
    {
      onConflict: "id",
      defaultToNull: false,
    },
  );

  if (error) {
    throw new Error(`upsertProfile Failed: ${error.message}`);
  }
}

function subscriptionPeriodEnd(
  subscription: Stripe.Subscription | null,
): Date | null {
  const ts = subscription?.items.data[0].current_period_end;
  return ts ? new Date(ts * 1000) : null;
}

export async function fulFillCheckoutSession(session: Stripe.Checkout.Session) {
  if (session.mode !== "subscription") {
    console.log(`Skipping non subscription checkout: ${session.id}`);
    return;
  }

  if (session.payment_status !== "paid") {
    console.log(`Skipping unpaid subscription checkout: ${session.id}`);
    return;
  }

  const userId = session.metadata?.userId ?? session.client_reference_id;
  if (!userId) {
    throw Error(`checkout ${session.id} has no userId metadata`);
  }

  const subscriptionId = getSubscriptionId(session);
  const customerId = getCustomerId(session.customer);

  const subscription = subscriptionId
    ? await stripe.subscriptions.retrieve(subscriptionId)
    : null;

  const plan = getPlanFromPriceId(subscription?.items.data[0].price.id);

  await upsertProfile({
    userId,
    email: session.customer_details?.email,
    plan,
    customerId,
    subscriptionId,
    status: subscription?.status ?? "active",
    currentPeriodEnd: subscriptionPeriodEnd(subscription),
  });

  const amountPaid = session.amount_total ?? session.amount_subtotal ?? 0;
  const credits = amountToCredits(amountPaid);

  if (credits > 0) {
    await grantCredits({
      userId,
      amount: credits,
      stripeEventId: `session:${session.id}`,
      invoiceId: session.id,
      reason: `intial checkout (${plan})`,
    });
  }
}

export async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const customerId = getCustomerId(invoice.customer);
  const subscriptionId = getSubscriptionIdFromInvoice(invoice);

  if (invoice.billing_reason === "subscription_create") {
    console.log(`Skipping: Already handled by checkout session: ${invoice.id}`);
    return;
  }

  if (!subscriptionId) {
    console.log(`invoice ${invoice.id} has no subscription; skipping;`);
    return;
  }
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const plan = getPlanFromPriceId(subscription.items.data[0].price.id);

  if (!customerId) {
    throw new Error(`invoice: ${invoice.id}: no customer id`);
  }

  const { error: profileError, data: userProfile } = await supabaseAdmin
    .from("profiles")
    .select("*")
    .eq("stripe_customer_id", customerId)
    .maybeSingle();

  if (!userProfile || profileError) {
    throw new Error(`No customer with this customer Id exists`);
  }

  await upsertProfile({
    userId: userProfile.id,
    email: userProfile.email,
    plan,
    customerId,
    subscriptionId,
    status: subscription.status ?? "active",
    currentPeriodEnd: subscriptionPeriodEnd(subscription),
  });

  const credits = amountToCredits(invoice.amount_paid);

  if (credits > 0) {
    await grantCredits({
      userId: userProfile.id,
      amount: credits,
      stripeEventId: `invoice:${invoice.id}`,
      invoiceId: invoice.id,
    });
  }
}

export async function syncSubscription(subscription: Stripe.Subscription) {
  const { error: profileError, data: userProfile } = await supabaseAdmin
    .from("profiles")
    .select("*")
    .eq("stripe_subscription_id", subscription.id)
    .maybeSingle();

  if (profileError || !userProfile) {
    console.error(
      `CRITICAL: No profile for subscription ${subscription.id}. Subscription : ${subscription.status}`,
    );
    return;
  }
  const stripeSubscription = await stripe.subscriptions.retrieve(
    subscription.id,
  );
  const plan = getPlanFromPriceId(stripeSubscription.items.data[0].price.id);

  const { error } = await supabaseAdmin
    .from("profiles")
    .update({
      plan,
      subscription_status: stripeSubscription.status,
      current_period_end: subscriptionPeriodEnd(subscription),
      updated_at: new Date().toISOString(),
    })
    .eq("id", userProfile.id);
  if (error) {
    throw new Error(
      `Failed to update the user's subscription: ${error.message}`,
    );
  }
}

export async function revokeAccess(subscription: Stripe.Subscription) {
  const { error, data } = await supabaseAdmin
    .from("profiles")
    .update({
      plan: "free",
      subscription_status: "canceled",
      credits: 0,
      updated_at: new Date().toISOString(),
      stripe_subscription_id: null,
      current_period_end: null,
    })
    .eq("stripe_subscription_id", subscription.id)
    .select();

  if (error) {
    throw new Error(
      `Profile update failed for revoke access: ${error.message}`,
    );
  }

  if (!data.length) {
    console.error(`No profile found for subscription: ${subscription.id}`);
  }
}
