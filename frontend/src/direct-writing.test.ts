import { expect, it } from "vitest";
import type { AgentDecision } from "./agent-session.ts";
import { isOwnWriting } from "./direct-writing.ts";

it("only private signed annotations may follow direct writing, never shared reviews or revision decisions", () => {
  const check = (op: string, extra = {}) => isOwnWriting({
    approvalState: "pending", clientExecution: false,
    proposal: { after: { action: "patch_manuscript_text", manuscriptId: "draft",
      edits: [{ op }], wordReviewChange: {kind: "comment", signedBy: "writer"}, ...extra } },
  } as AgentDecision);
  expect(check("comment")).toBe(true);
  expect(check("reply")).toBe(true);
  expect(check("review")).toBe(false);
  expect(check("comment", {sharedId:"shared"})).toBe(false);
  expect(check("comment", {action:"propose_shared_manuscript_patch"})).toBe(false);
  expect(check("comment", {wordReviewChange:{kind:"comment"}})).toBe(false);
  expect(check("comment", {wordReviewChange:{kind:"comment", signedBy:" "}})).toBe(false);
});

it("writes private notes and only undoes the matching reversible writing entry directly", () => {
  const check = (toolName: string, before: unknown) => isOwnWriting({
    approvalState: "pending", clientExecution: false,
    proposal: { before, after: { action: "v1_workstation_write", toolName, input: { changeId: "entry" } } },
  } as AgentDecision);
  expect(check("save_project_memory_entry", null)).toBe(true);
  const undo = "undo_change_history_entry";
  const note = { id: "entry", entityType: "project_memory", reversible: true, undoneAt: null };
  expect(check(undo, note)).toBe(true);
  expect(check(undo, { ...note, entityType: "manuscript_comment" })).toBe(true);
  expect(check(undo, { ...note, entityType: "subscription" })).toBe(false);
  expect(check(undo, { ...note, entityType: "catalogue_metadata" })).toBe(false);
  expect(check(undo, { ...note, id: "another" })).toBe(false);
  expect(check(undo, { ...note, reversible: false })).toBe(false);
  expect(check(undo, { ...note, undoneAt: "2026-12-01" })).toBe(false);
  expect(check(undo, null)).toBe(false);
});
