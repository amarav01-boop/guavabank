import { describe, expect, it } from "vitest";
import type { KycStatus } from "@prisma/client";
import { KycTransitionError } from "./errors.js";
import { assertTransition, canTransition } from "./state-machine.js";

const statuses: KycStatus[] = ["PENDING", "PROCESSING", "APPROVED", "REJECTED", "MANUAL_REVIEW"];
const allowed = new Set([
  "PENDING->PROCESSING",
  "PROCESSING->PENDING",
  "PROCESSING->APPROVED",
  "PROCESSING->REJECTED",
  "PROCESSING->MANUAL_REVIEW",
  "MANUAL_REVIEW->APPROVED",
  "MANUAL_REVIEW->REJECTED"
]);

describe("máquina de estados do KYC", () => {
  for (const from of statuses) {
    for (const to of statuses) {
      const key = `${from}->${to}`;
      it(`${allowed.has(key) ? "permite" : "bloqueia"} ${key}`, () => {
        expect(canTransition(from, to)).toBe(allowed.has(key));
        if (allowed.has(key)) {
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertTransition(from, to)).toThrow(KycTransitionError);
        }
      });
    }
  }
});
