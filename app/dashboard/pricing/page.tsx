import { Header } from "@/components/dashboard/header";
import PricingCards from "@/components/pricing/PricingCards";
import { verifySession } from "@/lib/dal";
const PricingPage = async () => {
  const { user, email } = await verifySession();
  const userName = user.user_metadata.full_name as string | undefined;

  return (
    <>
      <Header title="Marketing Kits" userEmail={email} userName={userName} />
      <div className="flex-1 space-y-6 overflow-y-auto p-4 md:p-6">
        <div>
          <h1 className="font-semibold text-lg mb-4">Billing & Subscription</h1>
          <p className="text-neutral-600">
            Keep track of your subscription details, update your billing
            information, and control your account&apos; payment
          </p>
        </div>
        <PricingCards />
      </div>
    </>
  );
};

export default PricingPage;
