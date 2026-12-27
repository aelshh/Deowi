"use client";

import { motion } from "framer-motion";

type AnimatedCheckProps = {
  className?: string;
  delay?: number;
  duration?: number;
};

export function AnimatedCheck({
  className = "w-8 h-8 text-white",
  delay = 0.3,
  duration = 0.4,
}: AnimatedCheckProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <motion.path
        // Exact path coordinates from lucide-react Check icon
        d="M4 12 9 17 20 6"
        initial={{ pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{
          duration,
          delay,
          ease: "easeOut",
        }}
      />
    </svg>
  );
}

export default function CheckmarkCard() {
  return (
    <div className="flex items-center justify-center py-6 bg-white">
      {/* Circle scaling in */}
      <motion.div
        initial={{ scale: 0, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{
          type: "spring",
          stiffness: 260,
          damping: 20,
        }}
        className="flex items-center justify-center w-15 h-15 rounded-full bg-[#34C759] shadow-md"
      >
        <AnimatedCheck delay={0.3} className="w-6 h-6 text-white" />
      </motion.div>
    </div>
  );
}
