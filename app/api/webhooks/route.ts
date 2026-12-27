import { NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import Stripe from "stripe";
import {
  fulFillCheckoutSession,
  handleInvoicePaid,
  revokeAccess,
  syncSubscription,
} from "@/lib/billing/fulfillment";

export async function POST(req: Request) {
  const raw = await req.text();
  const stripeSignature = req.headers.get("stripe-signature");

  if (!stripeSignature) {
    return NextResponse.json({ message: "Missing signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      raw,
      stripeSignature,
      process.env.STRIPE_WEBHOOK_SECRET ?? "",
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return NextResponse.json(
      {
        error: true,
        message: `Webhook Error: ${message}`,
      },
      { status: 400 },
    );
  }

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
    const message = err instanceof Error ? err.message : String(err);

    console.log(`Webhook Handler Error: ${message}`);
    return NextResponse.json(
      {
        error: true,
        message: `Webhook Handler Error: ${message}`,
      },
      { status: 500 },
    );
  }

  return NextResponse.json({ received: true }, { status: 200 });
}
