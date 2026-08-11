"use client";

import { motion } from "framer-motion";
import { staggerContainer, staggerItem } from "@/lib/motion";
import CheckmarkCard from "@/components/pricing/AnimatedCheck";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import type Stripe from "stripe";

const MotionLink = motion.create(Link);

type SuccessAnimationProps = {
  customerEmail?: string | null;
  metaData: {
    planName?: string | null;
    currency?: string;
    unitAmount?: number | null;
    interval?: Stripe.Price.Recurring.Interval;
    boughtAt: Date;
    paymentState?: Stripe.Checkout.Session.PaymentStatus | null;
  };
};

export function SuccessAnimation({
  customerEmail,
  metaData,
}: SuccessAnimationProps) {
  const { planName, currency, unitAmount, interval, boughtAt, paymentState } =
    metaData;

  const planLabel = planName ?? "Deowi Pro";

  const amount = unitAmount
    ? new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: (currency ?? "usd").toUpperCase(),
      }).format(unitAmount / 100)
    : null;

  const intervalSuffix =
    interval === "year" ? "/ yr" : interval === "month" ? "/ mo" : "";

  const renewsDate = new Date(boughtAt);
  if (interval === "year") {
    renewsDate.setFullYear(renewsDate.getFullYear() + 1);
  } else {
    renewsDate.setMonth(renewsDate.getMonth() + 1);
  }
  const renewsFormatted = renewsDate.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  return (
    <motion.div
      variants={staggerContainer}
      initial="hidden"
      animate="visible"
      className="min-h-40 bg-white text-black"
    >
      <motion.div variants={staggerItem}>
        <CheckmarkCard />
      </motion.div>

      <motion.div
        variants={staggerItem}
        className="flex flex-col items-center justify-center text-center pb-8"
      >
        <h1 className="text-3xl font-bold m-0 p-0">
          You&apos;re on {planLabel}.
        </h1>
        <p className="text-sm text-neutral-500">
          Subscription active. You&apos;re all set.
        </p>
      </motion.div>

      <motion.div
        variants={staggerItem}
        className="w-full bg-[#FAFAFA] border min-w-80 border-gray-200/80 rounded-2xl shadow-sm overflow-hidden"
      >
        <div className="p-5 flex justify-between items-center">
          <span className="font-semibold text-gray-900 text-sm">
            Deowi {planLabel}
          </span>
          <div className="flex items-baseline gap-1">
            {amount && (
              <span className="text-xl font-bold text-gray-900">{amount}</span>
            )}
            <span className="text-xs text-gray-400 font-medium">
              {intervalSuffix}
            </span>
          </div>
        </div>

        <div className="px-5">
          <div className="border-t border-gray-100" />
        </div>

        <div className="p-5 flex justify-between items-center text-xs">
          <span className="text-gray-400 font-medium">Renews</span>
          <span className="font-medium text-gray-700">{renewsFormatted}</span>
        </div>

        <div className="py-3 pt-5 px-5 border-t border-gray-200/60 bg-gray-50/50 text-center text-xs text-gray-400 font-normal">
          Cancel anytime · No questions asked
        </div>
      </motion.div>

      <motion.p
        variants={staggerItem}
        className="text-xs text-gray-500 pt-10 pb-5 text-center"
      >
        Receipt sent to{" "}
        <span className="font-medium text-gray-900">
          {customerEmail ?? "your email"}
        </span>
      </motion.p>

      <motion.div variants={staggerItem} className="w-full space-y-3">
        <MotionLink
          href="/dashboard"
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.98 }}
          className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-linear-to-r from-purple-600 to-blue-500 text-white font-medium text-sm shadow-md shadow-purple-500/20 hover:opacity-95 transition-opacity"
        >
          <span>Go to dashboard</span>
          <ArrowRight className="w-4 h-4" />
        </MotionLink>

        <MotionLink
          href="/dashboard/pricing"
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.98 }}
          className="w-full py-3 px-4 flex items-center justify-center rounded-full bg-white border border-gray-200 text-gray-600 font-medium text-sm hover:bg-gray-50 transition-colors"
        >
          Manage billing
        </MotionLink>
      </motion.div>
    </motion.div>
  );
}
