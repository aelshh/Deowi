import { createClient } from "@/lib/server";
import { stripe } from "@/lib/stripe";
import { NextRequest, NextResponse } from "next/server";

export const PLAN_TYPE = ["pro", "enterprise"] as const;
export const BILLING_TYPE = ["monthly", "yearly"] as const;

type Plan = (typeof PLAN_TYPE)[number];
type Billing = (typeof BILLING_TYPE)[number];

export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const body = await req.json();
    const plan = body.plan as unknown;
    const billing = body.billing as unknown;

    if (typeof plan !== "string" || !PLAN_TYPE.includes(plan as Plan)) {
      return NextResponse.json(
        { error: "Choose a valid plan" },
        { status: 400 },
      );
    }
    if (
      typeof billing !== "string" ||
      !BILLING_TYPE.includes(billing as Billing)
    ) {
      return NextResponse.json(
        { error: "Choose a valid billing period" },
        { status: 400 },
      );
    }

    const origin = process.env.NEXT_PUBLIC_SITE_URL;

    if (!origin) {
      console.error("Missing NEXT_PUBLIC_SITE_URL");
      return NextResponse.json(
        { error: "Something went wrong" },
        { status: 500 },
      );
    }

    const prices: Record<Plan, Record<Billing, string | undefined>> = {
      pro: {
        monthly: process.env.PRO_PLAN_MONTHLY_PRICE_ID,
        yearly: process.env.PRO_PLAN_YEARLY_PRICE_ID,
      },
      enterprise: {
        monthly: process.env.ENTERPRISE_PLAN_MONTHLY_PRICE_ID,
        yearly: process.env.ENTERPRISE_PLAN_YEARLY_PRICE_ID,
      },
    };

    const priceId = prices[plan as Plan]?.[billing as Billing];

    if (!priceId) {
      console.error("Missing priceId for the plan: ", plan);

      return NextResponse.json(
        { error: "Plan misconfigured" },
        { status: 500 },
      );
    }

    const session = await stripe.checkout.sessions.create({
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      mode: "subscription",
      customer_email: user.email,
      success_url: `${origin}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/dashboard/pricing`,
      integration_identifier: "hosted_web_pricing_page",
      client_reference_id: user.id,
      metadata: { userId: user.id },
    });

    if (!session.url) {
      console.error("Session Url generation failed", session);
      return NextResponse.json(
        { error: "Something went wrong" },
        { status: 500 },
      );
    }

    return NextResponse.json({ sessionUrl: session.url }, { status: 200 });
  } catch (err) {
    console.error("Stripe checkout error:", err);
    return NextResponse.json(
      { error: "Something went wrong" },
      { status: 500 },
    );
  }
}
