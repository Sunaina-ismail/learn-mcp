import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { TenantRouterEnv } from "./router";
import type { TenantContext } from "./tenant";
import {
  cancelSalesReportJob,
  confirmLargeReportJob,
  getSalesReportStatus,
  LARGE_REPORT_INPUT_KEY,
  type SalesReportStatusRecord,
  type SalesReportWorkflowParams,
} from "./workflows";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
export const TASK_TTL_MS = 48 * 60 * 60 * 1000;
export const TASK_POLL_INTERVAL_MS = 1500;

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "cancelled"
  | "failed";

const TaskGetParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(80),
});

const InputResponsesMapSchema = z.record(
  z.string(),
  z.object({
    action: z.enum(["accept", "decline", "cancel"]).optional(),
    content: z.record(z.string(), z.unknown()).optional(),
  }),
);

const TaskUpdateParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(80),
  // On 2026-07-28 requests, the SDK lifts inputResponses from params into ctx.mcpReq.inputResponses.
  inputResponses: InputResponsesMapSchema.optional(),
});

const TaskCancelParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(80),
});

const LooseObjectResultSchema = z.looseObject({});

function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? new Date().toISOString() : new Date(ms).toISOString();
}

export function clientSupportsMcpTasks(
  server: McpServer,
  mcpReq: {
    _meta?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
  },
): boolean {
  const envelope = mcpReq.envelope;
  if (envelope) {
    const envCaps = (envelope[CLIENT_CAPABILITIES_META_KEY] ?? envelope.clientCapabilities) as
      | { extensions?: Record<string, unknown> }
      | undefined;
    const ext = envCaps?.extensions;
    if (ext && TASKS_EXTENSION_ID in ext && ext[TASKS_EXTENSION_ID] !== undefined) {
      return true;
    }
    const seededCaps = server.server.getClientCapabilities() as
      | { extensions?: Record<string, unknown> }
      | undefined;
    return Boolean(
      seededCaps?.extensions &&
        TASKS_EXTENSION_ID in seededCaps.extensions &&
        seededCaps.extensions[TASKS_EXTENSION_ID] !== undefined,
    );
  }

  const metaCaps = mcpReq._meta?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown>; tasks?: unknown }
    | undefined;
  const negotiatedCaps = server.server.getClientCapabilities() as
    | { extensions?: Record<string, unknown>; tasks?: unknown }
    | undefined;

  return Boolean(
    metaCaps?.extensions?.[TASKS_EXTENSION_ID] ||
      negotiatedCaps?.extensions?.[TASKS_EXTENSION_ID] ||
      negotiatedCaps?.tasks,
  );
}

export function buildCreateTaskResult(started: {
  reportId: string;
  progressMessage: string;
  createdAt: string;
}): Record<string, unknown> {
  return {
    resultType: "task",
    taskId: started.reportId,
    status: "working" satisfies McpTaskStatus,
    statusMessage: started.progressMessage,
    createdAt: toIsoTimestamp(started.createdAt),
    lastUpdatedAt: toIsoTimestamp(started.createdAt),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
}

export function formatReportToolResult(
  status: SalesReportStatusRecord,
  orgName?: string,
): Record<string, unknown> {
  const summary =
    status.summaryText ||
    `FY ${status.fiscalYear} sales report (${status.months} months) completed.`;
  return {
    content: [
      {
        type: "text",
        text: `${summary}\n${JSON.stringify(status, null, 2)}`,
      },
    ],
    structuredContent: {
      taskId: status.reportId,
      orgName,
      ...status,
    },
    _meta: {
      ui: {
        resourceUri: TASK_STATUS_URI,
      },
    },
  };
}

export function mapReportToTaskState(
  record: SalesReportStatusRecord,
  orgName?: string,
): Record<string, unknown> {
  const createdAt = toIsoTimestamp(record.createdAt);
  const lastUpdatedAt = toIsoTimestamp(record.updatedAt);

  let taskStatus: McpTaskStatus;
  let statusMessage = record.progressMessage || `Step: ${record.currentStep}`;

  switch (record.status) {
    case "waiting_input":
      taskStatus = "input_required";
      break;
    case "published":
      taskStatus = "completed";
      statusMessage = record.summaryText || "Sales report completed.";
      break;
    case "cancelled":
    case "refused":
      taskStatus = "cancelled";
      statusMessage = record.refusedReason || record.progressMessage || "Task cancelled.";
      break;
    case "failed":
      taskStatus = "failed";
      statusMessage = record.errorMessage || record.workflowError || "Workflow execution failed.";
      break;
    case "running":
    case "waiting_approval":
    default:
      taskStatus = "working";
      break;
  }

  const base: Record<string, unknown> = {
    taskId: record.reportId,
    status: taskStatus,
    statusMessage,
    createdAt,
    lastUpdatedAt,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
    _meta: {
      progressPercent: record.progressPercent,
      currentStep: record.currentStep,
      reportStatus: record.status,
      workflowStatus: record.workflowStatus,
      fiscalYear: record.fiscalYear,
      months: record.months,
      orgId: record.orgId,
      ...(orgName ? { orgName } : {}),
    },
  };

  if (taskStatus === "input_required" && record.inputRequests) {
    base.inputRequests = record.inputRequests;
  } else if (taskStatus === "completed") {
    base.result = formatReportToolResult(record, orgName);
  } else if (taskStatus === "failed") {
    base.error = {
      code: -32603,
      message: statusMessage,
    };
  }

  return base;
}

export function registerMcpTaskHandlers(
  server: McpServer,
  deps: {
    requireTenant: (ctx: unknown) => TenantContext;
    getWorkflow: () => Workflow<SalesReportWorkflowParams>;
    getD1: () => D1Database;
    getRouterEnv: () => TenantRouterEnv;
  },
): void {
  type CustomSetRequestHandler = (
    method: string,
    schemas: { params: z.ZodType; result?: z.ZodType },
    handler: (
      params: Record<string, unknown>,
      ctx: unknown,
    ) => Promise<Record<string, unknown>>,
  ) => void;

  const setHandler = server.server.setRequestHandler.bind(
    server.server,
  ) as unknown as CustomSetRequestHandler;

  setHandler(
    "tasks/get",
    {
      params: TaskGetParamsSchema,
      result: LooseObjectResultSchema,
    },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const { taskId } = TaskGetParamsSchema.parse(params);
      const status = await getSalesReportStatus({
        workflow: deps.getWorkflow(),
        routerEnv: deps.getRouterEnv(),
        tenant,
        reportId: taskId,
      });

      // Enforce BOTH company and user ownership; return opaque not-found otherwise.
      if (!status || status.startedByUserId !== tenant.userId) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
      }

      return mapReportToTaskState(status, tenant.orgName);
    },
  );

  setHandler(
    "tasks/update",
    {
      params: TaskUpdateParamsSchema,
      result: LooseObjectResultSchema,
    },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const parsedParams = TaskUpdateParamsSchema.parse(params);
      const taskId = parsedParams.taskId;
      const liftedResponses = (
        ctx as { mcpReq?: { inputResponses?: unknown } }
      ).mcpReq?.inputResponses;
      const rawResponses = parsedParams.inputResponses ?? liftedResponses;
      if (rawResponses === undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Invalid params for tasks/update: inputResponses is required.",
        );
      }
      const inputResponses = InputResponsesMapSchema.parse(rawResponses);

      const response = inputResponses[LARGE_REPORT_INPUT_KEY];
      if (!response) {
        // Check ownership so unknown taskIds still fail cleanly; ignore unknown response keys per SEP-2663.
        const existing = await getSalesReportStatus({
          workflow: deps.getWorkflow(),
          routerEnv: deps.getRouterEnv(),
          tenant,
          reportId: taskId,
        });
        if (!existing || existing.startedByUserId !== tenant.userId) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
        }
        return {};
      }

      const confirmed =
        response.action !== "decline" &&
        response.action !== "cancel" &&
        response.content?.confirm !== false;

      const reason =
        typeof response.content?.reason === "string"
          ? response.content.reason
          : response.action === "decline" || response.action === "cancel"
            ? `Large report ${response.action}d by user via tasks/update.`
            : undefined;

      const outcome = await confirmLargeReportJob({
        workflow: deps.getWorkflow(),
        d1: deps.getD1(),
        routerEnv: deps.getRouterEnv(),
        tenant,
        reportId: taskId,
        confirmed,
        reason,
      });

      if (!outcome.ok) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          outcome.code === "not_found" ? "Task not found." : outcome.error,
        );
      }

      return {};
    },
  );

  setHandler(
    "tasks/cancel",
    {
      params: TaskCancelParamsSchema,
      result: LooseObjectResultSchema,
    },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const { taskId } = TaskCancelParamsSchema.parse(params);

      const outcome = await cancelSalesReportJob({
        workflow: deps.getWorkflow(),
        routerEnv: deps.getRouterEnv(),
        tenant,
        reportId: taskId,
      });

      if (!outcome.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
      }

      return {};
    },
  );
}
