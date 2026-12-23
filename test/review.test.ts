import { expect, test } from "bun:test";
import { Effect } from "effect";
import { GitHubInvalidOptionsError } from "../src/errors.js";
import * as Review from "../src/review.js";
import { scriptedHttp } from "./helpers.js";

const comment = {
  id: "PRRC_1",
  databaseId: 11,
  author: { login: "octocat" },
  body: "Fix this",
  createdAt: "2026-10-28T12:00:00Z",
  url: "https://github.com/owner/repo/pull/1#discussion_r11",
};

const thread = (id: string, isResolved: boolean) => ({
  id,
  isResolved,
  isOutdated: false,
  path: "src/a.ts",
  line: 4,
  startLine: null,
  diffSide: "RIGHT" as const,
  comments: { nodes: [comment] },
});

const threadsPage = (
  nodes: ReadonlyArray<ReturnType<typeof thread>>,
  endCursor: string | null,
) => ({
  body: {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
          },
        },
      },
    },
  },
});

test("threads follow the cursor, flatten comments and filter resolved ones", async () => {
  const fake = scriptedHttp(
    [
      threadsPage([thread("T1", true)], "c1"),
      threadsPage([thread("T2", false)], null),
    ],
    { baseUrl: "https://github.example/api/v3" },
  );

  const result = await fake.run(
    Review.threads({
      repo: "github.example/owner/repo",
      number: 7,
      unresolvedOnly: true,
    }),
  );

  expect(result).toEqual([{ ...thread("T2", false), comments: [comment] }]);
  expect(fake.requests.map((request) => request.host)).toEqual([
    "github.example",
    "github.example",
  ]);
  expect(fake.requests.map((request) => request.body.variables)).toEqual([
    { owner: "owner", name: "repo", number: 7, after: null },
    { owner: "owner", name: "repo", number: 7, after: "c1" },
  ]);
});

test("list maps REST reviews, with pending ones' null submittedAt", async () => {
  const fake = scriptedHttp([
    {
      body: [
        {
          id: 1,
          node_id: "PRR_1",
          user: { login: "octocat" },
          state: "PENDING",
          body: null,
          submitted_at: null,
          html_url: "https://github.com/owner/repo/pull/1#pullrequestreview-1",
        },
      ],
    },
  ]);

  expect(
    await fake.run(Review.list({ repo: "owner/repo", number: 1 })),
  ).toEqual([
    {
      id: "PRR_1",
      databaseId: 1,
      author: { login: "octocat" },
      state: "PENDING",
      body: "",
      submittedAt: null,
      url: "https://github.com/owner/repo/pull/1#pullrequestreview-1",
    },
  ]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/pulls/1/reviews?per_page=100",
  );
});

test("reply, resolve and unresolve send their mutations", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: {
          addPullRequestReviewThreadReply: {
            comment: { id: "PRRC_2", url: "https://example/2" },
          },
        },
      },
    },
    {
      body: {
        data: {
          resolveReviewThread: { thread: { id: "T1", isResolved: true } },
        },
      },
    },
    {
      body: {
        data: {
          unresolveReviewThread: { thread: { id: "T1", isResolved: false } },
        },
      },
    },
  ]);

  expect(
    await fake.run(Review.reply({ threadId: "T1", body: "Done" })),
  ).toEqual({ id: "PRRC_2", url: "https://example/2" });
  expect(await fake.run(Review.resolve({ threadId: "T1" }))).toEqual({
    id: "T1",
    isResolved: true,
  });
  expect(await fake.run(Review.unresolve({ threadId: "T1" }))).toEqual({
    id: "T1",
    isResolved: false,
  });

  const requests = fake.requests.map((request) => request.body);
  expect(requests[0].variables).toEqual({ threadId: "T1", body: "Done" });
  expect(requests[1].query).toContain("resolveReviewThread(");
  expect(requests[2].query).toContain("unresolveReviewThread(");
});

test("submit posts inline comments with sides and multi-line ranges", async () => {
  const fake = scriptedHttp([
    {
      body: {
        id: 5,
        node_id: "PRR_5",
        state: "CHANGES_REQUESTED",
        html_url: "https://github.com/owner/repo/pull/3#pullrequestreview-5",
      },
    },
  ]);

  expect(
    await fake.run(
      Review.submit({
        repo: "owner/repo",
        number: 3,
        event: "REQUEST_CHANGES",
        body: "See inline",
        comments: [
          { path: "a.ts", line: 4, body: "One" },
          { path: "b.ts", line: 9, startLine: 7, side: "LEFT", body: "Range" },
        ],
      }),
    ),
  ).toEqual({
    id: 5,
    nodeId: "PRR_5",
    state: "CHANGES_REQUESTED",
    url: "https://github.com/owner/repo/pull/3#pullrequestreview-5",
  });
  expect(fake.requests[0]?.method).toBe("POST");
  expect(fake.requests[0]?.path).toBe("repos/owner/repo/pulls/3/reviews");
  expect(fake.requests[0]?.body).toEqual({
    event: "REQUEST_CHANGES",
    body: "See inline",
    comments: [
      { path: "a.ts", line: 4, side: "RIGHT", body: "One" },
      {
        path: "b.ts",
        line: 9,
        side: "LEFT",
        start_line: 7,
        start_side: "LEFT",
        body: "Range",
      },
    ],
  });
});

test("invalid selectors fail before any request", async () => {
  const fake = scriptedHttp([]);

  for (const request of [
    Review.threads({ repo: "--help", number: 1 }).pipe(Effect.asVoid),
    Review.list({ repo: "owner/repo", number: 0 }).pipe(Effect.asVoid),
    Review.resolve({ threadId: "" }).pipe(Effect.asVoid),
  ])
    expect(await fake.fail(request)).toBeInstanceOf(GitHubInvalidOptionsError);

  expect(fake.requests).toHaveLength(0);
});
