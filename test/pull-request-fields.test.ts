import { expect, test } from "bun:test";
import { GitHubDecodeError } from "../src/errors.js";
import * as PullRequest from "../src/pull-request.js";
import { scriptedHttp } from "./helpers.js";

const search = (nodes: ReadonlyArray<unknown>) => ({
  body: {
    data: {
      search: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
    },
  },
});

test("get requests and decodes only the selected fields", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              number: 7,
              body: "Text",
              labels: { nodes: [{ name: "bug" }] },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(
      PullRequest.get({
        selector: 7,
        repository: "owner/repo",
        fields: ["number", "body", "labels"],
      }),
    ),
  ).toEqual({ number: 7, body: "Text", labels: [{ name: "bug" }] });

  const [request] = fake.requests;
  expect(request?.path).toBe("graphql");
  expect(request?.body).toMatchObject({
    variables: { owner: "owner", name: "repo", number: 7 },
  });
  expect(JSON.stringify(request?.body)).toContain(
    "number body labels(first:100){nodes{name}}",
  );
});

test("get unwraps commits and turns a missing review decision into an empty string", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              reviewDecision: null,
              commits: {
                nodes: [{ commit: { oid: "abc", messageHeadline: "Fix" } }],
              },
            },
          },
        },
      },
    },
  ]);

  expect(
    await fake.run(
      PullRequest.get({
        selector: "https://github.com/owner/repo/pull/7",
        fields: ["reviewDecision", "commits"],
      }),
    ),
  ).toEqual({
    reviewDecision: "",
    commits: [{ oid: "abc", messageHeadline: "Fix" }],
  });
});

test("get prefixes Bot authors with app/ but not comment authors", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              author: { login: "renovate", actorType: "Bot" },
              mergedBy: { login: "octocat", actorType: "User" },
              comments: {
                nodes: [
                  {
                    author: { login: "cursor" },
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
      PullRequest.get({
        selector: 7,
        repository: "owner/repo",
        fields: ["author", "mergedBy", "comments"],
      }),
    ),
  ).toEqual({
    author: { login: "app/renovate" },
    mergedBy: { login: "octocat" },
    comments: [
      {
        author: { login: "cursor" },
        body: "Hi",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
  });
  expect(JSON.stringify(fake.requests[0]?.body)).toContain(
    "author{ login actorType: __typename }",
  );
});

test("get selects and decodes the milestone and changed files", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          repository: {
            pullRequest: {
              milestone: {
                number: 3,
                title: "v1",
                description: null,
                dueOn: null,
              },
              files: {
                nodes: [
                  {
                    path: "src/a.ts",
                    additions: 2,
                    deletions: 1,
                    changeType: "MODIFIED",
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
      PullRequest.get({
        selector: 7,
        repository: "owner/repo",
        fields: ["milestone", "files"],
      }),
    ),
  ).toEqual({
    milestone: { number: 3, title: "v1", description: null, dueOn: null },
    files: [
      { path: "src/a.ts", additions: 2, deletions: 1, changeType: "MODIFIED" },
    ],
  });
  expect(JSON.stringify(fake.requests[0]?.body)).toContain(
    "files(first:100){nodes{path additions deletions changeType}}",
  );
});

test("get fails to decode when a selected field is missing", async () => {
  const fake = scriptedHttp([
    { body: { data: { repository: { pullRequest: { number: 7 } } } } },
  ]);

  expect(
    await fake.fail(
      PullRequest.get({
        selector: 7,
        repository: "owner/repo",
        fields: ["number", "body"],
      }),
    ),
  ).toBeInstanceOf(GitHubDecodeError);
});

test("query searches with the filters and decodes the selected fields", async () => {
  const fake = scriptedHttp([search([{ number: 1 }, { number: 2 }])]);

  expect(
    await fake.run(
      PullRequest.query({
        repository: "owner/repo",
        fields: ["number"],
        state: "merged",
        base: "main",
        head: "feature",
        search: "fix",
        limit: 5,
      }),
    ),
  ).toEqual([{ number: 1 }, { number: 2 }]);
  expect(fake.requests[0]?.body).toMatchObject({
    variables: {
      q: "repo:owner/repo is:pr is:merged base:main head:feature fix sort:created-desc",
      first: 5,
    },
  });
});
