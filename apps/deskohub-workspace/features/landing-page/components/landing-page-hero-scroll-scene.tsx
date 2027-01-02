"use client";

import { motion, useScroll, useTransform } from "motion/react";
import { type ReactNode, useRef } from "react";
import { usePrefersReducedMotion } from "@/shared/browser/use-prefers-reduced-motion";
import { Container } from "@/shared/components/container";
import { cn } from "@/shared/utils";

type LandingPageHeroScrollSceneProps = {
  ariaLabelledBy: string;
  id: string;
  className?: string;
  background: ReactNode;
  bottomSection: ReactNode;
  children: ReactNode;
  saleBanner?: ReactNode;
};

export function LandingPageHeroScrollScene({
  ariaLabelledBy,
  id,
  className,
  background,
  bottomSection,
  children,
  saleBanner,
}: LandingPageHeroScrollSceneProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start start", "end start"],
  });
  const backgroundY = useTransform(scrollYProgress, [0, 1], ["0vh", "60vh"]);
  const backgroundScale = useTransform(scrollYProgress, [0, 1], [1.04, 1.2]);
  const contentY = useTransform(scrollYProgress, [0, 1], ["0vh", "34vh"]);
  const contentOpacity = useTransform(scrollYProgress, [0, 0.58], [1, 0]);
  // Reduced motion holds both layers still at their resting state.
  const reducedMotion = usePrefersReducedMotion();

  return (
    <section
      aria-labelledby={ariaLabelledBy}
      className={className}
      id={id}
      ref={sectionRef}
    >
      <motion.div
        className="absolute inset-x-0 -top-[24dvh] -bottom-[32dvh] -z-1 will-change-transform"
        style={
          reducedMotion
            ? { scale: 1, y: 0 }
            : { scale: backgroundScale, y: backgroundY }
        }
      >
        {background}
      </motion.div>

      {saleBanner}

      <Container
        className={cn(
          "mx-auto flex min-h-[calc(100dvh-var(--site-header-height)-var(--hero-bottom-section-height))] w-full flex-col items-center justify-center pb-28 text-center",
          "group-has-[[data-landing-page-sale-banner]]:pt-16 sm:group-has-[[data-landing-page-sale-banner]]:pt-10"
        )}
      >
        <motion.div
          className="relative z-1 flex w-full min-w-0 flex-col items-center text-center"
          style={
            reducedMotion
              ? { opacity: 1, y: 0 }
              : { opacity: contentOpacity, y: contentY }
          }
        >
          {children}
        </motion.div>
      </Container>

      {bottomSection}
    </section>
  );
}
