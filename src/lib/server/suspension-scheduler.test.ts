import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isDatabaseConfigured: vi.fn(() => true),
  processExpiredSuspensions: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("@/db/client", () => ({
  isDatabaseConfigured: mocks.isDatabaseConfigured,
}));
vi.mock("@/modules/employees/suspension", () => ({
  processExpiredSuspensions: mocks.processExpiredSuspensions,
}));
vi.mock("@/lib/logger", () => ({
  logger: {
    error: mocks.loggerError,
    warn: mocks.loggerWarn,
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

describe("suspension-scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.VITEST = "true";
    process.env.NODE_ENV = "test";
  });

  it("logs actionable diagnostic details and pauses recurring sweep on 42P01 missing migration", async () => {
    const pgErr = Object.assign(new Error('relation "employee_suspensions" does not exist'), {
      code: "42P01",
    });
    mocks.processExpiredSuspensions.mockRejectedValue(pgErr);

    const { ensureSuspensionExpiryScheduler } = await import("./suspension-scheduler");
    ensureSuspensionExpiryScheduler();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.processExpiredSuspensions).toHaveBeenCalledTimes(1);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      "suspension_expiry_sweep_failed",
      expect.objectContaining({
        errorCode: "42P01",
        migrationMissing: true,
        actionRequired: expect.stringContaining("0021_employee_suspensions.sql"),
      })
    );
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      "suspension_expiry_sweep_paused_missing_schema",
      expect.any(Object)
    );

    // Timer is paused after 42P01 so subsequent ticks do not keep failing
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mocks.processExpiredSuspensions).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying transient errors while logging sanitized error details", async () => {
    mocks.processExpiredSuspensions
      .mockRejectedValueOnce(new Error("connect ETIMEDOUT postgres://user:secret@host/db"))
      .mockResolvedValueOnce({ processedCount: 0, reactivatedCount: 0, skippedCount: 0 });

    const { ensureSuspensionExpiryScheduler } = await import("./suspension-scheduler");
    ensureSuspensionExpiryScheduler();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      "suspension_expiry_sweep_failed",
      expect.objectContaining({
        migrationMissing: false,
        errorMessage: "connect ETIMEDOUT [redacted-db-url]",
      })
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.processExpiredSuspensions).toHaveBeenCalledTimes(2);
  });
});
