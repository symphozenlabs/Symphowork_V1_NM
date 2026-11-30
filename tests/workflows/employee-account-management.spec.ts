import { expect, test } from "@playwright/test";

test.describe("Employee Account Management UI Workflows", () => {
  test("supports Suspend workflow with read-only name, future-date validation, confirmation, and API payload", async ({
    page,
  }) => {
    let suspendPayload: Record<string, unknown> | null = null;
    await page.route("**/api/app/employees/emp-1/suspend", async (route) => {
      suspendPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          suspension: {
            id: "susp-1",
            status: "active",
            reason: suspendPayload.reason,
            scheduledReactivationDate: suspendPayload.reactivationDate,
          },
        }),
      });
    });

    await page.goto("/?view=manage-access");
    await expect(page.getByRole("heading", { name: "Manage Employee Access" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Offboarding/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /Suspend/i })).toBeVisible();

    await page.getByRole("button", { name: /Suspend/i }).click();

    const employeeNameInput = page.getByLabel("Employee Name (Read-only)");
    await expect(employeeNameInput).toHaveAttribute("readonly", "");
    await expect(employeeNameInput).toHaveValue("Neha Sharma (EMP-001)");

    const reasonBox = page.getByLabel(/Suspension Reason/i);
    const dateInput = page.getByLabel(/Reactivation Date/i);
    const submitBtn = page.getByRole("button", { name: "Suspend Employee" });

    // Disabled until both reason and future date provided
    await expect(submitBtn).toBeDisabled();

    await reasonBox.fill("   ");
    await dateInput.fill("2020-01-01");
    await expect(submitBtn).toBeDisabled();

    // Past date triggers client validation error
    await reasonBox.fill("Pending internal compliance review");
    await dateInput.fill("2020-01-01");
    // Evaluate form submit directly if native min blocks or click button to verify guard
    await dateInput.evaluate((el: HTMLInputElement) => {
      el.removeAttribute("min");
    });
    await submitBtn.click();
    await expect(page.getByRole("alert")).toContainText(/valid future date/i);

    const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    await dateInput.fill(futureDate);
    await submitBtn.click();

    // Second confirmation dialog must show employee, date, reason, and read-only warning
    await expect(page.getByText("Confirm Account Suspension")).toBeVisible();
    await expect(page.getByText("read-only access")).toBeVisible();
    await expect(page.getByText("Pending internal compliance review")).toBeVisible();
    await expect(page.getByText(new RegExp(`${futureDate}`))).toBeVisible();

    await page.getByRole("button", { name: "Confirm Suspension" }).click();

    await expect(page.getByText("Fixture saved")).toBeVisible();
    expect(suspendPayload).toEqual({
      reason: "Pending internal compliance review",
      reactivationDate: futureDate,
    });
  });

  test("supports Offboarding workflow with mandatory reason and permanent confirmation", async ({ page }) => {
    let offboardPayload: Record<string, unknown> | null = null;
    await page.route("**/api/app/employees/emp-1/offboard", async (route) => {
      offboardPayload = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          alreadyOffboarded: false,
          revokedSessions: 2,
          revokedInvitations: 0,
        }),
      });
    });

    await page.goto("/?view=manage-access");
    await page.getByRole("button", { name: /Offboarding/i }).click();

    await expect(page.getByText("Neha Sharma", { exact: true })).toBeVisible();
    await expect(page.getByText("EMP-001", { exact: true })).toBeVisible();

    const offboardBtn = page.getByRole("button", { name: "Offboard Employee" });
    await expect(offboardBtn).toBeDisabled();

    await page.getByLabel(/Reason for Offboarding/i).fill("Resignation accepted by HR");
    await expect(offboardBtn).toBeEnabled();
    await offboardBtn.click();

    await expect(page.getByText("Confirm Permanent Organization-Access Removal")).toBeVisible();
    await expect(page.getByText(/This action is permanent/i)).toBeVisible();
    await expect(page.getByText("Resignation accepted by HR")).toBeVisible();

    await page.getByRole("button", { name: "Confirm Permanent Offboarding" }).click();

    await expect(page.getByText("Fixture saved")).toBeVisible();
    expect(offboardPayload).toEqual({
      reason: "Resignation accepted by HR",
    });
  });

  test("removes resigned and terminated direct status options from EditEmployeeDialog", async ({ page }) => {
    await page.goto("/?view=edit-employee");
    const optionTexts = await page.locator("select option").allTextContents();
    const lowered = optionTexts.map((t) => t.toLowerCase());
    expect(lowered).not.toContain("resigned");
    expect(lowered).not.toContain("terminated");
  });

  test("renders Owner-only Employee Lifecycle Audit History with actor attribution and server filters", async ({
    page,
  }) => {
    await page.route("**/api/app/employees/audit?**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          events: [
            {
              id: "ev-filtered",
              employeeUuid: "emp-2",
              employeeId: "EMP-002",
              employeeName: "Rajesh Kumar",
              currentEmployeeStatus: "exited",
              action: "employee_offboarded",
              actorId: "u-owner",
              actorName: "Olivia Owner",
              actorEmail: "owner@acme.test",
              actorUnavailable: false,
              reason: "Contract ended",
              previousStatus: "active",
              newStatus: "exited",
              previousMembershipStatus: "active",
              newMembershipStatus: "removed",
              suspensionStartDate: null,
              scheduledReactivationDate: null,
              scheduledReactivationAt: null,
              actualReactivatedAt: null,
              offboardedAt: "2026-11-01T12:00:00.000Z",
              eventTimestamp: "2026-11-01T12:00:00.000Z",
            },
          ],
        }),
      });
    });

    await page.goto("/?view=lifecycle-audit");
    await expect(page.getByText("Hannah Admin")).toBeVisible();
    await expect(page.getByText("System (Automatic Reactivation)")).toBeVisible();
    await expect(page.getByText("Actor unavailable")).toBeVisible();

    await page.getByLabel("Action").selectOption("employee_offboarded");
    await page.getByRole("button", { name: "Apply" }).click();

    await expect(page.getByText("Contract ended")).toBeVisible();
    await expect(page.getByText("Olivia Owner")).toBeVisible();
  });

  test("restricts Lifecycle Audit nav entry to Organization Owner and shows suspended read-only banner", async ({
    page,
  }) => {
    await page.goto("/?view=shell&role=ORGANIZATION_OWNER");
    await expect(page.getByRole("link", { name: "Lifecycle Audit" })).toBeVisible();

    await page.goto("/?view=shell&role=HR_ADMIN");
    await expect(page.getByRole("link", { name: "Lifecycle Audit" })).toHaveCount(0);

    await page.goto("/?view=shell&role=EMPLOYEE&suspended=true");
    await expect(page.getByText(/Account Suspended — Read-Only Access/i)).toBeVisible();
    await expect(page.getByText(/2026-12-31/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Account Status" })).toHaveAttribute("href", "/account/suspended");
  });

  test("renders dedicated Account Offboarded page with organization name and working Sign out action", async ({
    page,
  }) => {
    let logoutCalled = false;
    await page.route("**/api/auth/logout", async (route) => {
      logoutCalled = true;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ success: true }) });
    });

    await page.goto("/?view=account-offboarded&org=Acme%20Enterprise");
    await expect(page.getByRole("heading", { name: "Account Offboarded" })).toBeVisible();
    await expect(page.getByText("Your account has been offboarded from Acme Enterprise.")).toBeVisible();
    await expect(
      page.getByText(
        "You no longer have access to this organization's workspace. Please contact your organization administrator if you need further assistance."
      )
    ).toBeVisible();

    const signOutBtn = page.getByRole("button", { name: /Sign out/i });
    await expect(signOutBtn).toBeVisible();
    await signOutBtn.click();
    await expect.poll(() => logoutCalled).toBe(true);
  });

  test("renders dedicated Account Suspended page with organization name, reason, dates, read-only explanation, and workspace link", async ({
    page,
  }) => {
    await page.goto("/?view=account-suspended&org=Acme%20Enterprise");
    await expect(page.getByRole("heading", { name: "Account Suspended" })).toBeVisible();
    await expect(page.getByText("Your account is currently suspended in Acme Enterprise.")).toBeVisible();
    await expect(page.getByText("Pending compliance review")).toBeVisible();
    await expect(page.getByText("2026-12-31 (Asia/Kolkata)", { exact: true })).toBeVisible();
    await expect(page.getByText(/read-only mode/i)).toBeVisible();
    await expect(page.getByText(/automatically restored after the scheduled expiry date/i)).toBeVisible();
    await expect(page.getByRole("link", { name: /Continue to Read-Only Workspace/i })).toHaveAttribute("href", "/app");
    await expect(page.getByRole("button", { name: /Sign out/i })).toBeVisible();
  });
});
