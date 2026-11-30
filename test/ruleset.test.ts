import { expect, test } from "bun:test";
import * as Ruleset from "../src/ruleset.js";
import { scriptedHttp } from "./helpers.js";

const rest = {
  id: 1,
  name: "main",
  target: "branch",
  source: "owner/repo",
  source_type: "Repository",
  enforcement: "active",
};

const item = {
  id: 1,
  name: "main",
  target: "branch",
  source: "owner/repo",
  sourceType: "Repository",
  enforcement: "active",
};

test("list, view and check call the ruleset endpoints", async () => {
  const fake = scriptedHttp([
    { body: [rest] },
    { body: { ...rest, rules: [{ type: "deletion" }] } },
    { body: { default_branch: "main" } },
    {
      body: [{ type: "deletion", ruleset_id: 1, ruleset_source: "owner/repo" }],
    },
  ]);

  expect(
    await fake.run(
      Ruleset.list({ repo: "owner/repo", limit: 5, parents: false }),
    ),
  ).toEqual([item]);
  expect(await fake.run(Ruleset.view({ repo: "owner/repo", id: 1 }))).toEqual({
    ...item,
    conditions: null,
    rules: [{ type: "deletion" }],
    bypassActors: [],
  });
  expect(
    await fake.run(Ruleset.check({ repo: "owner/repo", default: true })),
  ).toEqual([{ type: "deletion", rulesetId: 1, rulesetSource: "owner/repo" }]);
  expect(fake.requests.map((request) => request.path)).toEqual([
    "repos/owner/repo/rulesets?per_page=100&includes_parents=false",
    "repos/owner/repo/rulesets/1",
    "repos/owner/repo",
    "repos/owner/repo/rules/branches/main?per_page=100",
  ]);
});

test("organisation rulesets use the orgs endpoint", async () => {
  const fake = scriptedHttp([{ body: [rest] }]);

  await fake.run(Ruleset.list({ org: "team" }));
  expect(fake.requests[0]?.path).toBe("orgs/team/rulesets?per_page=100");
});
