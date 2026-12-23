import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import {
  GitHubDecodeError,
  GitHubGraphQLError,
  GitHubHttpError,
} from "../src/errors.js";
import * as Graphql from "../src/graphql.js";
import { scriptedHttp } from "./helpers.js";

test("query posts the document and variables and decodes data", async () => {
  const fake = scriptedHttp(
    [{ body: { data: { viewer: { login: "octocat" } } } }],
    { baseUrl: "https://github.example/api/v3" },
  );

  const result = await fake.run(
    Graphql.query(
      "query($a: Int) { viewer { login } }",
      { a: 1 },
      Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }),
      { hostname: "github.example" },
    ),
  );

  expect(result).toEqual({ viewer: { login: "octocat" } });
  expect(fake.requests[0]).toMatchObject({
    method: "POST",
    host: "github.example",
    path: "api/graphql",
    body: {
      query: "query($a: Int) { viewer { login } }",
      variables: { a: 1 },
    },
  });
});

test("query uses the default host and an empty variables object", async () => {
  const fake = scriptedHttp([{ body: { data: { x: 1 } } }]);

  await fake.run(Graphql.query("{ x }", undefined, Schema.Unknown));

  expect(fake.requests[0]).toMatchObject({
    host: "api.github.com",
    path: "graphql",
    body: { query: "{ x }", variables: {} },
  });
});

test("GraphQL errors fail with GitHubGraphQLError", async () => {
  const fake = scriptedHttp([
    {
      body: {
        data: { repository: null },
        errors: [
          { type: "NOT_FOUND", path: ["repository"], message: "Not found" },
        ],
      },
    },
  ]);

  const error = await fake.fail(
    Graphql.query("{ x }", undefined, Schema.Unknown),
  );

  expect(error).toBeInstanceOf(GitHubGraphQLError);
  expect(error).toMatchObject({
    errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Not found" }],
  });
});

test("non-JSON failures are HTTP errors and data mismatches are decode errors", async () => {
  const failed = scriptedHttp([{ status: 502, body: "Bad Gateway" }]);
  const mismatch = scriptedHttp([{ body: { data: { x: 1 } } }]);

  const httpError = await failed.fail(
    Graphql.query("{ x }", undefined, Schema.Unknown),
  );

  expect(httpError).toBeInstanceOf(GitHubHttpError);
  expect(httpError).toMatchObject({ status: 502 });
  expect(
    await mismatch.fail(
      Graphql.query("{ x }", undefined, Schema.Struct({ x: Schema.String })),
    ),
  ).toBeInstanceOf(GitHubDecodeError);
});

test("operations reports kinds and top-level fields through aliases and fragments", async () => {
  const result = await Effect.runPromise(
    Graphql.operations(`
      query Read { viewer { login } ... on Query { rateLimit { remaining } } }
      mutation {
        done: resolveReviewThread(input: { threadId: "1" }) { thread { id } }
        ...More
      }
      subscription { ping }
      fragment More on Mutation { addComment(input: {}) { clientMutationId } ...More }
    `),
  );

  expect(result).toEqual([
    { kind: "query", name: "Read", fields: ["viewer", "rateLimit"] },
    {
      kind: "mutation",
      name: null,
      fields: ["resolveReviewThread", "addComment"],
    },
    { kind: "subscription", name: null, fields: ["ping"] },
  ]);
});

test("operations fails with ParseError on invalid syntax", async () => {
  expect(
    await Effect.runPromise(Graphql.operations("mutation {").pipe(Effect.flip)),
  ).toBeInstanceOf(Graphql.ParseError);
});
