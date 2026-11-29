const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Validates salary structure form fields client-side before submission. */
export function validateSalaryStructureForm(input: {
  name: string;
  currency: string;
  effectiveFrom: string;
  effectiveTo?: string;
  description?: string;
}): string | null {
  const name = input.name.trim();
  const currency = input.currency.trim().toUpperCase();
  const effectiveFrom = input.effectiveFrom.trim();
  const effectiveTo = input.effectiveTo?.trim() ?? "";
  const description = input.description?.trim() ?? "";

  if (!name) return "Enter a salary structure name.";
  if (name.length > 160) return "Structure name must be 160 characters or fewer.";
  if (!/^[A-Z]{3}$/.test(currency)) return "Enter a valid three-letter currency code, such as INR.";
  if (!isRealIsoDate(effectiveFrom)) return "Enter a valid Effective from date.";
  if (effectiveTo && !isRealIsoDate(effectiveTo)) return "Enter a valid Effective to date or leave it blank.";
  if (effectiveTo && effectiveTo < effectiveFrom) return "Effective to must be on or after Effective from.";
  if (description.length > 500) return "Description must be 500 characters or fewer.";
  return null;
}

/** Extracts a user-facing error message from a failed payroll API response. */
export function extractPayrollErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object" && "error" in body) {
    const err = (body as { error?: { message?: unknown } }).error;
    if (err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
  }
  return `Payroll request failed (HTTP ${status}).`;
}

/** Serializes dialog submissions and closes a dialog only after a confirmed API result. */
export function createPayrollDialogSubmitGuard() {
  let submitting = false;
  return async function submit<T>(
    request: () => Promise<T | null>,
    onSuccess: (result: T) => void | Promise<void>,
  ): Promise<boolean> {
    if (submitting) return false;
    submitting = true;
    try {
      const result = await request();
      if (result === null) return false;
      await onSuccess(result);
      return true;
    } finally {
      submitting = false;
    }
  };
}
