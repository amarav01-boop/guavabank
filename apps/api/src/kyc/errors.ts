export class KycError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class KycTransitionError extends KycError {
  constructor(
    readonly from: string,
    readonly to: string
  ) {
    super("KYC_INVALID_TRANSITION", `KYC case cannot move from ${from} to ${to}`);
  }
}

export class KycNotFoundError extends KycError {
  constructor(entity: string) {
    super("KYC_NOT_FOUND", `${entity} not found`);
  }
}

export class KycConflictError extends KycError {
  constructor(message: string) {
    super("KYC_CONFLICT", message);
  }
}

export class KycValidationError extends KycError {
  constructor(message: string) {
    super("KYC_VALIDATION_FAILED", message);
  }
}
