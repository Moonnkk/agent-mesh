import assert from "node:assert/strict";
import { test } from "node:test";
import { formatChoices, parseChoice } from "../src/prompt.ts";

test("choices are numbered from 1", () => {
  assert.equal(formatChoices(["#work", "#status"]), "  1. #work\n  2. #status");
});

test("a listed number picks its entry; anything else is refused", () => {
  assert.equal(parseChoice("2", 3), 1);
  assert.equal(parseChoice(" 1 ", 3), 0);
  for (const bad of ["0", "4", "-1", "abc", "1.5", "2x"]) assert.equal(parseChoice(bad, 3), undefined, bad);
});

test("an empty answer gives the fallback, if there is one", () => {
  assert.equal(parseChoice("", 3), undefined);
  assert.equal(parseChoice("", 1, 0), 0);
  assert.equal(parseChoice("  ", 3, -1), -1);
});
