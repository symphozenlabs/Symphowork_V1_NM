import { isDatabaseConfigured } from "@/db/client";
import { logger } from "@/lib/logger";
import { processExpiredSuspensions } from "@/modules/employees/suspension";

const SWEEP_INTERVAL_MS = 60_000;

let schedulerStarted = false;
let sweepInFlight = false;
let activeTimer: ReturnType<typeof setInterval> | null = null;

function extractSafeDbDiagnostics(cause: unknown): {
  errorName: string;
  errorCode: string | null;
  errorMessage: string;
} {
  const err = cause as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown } | null;
  const nested = err?.cause as { code?: unknown; message?: unknown } | undefined;
  const rawCode =
    typeof err?.code === "string"
      ? err.code
      : typeof nested?.code === "string"
        ? nested.code
        : null;
  const rawMessage =
    typeof err?.message === "string"
      ? err.message
      : typeof nested?.message === "string"
        ? nested.message
        : "Unknown suspension sweep error.";

  // Strip any credentials/URLs just in case a driver error includes one.
  const sanitizedMessage = rawMessage.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-db-url]").slice(0, 300);

  return {
    errorName: typeof err?.name === "string" ? err.name : "Error",
    errorCode: rawCode,
    errorMessage: sanitizedMessage,
  };
}

export function ensureSuspensionExpiryScheduler(): void {
  if (schedulerStarted) return;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return;
  if (!isDatabaseConfigured()) return;

  schedulerStarted = true;
  const runSweep = async () => {
    if (sweepInFlight) return;
    sweepInFlight = true;
    try {
      await processExpiredSuspensions();
    } catch (cause) {
      const diag = extractSafeDbDiagnostics(cause);
      const migrationMissing = diag.errorCode === "42P01";
      const permissionDenied = diag.errorCode === "42501";
      logger.error("suspension_expiry_sweep_failed", {
        ...diag,
        migrationMissing,
        permissionDenied,
        actionRequired: migrationMissing
          ? "Apply forward migration 0021_employee_suspensions.sql so employee_suspensions table exists."
          : permissionDenied
            ? "Grant SELECT/INSERT/UPDATE on employee_suspensions to runtime role."
            : undefined,
      });

      if (migrationMissing && activeTimer) {
        clearInterval(activeTimer);
        activeTimer = null;
        logger.warn("suspension_expiry_sweep_paused_missing_schema", {
          reason: "employee_suspensions table does not exist in target database",
        });
      }
    } finally {
      sweepInFlight = false;
    }
  };

  activeTimer = setInterval(() => {
    void runSweep();
  }, SWEEP_INTERVAL_MS);
  if (typeof activeTimer.unref === "function") {
    activeTimer.unref();
  }
}
