import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { splitTitleWords } from "@/lib/motion-utils";
import { cn } from "@/lib/utils";

gsap.registerPlugin(ScrollTrigger);

type HeadingTag = "h1" | "h2" | "h3" | "h4" | "p" | "span";

export interface WordRevealTitleProps {
  text: string;
  as?: HeadingTag;
  className?: string;
  style?: CSSProperties;
  stagger?: number;
  duration?: number;
  start?: string;
  immediate?: boolean;
}

export function WordRevealTitle({
  text,
  as = "h2",
  className,
  style,
  stagger = 0.055,
  duration = 0.55,
  start = "top 92%",
  immediate = false,
}: WordRevealTitleProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const words = useMemo(() => splitTitleWords(text), [text]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || words.length === 0) return;

    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    if (prefersReducedMotion) return;

    const ctx = gsap.context(() => {
      const wordNodes = el.querySelectorAll<HTMLElement>("[data-word-reveal]");
      if (!wordNodes.length) return;

      gsap.fromTo(
        wordNodes,
        { yPercent: 105, opacity: 0 },
        {
          yPercent: 0,
          opacity: 1,
          duration,
          stagger,
          ease: "power3.out",
          clearProps: "transform",
          ...(immediate
            ? {}
            : {
                scrollTrigger: {
                  trigger: el,
                  start,
                  once: true,
                },
              }),
        },
      );
    }, containerRef);

    return () => ctx.revert();
  }, [text, words.length, stagger, duration, start, immediate]);

  const Tag = as;

  return (
    <Tag
      ref={containerRef as any}
      aria-label={text}
      className={cn("[text-wrap:balance]", className)}
      style={style}
    >
      {words.map((word, idx) => (
        <span
          key={`${word}-${idx}`}
          aria-hidden="true"
          className="inline-block overflow-hidden align-bottom mr-[0.26em] last:mr-0"
        >
          <span
            data-word-reveal
            className="inline-block will-change-transform"
          >
            {word}
          </span>
        </span>
      ))}
    </Tag>
  );
}
