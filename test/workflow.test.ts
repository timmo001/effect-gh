import { expect, test } from "bun:test";
import { Stream } from "effect";
import { GitHubHttpError } from "../src/errors.js";
import * as Workflow from "../src/workflow.js";
import { scriptedHttp } from "./helpers.js";

const rest = {
  id: 123,
  run_attempt: 2,
  head_branch: "main",
  head_sha: "abc123",
  status: "in_progress",
  conclusion: null,
  html_url: "https://github.com/owner/repo/actions/runs/123",
  name: "Build",
  event: "push",
};

const run = {
  databaseId: 123,
  attempt: 2,
  headBranch: "main",
  headSha: "abc123",
  status: "in_progress",
  conclusion: null,
  url: "https://github.com/owner/repo/actions/runs/123",
  workflowName: "Build",
  name: "Build",
  event: "push",
};

test("list sends bounded filters as query parameters", async () => {
  const fake = scriptedHttp([{ body: { workflow_runs: [rest] } }]);

  expect(
    await fake.run(
      Workflow.list({
        repo: "owner/repo",
        branch: "feature/x",
        commit: "abc123",
        workflow: "build.yml",
        status: "in_progress",
        limit: 5,
      }),
    ),
  ).toEqual([run]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/workflows/build.yml/runs?per_page=5&branch=feature%2Fx&head_sha=abc123&status=in_progress",
  );
});

test("list defaults to twenty runs and accepts empty results", async () => {
  const fake = scriptedHttp([{ body: { workflow_runs: [] } }]);

  expect(await fake.run(Workflow.list({ repo: "owner/repo" }))).toEqual([]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/runs?per_page=20",
  );
});

test("view selects an explicit attempt", async () => {
  const fake = scriptedHttp([{ body: { ...rest, head_branch: null } }]);

  expect(
    await fake.run(
      Workflow.view({ repo: "owner/repo", runId: 123, attempt: 2 }),
    ),
  ).toEqual({ ...run, headBranch: null });
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/runs/123/attempts/2",
  );
});

test("jobs maps jobs and steps", async () => {
  const fake = scriptedHttp([
    {
      body: {
        jobs: [
          {
            id: 7,
            name: "build",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/owner/repo/runs/7",
            steps: [
              {
                name: "test",
                status: "completed",
                conclusion: "failure",
                number: 1,
              },
            ],
          },
        ],
      },
    },
  ]);

  expect(
    await fake.run(Workflow.jobs({ repo: "owner/repo", runId: 123 })),
  ).toEqual([
    {
      databaseId: 7,
      name: "build",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/owner/repo/runs/7",
      steps: [
        { name: "test", status: "completed", conclusion: "failure", number: 1 },
      ],
    },
  ]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/runs/123/jobs?per_page=100&filter=latest",
  );
});

test("logs reads one job, or each failed job prefixed with its name", async () => {
  const fake = scriptedHttp([
    { body: "one\n" },
    {
      body: {
        jobs: [
          {
            id: 7,
            name: "build",
            status: "completed",
            conclusion: "failure",
            html_url: null,
          },
          {
            id: 8,
            name: "lint",
            status: "completed",
            conclusion: "success",
            html_url: null,
          },
        ],
      },
    },
    { body: "a\nb\n" },
  ]);

  expect(
    await fake.run(Workflow.logs({ repo: "owner/repo", runId: 123, job: 7 })),
  ).toBe("one\n");
  expect(
    await fake.run(
      Workflow.logs({ repo: "owner/repo", runId: 123, failedOnly: true }),
    ),
  ).toBe("build\ta\nbuild\tb\n");
  expect(fake.requests[2]?.path).toBe("repos/owner/repo/actions/jobs/7/logs");
});

test("logs prefixes every line, keeps inner blank lines and reads the chosen attempt", async () => {
  const job = (
    id: number,
    name: string,
    conclusion: string,
    steps: ReadonlyArray<Record<string, string | number>> = [],
  ) => ({
    id,
    name,
    status: "completed",
    conclusion,
    html_url: null,
    steps,
  });

  const fake = scriptedHttp([
    {
      body: {
        jobs: [
          job(1, "build", "success"),
          job(2, "test", "success", [
            {
              name: "run",
              status: "completed",
              conclusion: "failure",
              number: 1,
            },
          ]),
          job(3, "lint", "failure"),
        ],
      },
    },
    { body: "first\n\nlast\n" },
    { body: "only\n" },
  ]);

  expect(
    await fake.run(
      Workflow.logs({
        repo: "owner/repo",
        runId: 123,
        attempt: 2,
        failedOnly: true,
      }),
    ),
  ).toBe("test\tfirst\ntest\t\ntest\tlast\nlint\tonly\n");

  expect(fake.requests.map((request) => request.path)).toEqual([
    "repos/owner/repo/actions/runs/123/attempts/2/jobs?per_page=100&filter=latest",
    "repos/owner/repo/actions/jobs/2/logs",
    "repos/owner/repo/actions/jobs/3/logs",
  ]);
});

test("HTTP failures propagate and invalid output is a decode failure", async () => {
  const fake = scriptedHttp([
    { status: 403, body: { message: "forbidden" } },
    { body: { ...rest, id: -1 } },
  ]);

  const forbidden = await fake.fail(
    Workflow.view({ repo: "owner/repo", runId: 123 }),
  );

  expect(forbidden).toBeInstanceOf(GitHubHttpError);
  expect(forbidden).toMatchObject({ status: 403 });
  expect(
    (await fake.fail(Workflow.view({ repo: "owner/repo", runId: 123 })))._tag,
  ).toBe("GitHubDecodeError");
});

test.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
  "invalid numeric options fail before requesting: %s",
  async (invalid) => {
    const fake = scriptedHttp([]);

    const failures = [
      await fake.fail(Workflow.list({ repo: "owner/repo", limit: invalid })),
      await fake.fail(Workflow.view({ repo: "owner/repo", runId: invalid })),
      await fake.fail(
        Workflow.view({ repo: "owner/repo", runId: 123, attempt: invalid }),
      ),
    ];

    for (const failure of failures)
      expect(failure._tag).toBe("GitHubInvalidOptionsError");

    expect(fake.requests).toHaveLength(0);
  },
);

test.each([
  [{}, "actions/runs/123/rerun"],
  [{ failedOnly: true }, "actions/runs/123/rerun-failed-jobs"],
  [{ job: 456 }, "actions/jobs/456/rerun"],
])("rerun selects the jobs to rerun: %o", async (selection, endpoint) => {
  const fake = scriptedHttp([{}]);

  await fake.run(
    Workflow.rerun({ repo: "owner/repo", runId: 123, ...selection }),
  );
  expect(fake.requests[0]).toMatchObject({
    method: "POST",
    path: `repos/owner/repo/${endpoint}`,
  });
});

test("dispatch posts the ref, defaulting to the default branch", async () => {
  const fake = scriptedHttp([{ body: { default_branch: "main" } }, {}]);

  await fake.run(
    Workflow.dispatch({
      repo: "owner/repo",
      workflow: "ci.yml",
      inputs: { a: "1" },
    }),
  );
  expect(fake.requests[1]).toMatchObject({
    method: "POST",
    path: "repos/owner/repo/actions/workflows/ci.yml/dispatches",
    body: { ref: "main", inputs: { a: "1" } },
  });
});

test("watch polls until the run completes", async () => {
  const fake = scriptedHttp([
    { body: rest },
    { body: { ...rest, status: "completed", conclusion: "success" } },
  ]);

  const runs = await fake.run(
    Stream.runCollect(
      Workflow.watch({ repo: "owner/repo", runId: 123, interval: 1 }),
    ),
  );

  expect(runs.map((entry) => entry.status)).toEqual([
    "in_progress",
    "completed",
  ]);
});
