/**
 * Runs the calls in `docs-examples/` against made-up HTTP responses and writes
 * what effect-gh returned to `docs/src/data/recorded.json`, beside each
 * example's own source. Nothing is sent to GitHub. Run with:
 * `mise run docs:record`.
 */
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { fileURLToPath } from "node:url";
import { format } from "prettier";

import type { Recorded } from "../docs/src/components/recorded-output.ts";
import pkg from "../package.json" with { type: "json" };
import { layerHttpClient, type GitHub } from "../src/index.js";
import { checks } from "./docs-examples/checks.js";
import { bugs } from "./docs-examples/issues.js";
import { latest } from "./docs-examples/release.js";

interface Fixture {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: Schema.Json;
}

const answering = (fixture: Fixture) => {
  const client = HttpClient.make((request) =>
    Effect.sync(() =>
      HttpClientResponse.fromWeb(
        request,
        Response.json(fixture.body, {
          status: fixture.status ?? 200,
          headers: { ...fixture.headers },
        }),
      ),
    ),
  );

  return layerHttpClient({ token: Redacted.make("fixture-token") }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(NodeServices.layer),
  );
};

const returned = <A, E>(call: Effect.Effect<A, E, GitHub>, fixture: Fixture) =>
  call.pipe(
    Effect.provide(answering(fixture)),
    Effect.map((value) => JSON.stringify(value, null, 2)),
  );

const failed = <A, E>(call: Effect.Effect<A, E, GitHub>, fixture: Fixture) =>
  call.pipe(
    Effect.provide(answering(fixture)),
    Effect.flip,
    Effect.map((error) => JSON.stringify(error, null, 2)),
  );

const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

const issue = (
  number: number,
  title: string,
  labels: ReadonlyArray<string>,
) => ({
  number,
  title,
  state: "OPEN",
  labels: { nodes: labels.map((name) => ({ name })) },
});

const checkRun = (
  name: string,
  conclusion: string,
  workflow: string,
  run: number,
) => ({
  isRequired: true,
  name,
  status: "COMPLETED",
  conclusion,
  detailsUrl: `https://github.com/acme/lantern/actions/runs/${run}`,
  checkSuite: { workflowRun: { workflow: { name: workflow } } },
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const source = (name: string) =>
    fs.readFileString(path(`./docs-examples/${name}`));

  const issuesRan = 'Issue.query({ repo: "acme/lantern", labels: ["bug"] })';

  const releaseRan = 'Api.json("…/releases/latest", Release)';

  const recordings: Recorded["recordings"] = [
    {
      pick: ["issues", "code"],
      ran: "issues.ts",
      lang: "ts",
      output: yield* source("issues.ts"),
    },
    {
      pick: ["issues", "result"],
      ran: issuesRan,
      lang: "json",
      output: yield* returned(bugs, {
        body: {
          data: {
            repository: {
              issues: {
                nodes: [
                  issue(42, "Reconnect the stream after an idle timeout", [
                    "bug",
                    "transport",
                  ]),
                  issue(39, "Keep a custom port in the webhook URL", ["bug"]),
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      }),
    },
    {
      pick: ["issues", "error"],
      ran: issuesRan,
      lang: "json",
      note: "A 429 answer fails with GitHubHttpError, carrying the wait GitHub asked for.",
      output: yield* failed(bugs, {
        status: 429,
        headers: {
          "retry-after": "30",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1798765432",
        },
        body: { message: "API rate limit exceeded." },
      }),
    },
    {
      pick: ["checks", "code"],
      ran: "checks.ts",
      lang: "ts",
      output: yield* source("checks.ts"),
    },
    {
      pick: ["checks", "result"],
      ran: "checks(184)",
      lang: "json",
      output: yield* returned(checks(184), {
        body: {
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              checkRun("typecheck", "SUCCESS", "CI", 901),
                              checkRun("docs-build", "FAILURE", "Docs", 902),
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    },
    {
      pick: ["checks", "error"],
      ran: "checks(999)",
      lang: "json",
      note: "A GraphQL answer with errors fails with GitHubGraphQLError.",
      output: yield* failed(checks(999), {
        body: {
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository", "pullRequest"],
              message:
                "Could not resolve to a PullRequest with the number of 999.",
            },
          ],
        },
      }),
    },
    {
      pick: ["rest", "code"],
      ran: "release.ts",
      lang: "ts",
      output: yield* source("release.ts"),
    },
    {
      pick: ["rest", "result"],
      ran: releaseRan,
      lang: "json",
      note: "Only the fields in the Release schema are kept.",
      output: yield* returned(latest, {
        body: {
          id: 5012,
          tag_name: "v2.4.0",
          name: "Lantern 2.4.0",
          published_at: "2027-01-02T10:15:00Z",
        },
      }),
    },
    {
      pick: ["rest", "error"],
      ran: releaseRan,
      lang: "json",
      note: "A 404 answer fails with GitHubHttpError.",
      output: yield* failed(latest, {
        status: 404,
        body: { message: "Not Found" },
      }),
    },
  ];

  const recorded: Recorded = {
    source: `Outputs recorded from ${pkg.name} ${pkg.version} against made-up GitHub responses. Nothing was sent to GitHub.`,
    pickers: [
      {
        label: "Call",
        options: [
          { value: "issues", label: "Issues" },
          { value: "checks", label: "PR checks" },
          { value: "rest", label: "REST" },
        ],
      },
      {
        label: "Show",
        options: [
          { value: "code", label: "Code" },
          { value: "result", label: "Result" },
          { value: "error", label: "Typed error" },
        ],
      },
    ],
    recordings,
  };

  const json = yield* Effect.promise(() =>
    format(JSON.stringify(recorded), { parser: "json" }),
  );

  yield* fs.makeDirectory(path("../docs/src/data"), { recursive: true });

  yield* fs.writeFileString(path("../docs/src/data/recorded.json"), json);
});

await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)));
