import { test } from "node:test";
import assert from "node:assert/strict";
import { unpublishedTags } from "../tools/release_check.mjs";

test("a version tag newer than the newest published release is named", () => {
  const cases = [
    ["newest tag published", ["v2.12.1", "v2.12.2"], ["v2.12.2", "v2.12.1"], []],
    ["newest tag unpublished", ["v2.12.1", "v2.12.2"], ["v2.12.1"], ["v2.12.2"]],
    ["an older gap a later release covers", ["v2.12.1", "v2.12.2", "v2.12.3"], ["v2.12.3", "v2.12.1"], []],
    ["two in a row, compared as numbers", ["v2.10.0", "v2.9.0", "v2.8.0"], ["v2.8.0"], ["v2.9.0", "v2.10.0"]],
    ["nothing published yet", ["v0.1.0"], [], ["v0.1.0"]],
    ["tags that name no version", ["v3", "vnext", "v3.0.0-rc.1", "v2.0.0"], ["v2.0.0", "nightly"], []],
    ["no tags", [], [], []],
  ];
  for (const [name, tags, published, expected] of cases) {
    assert.deepEqual(unpublishedTags(tags, published), expected, name);
  }
});
