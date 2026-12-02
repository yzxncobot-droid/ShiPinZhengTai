import type { ReactNode } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { getCardStaggerDelay } from "@/lib/motion-utils";
import { cn } from "@/lib/utils";

export interface MotionCardProps {
  children: ReactNode;
  index?: number;
  className?: string;
  hoverLift?: number;
  hoverScale?: number;
}

export function MotionCard({
  children,
  index = 0,
  className,
  hoverLift = -4,
  hoverScale = 1.015,
}: MotionCardProps) {
  const prefersReducedMotion = useReducedMotion();
  const delay = getCardStaggerDelay(index);

  if (prefersReducedMotion) {
    return <div className={className}>{children}</div>;
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.12 }}
      transition={{
        duration: 0.36,
        delay,
        ease: [0.16, 1, 0.3, 1],
      }}
      whileHover={{
        y: hoverLift,
        scale: hoverScale,
        transition: { duration: 0.18, ease: [0.16, 1, 0.3, 1] },
      }}
      whileTap={{
        scale: 0.985,
        transition: { duration: 0.12, ease: [0.16, 1, 0.3, 1] },
      }}
      className={cn("will-change-transform", className)}
    >
      {children}
    </motion.div>
  );
}
