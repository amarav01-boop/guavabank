import { createHash, createHmac } from "node:crypto";
import { Prisma, type KycCheckType, type KycStatus, type PrismaClient } from "@prisma/client";
import { KycConflictError, KycNotFoundError, KycValidationError, KycTransitionError } from "./errors.js";
import type { KycInput, KycProvider, KycResult } from "./provider.js";
import { assertTransition } from "./state-machine.js";

export type KycSubmission = Omit<KycInput, "evaluationDate">;

export type KycReview = {
  reviewerUserId: string;
  outcome: "APPROVED" | "REJECTED";
  reason?: string;
};

export type KycServiceOptions = {
  prisma: PrismaClient;
  provider: KycProvider;
  documentHashSecret: string;
  now?: () => Date;
};

type Tx = Prisma.TransactionClient;

const caseDetails = {
  documents: { orderBy: { type: "asc" } },
  checks: { orderBy: { createdAt: "asc" } },
  decisions: { orderBy: { createdAt: "asc" } }
} satisfies Prisma.KycCaseInclude;

export type KycCaseDetails = Prisma.KycCaseGetPayload<{ include: typeof caseDetails }>;

export const AUTOMATED_DECIDER = "system:kyc-provider";
const AUDIT_ENTITY = "KycCase";

function normalizeDocument(document: string): string {
  return document.replace(/\D/g, "");
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export class KycService {
  private readonly prisma: PrismaClient;
  private readonly provider: KycProvider;
  private readonly documentHashSecret: string;
  private readonly now: () => Date;

  constructor(options: KycServiceOptions) {
    this.prisma = options.prisma;
    this.provider = options.provider;
    this.documentHashSecret = options.documentHashSecret;
    this.now = options.now ?? (() => new Date());
  }

  async submit(userId: string, submission: KycSubmission): Promise<KycCaseDetails> {
    const types = submission.documents.map((document) => document.type);
    if (new Set(types).size !== types.length) {
      throw new KycValidationError("Each document type can be submitted only once");
    }

    const normalized: KycSubmission = { ...submission, document: normalizeDocument(submission.document) };
    const documentHash = this.hashDocument(normalized.document);
    const submissionHash = this.hashSubmission(normalized, documentHash);

    const existing = await this.findByUserId(userId);
    if (existing) return this.resumeSubmission(existing, normalized, submissionHash);

    let caseId: string;
    try {
      caseId = await this.prisma.$transaction(async (tx) => {
        const customer = await tx.customer.upsert({
          where: { userId },
          create: { userId, name: normalized.name.trim(), documentHash, birthDate: new Date(normalized.birthDate) },
          update: { name: normalized.name.trim(), documentHash, birthDate: new Date(normalized.birthDate) }
        });
        const kycCase = await tx.kycCase.create({
          data: {
            customerId: customer.id,
            submissionHash,
            submittedAt: this.now(),
            documents: { create: normalized.documents }
          }
        });
        await this.audit(tx, kycCase.id, "KYC_SUBMITTED", userId, {
          documentTypes: [...types].sort()
        });
        return kycCase.id;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.findByUserId(userId);
      if (raced) return this.resumeSubmission(raced, normalized, submissionHash);
      throw new KycConflictError("Document is already registered to another customer");
    }

    return this.process(caseId, normalized);
  }

  async review(caseId: string, review: KycReview): Promise<KycCaseDetails> {
    await this.prisma.$transaction(async (tx) => {
      await this.moveStatus(tx, caseId, "MANUAL_REVIEW", review.outcome, review.reviewerUserId, {
        reason: review.reason ?? null,
        reviewedAt: this.now()
      });
      await tx.kycDecision.create({
        data: {
          kycCaseId: caseId,
          outcome: review.outcome,
          reason: review.reason,
          decidedBy: review.reviewerUserId,
          createdAt: this.now()
        }
      });
    });
    return this.getCase(caseId);
  }

  async getCase(caseId: string): Promise<KycCaseDetails> {
    const kycCase = await this.prisma.kycCase.findUnique({ where: { id: caseId }, include: caseDetails });
    if (!kycCase) throw new KycNotFoundError("KYC case");
    return kycCase;
  }

  async findByUserId(userId: string): Promise<KycCaseDetails | null> {
    return this.prisma.kycCase.findFirst({ where: { customer: { userId } }, include: caseDetails });
  }

  private async resumeSubmission(
    existing: KycCaseDetails,
    submission: KycSubmission,
    submissionHash: string
  ): Promise<KycCaseDetails> {
    if (existing.submissionHash !== submissionHash) {
      throw new KycConflictError("A different KYC submission already exists for this customer");
    }
    if (existing.status !== "PENDING") return existing;

    try {
      return await this.process(existing.id, submission);
    } catch (error) {
      if (error instanceof KycTransitionError) return this.getCase(existing.id);
      throw error;
    }
  }

  private async process(caseId: string, submission: KycSubmission): Promise<KycCaseDetails> {
    await this.prisma.$transaction((tx) => this.moveStatus(tx, caseId, "PENDING", "PROCESSING", null));

    let result: KycResult;
    try {
      result = await this.provider.evaluate({
        ...submission,
        evaluationDate: this.now().toISOString().slice(0, 10)
      });
    } catch (error) {
      await this.prisma.$transaction((tx) =>
        this.moveStatus(tx, caseId, "PROCESSING", "PENDING", null, {}, { reason: "PROVIDER_ERROR" })
      );
      throw error;
    }

    const decidedAt = this.now();
    await this.prisma.$transaction(async (tx) => {
      await this.moveStatus(
        tx,
        caseId,
        "PROCESSING",
        result.status,
        null,
        { reason: result.reason ?? null, reviewedAt: decidedAt },
        { reasonCodes: result.checks.flatMap((check) => (check.reasonCode ? [check.reasonCode] : [])) }
      );
      await tx.kycCheck.createMany({
        data: result.checks.map((check) => ({
          kycCaseId: caseId,
          type: check.type as KycCheckType,
          status: check.status,
          reasonCode: check.reasonCode,
          createdAt: decidedAt
        }))
      });
      await tx.kycDecision.create({
        data: {
          kycCaseId: caseId,
          outcome: result.status,
          reason: result.reason,
          decidedBy: AUTOMATED_DECIDER,
          createdAt: decidedAt
        }
      });
    });

    return this.getCase(caseId);
  }

  private async moveStatus(
    tx: Tx,
    caseId: string,
    from: KycStatus,
    to: KycStatus,
    actorUserId: string | null,
    data: Prisma.KycCaseUpdateManyMutationInput = {},
    metadata: Record<string, unknown> = {}
  ): Promise<void> {
    assertTransition(from, to);
    const { count } = await tx.kycCase.updateMany({ where: { id: caseId, status: from }, data: { ...data, status: to } });
    if (count === 0) {
      const current = await tx.kycCase.findUnique({ where: { id: caseId }, select: { status: true } });
      if (!current) throw new KycNotFoundError("KYC case");
      throw new KycTransitionError(current.status, to);
    }
    await this.audit(tx, caseId, "KYC_STATUS_CHANGED", actorUserId, { from, to, ...metadata });
  }

  private async audit(
    tx: Tx,
    caseId: string,
    action: string,
    actorUserId: string | null,
    metadata: Record<string, unknown>
  ): Promise<void> {
    await tx.auditEvent.create({
      data: {
        actorUserId,
        action,
        entityType: AUDIT_ENTITY,
        entityId: caseId,
        metadataJson: JSON.stringify(metadata),
        createdAt: this.now()
      }
    });
  }

  private hashDocument(document: string): string {
    return createHmac("sha256", this.documentHashSecret).update(document).digest("hex");
  }

  private hashSubmission(submission: KycSubmission, documentHash: string): string {
    const canonical = {
      name: submission.name.trim(),
      documentHash,
      birthDate: submission.birthDate,
      declaredDocumentName: submission.declaredDocumentName?.trim() ?? null,
      documents: [...submission.documents]
        .sort((a, b) => a.type.localeCompare(b.type))
        .map(({ type, fileName, contentHash, mimeType, sizeBytes }) => ({
          type,
          fileName,
          contentHash,
          mimeType,
          sizeBytes
        }))
    };
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  }
}
