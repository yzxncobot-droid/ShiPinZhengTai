/**
 * Pure animation helper utilities shared by GSAP WordRevealTitle and MotionCard.
 */

export function splitTitleWords(text: string): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  return normalized.split(/\s+/);
}

export function getCardStaggerDelay(
  index: number,
  stepSeconds = 0.045,
  maxDelaySeconds = 0.36,
): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return Math.min(Number((index * stepSeconds).toFixed(4)), maxDelaySeconds);
}
