import { expect, test } from "bun:test";
import { GitHubInvalidOptionsError } from "../src/errors.js";
import * as Issue from "../src/issue.js";
import { scriptedHttp } from "./helpers.js";

const summary = {
  number: 42,
  title: "An issue",
  url: "https://github.com/owner/repo/issues/42",
  state: "OPEN",
  updatedAt: "2026-09-09T12:00:00Z",
} satisfies Issue.IssueSummary;

const rest = {
  id: 9001,
  node_id: "I_9001",
  number: 42,
  title: "An issue",
  html_url: summary.url,
  state: "open",
  updated_at: summary.updatedAt,
  body: null,
};

const summarised = (requests: ReturnType<typeof scriptedHttp>["requests"]) =>
  requests.map(({ method, host, path, body }) => ({
    method,
    host,
    path,
    body,
  }));

test("issue view reads the REST issue and maps null bodies to empty", async () => {
  const fake = scriptedHttp([
    { body: rest },
    { body: { ...rest, state: "closed", body: "Hi" } },
  ]);

  expect(await fake.run(Issue.view(42, { repo: "owner/repo" }))).toEqual({
    ...summary,
    body: "",
  });
  expect(await fake.run(Issue.view(summary.url))).toEqual({
    ...summary,
    state: "CLOSED",
    body: "Hi",
  });
  expect(summarised(fake.requests)).toEqual([
    {
      method: "GET",
      host: "api.github.com",
      path: "repos/owner/repo/issues/42",
      body: undefined,
    },
    {
      method: "GET",
      host: "api.github.com",
      path: "repos/owner/repo/issues/42",
      body: undefined,
    },
  ]);
});

test("issue view rejects invalid numbers before any request", async () => {
  const fake = scriptedHttp([]);

  expect(
    await fake.fail(Issue.view(-1, { repo: "owner/repo" })),
  ).toBeInstanceOf(GitHubInvalidOptionsError);
  expect(fake.requests).toHaveLength(0);
});

test("issue get decodes assignees and milestone and prefixes Bot authors with app/", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            issue: {
              author: { login: "renovate", actorType: "Bot" },
              assignees: { nodes: [{ login: "octocat" }] },
              milestone: {
                number: 2,
                title: "v2",
                description: "Next",
                dueOn: "2026-12-01T00:00:00Z",
              },
              comments: {
                nodes: [
                  {
                    author: { login: "octocat", actorType: "User" },
                    body: "Hi",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(
      Issue.get(7, {
        repo: "owner/repo",
        fields: ["author", "assignees", "milestone", "comments"],
      }),
    ),
  ).toEqual({
    author: { login: "app/renovate" },
    assignees: [{ login: "octocat" }],
    milestone: {
      number: 2,
      title: "v2",
      description: "Next",
      dueOn: "2026-12-01T00:00:00Z",
    },
    comments: [
      {
        author: { login: "octocat" },
        body: "Hi",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  });
  expect(JSON.stringify(fake.requests[0]?.body)).toContain(
    "assignees(first:100){nodes{login}} milestone{number title description dueOn}",
  );
});

test("issue list queries repository issues through GraphQL", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            issues: {
              nodes: [summary],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(Issue.list({ repo: "owner/repo", labels: ["bug"] })),
  ).toEqual([summary]);

  const [request] = fake.requests;
  expect(request?.path).toBe("graphql");
  expect(request?.body).toMatchObject({
    variables: {
      owner: "owner",
      name: "repo",
      first: 30,
      states: ["OPEN"],
      labels: ["bug"],
      assignee: null,
    },
  });
});

test("issue list uses search when a search or type is given", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          search: {
            nodes: [summary],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  ]);

  await fake.run(
    Issue.list({
      repo: "owner/repo",
      state: "all",
      search: "crash",
      type: "Bug",
    }),
  );

  expect(fake.requests[0]?.body).toMatchObject({
    variables: {
      q: 'repo:owner/repo is:issue sort:created-desc type:"Bug" crash',
      first: 30,
    },
  });
});

test("issue list rejects invalid limits before any request", async () => {
  const fake = scriptedHttp([]);

  for (const limit of [0, -1, 1.5, NaN])
    expect(
      await fake.fail(Issue.list({ repo: "owner/repo", limit })),
    ).toBeInstanceOf(GitHubInvalidOptionsError);

  expect(fake.requests).toHaveLength(0);
});

test("close and reopen comment, then patch state with reason and duplicate id", async () => {
  const fake = scriptedHttp([{}, { body: { ...rest, id: 7 } }, {}, {}, {}, {}]);

  await fake.run(Issue.close(1, { repo: "owner/repo" }));
  await fake.run(
    Issue.close(1, {
      repo: "owner/repo",
      comment: "Done",
      reason: "duplicate",
      duplicateOf: 2,
    }),
  );
  await fake.run(Issue.reopen(1, { repo: "owner/repo", comment: "Again" }));

  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "PATCH",
      path: "repos/owner/repo/issues/1",
      body: { state: "closed" },
    },
    { method: "GET", path: "repos/owner/repo/issues/2", body: undefined },
    {
      method: "POST",
      path: "repos/owner/repo/issues/1/comments",
      body: { body: "Done" },
    },
    {
      method: "PATCH",
      path: "repos/owner/repo/issues/1",
      body: {
        state: "closed",
        state_reason: "duplicate",
        duplicate_issue_id: 7,
      },
    },
    {
      method: "POST",
      path: "repos/owner/repo/issues/1/comments",
      body: { body: "Again" },
    },
    {
      method: "PATCH",
      path: "repos/owner/repo/issues/1",
      body: { state: "open" },
    },
  ]);
});

test("lock and unlock use the lock endpoint", async () => {
  const fake = scriptedHttp([{}, {}]);

  await fake.run(Issue.lock(2, { repo: "owner/repo", reason: "too_heated" }));
  await fake.run(Issue.unlock(2, { repo: "owner/repo" }));

  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "PUT",
      path: "repos/owner/repo/issues/2/lock",
      body: { lock_reason: "too heated" },
    },
    {
      method: "DELETE",
      path: "repos/owner/repo/issues/2/lock",
      body: undefined,
    },
  ]);
});

test("remove, pin and transfer resolve the node id and use GraphQL mutations", async () => {
  const fake = scriptedHttp([
    { body: rest },
    {},
    { body: rest },
    {},
    { body: { node_id: "R_other" } },
    { body: rest },
    {
      body: {
        data: {
          transferIssue: {
            issue: { url: "https://github.com/owner/other/issues/3" },
          },
        },
      },
    },
  ]);

  const input = { repo: "owner/repo" };

  await fake.run(Issue.remove(1, input));
  await fake.run(Issue.pin(4, input));

  expect(
    await fake.run(Issue.transfer(5, { ...input, destination: "owner/other" })),
  ).toEqual({ url: "https://github.com/owner/other/issues/3" });

  const graphql = fake.requests.filter((request) => request.path === "graphql");

  expect(graphql.map((request) => request.body)).toMatchObject([
    {
      query: expect.stringContaining("deleteIssue"),
      variables: { id: "I_9001" },
    },
    {
      query: expect.stringContaining("pinIssue"),
      variables: { id: "I_9001" },
    },
    {
      query: expect.stringContaining("transferIssue"),
      variables: { id: "I_9001", repo: "R_other" },
    },
  ]);
});

test("linkedBranches builds branch URLs and skips missing refs", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            issue: {
              linkedBranches: {
                nodes: [
                  {
                    ref: {
                      name: "fix-1",
                      repository: { url: "https://github.com/owner/repo" },
                    },
                  },
                  { ref: null },
                  null,
                ],
              },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(Issue.linkedBranches(42, { repo: "owner/repo" })),
  ).toEqual([
    { name: "fix-1", url: "https://github.com/owner/repo/tree/fix-1" },
  ]);
  expect(fake.requests[0]?.body).toMatchObject({
    variables: { owner: "owner", name: "repo", number: 42 },
  });
});

test("develop creates a linked branch from the default branch", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: { issue: { id: "I_1", title: "Fix the Thing!" } },
          branch: {
            id: "R_1",
            url: "https://github.com/owner/repo",
            defaultBranchRef: { target: { oid: "abc123" } },
          },
        },
      },
    },
    {},
  ]);

  expect(await fake.run(Issue.develop(42, { repo: "owner/repo" }))).toEqual({
    url: "https://github.com/owner/repo/tree/42-fix-the-thing",
  });
  expect(fake.requests[1]?.body).toMatchObject({
    variables: {
      issue: "I_1",
      oid: "abc123",
      name: "42-fix-the-thing",
      repo: "R_1",
    },
  });
});

test("status selects its fields and decodes the three groups", async () => {
  const item = { ...summary, labels: [{ name: "bug" }] };

  const fake = scriptedHttp([
    {
      body: {
        data: {
          createdBy: {
            nodes: [{ ...summary, labels: { nodes: [{ name: "bug" }] } }],
          },
          assigned: { nodes: [] },
          mentioned: {
            nodes: [{ ...summary, labels: { nodes: [{ name: "bug" }] } }],
          },
        },
      },
    },
  ]);

  expect(await fake.run(Issue.status({ repo: "owner/repo" }))).toEqual({
    createdBy: [item],
    assigned: [],
    mentioned: [item],
  });
  expect(fake.requests[0]?.path).toBe("graphql");
});
