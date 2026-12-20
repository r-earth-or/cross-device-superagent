import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  dispatchSchema, receiptSchema, registerSchema, reportSchema,
  resultSchema, startedSchema, submitSchema,
} from "../dist/protocol/index.js";

const example = JSON.parse(readFileSync(new URL("./fixtures/wire-example.json", import.meta.url), "utf8"));

test("the wire example conforms to every wire schema", () => {
  registerSchema.parse(example.register);
  submitSchema.parse(example.submit);
  dispatchSchema.parse(example.dispatch);
  startedSchema.parse(example.started);
  reportSchema.parse(example.report);
  resultSchema.parse(example.result);
  receiptSchema.parse(example.receipt);
});

test("the Worker chooses paths and binds the source of a report", () => {
  assert.equal(dispatchSchema.safeParse({ ...example.dispatch, workspace: "/other" }).success, false);
  for (const field of ["bindingId", "workerId", "reportScript"]) {
    const body = { ...example.report.body, [field]: "supplied in message" };
    assert.equal(reportSchema.safeParse({ ...example.report, body }).success, false);
  }
  assert.equal(registerSchema.safeParse({ ...example.register, protocolVersion: 2 }).success, false);
});

test("report limits count UTF-8 bytes and preserve the user's original words", () => {
  const text = "  请先等我确认。\n";
  const body = { text };
  assert.equal(reportSchema.parse({ ...example.report, body }).body.text, text);
  assert.equal(reportSchema.safeParse({ ...example.report, body: { text: "字".repeat(12_000) } }).success, false);
});
