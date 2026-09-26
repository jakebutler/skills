import assert from "node:assert/strict";
import test from "node:test";
import { slugify } from "../src/slugify.mjs";

test("lowercases and joins words", () => assert.equal(slugify("Hello World"), "hello-world"));
test("collapses punctuation runs", () => assert.equal(slugify("a -- b!!c"), "a-b-c"));
test("strips edge separators", () => assert.equal(slugify("  --Edge Case--  "), "edge-case"));
