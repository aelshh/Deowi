import React from "react";
import { stripe } from "@/lib/stripe";
import { redirect } from "next/navigation";
import { SuccessAnimation } from "@/components/success/success-animation";

type PageProps = {
  searchParams: Promise<{ session_id?: string }>;
};

const page = async ({ searchParams }: PageProps) => {
  const { session_id } = await searchParams;

  if (!session_id) {
    redirect("/dashboard");
  }

  let session;

  try {
    session = await stripe.checkout.sessions.retrieve(session_id, {
      expand: ["line_items", "payment_intent"],
    });
  } catch (err) {
    redirect("/dashboard");
  }

  const customerEmail = session.customer_details?.email;
  const item = session?.line_items?.data[0];
  const price = item?.price;

  const planName = item?.description;
  const currency = item?.currency;
  const unitAmount = price?.unit_amount;
  const interval = price?.recurring?.interval;
  const boughtAt = new Date(session.created * 1000);
  const paymentState = session?.payment_status;

  const metaData = {
    planName: planName ?? undefined,
    currency: currency ?? undefined,
    unitAmount: unitAmount ?? undefined,
    interval,
    boughtAt,
    paymentState: paymentState ?? undefined,
  };
  if (
    session.status === "open" ||
    session.status === "expired" ||
    session.status != "complete"
  ) {
    redirect("/");
  }

  if (session.status === "complete") {
    return (
      <section className="h-screen flex items-center justify-center relative w-screen bg-white">
        <div className="absolute top-3.5 left-3 h-96 w-96 rounded-full bg-accent/10 blur-[128px]" />
        <div className="absolute bottom-3.5 right-3 h-96 w-96 rounded-full bg-accent-secondary/10 blur-[128px]" />

        <SuccessAnimation
          customerEmail={customerEmail ?? undefined}
          metaData={metaData}
        />
      </section>
    );
  }
};

export default page;
