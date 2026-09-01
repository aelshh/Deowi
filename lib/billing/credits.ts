import "server-only";
import { createAdminClient } from "../server";

export const CREDIT_RATE = 2;

export function amountToCredits(amountInCents: number): number {
  return Math.floor((amountInCents / 100) * CREDIT_RATE);
}

type GrantParams = {
  userId: string;
  amount: number;
  stripeEventId: string;
  invoiceId?: string;
  reason?: string;
};

export async function grantCredits({
  userId,
  amount,
  stripeEventId,
  invoiceId,
  reason = "subscription payment",
}: GrantParams) {
  const supabaseAdmin = createAdminClient();

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from("credit_transactions")
    .upsert(
      {
        user_id: userId,
        amount,
        type: "grant",
        reason,
        stripe_event_id: stripeEventId,
        invoice_id: invoiceId ?? null,
      },
      {
        onConflict: "stripe_event_id",
        ignoreDuplicates: true,
        defaultToNull: false,
      },
    )
    .select("id");

  if (insertError) {
    console.error("grantCredit ledger insert failed: ", insertError);
    throw new Error(`grant ledger insert failed: ${insertError.message}`);
  }

  if (inserted.length === 0) {
    console.log(`grantCredits: skipping duplicate event: ${stripeEventId}`);
    return { success: true, duplicated: true };
  }

  const { error: balanceError } = await supabaseAdmin
    .from("profiles")
    .update({
      credits: amount,
      updated_at: new Date().toISOString(),
    })
    .eq("id", userId);

  if (balanceError) {
    throw new Error("grantCredits balance update failed: ", balanceError);
  }

  return {
    success: true,
    duplicated: false,
  };
}
