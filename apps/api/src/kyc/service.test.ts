import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../test/database.js";
import { KycConflictError, KycNotFoundError, KycTransitionError, KycValidationError } from "./errors.js";
import type { KycProvider } from "./provider.js";
import { AUTOMATED_DECIDER, KycService, type KycSubmission } from "./service.js";
import { SimulatedKycProvider } from "./simulated-provider.js";

const db = createTestDatabase();
const now = () => new Date("2026-11-02T12:00:00.000Z");

const validSubmission: KycSubmission = {
  name: "Maria da Silva",
  document: "111.444.777-35",
  birthDate: "1990-05-20",
  declaredDocumentName: "Maria da Silva",
  documents: [
    { type: "ID_FRONT", fileName: "id-front.png", contentHash: "hash-front", mimeType: "image/png", sizeBytes: 1000 },
    { type: "SELFIE", fileName: "selfie.png", contentHash: "hash-selfie", mimeType: "image/png", sizeBytes: 1000 }
  ]
};
const reviewSubmission: KycSubmission = { ...validSubmission, declaredDocumentName: "Maria Souza" };

function buildService(provider: KycProvider = new SimulatedKycProvider()) {
  return new KycService({ prisma: db.prisma, provider, documentHashSecret: "test-secret", now });
}

async function createUser(email = "maria@guavabank.test") {
  return db.prisma.user.create({ data: { email, passwordHash: "hash" } });
}

async function auditTrail(caseId: string) {
  const events = await db.prisma.auditEvent.findMany({ where: { entityId: caseId }, orderBy: { id: "asc" } });
  return events.map((event) => ({ action: event.action, actor: event.actorUserId, ...JSON.parse(event.metadataJson ?? "{}") }));
}

beforeEach(() => db.reset());
afterAll(() => db.destroy());

describe("KycService.submit", () => {
  it("aprova, persiste checks, decisão, timestamps e auditoria", async () => {
    const user = await createUser();
    const kycCase = await buildService().submit(user.id, validSubmission);

    expect(kycCase).toMatchObject({ status: "APPROVED", reviewedAt: now(), submittedAt: now() });
    expect(kycCase.documents.map((document) => document.type)).toEqual(["ID_FRONT", "SELFIE"]);
    expect(kycCase.checks).toHaveLength(5);
    expect(kycCase.checks.every((check) => check.status === "PASSED")).toBe(true);
    expect(kycCase.decisions).toMatchObject([{ outcome: "APPROVED", decidedBy: AUTOMATED_DECIDER }]);

    const trail = await auditTrail(kycCase.id);
    expect(trail.map(({ action, from, to }) => [action, from, to])).toEqual([
      ["KYC_SUBMITTED", undefined, undefined],
      ["KYC_STATUS_CHANGED", "PENDING", "PROCESSING"],
      ["KYC_STATUS_CHANGED", "PROCESSING", "APPROVED"]
    ]);
    expect(trail[0].actor).toBe(user.id);
  });

  it("não persiste o documento em claro", async () => {
    const user = await createUser();
    const kycCase = await buildService().submit(user.id, validSubmission);
    const customer = await db.prisma.customer.findUniqueOrThrow({ where: { userId: user.id } });
    const audit = await db.prisma.auditEvent.findMany();

    expect(customer.documentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(customer.documentHash).not.toContain("11144477735");
    expect(kycCase.submissionHash).not.toContain("11144477735");
    expect(JSON.stringify(audit)).not.toContain("11144477735");
  });

  it("rejeita quando o provider rejeita", async () => {
    const user = await createUser();
    const kycCase = await buildService().submit(user.id, { ...validSubmission, document: "00000000000" });

    expect(kycCase.status).toBe("REJECTED");
    expect(kycCase.checks.map((check) => check.reasonCode)).toContain("DOCUMENT_REJECTED");
    expect(kycCase.decisions).toMatchObject([{ outcome: "REJECTED", decidedBy: AUTOMATED_DECIDER }]);
  });

  it("envia para revisão manual", async () => {
    const user = await createUser();
    const kycCase = await buildService().submit(user.id, reviewSubmission);

    expect(kycCase.status).toBe("MANUAL_REVIEW");
    expect(kycCase.decisions).toMatchObject([{ outcome: "MANUAL_REVIEW" }]);
  });

  it("é idempotente para a mesma submissão", async () => {
    const provider = new SimulatedKycProvider();
    const evaluate = vi.spyOn(provider, "evaluate");
    const service = buildService(provider);
    const user = await createUser();

    const first = await service.submit(user.id, validSubmission);
    const second = await service.submit(user.id, { ...validSubmission, document: "11144477735" });

    expect(second).toEqual(first);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(await db.prisma.kycCheck.count()).toBe(5);
    expect(await db.prisma.kycDecision.count()).toBe(1);
  });

  it("recusa uma submissão diferente para o mesmo cliente", async () => {
    const service = buildService();
    const user = await createUser();
    await service.submit(user.id, validSubmission);

    await expect(service.submit(user.id, { ...validSubmission, name: "Maria S." })).rejects.toThrow(KycConflictError);
  });

  it("recusa documento já usado por outro cliente", async () => {
    const service = buildService();
    await service.submit((await createUser("a@guavabank.test")).id, validSubmission);

    await expect(service.submit((await createUser("b@guavabank.test")).id, validSubmission)).rejects.toThrow(
      KycConflictError
    );
  });

  it("recusa tipos de documento duplicados", async () => {
    const user = await createUser();
    const documents = [validSubmission.documents[0], validSubmission.documents[0], validSubmission.documents[1]];

    await expect(buildService().submit(user.id, { ...validSubmission, documents })).rejects.toThrow(KycValidationError);
    expect(await db.prisma.kycCase.count()).toBe(0);
  });

  it("volta para PENDING quando o provider falha e reprocessa na nova submissão", async () => {
    const failing: KycProvider = { evaluate: vi.fn().mockRejectedValue(new Error("provider down")) };
    const user = await createUser();

    await expect(buildService(failing).submit(user.id, validSubmission)).rejects.toThrow("provider down");
    const pending = await buildService().findByUserId(user.id);
    expect(pending).toMatchObject({ status: "PENDING", checks: [], decisions: [] });
    expect((await auditTrail(pending!.id)).at(-1)).toMatchObject({
      from: "PROCESSING",
      to: "PENDING",
      reason: "PROVIDER_ERROR"
    });

    const retried = await buildService().submit(user.id, validSubmission);
    expect(retried).toMatchObject({ id: pending!.id, status: "APPROVED" });
  });
});

describe("KycService.review", () => {
  it("aprova um caso em revisão manual", async () => {
    const service = buildService();
    const user = await createUser();
    const reviewer = await createUser("analista@guavabank.test");
    const kycCase = await service.submit(user.id, reviewSubmission);

    const reviewed = await service.review(kycCase.id, {
      reviewerUserId: reviewer.id,
      outcome: "APPROVED",
      reason: "Nome confirmado"
    });

    expect(reviewed).toMatchObject({ status: "APPROVED", reason: "Nome confirmado" });
    expect(reviewed.decisions.map((decision) => [decision.outcome, decision.decidedBy])).toEqual([
      ["MANUAL_REVIEW", AUTOMATED_DECIDER],
      ["APPROVED", reviewer.id]
    ]);
    expect((await auditTrail(kycCase.id)).at(-1)).toMatchObject({
      action: "KYC_STATUS_CHANGED",
      actor: reviewer.id,
      from: "MANUAL_REVIEW",
      to: "APPROVED"
    });
  });

  it("rejeita um caso em revisão manual", async () => {
    const service = buildService();
    const user = await createUser();
    const reviewer = await createUser("analista@guavabank.test");
    const kycCase = await service.submit(user.id, reviewSubmission);

    await expect(
      service.review(kycCase.id, { reviewerUserId: reviewer.id, outcome: "REJECTED" })
    ).resolves.toMatchObject({ status: "REJECTED" });
  });

  it("falha com erro de domínio fora de MANUAL_REVIEW", async () => {
    const service = buildService();
    const user = await createUser();
    const reviewer = await createUser("analista@guavabank.test");
    const kycCase = await service.submit(user.id, validSubmission);

    await expect(
      service.review(kycCase.id, { reviewerUserId: reviewer.id, outcome: "REJECTED" })
    ).rejects.toMatchObject({ code: "KYC_INVALID_TRANSITION", from: "APPROVED", to: "REJECTED" });
    expect(await db.prisma.kycDecision.count()).toBe(1);
  });

  it("aceita só uma revisão quando duas chegam ao mesmo tempo", async () => {
    const service = buildService();
    const user = await createUser();
    const reviewer = await createUser("analista@guavabank.test");
    const kycCase = await service.submit(user.id, reviewSubmission);

    const results = await Promise.allSettled([
      service.review(kycCase.id, { reviewerUserId: reviewer.id, outcome: "APPROVED" }),
      service.review(kycCase.id, { reviewerUserId: reviewer.id, outcome: "REJECTED" })
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason).toBeInstanceOf(KycTransitionError);
    expect(await db.prisma.kycDecision.count()).toBe(2);
  });

  it("falha quando o caso não existe", async () => {
    const reviewer = await createUser("analista@guavabank.test");

    await expect(
      buildService().review("missing", { reviewerUserId: reviewer.id, outcome: "APPROVED" })
    ).rejects.toThrow(KycNotFoundError);
  });
});
