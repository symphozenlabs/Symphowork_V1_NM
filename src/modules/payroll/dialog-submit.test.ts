import { describe, expect, it, vi } from "vitest";
import {
  createPayrollDialogSubmitGuard,
  extractPayrollErrorMessage,
  validateSalaryStructureForm,
} from "./dialog-submit";

describe("payroll dialog submissions", () => {
  it("validates salary structure form inputs cleanly and allows blank effectiveTo", () => {
    expect(
      validateSalaryStructureForm({
        name: "Monthly Standard Salary",
        currency: "INR",
        effectiveFrom: "2026-11-29",
        effectiveTo: "",
        description: "",
      }),
    ).toBeNull();

    expect(
      validateSalaryStructureForm({
        name: "   ",
        currency: "INR",
        effectiveFrom: "2026-11-29",
      }),
    ).toContain("salary structure name");

    expect(
      validateSalaryStructureForm({
        name: "Monthly Standard Salary",
        currency: "IN",
        effectiveFrom: "2026-11-29",
      }),
    ).toContain("three-letter currency code");

    expect(
      validateSalaryStructureForm({
        name: "Monthly Standard Salary",
        currency: "INR",
        effectiveFrom: "2026-11-29",
        effectiveTo: "2026-11-28",
      }),
    ).toContain("on or after Effective from");
  });

  it("extracts useful server error messages and falls back to HTTP status", () => {
    expect(
      extractPayrollErrorMessage(
        { success: false, error: { code: "VALIDATION_ERROR", message: "Effective to must be on or after Effective from." } },
        400,
      ),
    ).toBe("Effective to must be on or after Effective from.");

    expect(extractPayrollErrorMessage(null, 500)).toBe("Payroll request failed (HTTP 500).");
  });

  it("closes and refreshes after a confirmed successful response", async () => {
    const submit = createPayrollDialogSubmitGuard();
    const refresh = vi.fn(async () => {});
    const request = vi.fn(async () => ({ success: true, structure: { id: "structure-1" } }));
    let open = true;
    const accepted = await submit(request, async () => {
      await refresh();
      open = false;
    });
    expect(accepted).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(open).toBe(false);
  });

  it("keeps the dialog open and values intact on an API failure", async () => {
    const submit = createPayrollDialogSubmitGuard();
    const values = {
      name: "Monthly Standard Salary",
      currency: "INR",
      effectiveFrom: "2026-11-29",
      effectiveTo: "",
      description: "Standard grade",
    };
    const original = { ...values };
    let open = true;
    const closed = vi.fn(() => { open = false; });
    const accepted = await submit(async () => null, closed);
    expect(accepted).toBe(false);
    expect(open).toBe(true);
    expect(values).toEqual(original);
    expect(closed).not.toHaveBeenCalled();
  });

  it("prevents duplicate in-flight submissions and waits before closing", async () => {
    const submit = createPayrollDialogSubmitGuard();
    let resolveRequest!: (value: { id: string }) => void;
    const request = vi.fn(() => new Promise<{ id: string }>((resolve) => { resolveRequest = resolve; }));
    let open = true;
    const close = () => { open = false; };
    const first = submit(request, close);
    expect(await submit(request, close)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(open).toBe(true);
    resolveRequest({ id: "structure-1" });
    expect(await first).toBe(true);
    expect(open).toBe(false);
  });
});
