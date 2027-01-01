import { expect, test } from "bun:test";
import * as PullRequest from "../src/pull-request.js";
import { scriptedHttp } from "./helpers.js";

const summary: PullRequest.Summary = {
  number: 42,
  title: "Fix checks",
  url: "https://github.com/owner/repo/pull/42",
  state: "OPEN",
  isDraft: false,
  headRefName: "fix/checks",
  headRefOid: "1234567890abcdef",
};

const restPull = {
  node_id: "PR_42",
  number: 42,
  title: "Fix checks",
  html_url: "https://github.com/owner/repo/pull/42",
  state: "open",
  draft: false,
  merged: false,
  body: "Body",
  head: {
    ref: "fix/checks",
    sha: "1234567890abcdef",
    repo: { full_name: "fork/repo" },
  },
};

const repository = "owner/repo";

const page = (nodes: ReadonlyArray<unknown>) => ({
  body: {
    data: {
      search: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
    },
  },
});

const summed = (requests: ReadonlyArray<{ method: string; path: string }>) =>
  requests.map(({ method, path }) => `${method} ${path}`);

const detailed = (
  requests: ReadonlyArray<{ method: string; path: string; body: unknown }>,
) => requests.map(({ method, path, body }) => ({ method, path, body }));

test("list searches open pull requests by default and decodes summaries", async () => {
  const fake = scriptedHttp([page([summary])]);

  expect(await fake.run(PullRequest.list({ repository }))).toEqual([summary]);
  expect(fake.requests[0]?.path).toBe("graphql");
  expect(fake.requests[0]?.body).toMatchObject({
    variables: {
      q: "repo:owner/repo is:pr is:open sort:created-desc",
      first: 30,
    },
  });
});

test("view maps a REST pull request, and URL selectors name their own repository", async () => {
  const fake = scriptedHttp([
    { body: restPull },
    { body: { ...restPull, merged: true, state: "closed" } },
  ]);

  expect(await fake.run(PullRequest.view(42, { repository }))).toEqual(summary);
  expect(
    await fake.run(
      PullRequest.view("https://github.com/other/thing/pull/9", { repository }),
    ),
  ).toMatchObject({ state: "MERGED" });
  expect(summed(fake.requests)).toEqual([
    "GET repos/owner/repo/pulls/42",
    "GET repos/other/thing/pulls/9",
  ]);
});

test.each([
  { state: "SUCCESS", status: "success", exitCode: 0, bucket: "pass" },
  { state: "FAILURE", status: "failure", exitCode: 1, bucket: "fail" },
  { state: "IN_PROGRESS", status: "pending", exitCode: 8, bucket: "pending" },
] as const)(
  "checks returns $status data for $state",
  async ({ state, status, exitCode, bucket }) => {
    const run = {
      isRequired: true,
      name: "build",
      status: state === "IN_PROGRESS" ? state : "COMPLETED",
      conclusion: state === "IN_PROGRESS" ? null : state,
      detailsUrl: "https://example.com/check",
      checkSuite: { workflowRun: { workflow: { name: "CI" } } },
    };

    const external = {
      isRequired: false,
      context: "ext",
      state: "SUCCESS",
      targetUrl: null,
    };

    const fake = scriptedHttp([
      {
        body: {
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: { nodes: [run, external] },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    ]);

    expect(await fake.run(PullRequest.checks(42, { repository }))).toEqual({
      checks: [
        {
          name: "build",
          state,
          bucket,
          link: "https://example.com/check",
          workflow: "CI",
        },
        {
          name: "ext",
          state: "SUCCESS",
          bucket: "pass",
          link: null,
          workflow: null,
        },
      ],
      status,
      exitCode,
    });
  },
);

test("checks without a rollup succeed with no checks", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(PullRequest.checks(42, { repository, required: true })),
  ).toEqual({ checks: [], status: "success", exitCode: 0 });
});

test("checks sends a GraphQL document with balanced braces", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            },
          },
        },
      },
    },
  ]);

  await fake.run(PullRequest.checks(42, { repository }));

  const query: string = fake.requests[0]?.body.query;

  expect(query.split("{").length).toBe(query.split("}").length);
});

test("create opens a draft pull request and assigns it", async () => {
  const fake = scriptedHttp([
    {
      body: {
        number: 43,
        html_url: "https://github.com/owner/repo/pull/43",
        head: { sha: "abc123", ref: "feature" },
      },
    },
    { body: {} },
  ]);

  expect(
    await fake.run(
      PullRequest.create({
        repository,
        base: "main",
        head: "feature",
        title: "Title",
        body: "Body",
        draft: true,
        assignees: ["octocat"],
      }),
    ),
  ).toEqual({
    url: "https://github.com/owner/repo/pull/43",
    head: { sha: "abc123" },
  });
  expect(detailed(fake.requests)).toEqual([
    {
      method: "POST",
      path: "repos/owner/repo/pulls",
      body: {
        title: "Title",
        head: "feature",
        base: "main",
        body: "Body",
        draft: true,
      },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/43/assignees",
      body: { assignees: ["octocat"] },
    },
  ]);
});

test("edit patches the pull request and changes assignees and labels", async () => {
  const fake = scriptedHttp([]);

  await fake.run(
    PullRequest.edit(42, {
      repository,
      title: "New",
      body: "Text",
      addAssignees: ["octocat"],
      addLabels: ["bug"],
      removeLabels: ["needs triage"],
    }),
  );
  expect(detailed(fake.requests)).toEqual([
    {
      method: "PATCH",
      path: "repos/owner/repo/pulls/42",
      body: { title: "New", body: "Text" },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/42/assignees",
      body: { assignees: ["octocat"] },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/42/labels",
      body: { labels: ["bug"] },
    },
    {
      method: "DELETE",
      path: "repos/owner/repo/issues/42/labels/needs%20triage",
      body: undefined,
    },
  ]);
});

test("merge puts a merge, and auto-merge uses GraphQL with the node ID", async () => {
  const fake = scriptedHttp([
    { body: {} },
    { body: restPull },
    { body: { data: {} } },
  ]);

  await fake.run(PullRequest.merge(42, { repository, method: "squash" }));
  await fake.run(
    PullRequest.merge(42, { repository, method: "rebase", auto: true }),
  );
  expect(summed(fake.requests)).toEqual([
    "PUT repos/owner/repo/pulls/42/merge",
    "GET repos/owner/repo/pulls/42",
    "POST graphql",
  ]);
  expect(fake.requests[0]?.body).toEqual({ merge_method: "squash" });
  expect(fake.requests[2]?.body).toMatchObject({
    variables: { id: "PR_42", method: "REBASE" },
  });
});

test("close comments, closes and deletes the head branch", async () => {
  const fake = scriptedHttp([{ body: restPull }]);

  await fake.run(
    PullRequest.close(42, { repository, comment: "Stale", deleteBranch: true }),
  );
  expect(detailed(fake.requests)).toEqual([
    { method: "GET", path: "repos/owner/repo/pulls/42", body: undefined },
    {
      method: "POST",
      path: "repos/owner/repo/issues/42/comments",
      body: { body: "Stale" },
    },
    {
      method: "PATCH",
      path: "repos/owner/repo/pulls/42",
      body: { state: "closed" },
    },
    {
      method: "DELETE",
      path: "repos/fork/repo/git/refs/heads/fix/checks",
      body: undefined,
    },
  ]);
});

test("reopen, comment, lock, unlock and review use their REST endpoints", async () => {
  const fake = scriptedHttp([]);

  await fake.run(PullRequest.reopen(42, { repository, comment: "Back" }));
  await fake.run(PullRequest.comment(42, { repository, body: "Thanks" }));
  await fake.run(PullRequest.lock(42, { repository, reason: "too_heated" }));
  await fake.run(PullRequest.unlock(42, { repository }));
  await fake.run(
    PullRequest.review(42, {
      repository,
      event: "request-changes",
      body: "No",
    }),
  );
  expect(detailed(fake.requests)).toEqual([
    {
      method: "PATCH",
      path: "repos/owner/repo/pulls/42",
      body: { state: "open" },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/42/comments",
      body: { body: "Back" },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/42/comments",
      body: { body: "Thanks" },
    },
    {
      method: "PUT",
      path: "repos/owner/repo/issues/42/lock",
      body: { lock_reason: "too heated" },
    },
    {
      method: "DELETE",
      path: "repos/owner/repo/issues/42/lock",
      body: undefined,
    },
    {
      method: "POST",
      path: "repos/owner/repo/pulls/42/reviews",
      body: { event: "REQUEST_CHANGES", body: "No" },
    },
  ]);
});

test("ready and updateBranch run GraphQL mutations with the node ID", async () => {
  const fake = scriptedHttp([
    { body: restPull },
    { body: { data: {} } },
    { body: restPull },
    { body: { data: {} } },
  ]);

  await fake.run(PullRequest.ready(42, { repository, undo: true }));
  await fake.run(
    PullRequest.updateBranch(42, { repository, method: "rebase" }),
  );
  expect(fake.requests[1]?.body).toMatchObject({
    query: expect.stringContaining("convertPullRequestToDraft"),
    variables: { id: "PR_42" },
  });
  expect(fake.requests[3]?.body).toMatchObject({
    query: expect.stringContaining("updatePullRequestBranch"),
    variables: { id: "PR_42", method: "REBASE" },
  });
});

test("diff asks for the diff media type", async () => {
  const fake = scriptedHttp([{ body: "diff --git a/x b/x\n" }]);

  expect(await fake.run(PullRequest.diff(42, { repository }))).toBe(
    "diff --git a/x b/x\n",
  );
  expect(fake.requests[0]?.headers["accept"]).toBe(
    "application/vnd.github.diff",
  );
});

test("revert returns the new pull request's URL", async () => {
  const fake = scriptedHttp([
    { body: restPull },
    {
      body: {
        data: {
          revertPullRequest: {
            revertPullRequest: { url: "https://github.com/owner/repo/pull/43" },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(
      PullRequest.revert(42, { repository, title: "Revert", draft: true }),
    ),
  ).toEqual({ url: "https://github.com/owner/repo/pull/43" });
  expect(fake.requests[1]?.body).toMatchObject({
    variables: { id: "PR_42", title: "Revert", draft: true },
  });
});

test("status searches created and review-requested pull requests", async () => {
  const fake = scriptedHttp([page([summary]), page([])]);

  expect(await fake.run(PullRequest.status({ repository }))).toEqual({
    createdBy: [summary],
    needsReview: [],
  });
  expect(fake.requests[0]?.body).toMatchObject({
    variables: {
      q: "repo:owner/repo is:pr is:open author:@me sort:created-desc",
    },
  });
  expect(fake.requests[1]?.body).toMatchObject({
    variables: {
      q: "repo:owner/repo is:pr is:open review-requested:@me sort:created-desc",
    },
  });
});
