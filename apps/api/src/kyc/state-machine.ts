import type { KycStatus } from "@prisma/client";
import { KycTransitionError } from "./errors.js";

const allowedTransitions: Record<KycStatus, readonly KycStatus[]> = {
  PENDING: ["PROCESSING"],
  PROCESSING: ["PENDING", "APPROVED", "REJECTED", "MANUAL_REVIEW"],
  MANUAL_REVIEW: ["APPROVED", "REJECTED"],
  APPROVED: [],
  REJECTED: []
};

export function canTransition(from: KycStatus, to: KycStatus): boolean {
  return allowedTransitions[from].includes(to);
}

export function assertTransition(from: KycStatus, to: KycStatus): void {
  if (!canTransition(from, to)) throw new KycTransitionError(from, to);
}
