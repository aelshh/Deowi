"use client";

import React, { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { staggerContainer } from "@/lib/motion";
import { Check, Loader2 } from "lucide-react";
import axios from "axios";
import { toast } from "sonner";

const monthlyPlans = [
  {
    name: "Free",
    id: "free",
    price: "$0",
    description: "Perfect for trying out Deowi.",
    features: [
      "3 uploads per month",
      "Up to 30 min recordings",
      "Blog post + newsletter",
      "Basic transcription",
    ],
    cta: "Get started",
    href: "/auth/signup",
  },
  {
    name: "Pro",
    id: "pro",
    price: "$19",
    description: "For serious content creators.",
    features: [
      "50 uploads per month",
      "Up to 2hr recordings",
      "All content formats",
      "Full transcription + chapters",
      "Priority processing",
      "Export to markdown",
    ],
    cta: "Get Started",
    href: "/auth/signup",
    popular: true,
  },
  {
    name: "Enterprise",
    id: "enterprise",
    price: "$99",
    description: "For teams and agencies.",
    features: [
      "Unlimited uploads",
      "Unlimited recording length",
      "All content formats",
      "Team collaboration",
      "Custom AI fine-tuning",
      "API access",
      "Dedicated support",
    ],
    cta: "Get Started",
    href: "#",
  },
];

const yearlyPlans = monthlyPlans.map((plan) => {
  if (plan.price === "$0") return plan;
  const price = parseInt(plan.price.slice(1));
  return {
    ...plan,
    price: `$${Math.round(price * 10 * 0.75)}`,
  };
});

const PricingCards = () => {
  const [yearly, setYearly] = useState(false);
  const plans = yearly ? yearlyPlans : monthlyPlans;
  const [loadingPlan, setLoadingPlan] = useState<string | null>(null);
  const isAnyLoading = loadingPlan !== null;

  const getCheckoutSessionUrl = async (planName: string, billing: string) => {
    const origin = process.env.NEXT_PUBLIC_SITE_URL;
    setLoadingPlan(planName);

    try {
      const response = await axios.post(`${origin}/api/checkout_sessions`, {
        plan: planName,
        billing,
      });

      if (response.data.sessionUrl) {
        window.location.assign(response.data.sessionUrl);
        return;
      } else {
        toast.error("Failed to create Stripe Checkout Session");
      }
    } catch (err) {
      if (err instanceof Error) {
        toast.error(err.message);
      } else {
        toast.error("Failed to create Stripe Checkout Session");
      }
    } finally {
      setLoadingPlan(null);
    }
  };

  return (
    <>
      <div>
        <div className="mt-10 flex items-center justify-center gap-3 text-sm">
          <span
            className={
              yearly ? "text-muted-foreground" : "text-foreground font-semibold"
            }
          >
            Monthly
          </span>
          <button
            disabled={isAnyLoading}
            onClick={() => setYearly(!yearly)}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors duration-200 ${
              yearly ? "bg-accent" : "bg-muted"
            } ${isAnyLoading ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
          >
            <span
              className={`inline-block size-4 rounded-full bg-white transition-transform duration-200 ${
                yearly ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
          <span
            className={
              yearly ? "text-foreground font-semibold" : "text-muted-foreground"
            }
          >
            Yearly
          </span>
          <span className="rounded-full bg-accent/15 px-2.5 py-0.5 text-xs font-medium text-accent">
            Save 25%
          </span>
        </div>

        <motion.div
          className="mt-10 grid gap-4 md:grid-cols-3"
          variants={staggerContainer}
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-60px" }}
        >
          {plans.map((plan, i) => {
            const isLoading = plan.id === loadingPlan;
            return (
              <motion.div
                key={plan.name}
                variants={{
                  hidden: { opacity: 0, y: 12 },
                  visible: {
                    opacity: 1,
                    y: 0,
                    transition: { duration: 0.4, delay: i * 0.05 },
                  },
                }}
                className={`relative rounded-2xl p-6 flex flex-col transition-colors duration-200 md:p-8 ${
                  plan.popular
                    ? "border-2 border-accent/50 bg-surface shadow-glow"
                    : "border border-border/50 bg-surface/50 hover:border-border"
                }`}
              >
                {plan.popular && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-accent px-3 py-1 text-xs font-medium text-white">
                    Most Popular
                  </div>
                )}
                <div className="mb-6">
                  <h3 className="text-lg font-semibold">{plan.name}</h3>
                  <div className="mt-3 flex items-baseline gap-1">
                    <span className="text-4xl font-bold tracking-tight">
                      {plan.price}
                    </span>
                    {plan.price !== "$0" && (
                      <span className="text-sm text-muted-foreground">
                        /{yearly ? "yr" : "mo"}
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-sm text-muted-foreground">
                    {plan.description}
                  </p>
                </div>
                <ul className="mb-8 space-y-3 flex-1">
                  {plan.features.map((feature) => (
                    <li
                      key={feature}
                      className="flex items-center gap-2.5 text-sm text-foreground/80"
                    >
                      <div className="flex size-5 shrink-0 items-center justify-center rounded-full bg-accent/10">
                        <Check className="size-3 text-accent" />
                      </div>
                      {feature}
                    </li>
                  ))}
                </ul>
                <motion.button
                  disabled={isAnyLoading}
                  whileHover={!isAnyLoading ? { scale: 1.02 } : undefined}
                  whileTap={!isAnyLoading ? { scale: 0.98 } : undefined}
                  onClick={() => {
                    getCheckoutSessionUrl(
                      plan.id,
                      yearly ? "yearly" : "monthly",
                    );
                  }}
                  // whileHover={!isButtonLoading ? { scale: 1.2 } : {}}
                  // whileTap={!isButtonLoading ? { scale: 0.8 } : {}}
                  className={` relative flex items-center justify-center gap-2 rounded-xl py-3 h-12 text-sm min-w-35 font-medium  transition-all duration-200 ${
                    plan.popular
                      ? "bg-linear-to-r from-accent to-accent-secondary text-white shadow-md hover:shadow-glow  hover:brightness-110"
                      : "border border-border bg-surface text-foreground hover:bg-surface-hover"
                  } ${isAnyLoading ? "cursor-not-allowed opacity-75" : ""}`}
                  data-testid="cta-button"
                >
                  <AnimatePresence mode="wait" initial={false}>
                    {isLoading && plan.id !== "free" ? (
                      <motion.span
                        key="loading"
                        initial={{ opacity: 0, scale: 0.5 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.5 }}
                        transition={{ duration: 0.2, ease: "easeOut" }}
                        className="flex items-center justify-center"
                      >
                        <Loader2 className="size-5 animate-spin" />
                      </motion.span>
                    ) : (
                      <motion.span
                        key="text"
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.2, ease: "easeOut" }}
                      >
                        {plan.cta}
                      </motion.span>
                    )}
                  </AnimatePresence>
                </motion.button>
              </motion.div>
            );
          })}
        </motion.div>
      </div>
    </>
  );
};

export default PricingCards;
