import { expect, test } from "bun:test";
import * as IssueArtifact from "../src/issue-artifact.js";
import { scriptedHttp } from "./helpers.js";

const artifact = {
  id: 9_007_199_254,
  number: 2,
  name: "Sign-in plan",
  type: "plan",
  description: "",
  body: "# Plan",
  bodyHtml: "<h1>Plan</h1>",
  url: "https://github.com/owner/repo/issues/142/artifacts/2",
  creator: { id: 1, login: "monalisa" },
  createdAt: "2026-10-01T12:00:00Z",
  updatedByActor: null,
  updatedAt: null,
} satisfies IssueArtifact.Artifact;

const rest = {
  id: artifact.id,
  html_url: artifact.url,
  number: 2,
  type: "plan",
  name: artifact.name,
  body: artifact.body,
  body_html: artifact.bodyHtml,
  description: "",
  creator: artifact.creator,
  updated_by_actor: null,
  created_at: artifact.createdAt,
  updated_at: null,
};

const versions = [
  {
    version: 2,
    name: "Sign-in plan",
    body: "# Plan",
    bodyHtml: "<h1>Plan</h1>",
    createdAt: null,
    actor: null,
  },
  {
    version: 1,
    name: "Plan",
    body: "",
    bodyHtml: "",
    createdAt: "2026-10-01T12:00:00Z",
    actor: { id: 1, login: "monalisa" },
  },
];

const restVersions = versions.map((version) => ({
  version: version.version,
  name: version.name,
  body: version.body,
  body_html: version.bodyHtml,
  created_at: version.createdAt,
  actor: version.actor,
}));

test("issue artifact view decodes deleted actors and pages through the edit history", async () => {
  const fake = scriptedHttp([
    {
      body: {
        artifact: rest,
        has_next_page: true,
        total_count: 2,
        versions: [restVersions[0]],
      },
    },
    {
      body: {
        artifact: rest,
        has_next_page: false,
        total_count: 2,
        versions: [restVersions[1]],
      },
    },
  ]);

  expect(
    await fake.run(IssueArtifact.view(142, 2, { repo: "owner/repo" })),
  ).toEqual({ ...artifact, versions });

  expect(fake.requests.map((request) => request.path)).toEqual([
    "repos/owner/repo/issues/142/artifacts/2?per_page=100&page=1",
    "repos/owner/repo/issues/142/artifacts/2?per_page=100&page=2",
  ]);
});

test("issue artifact list filters by type and stops at a short page", async () => {
  const fake = scriptedHttp([{ body: [rest] }]);

  expect(
    await fake.run(
      IssueArtifact.list(142, { repo: "owner/repo", type: "plan" }),
    ),
  ).toEqual([artifact]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/issues/142/artifacts?per_page=100&page=1&type=plan",
  );
});

test("issue artifact create reports failures as results", async () => {
  const fake = scriptedHttp([
    { body: rest },
    { status: 422, body: { message: "Validation Failed" } },
  ]);

  const input = {
    repo: "owner/repo",
    name: "Sign-in plan",
    body: "# Plan",
    type: "plan",
  } as const;

  expect(await fake.run(IssueArtifact.create(142, input))).toEqual({
    status: "created",
    number: 2,
    name: "Sign-in plan",
    source: "",
    reason: "",
  });
  expect((await fake.run(IssueArtifact.create(142, input))).status).toBe(
    "failed",
  );
  expect(fake.requests[0]).toMatchObject({
    method: "POST",
    path: "repos/owner/repo/issues/142/artifacts",
    body: { name: "Sign-in plan", body: "# Plan", type: "plan" },
  });
});

test("issue artifact edit restores an earlier version by patching its name and body", async () => {
  const fake = scriptedHttp([
    {
      body: {
        artifact: rest,
        has_next_page: false,
        total_count: 2,
        versions: restVersions,
      },
    },
    { body: { ...rest, name: "Plan", body: "" } },
  ]);

  expect(
    await fake.run(
      IssueArtifact.edit(142, 2, { repo: "owner/repo", restoreVersion: 1 }),
    ),
  ).toEqual({
    status: "restored",
    number: 2,
    name: "Plan",
    source: "",
    reason: "",
  });
  expect(fake.requests[1]).toMatchObject({
    method: "PATCH",
    path: "repos/owner/repo/issues/142/artifacts/2",
    body: { name: "Plan", body: "" },
  });
});
