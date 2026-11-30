import { expect, test } from "bun:test";
import type { Schema } from "effect";
import * as AgentTask from "../src/cli/agent-task.js";
import * as Attestation from "../src/cli/attestation.js";
import * as Discussion from "../src/discussion.js";
import * as Extension from "../src/cli/extension.js";
import * as Search from "../src/search.js";
import * as Skill from "../src/cli/skill.js";
import { scriptedHttp, scriptedSpawner } from "./helpers.js";

const data = (value: Record<string, Schema.Json>) => ({
  body: { data: value },
});

const user = { login: "octocat" };

const issue = {
  number: 1,
  title: "Bug",
  state: "open",
  url: "https://github.com/o/r/issues/1",
  body: "",
  isPullRequest: false,
  commentsCount: 0,
  createdAt: "2026-10-28T12:00:00Z",
  updatedAt: "2026-10-28T12:00:00Z",
  closedAt: "0001-01-01T00:00:00Z",
  author: user,
  labels: [{ name: "bug" }],
  repository: { nameWithOwner: "o/r" },
};

test("search commits, issues, prs and repos pass filters and decode results", async () => {
  const commit = {
    sha: "abc",
    url: "https://github.com/o/r/commit/abc",
    commit: { message: "fix", author: { name: "A", date: "2026-10-28" } },
    author: null,
    repository: { fullName: "o/r", isPrivate: false },
  };

  const repo = {
    fullName: "o/r",
    name: "r",
    description: "",
    url: "https://github.com/o/r",
    language: "TypeScript",
    stargazersCount: 3,
    forksCount: 1,
    openIssuesCount: 0,
    isArchived: false,
    isFork: false,
    isPrivate: false,
    visibility: "public",
    defaultBranch: "main",
    pushedAt: "2026-10-28T12:00:00Z",
    updatedAt: "2026-10-28T12:00:00Z",
    owner: user,
  };

  const restCommit = {
    sha: "abc",
    html_url: commit.url,
    commit: commit.commit,
    author: null,
    repository: { full_name: "o/r", private: false },
  };

  const restIssue = {
    number: 1,
    title: "Bug",
    state: "open",
    html_url: issue.url,
    body: null,
    comments: 0,
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
    closed_at: null,
    user,
    labels: [{ name: "bug" }],
    repository_url: "https://api.github.com/repos/o/r",
  };

  const restRepo = {
    full_name: "o/r",
    name: "r",
    description: null,
    html_url: repo.url,
    language: "TypeScript",
    stargazers_count: 3,
    forks_count: 1,
    open_issues_count: 0,
    archived: false,
    fork: false,
    private: false,
    visibility: "public",
    default_branch: "main",
    pushed_at: repo.pushedAt,
    updated_at: repo.updatedAt,
    owner: user,
  };

  const fake = scriptedHttp([
    { body: { items: [restCommit] } },
    { body: { items: [restIssue] } },
    { body: { items: [{ ...restIssue, pull_request: {}, draft: false }] } },
    { body: { items: [restRepo] } },
  ]);

  expect(
    await fake.run(
      Search.commits({ query: "fix", owner: ["o"], hash: "abc", limit: 5 }),
    ),
  ).toEqual([commit]);
  expect(
    await fake.run(Search.issues({ query: "bug", includePrs: true })),
  ).toEqual([issue]);
  expect(
    await fake.run(
      Search.prs({ query: "x", draft: false, review: "approved" }),
    ),
  ).toEqual([{ ...issue, isPullRequest: true, isDraft: false }]);
  expect(
    await fake.run(
      Search.repos({ query: "q", topic: ["a", "b"], sort: "stars" }),
    ),
  ).toEqual([repo]);

  const paths = fake.requests.map((request) => request.path);

  const decoded = (path: string | undefined) =>
    decodeURIComponent((path ?? "").replaceAll("+", " "));

  expect(paths[0]).toStartWith("search/commits?");
  expect(paths[0]).toContain("per_page=5");
  expect(decoded(paths[0])).toContain("fix user:o hash:abc");
  expect(decoded(paths[1])).toContain("bug");
  expect(decoded(paths[1])).not.toContain("is:issue");
  expect(decoded(paths[2])).toContain("is:pr draft:false review:approved");
  expect(paths[3]).toContain("sort=stars");
  expect(decoded(paths[3])).toContain("topic:a topic:b");
});

test("attestation download, verify and trustedRoot build their argv", async () => {
  const result = [{ attestation: { a: 1 }, verificationResult: { b: 2 } }];

  const gh = scriptedSpawner([
    { stdout: "" },
    { stdout: JSON.stringify(result) },
    { stdout: '{"mediaType":"x"}\n' },
  ]);

  await gh.run(
    Attestation.download({ owner: "o", artifact: "a.tgz", limit: 3 }),
  );
  expect(
    await gh.run(
      Attestation.verify({
        repo: "o/r",
        artifact: "oci://img",
        signerWorkflow: "o/r/.github/workflows/x.yml",
        denySelfHostedRunners: true,
      }),
    ),
  ).toEqual(result);
  expect(await gh.run(Attestation.trustedRoot({ tufUrl: "https://t" }))).toBe(
    '{"mediaType":"x"}\n',
  );
  expect(gh.args()).toEqual([
    ["attestation", "download", "--owner", "o", "--limit", "3", "--", "a.tgz"],
    [
      "attestation",
      "verify",
      "--format",
      "json",
      "--repo",
      "o/r",
      "--deny-self-hosted-runners",
      "--signer-workflow",
      "o/r/.github/workflows/x.yml",
      "--",
      "oci://img",
    ],
    ["attestation", "trusted-root", "--tuf-url", "https://t"],
  ]);
});

test("extension search, exec and create build their argv", async () => {
  const found = {
    fullName: "o/gh-x",
    name: "gh-x",
    description: "",
    url: "https://github.com/o/gh-x",
    stargazersCount: 2,
    updatedAt: "2026-10-28T12:00:00Z",
  };

  const gh = scriptedSpawner([
    { stdout: JSON.stringify([found]) },
    { stdout: "out" },
    { stdout: "" },
  ]);

  expect(
    await gh.run(Extension.search({ query: "dash", owner: ["o"], limit: 2 })),
  ).toEqual([found]);
  expect(await gh.run(Extension.exec("x", ["--help"]))).toBe("out");
  await gh.run(Extension.create({ name: "gh-y", precompiled: "go" }));

  const [search, exec, create] = gh.args();
  expect(search?.slice(-2)).toEqual(["--", "dash"]);
  expect(search).toContain("--owner");
  expect(exec).toEqual(["extension", "exec", "x", "--help"]);
  expect(create).toEqual([
    "extension",
    "create",
    "--precompiled=go",
    "--",
    "gh-y",
  ]);
});

test("discussion create and edit use GraphQL", async () => {
  const labelled = (id: string) => data({ repository: { label: { id } } });

  const fake = scriptedHttp([
    data({
      repository: {
        id: "R_1",
        discussionCategories: {
          nodes: [{ id: "C_1", name: "General", slug: "general" }],
        },
      },
    }),
    data({
      createDiscussion: {
        discussion: { id: "D_9", url: "https://github.com/o/r/discussions/9" },
      },
    }),
    labelled("L_x"),
    data({ addLabelsToLabelable: { clientMutationId: null } }),
    data({ repository: { discussion: { id: "D_9" } } }),
    data({ updateDiscussion: { discussion: { id: "D_9" } } }),
    labelled("L_y"),
    data({ addLabelsToLabelable: { clientMutationId: null } }),
  ]);

  expect(
    await fake.run(
      Discussion.create({
        repo: "o/r",
        title: "T",
        body: "B",
        category: "General",
        labels: ["x"],
      }),
    ),
  ).toEqual({ url: "https://github.com/o/r/discussions/9" });
  await fake.run(
    Discussion.edit({
      repo: "o/r",
      discussion: 9,
      title: "N",
      addLabels: ["y"],
    }),
  );

  const variables = fake.requests.map((request) => request.body.variables);
  expect(variables[1]).toEqual({
    input: { repositoryId: "R_1", categoryId: "C_1", title: "T", body: "B" },
  });
  expect(variables[3]).toEqual({ labelableId: "D_9", labelIds: ["L_x"] });
  expect(variables[5]).toEqual({
    input: { discussionId: "D_9", title: "N" },
  });
  expect(variables[7]).toEqual({ labelableId: "D_9", labelIds: ["L_y"] });
});

test("agent-task create, list and view build argv and decode tasks", async () => {
  const task = {
    id: "78368e89",
    name: "Review",
    state: "completed",
    repository: "o/r",
    user: "octocat",
    pullRequestNumber: 5,
    pullRequestState: "MERGED",
    pullRequestTitle: "Title",
    pullRequestUrl: "https://github.com/o/r/pull/5",
    createdAt: "2026-11-06T15:29:11.359502963Z",
    updatedAt: "2026-11-06T15:29:42.870537414Z",
    completedAt: "2026-11-06T15:29:41Z",
  };

  const gh = scriptedSpawner([
    { stdout: "https://github.com/o/r/pull/5\n" },
    { stdout: JSON.stringify([task]) },
    { stdout: JSON.stringify(task) },
  ]);

  expect(
    await gh.run(AgentTask.create({ description: "build", repo: "o/r" })),
  ).toBe("https://github.com/o/r/pull/5");
  expect(await gh.run(AgentTask.list({ limit: 1 }))).toEqual([task]);
  expect(await gh.run(AgentTask.view({ task: 5 }))).toEqual(task);

  const [create, list, view] = gh.args();
  expect(create).toEqual([
    "agent-task",
    "create",
    "--repo",
    "o/r",
    "--",
    "build",
  ]);
  expect(list?.slice(0, 2)).toEqual(["agent-task", "list"]);
  expect(view?.slice(-2)).toEqual(["--", "5"]);
});

test("skill commands build argv and decode list and search", async () => {
  const installed = {
    skillName: "x",
    agentHosts: ["codex"],
    scope: "user",
    sourceURL: "",
    version: "",
    pinned: false,
    path: "/home/a/.agents/skills/x",
  };

  const found = {
    repo: "o/r",
    skillName: "x",
    namespace: "",
    description: "d",
    stars: 4,
    path: "skills/x",
  };

  const gh = scriptedSpawner([
    { stdout: JSON.stringify([installed]) },
    { stdout: JSON.stringify([found]) },
    { stdout: "" },
    { stdout: "" },
    { stdout: "# x" },
    { stdout: "" },
  ]);

  expect(await gh.run(Skill.list({ scope: "user" }))).toEqual([installed]);
  expect(await gh.run(Skill.search({ query: "x", owner: "o" }))).toEqual([
    found,
  ]);
  await gh.run(
    Skill.install({
      source: "o/r",
      skill: "x",
      agent: "codex",
      scope: "user",
      force: true,
    }),
  );
  await gh.run(Skill.update({ skills: ["x"], dryRun: true }));
  expect(await gh.run(Skill.preview({ repository: "o/r", skill: "x" }))).toBe(
    "# x",
  );
  await gh.run(Skill.publish({ tag: "v1", dryRun: true }));

  const [, , install, update, preview, publish] = gh.args();
  expect(install).toEqual([
    "skill",
    "install",
    "--force",
    "--agent",
    "codex",
    "--scope",
    "user",
    "--",
    "o/r",
    "x",
  ]);
  expect(update).toEqual(["skill", "update", "--dry-run", "--", "x"]);
  expect(preview).toEqual(["skill", "preview", "--", "o/r", "x"]);
  expect(publish).toEqual(["skill", "publish", "--dry-run", "--tag", "v1"]);
});
