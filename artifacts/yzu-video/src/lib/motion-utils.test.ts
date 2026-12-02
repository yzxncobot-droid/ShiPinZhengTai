import test from "node:test";
import assert from "node:assert/strict";
import { splitTitleWords, getCardStaggerDelay } from "./motion-utils";

test("splitTitleWords splits trimmed title into words cleanly", () => {
  assert.deepEqual(splitTitleWords("Petualangan Seru Yzu视频"), [
    "Petualangan",
    "Seru",
    "Yzu视频",
  ]);
  assert.deepEqual(splitTitleWords("  Video   Gratis \n Terbaru  "), [
    "Video",
    "Gratis",
    "Terbaru",
  ]);
  assert.deepEqual(splitTitleWords("   "), []);
});

test("getCardStaggerDelay computes bounded non-negative stagger delays", () => {
  assert.equal(getCardStaggerDelay(0), 0);
  assert.equal(getCardStaggerDelay(-3), 0);
  assert.equal(getCardStaggerDelay(Number.NaN), 0);
  assert.equal(getCardStaggerDelay(2), 0.09);
  assert.equal(getCardStaggerDelay(20), 0.36);
});
