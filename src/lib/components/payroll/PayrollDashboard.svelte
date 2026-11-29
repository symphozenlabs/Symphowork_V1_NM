<script lang="ts">
import SvgIcon from "$lib/components/ui/Icon.svelte";
import Card from "$lib/components/ui/Card.svelte";
import CardContent from "$lib/components/ui/CardContent.svelte";
import Button from "$lib/components/ui/Button.svelte";
import Input from "$lib/components/ui/Input.svelte";
import CardHeader from "$lib/components/ui/CardHeader.svelte";
import CardTitle from "$lib/components/ui/CardTitle.svelte";
import ConfirmDialog from "$lib/components/ui/ConfirmDialog.svelte";
import Modal from "$lib/components/ui/Modal.svelte";

import {tick, untrack} from "svelte";
import {page as routePage,navigating} from "$app/state";
import {goto,invalidateAll} from "$app/navigation";
import {notify} from "$lib/client/toast";
import { createPayrollDialogSubmitGuard, extractPayrollErrorMessage, validateSalaryStructureForm } from "@/modules/payroll/dialog-submit";
let { canMarkPaid = false, canViewMyPayslips = true }: { canMarkPaid?: boolean; canViewMyPayslips?: boolean } = $props();
const submitDialog = createPayrollDialogSubmitGuard();
type Period = {
  id: string;
  month: number;
  year: number;
  status: string;
  periodStart: string;
  periodEnd: string;
  prorationBasis: "calendar_days" | "working_days" | null;
};
type Run = {
  id: string;
  runNumber: string;
  status: string;
  employeeCount: number;
  pendingPaymentCount: number;
  grossTotal: number;
  deductionTotal: number;
  netTotal: number;
  employerContributionTotal: number;
  warningCount: number;
  errorCount: number;
};
type Structure = {
  id: string;
  name: string;
  currency: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  description?: string | null;
  status: string;
};
type Component = {
  id: string;
  code: string;
  name: string;
  type: string;
  calculationMethod: string;
};
type Employee = {
  id: string;
  displayName: string;
  employeeId: string;
  designation: string | null;
  department: string | null;
  joiningDate: string | null;
  profileStatus?: string | null;
};
type Assignment = {
  assignment: {
    id: string;
    effectiveFrom: string;
    effectiveTo?: string | null;
  };
  employeeName: string;
  employeeId: string;
  structureName: string;
};
type ProfileRow = {
  profile: {
    id: string;
    employeeId: string;
    status: string;
    effectiveDate: string;
    taxRegime: string;
    pfApplicable: boolean;
    esiApplicable: boolean;
    professionalTaxApplicable: boolean;
    tdsApplicable: boolean;
  };
  employee: {
    id: string;
    displayName: string;
    employeeId: string;
    status: string;
  };
};
type ReviewRow = {
  employee: { id: string; displayName: string; employeeId: string; userId: string | null; joiningDate: string | null };
  designationName: string | null;
  departmentName: string | null;
  employeeRole: string | null;
  salaryStructureName: string | null;
  runEmployee: { paymentStatus: "unpaid" | "paid"; paymentDate: string | null; paymentReference: string | null };
  snapshot?: {
    grossEarnings: number;
    totalDeductions: number;
    netSalary: number;
    employerContributions: number;
    lopDays: number;
    payableDays: number;
    inputSnapshot: string;
    workingDays: number;
    presentDays: number;
    arrears: number;
  };
  lineItems: Array<{ code: string; name: string; type: string; amount: number }>;
};
const money = (value: number) =>
  `₹${Number(value ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const body = await response.json();
  if (!response.ok || !body.success) {
    throw new Error(body.error?.message ?? "Unable to load payroll data.");
  }
  return body;
}
let periods=$state<Period[]>(untrack(()=>([])));
const setPeriods=(next:typeof periods|((previous:typeof periods)=>typeof periods))=>{periods=typeof next==="function"?(next as (previous:typeof periods)=>typeof periods)(periods):next;};
let runs=$state<Run[]>(untrack(()=>([])));
const setRuns=(next:typeof runs|((previous:typeof runs)=>typeof runs))=>{runs=typeof next==="function"?(next as (previous:typeof runs)=>typeof runs)(runs):next;};
let structures=$state<Structure[]>(untrack(()=>([])));
const setStructures=(next:typeof structures|((previous:typeof structures)=>typeof structures))=>{structures=typeof next==="function"?(next as (previous:typeof structures)=>typeof structures)(structures):next;};
let components=$state<Component[]>(untrack(()=>([])));
const setComponents=(next:typeof components|((previous:typeof components)=>typeof components))=>{components=typeof next==="function"?(next as (previous:typeof components)=>typeof components)(components):next;};
let employees=$state<Employee[]>(untrack(()=>([])));
const setEmployees=(next:typeof employees|((previous:typeof employees)=>typeof employees))=>{employees=typeof next==="function"?(next as (previous:typeof employees)=>typeof employees)(employees):next;};
let assignments=$state<Assignment[]>(untrack(()=>([])));
const setAssignments=(next:typeof assignments|((previous:typeof assignments)=>typeof assignments))=>{assignments=typeof next==="function"?(next as (previous:typeof assignments)=>typeof assignments)(assignments):next;};
let profiles=$state<ProfileRow[]>(untrack(()=>([])));
const setProfiles=(next:typeof profiles|((previous:typeof profiles)=>typeof profiles))=>{profiles=typeof next==="function"?(next as (previous:typeof profiles)=>typeof profiles)(profiles):next;};
let review=$state<{ run: Run; rows: ReviewRow[] } | null>(untrack(()=>(null)));
const setReview=(next:typeof review|((previous:typeof review)=>typeof review))=>{review=typeof next==="function"?(next as (previous:typeof review)=>typeof review)(review):next;};
let selectedPayslip=$state<{ payslip: { payslipNumber: string; employeeName: string | null; phone: string | null; officialEmail: string | null; joiningDate: string | null }; period: { month: number; year: number }; snapshot: { workingDays: number; presentDays: number; arrears: number; netSalary: number; grossEarnings: number; totalDeductions: number }; lineItems: ReviewRow["lineItems"] } | null>(untrack(() => null));
let selectedEmployeeRow=$state<ReviewRow | null>(null);
let reviewEmployeeFilter=$state("");
let loading=$state(untrack(()=>(true)));
const setLoading=(next:typeof loading|((previous:typeof loading)=>typeof loading))=>{loading=typeof next==="function"?(next as (previous:typeof loading)=>typeof loading)(loading):next;};
let configAvailable=$state(untrack(()=>(true)));
const setConfigAvailable=(next:typeof configAvailable|((previous:typeof configAvailable)=>typeof configAvailable))=>{configAvailable=typeof next==="function"?(next as (previous:typeof configAvailable)=>typeof configAvailable)(configAvailable):next;};
let busy=$state(untrack(()=>(false)));
const setBusy=(next:typeof busy|((previous:typeof busy)=>typeof busy))=>{busy=typeof next==="function"?(next as (previous:typeof busy)=>typeof busy)(busy):next;};
let message=$state(untrack(()=>("")));
const setMessage=(next:typeof message|((previous:typeof message)=>typeof message))=>{message=typeof next==="function"?(next as (previous:typeof message)=>typeof message)(message):next;};
let error=$state(untrack(()=>("")));
const setError=(next:typeof error|((previous:typeof error)=>typeof error))=>{error=typeof next==="function"?(next as (previous:typeof error)=>typeof error)(error):next;};
let dialogError=$state("");
let dialogSuccess=$state("");
let submittingAction=$state<string | null>(null);
let showConfig=$state(untrack(()=>(false)));
const setShowConfig=(next:typeof showConfig|((previous:typeof showConfig)=>typeof showConfig))=>{showConfig=typeof next==="function"?(next as (previous:typeof showConfig)=>typeof showConfig)(showConfig):next;};
let showAssignment=$state(untrack(()=>(false)));
const setShowAssignment=(next:typeof showAssignment|((previous:typeof showAssignment)=>typeof showAssignment))=>{showAssignment=typeof next==="function"?(next as (previous:typeof showAssignment)=>typeof showAssignment)(showAssignment):next;};
let showProfiles=$state(untrack(()=>(false)));
const setShowProfiles=(next:typeof showProfiles|((previous:typeof showProfiles)=>typeof showProfiles))=>{showProfiles=typeof next==="function"?(next as (previous:typeof showProfiles)=>typeof showProfiles)(showProfiles):next;};
let showLinkModal=$state<string | null>(untrack(()=>(null)));
const setShowLinkModal=(next:typeof showLinkModal|((previous:typeof showLinkModal)=>typeof showLinkModal))=>{showLinkModal=typeof next==="function"?(next as (previous:typeof showLinkModal)=>typeof showLinkModal)(showLinkModal):next;};
let showStructureForm=$state(false);
let showComponentForm=$state(false);
let showPeriodForm=$state(false);
let editingStructureId=$state<string | null>(null);
let structureForm=$state(untrack(()=>({ name: "", currency: "INR", effectiveFrom: "", effectiveTo: "", description: "" })));
const setStructureForm=(next:typeof structureForm|((previous:typeof structureForm)=>typeof structureForm))=>{structureForm=typeof next==="function"?(next as (previous:typeof structureForm)=>typeof structureForm)(structureForm):next;};
let componentForm=$state(untrack(()=>({ code: "", name: "", type: "earning", calculationMethod: "fixed" })));
const setComponentForm=(next:typeof componentForm|((previous:typeof componentForm)=>typeof componentForm))=>{componentForm=typeof next==="function"?(next as (previous:typeof componentForm)=>typeof componentForm)(componentForm):next;};
let linkForm=$state(untrack(()=>({ componentId: "", fixedAmount: "", percentage: "", displayOrder: "1" })));
const setLinkForm=(next:typeof linkForm|((previous:typeof linkForm)=>typeof linkForm))=>{linkForm=typeof next==="function"?(next as (previous:typeof linkForm)=>typeof linkForm)(linkForm):next;};
let assignmentForm=$state(untrack(()=>({ employeeId: "", structureId: "", effectiveFrom: "", effectiveTo: "", revisionReason: "" })));
const setAssignmentForm=(next:typeof assignmentForm|((previous:typeof assignmentForm)=>typeof assignmentForm))=>{assignmentForm=typeof next==="function"?(next as (previous:typeof assignmentForm)=>typeof assignmentForm)(assignmentForm):next;};
let profileForm=$state(untrack(()=>({
    employeeId: "",
    status: "eligible" as "eligible" | "ineligible" | "on_hold",
    effectiveDate: new Date().toISOString().slice(0, 10),
    taxRegime: "new" as "new" | "old",
    pfApplicable: false,
    esiApplicable: false,
    professionalTaxApplicable: false,
    tdsApplicable: true,
  })));
const setProfileForm=(next:typeof profileForm|((previous:typeof profileForm)=>typeof profileForm))=>{profileForm=typeof next==="function"?(next as (previous:typeof profileForm)=>typeof profileForm)(profileForm):next;};
let finalizingRunId=$state<string | null>(untrack(()=>(null)));
const setFinalizingRunId=(next:typeof finalizingRunId|((previous:typeof finalizingRunId)=>typeof finalizingRunId))=>{finalizingRunId=typeof next==="function"?(next as (previous:typeof finalizingRunId)=>typeof finalizingRunId)(finalizingRunId):next;};
let payingRun=$state<{run:Run;row:ReviewRow} | null>(untrack(()=>(null)));
let workflowStep=$state(1);
let selectedPeriodId=$state("");
let periodForm=$state({ month: String(new Date().getMonth()+1), year: String(new Date().getFullYear()), prorationBasis: "" });
const setPayingRun=(next:typeof payingRun|((previous:typeof payingRun)=>typeof payingRun))=>{payingRun=typeof next==="function"?(next as (previous:typeof payingRun)=>typeof payingRun)(payingRun):next;};
let paymentForm=$state(untrack(()=>({
    paymentReference: "",
    paymentDate: new Date().toISOString().slice(0, 10),
    notes: "",
  })));
const setPaymentForm=(next:typeof paymentForm|((previous:typeof paymentForm)=>typeof paymentForm))=>{paymentForm=typeof next==="function"?(next as (previous:typeof paymentForm)=>typeof paymentForm)(paymentForm):next;};
const load=$derived.by(()=>{return async () => {
    setLoading(true);
    setError("");
    try {
      const [period, run, employee, assignment] = await Promise.all([
        readJson<{ periods: Period[] }>("/api/app/payroll/periods"),
        readJson<{ runs: Run[] }>("/api/app/payroll/runs"),
        readJson<{ employees: Employee[] }>("/api/app/payroll/employee-options"),
        readJson<{ assignments: Assignment[] }>("/api/app/payroll/salary-assignments"),
      ]);
      setPeriods(period.periods);
      if (!selectedPeriodId || !period.periods.some((row) => row.id === selectedPeriodId)) selectedPeriodId = period.periods[0]?.id ?? "";
      setRuns(run.runs);
      setEmployees(employee.employees);
      setAssignments(assignment.assignments);

      try {
        const [config, profs] = await Promise.all([
          readJson<{ structures: Structure[]; components: Component[] }>("/api/app/payroll/config"),
          readJson<{ profiles: ProfileRow[] }>("/api/app/payroll/profiles"),
        ]);
        setStructures(config.structures);
        setComponents(config.components);
        setProfiles(profs.profiles);
        setConfigAvailable(true);
      } catch {
        setConfigAvailable(false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load payroll workspace.");
    } finally {
      setLoading(false);
    }
  };});
$effect(()=>{load;return untrack(() => {
    void load();
  });});
const action = async (url: string, options: RequestInit, actionKey = "save") => {
    if (busy) return null;
    setBusy(true);
    submittingAction = actionKey;
    setError("");
    dialogError = "";
    dialogSuccess = "";
    setMessage("");
    try {
      const response = await fetch(url, options);
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.success) throw new Error(extractPayrollErrorMessage(body, response.status));
      setMessage("Payroll update completed successfully.");
      dialogSuccess = "Payroll changes saved successfully.";
      notify("Payroll changes saved successfully.", "success");
      await load();
      return body;
    } catch (cause) {
      const failure = cause instanceof Error ? cause.message : "Payroll action failed. Check your connection and try again.";
      setError(failure);
      dialogError = failure;
      notify(failure, "error");
      return null;
    } finally {
      setBusy(false);
      submittingAction = null;
    }
  };
const openConfigModal = () => {
  dialogError = "";
  dialogSuccess = "";
  setShowConfig(true);
};
const openCreateStructureModal = () => {
  dialogError = "";
  dialogSuccess = "";
  editingStructureId = null;
  setStructureForm({ name: "", currency: "INR", effectiveFrom: new Date().toISOString().slice(0, 10), effectiveTo: "", description: "" });
  showStructureForm = true;
};
const openComponentModal = () => {
  dialogError = "";
  dialogSuccess = "";
  setComponentForm({ code: "", name: "", type: "earning", calculationMethod: "fixed" });
  showComponentForm = true;
};
const openLinkComponentModal = (structureId: string) => {
  dialogError = "";
  dialogSuccess = "";
  setLinkForm({ componentId: "", fixedAmount: "", percentage: "", displayOrder: "1" });
  setShowLinkModal(structureId);
};
const openPeriodModal = () => {
  dialogError = "";
  dialogSuccess = "";
  periodForm = { month: String(new Date().getMonth()+1), year: String(new Date().getFullYear()), prorationBasis: "" };
  showPeriodForm = true;
};
const openProfilesModal = () => {
  dialogError = "";
  dialogSuccess = "";
  setShowProfiles(true);
};
const openAssignmentModal = () => {
  dialogError = "";
  dialogSuccess = "";
  setShowAssignment(true);
};
const createPeriod = async (event: SubmitEvent) => {
    event.preventDefault();
    const monthNum = Number(periodForm.month);
    const yearNum = Number(periodForm.year);
    if (periods.some((period) => period.month === monthNum && period.year === yearNum)) {
      dialogError = "A payroll period already exists for that month.";
      setError(dialogError);
      return;
    }
    if (!periodForm.prorationBasis) {
      dialogError = "Choose a salary proration basis.";
      return;
    }
    await submitDialog(() => action("/api/app/payroll/periods", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ month: monthNum, year: yearNum, prorationBasis: periodForm.prorationBasis }),
    }, "period"), (result) => {
      selectedPeriodId = result.period.id;
      showPeriodForm = false;
      dialogError = "";
      periodForm = { month: String(new Date().getMonth()+1), year: String(new Date().getFullYear()), prorationBasis: "" };
    });
  };
const createStructure = async (event: SubmitEvent) => {
    event.preventDefault();
    const validationError = validateSalaryStructureForm(structureForm);
    if (validationError) {
      dialogError = validationError;
      return;
    }
    await submitDialog(() => action("/api/app/payroll/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: editingStructureId ? "update_structure" : "structure",
        structureId: editingStructureId ?? undefined,
        ...structureForm,
        currency: structureForm.currency.trim().toUpperCase(),
      }),
    }, "structure"), () => {
      const wasEditing = Boolean(editingStructureId);
      setStructureForm({ name: "", currency: "INR", effectiveFrom: "", effectiveTo: "", description: "" });
      editingStructureId = null;
      showStructureForm = false;
      dialogError = "";
      dialogSuccess = wasEditing ? "Salary structure updated." : "Salary structure draft created.";
    });
  };
const editStructure = (structure: Structure) => {
  dialogError = "";
  dialogSuccess = "";
  editingStructureId = structure.id;
  setStructureForm({ name: structure.name, currency: structure.currency, effectiveFrom: structure.effectiveFrom, effectiveTo: structure.effectiveTo ?? "", description: structure.description ?? "" });
  showStructureForm = true;
};
const activateStructure = async (structureId: string) => {
    const result = await action("/api/app/payroll/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "activate_structure", structureId }),
    }, `activate:${structureId}`);
    if (result) {
      dialogSuccess = "Salary structure activated.";
    }
  };
const linkComponent = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!showLinkModal) return;
    if (!linkForm.componentId) {
      dialogError = "Select a salary component to link.";
      return;
    }
    if (!linkForm.fixedAmount && !linkForm.percentage) {
      dialogError = "Enter a fixed amount or a percentage for this component.";
      return;
    }
    await submitDialog(() => action("/api/app/payroll/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "link_component",
        structureId: showLinkModal,
        componentId: linkForm.componentId,
        fixedAmount: linkForm.fixedAmount !== "" ? Number(linkForm.fixedAmount) : undefined,
        percentage: linkForm.percentage !== "" ? Number(linkForm.percentage) : undefined,
        displayOrder: Number(linkForm.displayOrder) || 1,
      }),
    }, "link"), () => {
      setShowLinkModal(null);
      setLinkForm({ componentId: "", fixedAmount: "", percentage: "", displayOrder: "1" });
      dialogError = "";
      dialogSuccess = "Salary component linked to structure.";
    });
  };
const createComponent = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!componentForm.code.trim() || !componentForm.name.trim()) {
      dialogError = "Enter both a component code and component name.";
      return;
    }
    await submitDialog(() => action("/api/app/payroll/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "component",
        ...componentForm,
        code: componentForm.code.trim().toUpperCase(),
        name: componentForm.name.trim(),
      }),
    }, "component"), () => {
      setComponentForm({ code: "", name: "", type: "earning", calculationMethod: "fixed" });
      showComponentForm = false;
      dialogError = "";
      dialogSuccess = "Salary component added.";
    });
  };
const saveProfile = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!profileForm.employeeId) {
      dialogError = "Select an employee.";
      return;
    }
    await submitDialog(() => action("/api/app/payroll/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(profileForm),
    }, "profile"), () => {
      dialogError = "";
      setShowProfiles(false);
    });
  };
const editProfile = (row: ProfileRow) => {
  dialogError = "";
  dialogSuccess = "";
  setProfileForm({ employeeId: row.employee.id, status: row.profile.status as "eligible" | "ineligible" | "on_hold", effectiveDate: row.profile.effectiveDate, taxRegime: row.profile.taxRegime as "old" | "new", pfApplicable: row.profile.pfApplicable, esiApplicable: row.profile.esiApplicable, professionalTaxApplicable: row.profile.professionalTaxApplicable, tdsApplicable: row.profile.tdsApplicable });
  setShowProfiles(true);
};
const assignSalary = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!assignmentForm.employeeId || !assignmentForm.structureId || !assignmentForm.effectiveFrom) {
      dialogError = "Select an employee, a salary structure, and an Effective from date.";
      return;
    }
    if (assignmentForm.effectiveTo && assignmentForm.effectiveTo < assignmentForm.effectiveFrom) {
      dialogError = "The salary assignment end date must be on or after the start date.";
      return;
    }
    await submitDialog(() => action("/api/app/payroll/salary-assignments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(assignmentForm),
    }, "assignment"), () => {
      dialogError = "";
      setAssignmentForm({ employeeId: "", structureId: "", effectiveFrom: "", effectiveTo: "", revisionReason: "" });
      setShowAssignment(false);
    });
  };
const calculate = async (periodId: string) => {
    await action("/api/app/payroll/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ periodId }),
    }, "calculate");
  };
const reviewRun = async (run: Run) => {
    try {
      const body = await readJson<{ run: Run; rows: ReviewRow[] }>(`/api/app/payroll/runs/${run.id}`);
      setReview(body);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load payroll review.");
    }
  };
const recordPayment = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!payingRun) return;
    const target = payingRun;
    await submitDialog(() => action(`/api/app/payroll/runs/${target.run.id}/employees/${target.row.employee.id}/pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentDate: paymentForm.paymentDate, paymentReference: paymentForm.paymentReference }),
    }, "payment"), async () => {
      setPayingRun(null);
      dialogError = "";
      setPaymentForm({ paymentReference: "", paymentDate: new Date().toISOString().slice(0, 10), notes: "" });
      await reviewRun(target.run);
    });
  };
const showPaidPayslip = async (run: Run, row: ReviewRow) => {
    try {
      const body = await readJson<{ payslip: NonNullable<typeof selectedPayslip> }>(`/api/app/payroll/runs/${run.id}/employees/${row.employee.id}/payslip`);
      selectedPayslip = body.payslip;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load this paid payslip.");
    }
  };
const latest=$derived(runs[0]);
const selectedPeriod=$derived(periods.find((period) => period.id === selectedPeriodId) ?? null);
const duplicatePeriod=$derived(periods.some((period) => period.month === Number(periodForm.month) && period.year === Number(periodForm.year)));
const eligibleEmployeeCount=$derived(employees.filter((employee) => employee.profileStatus === "eligible" && Boolean(employee.joiningDate) && assignments.some((assignment) => assignment.employeeId === employee.id)).length);
const setupIssues = $derived(employees.flatMap((employee) => {
  const profile = profiles.find((row) => row.employee.id === employee.id)?.profile;
  const assignment = assignments.find((row) => row.employeeId === employee.id);
  return [
    !employee.joiningDate ? { employee, reason: "Date of joining is missing", action: "employee" as const } : null,
    !profile ? { employee, reason: "Payroll profile is missing", action: "profile" as const } : profile.status !== "eligible" ? { employee, reason: `Payroll profile is ${profile.status}`, action: "profile" as const } : null,
    !assignment ? { employee, reason: "Salary structure is not assigned", action: "assignment" as const } : null,
  ].filter((issue): issue is NonNullable<typeof issue> => Boolean(issue));
}));
function openEmployeeSetup(employeeId: string, action: "profile" | "assignment") {
  dialogError = "";
  dialogSuccess = "";
  if (action === "profile") {
    setProfileForm({ ...profileForm, employeeId });
    setShowProfiles(true);
  } else {
    setAssignmentForm({ ...assignmentForm, employeeId });
    setShowAssignment(true);
  }
}
const workflow = [
  { title: "Choose month", detail: "Create one period and choose the configured proration basis." },
  { title: "Check setup", detail: "Confirm employee payroll profiles and effective salary assignments." },
  { title: "Review attendance", detail: "Correct attendance in Attendance first; ambiguous records stop calculation." },
  { title: "Calculate", detail: "Create a server-calculated run for the selected open period." },
  { title: "Review & approve", detail: "Review snapshots, then use the approval inbox before finalizing." },
  { title: "Record payments", detail: "After finalization, ORG_ADMIN records each actual payment separately." },
  { title: "Open payslips", detail: "A paid employee row unlocks the view and print action." },
];
async function goToWorkflowStep(step: number) {
  workflowStep = Math.max(1, Math.min(workflow.length, step));
  const target = workflowStep === 1 || workflowStep === 4 ? "payroll-periods" : workflowStep === 2 ? "payroll-setup" : workflowStep === 5 || workflowStep === 6 ? "payroll-runs" : "";
  await tick();
  if (target) document.getElementById(target)?.scrollIntoView({ behavior: "smooth", block: "start" });
}
const printPayslip = () => {
  document.body.classList.add("printing-payslip");
  window.addEventListener("afterprint", () => document.body.classList.remove("printing-payslip"), { once: true });
  window.print();
};
</script>
<div class="space-y-6">
      {#if error}<p role="alert" class="rounded-lg border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          {error}
        </p>{/if}
      {#if message}<p role="status" class="rounded-lg border border-success/30 bg-success/5 p-3 text-sm text-success">
          {message}
        </p>{/if}

      <Card class="border-primary/15 bg-surface shadow-xs">
        <CardContent class="space-y-4 p-4 sm:p-5">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <p class="text-xs font-semibold uppercase tracking-wide text-primary">Guided payroll</p>
              <h2 class="mt-1 text-lg font-semibold">Step {workflowStep} of {workflow.length}: {workflow[workflowStep - 1].title}</h2>
              <p class="mt-1 text-sm text-muted">{workflow[workflowStep - 1].detail}</p>
            </div>
            <div class="flex gap-2">
              <Button variant="secondary" disabled={workflowStep === 1} onclick={() => goToWorkflowStep(workflowStep - 1)}>Back</Button>
              <Button disabled={workflowStep === workflow.length} onclick={() => goToWorkflowStep(workflowStep + 1)}>Next step</Button>
            </div>
          </div>
          <ol class="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7" aria-label="Payroll process steps">
            {#each workflow as step, index}
              <li>
                <button type="button" aria-current={workflowStep === index + 1 ? "step" : undefined} onclick={() => goToWorkflowStep(index + 1)} class={'w-full rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ' + (workflowStep === index + 1 ? 'border-primary bg-primary/5 text-primary' : 'border-border text-muted hover:bg-slate-50')}>
                  <span class="font-semibold">{index + 1}. {step.title}</span>
                </button>
              </li>
            {/each}
          </ol>
          {#if workflowStep === 3}
            <div class="flex flex-col gap-2 rounded-lg bg-slate-50 p-3 text-sm text-muted sm:flex-row sm:items-center sm:justify-between">
              <p>Payroll reads the organization calendar and attendance records. Missing records are not counted as absences; ambiguous punch or half-day statuses block calculation until resolved. Paid and casual leave are not included.</p>
              <a class="shrink-0 font-semibold text-primary underline" href="/app/attendance">Open Attendance</a>
            </div>
          {/if}
          {#if workflowStep === 2}
            <div class="space-y-2 rounded-lg border p-3">
              <p class="text-sm font-semibold">Employees needing setup</p>
              {#if loading}<p class="text-sm text-muted">Checking employee profiles and salary assignments…</p>
              {:else if setupIssues.length === 0}<p class="text-sm text-success">All listed employees have a payroll profile, joining date and salary assignment.</p>
              {:else}<ul class="space-y-2">
                {#each setupIssues as issue (issue.employee.id + issue.reason)}
                  <li class="flex flex-col gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between">
                    <span><strong>{issue.employee.displayName}</strong> ({issue.employee.employeeId}) · {issue.reason}</span>
                    {#if issue.action === "employee"}<a class="inline-flex h-9 items-center justify-center rounded-lg border px-3 text-xs font-semibold" href="/app/employees">Open employee records</a>
                    {:else}<Button size="sm" variant="secondary" onclick={() => openEmployeeSetup(issue.employee.id, issue.action)}>{issue.action === "profile" ? "Open profile setup" : "Assign salary structure"}</Button>{/if}
                  </li>
                {/each}
              </ul>{/if}
            </div>
            <div class="space-y-2 rounded-lg border p-3">
              <p class="text-sm font-semibold">Organization employees</p>
              {#if employees.length === 0}<p class="text-sm text-muted">No employees are available for payroll setup.</p>{:else}{#each employees as employee (employee.id)}
                {@const profile = profiles.find((row) => row.employee.id === employee.id)?.profile}
                {@const assignment = assignments.find((row) => row.employeeId === employee.id)}
                <div class="flex flex-col gap-2 rounded-lg bg-slate-50 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div><p class="text-sm font-semibold">{employee.displayName} · {employee.employeeId}</p><p class="text-xs text-muted">{employee.department ?? "No department"} · {employee.designation ?? "No designation"} · Joined {employee.joiningDate ?? "date missing"}</p></div>
                  <div class="flex flex-wrap items-center gap-2 text-xs"><span class="rounded-full bg-white px-2 py-1">Profile: {profile?.status ?? "missing"}</span><span class="rounded-full bg-white px-2 py-1">Salary: {assignment?.structureName ?? "not assigned"}</span>{#if !profile}<Button size="sm" variant="secondary" onclick={() => openEmployeeSetup(employee.id, "profile")}>Set up profile</Button>{/if}{#if !assignment}<Button size="sm" variant="secondary" onclick={() => openEmployeeSetup(employee.id, "assignment")}>Assign structure</Button>{/if}</div>
                </div>
              {/each}{/if}
            </div>
          {/if}
          {#if workflowStep === 5}
            <p class="rounded-lg bg-slate-50 p-3 text-sm text-muted">Calculated runs go through the existing approval workflow. Finalization is separate from payment.</p>
          {/if}
          {#if workflowStep === 7 && canViewMyPayslips}
            <a class="inline-flex rounded-lg border px-3 py-2 text-sm font-semibold text-primary" href="/app/payroll/payslips">Open my paid payslips</a>
          {/if}
        </CardContent>
      </Card>

      
      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Selected month</p><p class="mt-2 text-lg font-bold">{selectedPeriod ? `${String(selectedPeriod.month).padStart(2, "0")}/${selectedPeriod.year}` : "Choose a period"}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Payroll status</p><p class="mt-2 text-lg font-bold capitalize">{selectedPeriod?.status?.replaceAll("_", " ") ?? "—"}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Eligible employees</p><p class="mt-2 text-lg font-bold">{eligibleEmployeeCount}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Processed</p><p class="mt-2 text-lg font-bold">{latest?.employeeCount ?? 0}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Gross payroll</p><p class="mt-2 text-lg font-bold">{latest ? money(latest.grossTotal) : "—"}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Net payroll</p><p class="mt-2 text-lg font-bold">{latest ? money(latest.netTotal) : "—"}</p></CardContent></Card>
        <Card><CardContent class="p-4"><p class="text-xs text-muted">Pending payments</p><p class="mt-2 text-lg font-bold">{latest?.pendingPaymentCount ?? 0}</p></CardContent></Card>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Button onclick={() => goToWorkflowStep(latest ? 5 : 1)}>{latest ? "Continue Payroll" : "Start Payroll"}</Button>
        <Button variant="secondary" onclick={() => { workflowStep = 2; openConfigModal(); }} disabled={!configAvailable}>Salary structures & components</Button>
        <Button variant="secondary" onclick={() => { workflowStep = 2; openAssignmentModal(); }} disabled={!configAvailable}>Assign salary structure</Button>
        <Button variant="secondary" onclick={() => { workflowStep = 2; openProfilesModal(); }} disabled={!configAvailable}>Employee payroll profiles</Button>
      </div>

      {#if workflowStep === 1}<div class="flex flex-wrap items-center gap-3 rounded-xl border bg-surface p-4">
        <label class="grid gap-1 text-sm font-medium">Payroll month
          <select aria-label="Select payroll period" class="h-10 min-w-56 rounded-lg border bg-surface px-3" value={selectedPeriodId} onchange={(event) => selectedPeriodId = event.currentTarget.value}>
            <option value="">Select a month</option>{#each periods as period}<option value={period.id}>{String(period.month).padStart(2, "0")}/{period.year} · {period.status.replaceAll("_", " ")}</option>{/each}
          </select>
        </label>
        <p class="max-w-xl text-sm text-muted">Choose an existing month or create one. Proration determines which day count the configured salary calculation uses.</p>
        <Button variant="secondary" onclick={openPeriodModal}>Create payroll period</Button>
        {#if selectedPeriod}<span class="rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold capitalize text-primary">{selectedPeriod.status.replaceAll("_", " ")}</span>{/if}
      </div>{/if}

      {#if !configAvailable}<p class="text-sm text-muted">
          Payroll configuration is available to authorized payroll managers in this organization.
        </p>{/if}

      
      <Modal
        bind:open={showConfig}
        title="Salary structures & components"
        subtitle="Configure reusable pay structures and salary items for your organization."
        size="4xl"
        preventClose={busy}
        onclose={() => { dialogError = ""; dialogSuccess = ""; }}
      >
        <div class="space-y-4">
          {#if dialogError && !showStructureForm && !showComponentForm && !showLinkModal}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}
          {#if dialogSuccess && !showStructureForm && !showComponentForm && !showLinkModal}
            <div role="status" class="flex items-start gap-2.5 rounded-xl border border-success/30 bg-success/5 px-3.5 py-2.5 text-sm text-success">
              <SvgIcon name="CheckCircle2" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogSuccess}</span>
            </div>
          {/if}

          <div class="grid gap-5 lg:grid-cols-2 lg:items-stretch">
            <Card class="flex h-full flex-col">
              <CardHeader class="border-b border-border/60 p-5 pb-4">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0">
                    <CardTitle class="text-base font-semibold">Salary structures</CardTitle>
                    <p class="mt-1 text-xs leading-relaxed text-muted">
                      Reusable sets of pay items with currency and effective dates.
                    </p>
                  </div>
                  <Button size="sm" variant="secondary" class="h-9 shrink-0 whitespace-nowrap" onclick={openCreateStructureModal}>
                    <SvgIcon name="Plus" class="size-3.5" />
                    <span>Create salary structure</span>
                  </Button>
                </div>
              </CardHeader>
              <CardContent class="flex flex-1 flex-col gap-3 p-5">
                {#if structures.length === 0}
                  <div class="flex flex-1 items-center justify-center rounded-xl border border-dashed border-border bg-slate-50/50 p-6 text-center text-sm text-muted">
                    No salary structures configured yet. Create a draft structure to begin.
                  </div>
                {:else}
                  <div class="space-y-3">
                    {#each structures as structure (structure.id)}
                      <div class="rounded-xl border border-border/80 bg-background/40 p-3.5 text-sm space-y-2.5">
                        <div class="flex items-start justify-between gap-2">
                          <div class="min-w-0">
                            <p class="font-semibold text-foreground break-words">{structure.name}</p>
                            <p class="mt-0.5 text-xs text-muted">
                              {structure.currency} · Effective {structure.effectiveFrom}{structure.effectiveTo ? ` to ${structure.effectiveTo}` : ""}
                            </p>
                            {#if structure.description}
                              <p class="mt-1 text-xs text-muted line-clamp-2">{structure.description}</p>
                            {/if}
                          </div>
                          <span class={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${
                              structure.status === "active"
                                ? "bg-emerald-100 text-emerald-800"
                                : "bg-amber-100 text-amber-800"
                            }`}>
                            {structure.status}
                          </span>
                        </div>
                        <div class="flex flex-wrap items-center gap-2 pt-0.5">
                          {#if structure.status === "draft"}
                            <Button size="sm" variant="secondary" class="h-8 text-xs" onclick={() => editStructure(structure)}>
                              <SvgIcon name="Edit2" class="size-3" />
                              <span>Edit structure</span>
                            </Button>
                          {/if}
                          <Button size="sm" variant="secondary" class="h-8 text-xs" onclick={() => openLinkComponentModal(structure.id)}>
                            <SvgIcon name="Link" class="size-3" />
                            <span>Link component</span>
                          </Button>
                          {#if structure.status === "draft"}
                            <Button size="sm" onclick={() => activateStructure(structure.id)} disabled={busy} class="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white">
                              {#if submittingAction === `activate:${structure.id}`}
                                <SvgIcon name="Loader2" class="size-3 animate-spin" />
                                <span>Activating…</span>
                              {:else}
                                <span>Activate structure</span>
                              {/if}
                            </Button>
                          {/if}
                        </div>
                      </div>
                    {/each}
                  </div>
                {/if}
              </CardContent>
            </Card>

            <Card class="flex h-full flex-col">
              <CardHeader class="border-b border-border/60 p-5 pb-4">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0">
                    <CardTitle class="text-base font-semibold">Salary items</CardTitle>
                    <p class="mt-1 text-xs leading-relaxed text-muted">
                      Earnings, deductions, and employer contributions used across structures.
                    </p>
                  </div>
                  <Button size="sm" variant="secondary" class="h-9 shrink-0 whitespace-nowrap" onclick={openComponentModal}>
                    <SvgIcon name="Plus" class="size-3.5" />
                    <span>Add salary component</span>
                  </Button>
                </div>
              </CardHeader>
              <CardContent class="flex flex-1 flex-col gap-3 p-5">
                {#if components.length === 0}
                  <div class="flex flex-1 items-center justify-center rounded-xl border border-dashed border-border bg-slate-50/50 p-6 text-center text-sm text-muted">
                    No salary components configured yet. Add an earning or deduction item.
                  </div>
                {:else}
                  <div class="space-y-2.5">
                    {#each components as component (component.id)}
                      <div class="rounded-xl border border-border/80 bg-background/40 px-3.5 py-2.5 text-xs">
                        <div class="flex items-center justify-between gap-2">
                          <span class="font-semibold text-foreground">{component.code} · {component.name}</span>
                          <span class="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 font-medium capitalize text-slate-700">{component.calculationMethod}</span>
                        </div>
                        <p class="mt-1 capitalize text-muted">{component.type.replaceAll("_", " ")}</p>
                      </div>
                    {/each}
                  </div>
                {/if}
              </CardContent>
            </Card>
          </div>
        </div>
        {#snippet footer()}
          <div class="flex justify-end">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { showConfig = false; dialogError = ""; dialogSuccess = ""; }}>Close</Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        bind:open={showStructureForm}
        title={editingStructureId ? "Edit salary structure" : "Create salary structure"}
        subtitle="Set the structure name, currency, and effective dates. You can link components after saving the draft."
        size="lg"
        preventClose={busy}
        onclose={() => { editingStructureId = null; dialogError = ""; }}
      >
        <form id="salary-structure-form" onsubmit={createStructure} class="space-y-4">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}
          <label class="grid gap-1.5 text-sm font-medium text-foreground">
            <span>Structure name</span>
            <Input required placeholder="e.g. Monthly Standard Salary" bind:value={structureForm.name} />
          </label>
          <div class="grid gap-4 sm:grid-cols-3">
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Currency</span>
              <Input
                required
                maxlength={3}
                placeholder="INR"
                value={structureForm.currency}
                oninput={(e) => setStructureForm({ ...structureForm, currency: e.currentTarget.value.toUpperCase() })}
              />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Effective from</span>
              <Input required type="date" bind:value={structureForm.effectiveFrom} />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Effective to <span class="font-normal text-muted">(optional)</span></span>
              <Input type="date" bind:value={structureForm.effectiveTo} />
            </label>
          </div>
          <label class="grid gap-1.5 text-sm font-medium text-foreground">
            <span>Description <span class="font-normal text-muted">(optional)</span></span>
            <textarea
              class="min-h-24 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground shadow-2xs transition-colors placeholder:text-muted focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
              placeholder="Optional summary of pay applicability or grade"
              bind:value={structureForm.description}
            ></textarea>
          </label>
        </form>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { showStructureForm = false; editingStructureId = null; dialogError = ""; }}>
              Cancel
            </Button>
            <Button type="submit" form="salary-structure-form" disabled={busy}>
              {#if submittingAction === "structure"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>{editingStructureId ? "Saving changes…" : "Creating draft…"}</span>
              {:else}
                <span>{editingStructureId ? "Save changes" : "Create draft"}</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        bind:open={showComponentForm}
        title="Add salary component"
        subtitle="Earnings add to gross pay, deductions reduce net pay, and employer contributions are tracked separately."
        size="lg"
        preventClose={busy}
        onclose={() => { dialogError = ""; }}
      >
        <form id="salary-component-form" onsubmit={createComponent} class="space-y-4">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Component code</span>
              <Input
                required
                placeholder="e.g. BASIC"
                value={componentForm.code}
                oninput={(e) => setComponentForm({ ...componentForm, code: e.currentTarget.value.toUpperCase() })}
              />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Component name</span>
              <Input required placeholder="e.g. Basic Salary" bind:value={componentForm.name} />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Type</span>
              <select class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={componentForm.type}>
                <option value="earning">Earning</option>
                <option value="deduction">Deduction</option>
                <option value="employer_contribution">Employer contribution</option>
              </select>
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Calculation method</span>
              <select class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={componentForm.calculationMethod}>
                <option value="fixed">Fixed amount</option>
                <option value="percentage">Percentage</option>
                <option value="formula">Formula reference</option>
              </select>
            </label>
          </div>
        </form>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { showComponentForm = false; dialogError = ""; }}>Cancel</Button>
            <Button type="submit" form="salary-component-form" disabled={busy}>
              {#if submittingAction === "component"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Adding component…</span>
              {:else}
                <span>Add component</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        open={Boolean(showLinkModal)}
        title="Link component to structure"
        subtitle={structures.find((s) => s.id === showLinkModal)?.name ? `Assign a fixed amount or percentage to ${structures.find((s) => s.id === showLinkModal)?.name}.` : "Assign a fixed amount or percentage of salary to this structure."}
        size="md"
        preventClose={busy}
        onclose={() => { setShowLinkModal(null); dialogError = ""; }}
      >
        <form id="link-component-form" onsubmit={linkComponent} class="space-y-4">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}
          <label for="payroll-field-1" class="grid gap-1.5 text-sm font-medium text-foreground">
            <span>Salary component</span>
            <select id="payroll-field-1" required class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={linkForm.componentId}>
              <option value="">Select component</option>
              {#each components as c}<option value={c.id}>
                  {c.code} · {c.name} ({c.type.replaceAll("_", " ")})
                </option>{/each}
            </select>
          </label>
          <div class="grid gap-4 sm:grid-cols-2">
            <label for="payroll-field-2" class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Fixed amount (₹)</span>
              <Input id="payroll-field-2" type="number" min="0" step="0.01" placeholder="e.g. 50000" bind:value={linkForm.fixedAmount} />
            </label>
            <label for="payroll-field-3" class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Percentage (% of basic)</span>
              <Input id="payroll-field-3" type="number" min="0" max="100" step="0.01" placeholder="e.g. 50" bind:value={linkForm.percentage} />
            </label>
          </div>
          <label for="payroll-field-4" class="grid gap-1.5 text-sm font-medium text-foreground">
            <span>Display sequence order</span>
            <Input id="payroll-field-4" type="number" min="0" bind:value={linkForm.displayOrder} />
          </label>
        </form>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { setShowLinkModal(null); dialogError = ""; }}>
              Cancel
            </Button>
            <Button type="submit" form="link-component-form" disabled={busy}>
              {#if submittingAction === "link"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Saving link…</span>
              {:else}
                <span>Save component link</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        bind:open={showProfiles}
        title="Employee payroll profiles"
        subtitle="Configure eligibility, tax regime, and statutory applicability per employee."
        size="4xl"
        preventClose={busy}
        onclose={() => { dialogError = ""; }}
      >
        <div id="payroll-setup" class="scroll-mt-24 space-y-5">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}

          <form id="employee-profile-form" onsubmit={saveProfile} class="space-y-4 rounded-xl border border-border bg-slate-50/60 p-4 sm:p-5">
            <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <label for="payroll-field-5" class="grid gap-1.5 text-sm font-medium text-foreground">
                <span>Employee</span>
                <select id="payroll-field-5" required aria-label="Profile employee" class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={profileForm.employeeId}>
                  <option value="">Select employee</option>
                  {#each employees as e}<option value={e.id}>
                      {e.displayName} ({e.employeeId})
                    </option>{/each}
                </select>
              </label>

              <label for="payroll-field-6" class="grid gap-1.5 text-sm font-medium text-foreground">
                <span>Eligibility status</span>
                <select id="payroll-field-6" aria-label="Profile status" class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={profileForm.status}>
                  <option value="eligible">Eligible</option>
                  <option value="ineligible">Ineligible</option>
                  <option value="on_hold">On hold</option>
                </select>
              </label>

              <label for="payroll-field-7" class="grid gap-1.5 text-sm font-medium text-foreground">
                <span>Tax regime</span>
                <select id="payroll-field-7" aria-label="Tax regime" class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={profileForm.taxRegime}>
                  <option value="new">New regime</option>
                  <option value="old">Old regime</option>
                </select>
              </label>

              <label for="payroll-field-8" class="grid gap-1.5 text-sm font-medium text-foreground">
                <span>Effective date</span>
                <Input id="payroll-field-8" required type="date" bind:value={profileForm.effectiveDate} />
              </label>
            </div>

            <div class="flex flex-wrap gap-3 pt-1 text-xs">
              <label class="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 cursor-pointer">
                <input type="checkbox" bind:checked={profileForm.pfApplicable} />
                <span class="font-medium text-foreground">Provident Fund (PF)</span>
              </label>
              <label class="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 cursor-pointer">
                <input type="checkbox" bind:checked={profileForm.esiApplicable} />
                <span class="font-medium text-foreground">Employee State Insurance (ESI)</span>
              </label>
              <label class="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 cursor-pointer">
                <input type="checkbox" bind:checked={profileForm.professionalTaxApplicable} />
                <span class="font-medium text-foreground">Professional Tax (PT)</span>
              </label>
              <label class="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 cursor-pointer">
                <input type="checkbox" bind:checked={profileForm.tdsApplicable} />
                <span class="font-medium text-foreground">TDS / Income Tax</span>
              </label>
            </div>
          </form>

          {#if profiles.length > 0}
            <div class="space-y-3">
              <p class="text-xs font-semibold uppercase tracking-wide text-muted">Configured employee profiles ({profiles.length})</p>
              <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {#each profiles as { profile, employee } (profile.id)}
                  <div class="flex h-full flex-col justify-between rounded-xl border border-border bg-surface p-3.5 text-xs space-y-2.5">
                    <div class="space-y-1.5">
                      <div class="flex items-start justify-between gap-2">
                        <span class="font-semibold text-sm text-foreground">{employee.displayName}</span>
                        <span class={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold capitalize ${
                            profile.status === "eligible"
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-rose-100 text-rose-800"
                          }`}>
                          {profile.status.replaceAll("_", " ")}
                        </span>
                      </div>
                      <p class="text-muted">ID: {employee.employeeId} · {profile.taxRegime} tax regime</p>
                      <p class="text-[11px] text-slate-600">
                        PF: {profile.pfApplicable ? "✓" : "✗"} · ESI: {profile.esiApplicable ? "✓" : "✗"} · PT: {profile.professionalTaxApplicable ? "✓" : "✗"} · TDS: {profile.tdsApplicable ? "✓" : "✗"}
                      </p>
                    </div>
                    <div class="pt-1">
                      <Button size="sm" variant="secondary" class="h-8 w-full text-xs" onclick={() => editProfile({ profile, employee })}>Edit profile</Button>
                    </div>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { setShowProfiles(false); dialogError = ""; }}>Cancel</Button>
            <Button type="submit" form="employee-profile-form" disabled={busy}>
              {#if submittingAction === "profile"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Saving profile…</span>
              {:else}
                <span>Save employee payroll profile</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        bind:open={showAssignment}
        title="Assign salary structure"
        subtitle="Effective-dated assignment linking an employee to a salary structure. Dates cannot overlap."
        size="3xl"
        preventClose={busy}
        onclose={() => { dialogError = ""; }}
      >
        <div class="space-y-5">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}

          <form id="assign-salary-form" onsubmit={assignSalary} class="grid gap-4 sm:grid-cols-2">
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Employee</span>
              <select required aria-label="Salary employee" class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={assignmentForm.employeeId}>
                <option value="">Select employee</option>
                {#each employees as employee}<option value={employee.id}>
                    {employee.displayName} ({employee.employeeId})
                  </option>{/each}
              </select>
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Salary structure</span>
              <select required aria-label="Salary structure" class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={assignmentForm.structureId}>
                <option value="">Select structure</option>
                {#each structures as structure}<option value={structure.id}>
                    {structure.name} ({structure.status})
                  </option>{/each}
              </select>
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Effective from</span>
              <Input required type="date" aria-label="Salary effective from" bind:value={assignmentForm.effectiveFrom} />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Effective to <span class="font-normal text-muted">(optional)</span></span>
              <Input type="date" aria-label="Salary effective to" bind:value={assignmentForm.effectiveTo} />
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground sm:col-span-2">
              <span>Revision reason <span class="font-normal text-muted">(optional)</span></span>
              <Input placeholder="e.g. Annual Appraisal or Joining Offer" bind:value={assignmentForm.revisionReason} />
            </label>
          </form>

          {#if assignments.length > 0}
            <div class="space-y-2.5 border-t border-border/60 pt-4">
              <p class="text-xs font-semibold uppercase tracking-wide text-muted">Active assignments ({assignments.length})</p>
              <div class="grid gap-2.5 sm:grid-cols-2">
                {#each assignments as row (row.assignment.id)}
                  <div class="rounded-xl border border-border bg-background/40 p-3 text-sm">
                    <p class="font-semibold text-foreground">{row.employeeName}</p>
                    <p class="text-xs text-muted">{row.structureName}</p>
                    <p class="mt-1 text-xs text-muted">
                      {row.assignment.effectiveFrom} → {row.assignment.effectiveTo ?? "open-ended"}
                    </p>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { setShowAssignment(false); dialogError = ""; }}>Cancel</Button>
            <Button type="submit" form="assign-salary-form" disabled={busy}>
              {#if submittingAction === "assignment"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Assigning structure…</span>
              {:else}
                <span>Assign structure</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        bind:open={showPeriodForm}
        title="Create payroll period"
        subtitle="A payroll period can be created once per month."
        size="md"
        preventClose={busy}
        onclose={() => { dialogError = ""; }}
      >
        <form id="create-period-form" onsubmit={createPeriod} class="space-y-4">
          {#if dialogError}
            <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
              <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
              <span>{dialogError}</span>
            </div>
          {/if}
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Month</span>
              <select name="month" required class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={periodForm.month}>
                {#each Array.from({length:12},(_,index)=>index+1) as month}<option value={String(month)}>{String(month).padStart(2,"0")}</option>{/each}
              </select>
            </label>
            <label class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Year</span>
              <Input name="year" required type="number" min="2000" max="2200" bind:value={periodForm.year} />
            </label>
          </div>
          <label class="grid gap-1.5 text-sm font-medium text-foreground">
            <span>Salary proration</span>
            <select name="prorationBasis" required class="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground shadow-2xs focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary" bind:value={periodForm.prorationBasis}>
              <option value="">Choose basis</option>
              <option value="working_days">Working days</option>
              <option value="calendar_days">Calendar days</option>
            </select>
            <span class="text-xs font-normal text-muted">Working days uses configured workdays; calendar days uses the full month length.</span>
          </label>
          {#if duplicatePeriod}
            <p role="alert" class="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">A payroll period already exists for this month.</p>
          {/if}
        </form>
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { showPeriodForm = false; dialogError = ""; }}>Cancel</Button>
            <Button type="submit" form="create-period-form" disabled={busy || duplicatePeriod}>
              {#if submittingAction === "period"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Creating period…</span>
              {:else}
                <span>Create period</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      
      {#if workflowStep === 1}<div id="payroll-periods" class="scroll-mt-24"><Card>
        <CardHeader><CardTitle>Recent payroll periods</CardTitle></CardHeader>
        <CardContent class="space-y-2">
          {#if loading}<p class="text-sm text-muted">Loading payroll periods…</p>{:else if periods.length === 0}<p class="text-sm text-muted">No payroll periods yet. Create a month to begin.</p>{:else}{#each periods.slice(0, 5) as period}<button type="button" class="flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border p-3 text-left hover:bg-background" aria-pressed={selectedPeriodId === period.id} onclick={() => selectedPeriodId = period.id}><span><strong>{String(period.month).padStart(2, "0")}/{period.year}</strong><span class="ml-2 text-xs capitalize text-muted">{period.periodStart} to {period.periodEnd}</span></span><span class="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold capitalize">{period.status.replaceAll("_", " ")}</span></button>{/each}{/if}
        </CardContent>
      </Card></div>{/if}
      {#if workflowStep === 4}<div id="payroll-periods" class="scroll-mt-24"><Card>
        <CardHeader><CardTitle>Calculate payroll</CardTitle><p class="text-sm text-muted">The existing calculator uses the selected period, configured salary assignments and approved attendance inputs. Calculation creates a reviewable run; it does not record payment.</p></CardHeader>
        <CardContent class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {#if !selectedPeriod}<p class="text-sm text-muted">Select or create a payroll month in Step 1 first.</p>{:else}<div><p class="font-semibold">{String(selectedPeriod.month).padStart(2, "0")}/{selectedPeriod.year}</p><p class="text-sm capitalize text-muted">{selectedPeriod.status.replaceAll("_", " ")} · {selectedPeriod.prorationBasis?.replaceAll("_", " ") ?? "proration not set"}</p></div><Button disabled={busy || ["finalized", "processing", "under_review", "approved", "locked"].includes(selectedPeriod.status)} onclick={() => calculate(selectedPeriod.id)}>Calculate Payroll</Button>{/if}
        </CardContent>
      </Card></div>{/if}

      
      {#if workflowStep === 5 || workflowStep === 6}<div id="payroll-runs" class="scroll-mt-24"><Card>
        <CardHeader>
          <CardTitle>Payroll runs & payment tracking</CardTitle>
        </CardHeader>
        <CardContent class="space-y-3">
          {#if runs.length === 0}<p class="text-sm text-muted">No payroll runs yet.</p>{:else}{#each runs as run}<div class="rounded-xl border p-4 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div class="flex items-center gap-2">
                      <p class="font-semibold text-foreground">{run.runNumber}</p>
                      <span class={`rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${
                          run.status === "locked"
                            ? "bg-emerald-100 text-emerald-800"
                            : run.status === "finalized"
                            ? "bg-indigo-100 text-indigo-800"
                            : run.status === "approved"
                            ? "bg-blue-100 text-blue-800"
                            : "bg-surface text-muted"
                        }`}>
                        {#if run.status === "locked"}{"Paid & Locked"}{:else}{run.status.replaceAll("_", " ")}{/if}
                      </span>
                    </div>
                    <p class="text-sm text-muted">
                      {run.employeeCount} employee(s) · Gross: {money(run.grossTotal)} · Deductions: {money(run.deductionTotal)} · Net:{" "}
                      <strong class="text-foreground">{money(run.netTotal)}</strong>
                    </p>
                    <p class="text-xs text-muted">
                      Employer contributions: {money(run.employerContributionTotal)} · Warnings: {run.warningCount} · Errors: {run.errorCount}
                    </p>
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-2 pt-1">
                  <Button size="sm" variant="secondary" onclick={() => reviewRun(run)}>
                    Review calculations
                  </Button>
                  {#if run.status === "approved"}<Button size="sm" disabled={busy} onclick={() => setFinalizingRunId(run.id)}>
                      Finalize run
                    </Button>{/if}
                  {#if run.status === "under_review"}<Button size="sm" variant="secondary" onclick={() => window.location.assign("/app/approvals")}>
                      Open approval inbox
                    </Button>{/if}
                  {#if ["finalized", "locked"].includes(run.status)}<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-50 px-2.5 py-1 rounded-md border border-slate-200">
                      <SvgIcon name="CheckCircle" class="size-3.5 text-slate-600" />
                      Finalized · Employee payment states are tracked separately
                    </span>{/if}
                </div>
              </div>{/each}{/if}
        </CardContent>
      </Card></div>{/if}

      
      {#if review && [5, 6, 7].includes(workflowStep)}<Card>
          <CardHeader>
            <div class="flex justify-between items-start">
              <div>
                <CardTitle>Run review · {review.run.runNumber}</CardTitle>
                <p class="text-sm text-muted">
                  Server-calculated payroll snapshots. Finalized and locked rows are permanent.
                </p>
              </div>
              <Button variant="ghost" size="sm" onclick={() => setReview(null)}>
                Close review
              </Button>
            </div>
          </CardHeader>
          <CardContent class="space-y-3">
            <div class="grid gap-2 sm:grid-cols-3"><div class="rounded-lg bg-slate-50 p-3 text-sm"><span class="text-muted">Employees processed</span><p class="font-semibold">{review.rows.length}</p></div><div class="rounded-lg bg-slate-50 p-3 text-sm"><span class="text-muted">Gross · deductions</span><p class="font-semibold">{money(review.run.grossTotal)} · {money(review.run.deductionTotal)}</p></div><div class="rounded-lg bg-slate-50 p-3 text-sm"><span class="text-muted">Net payable</span><p class="font-semibold">{money(review.run.netTotal)}</p></div></div>
            <label class="flex items-center gap-2 text-sm text-muted">Filter employee
              <Input aria-label="Filter payroll employees" placeholder="Name or employee ID" value={reviewEmployeeFilter} oninput={(event) => reviewEmployeeFilter = event.currentTarget.value} class="max-w-xs" />
            </label>
            {#if review.rows.length === 0}<p class="text-sm text-muted">No employee rows were generated.</p>{:else}{#each review.rows.filter((row) => !reviewEmployeeFilter || `${row.employee.displayName} ${row.employee.employeeId}`.toLowerCase().includes(reviewEmployeeFilter.toLowerCase())) as row}<div class="rounded-xl border p-4">
                  <div class="flex flex-wrap justify-between items-center">
                    <span class="font-semibold text-foreground">
                      {row.employee.displayName} ({row.employee.employeeId})
                    </span>
                    <span class="text-base font-bold text-primary">Net {money(row.snapshot?.netSalary ?? 0)}</span>
                  </div>
                  <p class="mt-1 text-xs text-muted">Role: {row.employeeRole ?? "Unassigned"} · Salary structure: {row.salaryStructureName ?? "Not recorded"}</p>
                  <p class="mt-1 text-xs text-muted">{row.designationName ?? "No designation"} · {row.departmentName ?? "No department"}</p>
                  {#if row.snapshot}<p class="mt-1 text-sm text-muted">
                      Working days: {row.snapshot.workingDays} · Present days: {row.snapshot.presentDays} · Salary payable: {money(row.snapshot.netSalary)} · Arrears: {money(row.snapshot.arrears)} · LOP: {row.snapshot.lopDays} day(s)
                    </p>{/if}
                  <div class="mt-3 flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="secondary" onclick={() => selectedEmployeeRow = row}>Salary breakup</Button>
                    <div class="flex flex-col gap-1">
                      <span class={'rounded-md border px-2.5 py-1 text-xs font-semibold ' + (row.runEmployee.paymentStatus === "paid" ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-slate-200 bg-slate-50 text-slate-600')}>
                        {row.runEmployee.paymentStatus === "paid" ? `Paid · ${row.runEmployee.paymentDate ?? ""}` : `Unpaid · ${review.run.status.replaceAll("_", " ")}`}
                      </span>
                      {#if row.runEmployee.paymentStatus === "paid" && row.runEmployee.paymentReference}<span class="text-xs text-muted">Reference: {row.runEmployee.paymentReference}</span>{/if}
                    </div>
                    {#if workflowStep === 6 && canMarkPaid && ["finalized", "locked"].includes(review.run.status) && row.runEmployee.paymentStatus === "unpaid"}
                      <Button size="sm" variant="secondary" onclick={() => { dialogError = ""; dialogSuccess = ""; setPaymentForm({ paymentReference: "", paymentDate: new Date().toISOString().slice(0, 10), notes: "" }); setPayingRun({ run: review!.run, row }); }}>Mark Paid</Button>
                    {/if}
                    {#if row.runEmployee.paymentStatus === "paid"}
                      <Button size="sm" variant="ghost" aria-label={`View paid payslip for ${row.employee.displayName}`} onclick={() => showPaidPayslip(review!.run, row)}><SvgIcon name="Eye" class="size-4" /></Button>
                    {/if}
                  </div>
                </div>{/each}{/if}
          </CardContent>
        </Card>{/if}

      
      <Modal
        open={Boolean(payingRun)}
        title={payingRun ? `Record payment · ${payingRun.row.employee.displayName}` : "Record payment"}
        subtitle="Record this employee's payment only. Other employees in the run remain unchanged."
        size="md"
        preventClose={busy}
        onclose={() => { setPayingRun(null); dialogError = ""; }}
      >
        {#if payingRun}
          <form id="record-payment-form" onsubmit={recordPayment} class="space-y-4">
            {#if dialogError}
              <div role="alert" class="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-sm text-danger">
                <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0" />
                <span>{dialogError}</span>
              </div>
            {/if}
            <div class="rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-3">
              <p class="text-xs font-medium text-emerald-800">Disbursable amount</p>
              <p class="mt-0.5 text-2xl font-extrabold text-emerald-900 font-mono">
                {money(payingRun.row.snapshot?.netSalary ?? 0)}
              </p>
            </div>
            <label for="payroll-field-9" class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Payment Reference / UTR Number <span class="font-normal text-muted">(optional)</span></span>
              <Input id="payroll-field-9" placeholder="Optional bank reference" bind:value={paymentForm.paymentReference} class="font-mono text-sm" />
            </label>
            <label for="payroll-field-10" class="grid gap-1.5 text-sm font-medium text-foreground">
              <span>Payment Date</span>
              <Input id="payroll-field-10" required type="date" bind:value={paymentForm.paymentDate} />
            </label>
          </form>
        {/if}
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5">
            <Button type="button" variant="secondary" disabled={busy} onclick={() => { setPayingRun(null); dialogError = ""; }}>
              Cancel
            </Button>
            <Button type="submit" form="record-payment-form" disabled={busy} class="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">
              {#if submittingAction === "payment"}
                <SvgIcon name="Loader2" class="size-4 animate-spin" />
                <span>Recording payment…</span>
              {:else}
                <span>Confirm & Record Payment</span>
              {/if}
            </Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        open={Boolean(selectedEmployeeRow)}
        title="Employee salary breakup"
        subtitle={selectedEmployeeRow ? `${selectedEmployeeRow.employee.displayName} · ${selectedEmployeeRow.employee.employeeId}` : undefined}
        size="2xl"
        onclose={() => selectedEmployeeRow = null}
      >
        {#if selectedEmployeeRow}
          <div class="space-y-4">
            <div class="rounded-xl border border-border bg-slate-50/70 px-4 py-3 text-sm">
              <p class="font-medium text-foreground">{selectedEmployeeRow.salaryStructureName ?? "Salary structure not recorded"}</p>
              <p class="mt-0.5 text-xs text-muted">{selectedEmployeeRow.departmentName ?? "No department"} · {selectedEmployeeRow.designationName ?? "No designation"}</p>
            </div>
            <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div class="rounded-xl border border-border bg-surface p-3 text-xs"><p class="text-muted">Working days</p><p class="mt-1 text-base font-bold text-foreground">{selectedEmployeeRow.snapshot?.workingDays ?? "—"}</p></div>
              <div class="rounded-xl border border-border bg-surface p-3 text-xs"><p class="text-muted">Present days</p><p class="mt-1 text-base font-bold text-foreground">{selectedEmployeeRow.snapshot?.presentDays ?? "—"}</p></div>
              <div class="rounded-xl border border-border bg-surface p-3 text-xs"><p class="text-muted">Absence / LOP</p><p class="mt-1 text-base font-bold text-foreground">{selectedEmployeeRow.snapshot?.lopDays ?? "—"}</p></div>
              <div class="rounded-xl border border-border bg-surface p-3 text-xs"><p class="text-muted">Arrears</p><p class="mt-1 text-base font-bold text-foreground">{money(selectedEmployeeRow.snapshot?.arrears ?? 0)}</p></div>
            </div>
            <div class="divide-y divide-border/70 rounded-xl border border-border">
              {#each selectedEmployeeRow.lineItems.filter((line) => line.code !== "ADJ_ARREARS") as line}
                <div class="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                  <span>{line.name} <small class="capitalize text-muted">({line.type.replaceAll("_", " ")})</small></span>
                  <strong class="font-mono">{money(line.amount)}</strong>
                </div>
              {/each}
            </div>
            <div class="flex items-center justify-between rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 font-bold text-foreground">
              <span>Net payable</span>
              <span class="font-mono text-base text-primary">{money(selectedEmployeeRow.snapshot?.netSalary ?? 0)}</span>
            </div>
          </div>
        {/if}
        {#snippet footer()}
          <div class="flex justify-end">
            <Button type="button" variant="secondary" onclick={() => selectedEmployeeRow = null}>Close</Button>
          </div>
        {/snippet}
      </Modal>

      <Modal
        open={Boolean(selectedPayslip)}
        title="Paid payslip"
        subtitle={selectedPayslip ? `Payslip ${selectedPayslip.payslip.payslipNumber} · ${String(selectedPayslip.period.month).padStart(2, "0")}/${selectedPayslip.period.year}` : undefined}
        size="3xl"
        onclose={() => selectedPayslip = null}
        class="print:static print:max-h-none print:w-full print:overflow-visible print:border-0 print:p-0 print:shadow-none"
      >
        {#if selectedPayslip}
          <div class="print-area space-y-5 text-slate-900">
            <div class="text-center">
              <h2 class="text-xl font-bold">{selectedPayslip.payslip.employeeName ?? "Employee"}</h2>
              <p class="mt-0.5 text-base font-semibold text-slate-700">Payslip · {String(selectedPayslip.period.month).padStart(2, "0")}/{selectedPayslip.period.year}</p>
            </div>
            <div class="grid gap-3 rounded-xl border border-border bg-slate-50/70 p-4 text-sm sm:grid-cols-2">
              <p><span class="text-muted">Phone Number:</span> {selectedPayslip.payslip.phone ?? "—"}</p>
              <p><span class="text-muted">Official Email:</span> {selectedPayslip.payslip.officialEmail ?? "—"}</p>
              <p><span class="text-muted">Date of Joining:</span> {selectedPayslip.payslip.joiningDate ?? "—"}</p>
              <p><span class="text-muted">Working Days:</span> {selectedPayslip.snapshot.workingDays}</p>
              <p><span class="text-muted">Days Present:</span> {selectedPayslip.snapshot.presentDays}</p>
            </div>
            <div>
              <h3 class="mb-2 text-sm font-semibold uppercase tracking-wide text-muted">Salary Breakup</h3>
              <div class="divide-y divide-border/70 rounded-xl border border-border">
                {#each selectedPayslip.lineItems.filter((line) => line.code !== "ADJ_ARREARS") as line}
                  <div class="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                    <span>{line.name}</span>
                    <span class="font-mono font-medium">{money(line.amount)}</span>
                  </div>
                {/each}
              </div>
            </div>
            <div class="grid gap-3 sm:grid-cols-2">
              <div class="flex items-center justify-between rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
                <span>Arrears</span>
                <span class="font-mono">{money(selectedPayslip.snapshot.arrears)}</span>
              </div>
              <div class="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-base font-bold text-emerald-900">
                <span>Total Salary Paid</span>
                <span class="font-mono">{money(selectedPayslip.snapshot.netSalary)}</span>
              </div>
            </div>
            <p class="text-right text-xs text-muted">Payslip {selectedPayslip.payslip.payslipNumber}</p>
          </div>
        {/if}
        {#snippet footer()}
          <div class="flex items-center justify-end gap-2.5 print:hidden">
            <Button type="button" variant="secondary" onclick={() => (selectedPayslip = null)}>Close</Button>
            <Button type="button" onclick={printPayslip}>
              <SvgIcon name="Printer" class="size-4" />
              <span>Print / Save PDF</span>
            </Button>
          </div>
        {/snippet}
      </Modal>

      <ConfirmDialog open={Boolean(finalizingRunId)} onOpenChange={(open) => {
          if (!open) setFinalizingRunId(null);
        }} title="Finalize Approved Payroll Run" description="Finalize this approved payroll run? Once finalized, this payroll run and all generated employee salary vouchers become permanently immutable." confirmText="Finalize Run" cancelText="Cancel" variant="warning" isLoading={busy} onConfirm={async () => {
          if (!finalizingRunId) return;
          const id = finalizingRunId;
          setFinalizingRunId(null);
          const result = await action(`/api/app/payroll/runs/${id}/finalize`, { method: "POST" });
          if (result) setReview(null);
        }} />
    </div>
<style>
  @media print {
    :global(body.printing-payslip > *) { visibility: hidden !important; }
    :global(body.printing-payslip .print-area), :global(body.printing-payslip .print-area *) { visibility: visible !important; }
    :global(body.printing-payslip .print-area) { position: fixed !important; inset: 0 !important; width: 100% !important; max-height: none !important; overflow: visible !important; background: white !important; padding: 1rem !important; }
  }
</style>
