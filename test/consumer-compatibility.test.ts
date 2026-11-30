import { expect, test } from "bun:test";
import { Effect, Redacted, Schema } from "effect";
import {
  listNotifications,
  markDone,
  markRead,
  setIgnored,
  type Notification,
} from "../examples/notifications.js";
import {
  listAttemptJobs,
  listBranchRuns,
  type Run,
} from "../examples/workflow-runs.js";
import * as Public from "../src/index.js";
import {
  Api,
  GitHub,
  GitHubDecodeError,
  GitHubFileError,
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubInvalidOptionsError,
  GitHubNetworkError,
  GitHubTimeoutError,
  layer,
} from "../src/index.js";
import { scriptedHttp } from "./helpers.js";

const notification = {
  id: "123",
  unread: true,
  reason: "subscribed",
  updated_at: "2026-09-09T12:00:00Z",
  last_read_at: null,
  url: "https://api.github.com/notifications/threads/123",
  repository: {
    full_name: "owner/repo",
    html_url: "https://github.com/owner/repo",
  },
  subject: {
    title: "CI",
    type: "WorkflowRun",
    url: null,
    latest_comment_url: null,
  },
} satisfies Notification;

const sha = "a".repeat(40);

const run = {
  id: 42,
  run_attempt: 2,
  name: null,
  display_title: "Check changes",
  head_branch: "feature/sdk",
  head_sha: sha,
  status: "in_progress",
  conclusion: null,
  html_url: "https://github.com/owner/repo/actions/runs/42",
} satisfies Run;

test("the public surface exports the service, layers and tagged errors", () => {
  expect(Object.keys(Public)).toEqual(
    expect.arrayContaining([
      "GitHub",
      "layer",
      "layerHttpClient",
      "Api",
      "Graphql",
      "Attachment",
      "GitHubHttpError",
      "GitHubGraphQLError",
      "GitHubNetworkError",
      "GitHubTimeoutError",
      "GitHubDecodeError",
      "GitHubInvalidOptionsError",
      "GitHubFileError",
      "isTransient",
      "rateLimitWait",
    ]),
  );
  expect(GitHub.retryTransient).toBeFunction();
  expect(
    layer({ token: Redacted.make("token"), timeout: "30 seconds" }),
  ).toBeDefined();
});

test("error tags are stable", () => {
  expect(
    [
      new GitHubHttpError({
        status: 404,
        method: "GET",
        url: "https://api.github.com/x",
        message: "Not Found",
        documentationUrl: null,
        retryAfter: null,
        rateLimit: null,
      }),
      new GitHubGraphQLError({ errors: [] }),
      new GitHubNetworkError({ cause: "x" }),
      new GitHubTimeoutError({ timeoutMs: 1 }),
      new GitHubDecodeError({ cause: "x" }),
      new GitHubInvalidOptionsError({ cause: "x" }),
      new GitHubFileError({ path: "a", cause: "x" }),
    ].map((error) => error._tag),
  ).toEqual([
    "GitHubHttpError",
    "GitHubGraphQLError",
    "GitHubNetworkError",
    "GitHubTimeoutError",
    "GitHubDecodeError",
    "GitHubInvalidOptionsError",
    "GitHubFileError",
  ]);
});

test("notification lists preserve nullable URLs and report only the fetched page count", async () => {
  const threads = Array.from({ length: 50 }, (_, index) => ({
    ...notification,
    id: String(index),
  }));

  const fake = scriptedHttp([{ body: threads }]);

  const result = await fake.run(
    listNotifications({
      all: true,
      participating: true,
      since: "2026-09-09T12:00:00Z",
    }),
  );

  expect(result).toEqual({ threads, fetchedCount: 50, mayHaveMore: true });
  expect(fake.requests[0]).toMatchObject({
    method: "GET",
    path: "notifications?per_page=50&all=true&participating=true&since=2026-09-09T12%3A00%3A00Z",
  });
});

test("notification schemas reject non-string subject URLs at the GitHub boundary", async () => {
  const fake = scriptedHttp([
    {
      body: [
        { ...notification, subject: { ...notification.subject, url: 42 } },
      ],
    },
  ]);

  expect(await fake.fail(listNotifications())).toBeInstanceOf(
    GitHubDecodeError,
  );
});

test.each([
  { method: "PATCH", action: markRead },
  { method: "DELETE", action: markDone },
])(
  "notification $method accepts an empty 204 response without decoding JSON",
  async ({ method, action }) => {
    const fake = scriptedHttp([{ status: 204, body: "" }]);

    expect((await fake.run(action("thread/123"))).status).toBe(204);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      method,
      path: "notifications/threads/thread%2F123",
      body: undefined,
    });
  },
);

test.each([true, false])(
  "notification ignored=%s sends a boolean JSON body",
  async (ignored) => {
    const fake = scriptedHttp([{ status: 204, body: "" }]);

    await fake.run(setIgnored("123", ignored));

    expect(fake.requests[0]).toMatchObject({
      method: "PUT",
      path: "notifications/threads/123/subscription",
      body: { ignored },
    });
  },
);

test("workflow pages preserve envelopes and attempts while selecting both branch and SHA", async () => {
  const previousAttempt = { ...run, run_attempt: 1 };

  const pages = [
    {
      total_count: 6,
      workflow_runs: [
        previousAttempt,
        { ...run, id: 43, head_sha: "b".repeat(40) },
      ],
    },
    {
      total_count: 6,
      workflow_runs: [
        run,
        { ...run, id: 44, head_branch: null },
        { ...run, id: 45, head_branch: "main" },
      ],
    },
  ];

  const fake = scriptedHttp([
    {
      body: pages[0],
      headers: {
        link: `<https://api.github.com/repositories/1/actions/runs?page=2>; rel="next"`,
      },
    },
    { body: pages[1] },
  ]);

  const result = await fake.run(
    listBranchRuns("owner/repo", "feature/sdk", sha),
  );

  expect(result).toEqual({ pages, runs: [previousAttempt, run] });
  expect(fake.requests[0]).toMatchObject({
    method: "GET",
    host: "api.github.com",
    path: `repos/owner/repo/actions/runs?branch=feature%2Fsdk&head_sha=${sha}&per_page=100`,
  });
  expect(fake.requests).toHaveLength(2);
});

test("attempt jobs retain page shapes, optional steps and nullable conclusions", async () => {
  const job = {
    id: 10,
    name: "Build",
    conclusion: null,
    html_url: `${run.html_url}/job/10`,
  };

  const failed = {
    ...job,
    id: 11,
    conclusion: "failure",
    steps: [
      { number: 1, name: "Compile", conclusion: "failure" },
      { number: 2, name: "Upload", conclusion: null },
    ],
  };

  const pages = [{ jobs: [job] }, { jobs: [failed] }];

  const fake = scriptedHttp([
    {
      body: pages[0],
      headers: {
        link: `<https://api.github.com/repositories/1/actions/runs/42/attempts/2/jobs?page=2>; rel="next"`,
      },
    },
    { body: pages[1] },
  ]);

  expect(await fake.run(listAttemptJobs("owner/repo", run))).toEqual({
    pages,
    jobs: [job, failed],
  });
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/runs/42/attempts/2/jobs?per_page=100",
  );
});

test("Api helpers are usable as public effects", async () => {
  const fake = scriptedHttp([{ body: { id: 1 } }]);

  expect(
    await fake.run(
      Api.json(
        { endpoint: "repos/o/r", method: "GET" },
        Schema.Struct({ id: Schema.Int }),
      ).pipe(Effect.map((value) => value.id)),
    ),
  ).toBe(1);
});
