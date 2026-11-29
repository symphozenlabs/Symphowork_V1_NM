import { describe, expect, it } from "vitest";
import { assertEmployeePaymentTransition } from "./service";

describe("employee payment state transitions", () => {
  it("allows an unpaid employee row to be paid only after finalization", () => {
    expect(() => assertEmployeePaymentTransition("finalized", "unpaid")).not.toThrow();
  });

  it("rejects payment before finalization", () => {
    expect(() => assertEmployeePaymentTransition("under_review", "unpaid")).toThrow(/Only finalized payroll/);
  });

  it("rejects a repeated payment transition", () => {
    expect(() => assertEmployeePaymentTransition("finalized", "paid")).toThrow(/already been marked Paid/);
  });
});
