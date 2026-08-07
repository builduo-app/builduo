/**
 * UI Schema — Declarative component descriptors returned by service handlers.
 *
 * When a tool handler returns a `ui` field alongside its data, the frontend
 * renders it inline in the chat using the matching Vue component.
 *
 * Start minimal: text, card, table, button, form, container.
 */
import { z } from "zod";

// ── Action Types ────────────────────────────────────────────────────

/** Action triggered by a button click — calls a tool on the project worker */
export interface UiAction {
  /** Tool name to invoke (must be exposed via MCP) */
  tool: string;
  /** Static arguments passed to the tool */
  args?: Record<string, unknown>;
  /** Keys to pull from the current row context (table rows) */
  argsFromRow?: string[];
}

/** Action triggered by form submission */
export interface UiFormAction {
  /** Tool name to invoke with form values as arguments */
  submitTool: string;
}

// ── Component Types ─────────────────────────────────────────────────

export interface UiText {
  type: "text";
  content: string;
  /** Optional variant for styling */
  variant?: "default" | "muted" | "success" | "warning" | "error";
}

export interface UiButton {
  type: "button";
  label: string;
  action: UiAction;
  variant?: "default" | "destructive" | "outline" | "ghost";
  /** Whether to show a confirmation dialog before executing */
  confirm?: string;
}

export interface UiCard {
  type: "card";
  title?: string;
  description?: string;
  children?: UiComponent[];
}

export interface UiTableColumn {
  key: string;
  label: string;
  /** Optional format hint */
  format?: "text" | "date" | "number" | "badge";
}

export interface UiTable {
  type: "table";
  columns: UiTableColumn[];
  rows: Record<string, unknown>[];
  /** Actions rendered per-row */
  rowActions?: UiButton[];
  /** Empty state message */
  emptyMessage?: string;
}

export interface UiFormField {
  name: string;
  label: string;
  type: "text" | "number" | "email" | "select" | "textarea" | "checkbox";
  placeholder?: string;
  required?: boolean;
  options?: { label: string; value: string }[];
  defaultValue?: unknown;
}

export interface UiForm {
  type: "form";
  fields: UiFormField[];
  action: UiFormAction;
  submitLabel?: string;
}

export interface UiContainer {
  type: "container";
  /** Layout direction */
  direction?: "row" | "column";
  children: UiComponent[];
}

/** Discriminated union of all renderable UI components */
export type UiComponent =
  | UiText
  | UiButton
  | UiCard
  | UiTable
  | UiForm
  | UiContainer;

/** Root UI schema — single component or array of components */
export type UiSchema = UiComponent | UiComponent[];

// ── Zod Runtime Validation ──────────────────────────────────────────
// ponytail: runtime validation for untrusted tool responses.
// Mirrors the TS types above; kept flat to avoid zod lazy() overhead.

const uiActionSchema = z.object({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()).optional(),
  argsFromRow: z.array(z.string()).optional(),
});

const uiFormActionSchema = z.object({
  submitTool: z.string(),
});

const uiTextSchema = z.object({
  type: z.literal("text"),
  content: z.string(),
  variant: z.enum(["default", "muted", "success", "warning", "error"]).optional(),
});

const uiButtonSchema = z.object({
  type: z.literal("button"),
  label: z.string(),
  action: uiActionSchema,
  variant: z.enum(["default", "destructive", "outline", "ghost"]).optional(),
  confirm: z.string().optional(),
});

const uiTableColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  format: z.enum(["text", "date", "number", "badge"]).optional(),
});

const uiFormFieldSchema = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum(["text", "number", "email", "select", "textarea", "checkbox"]),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  defaultValue: z.unknown().optional(),
});

// ponytail: children are validated shallowly (z.array(z.object(…).passthrough()))
// to avoid recursive schema complexity. Ceiling: deep nesting won't be type-checked
// at runtime beyond one level. Upgrade path: z.lazy() if deep nesting becomes a requirement.
const uiComponentSchema: z.ZodType<UiComponent> = z.discriminatedUnion("type", [
  uiTextSchema,
  uiButtonSchema,
  z.object({
    type: z.literal("card"),
    title: z.string().optional(),
    description: z.string().optional(),
    children: z.array(z.object({ type: z.string() }).passthrough()).optional(),
  }) as any,
  z.object({
    type: z.literal("table"),
    columns: z.array(uiTableColumnSchema),
    rows: z.array(z.record(z.string(), z.unknown())),
    rowActions: z.array(uiButtonSchema).optional(),
    emptyMessage: z.string().optional(),
  }),
  z.object({
    type: z.literal("form"),
    fields: z.array(uiFormFieldSchema),
    action: uiFormActionSchema,
    submitLabel: z.string().optional(),
  }),
  z.object({
    type: z.literal("container"),
    direction: z.enum(["row", "column"]).optional(),
    children: z.array(z.object({ type: z.string() }).passthrough()),
  }) as any,
]) as any;

/** Validate a UI schema from untrusted input. Returns parsed schema or null. */
export function parseUiSchema(input: unknown): UiSchema | null {
  if (Array.isArray(input)) {
    const result = z.array(uiComponentSchema).safeParse(input);
    return result.success ? result.data : null;
  }
  const result = uiComponentSchema.safeParse(input);
  return result.success ? result.data : null;
}

export { uiComponentSchema, uiActionSchema };
