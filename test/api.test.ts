import { expect, test } from "bun:test";
import {
  Context,
  Effect,
  Predicate,
  Schema,
  SchemaTransformation,
} from "effect";
import * as Api from "../src/api.js";
import { GitHubHttpError, type GitHubError } from "../src/errors.js";
import type { GitHub } from "../src/http.js";
import { scriptedHttp } from "./helpers.js";

test("raw sends an explicit method, JSON body, literal headers and the Enterprise host", async () => {
  const fake = scriptedHttp([{ body: "plain response" }], {
    baseUrl: "https://git.example.test/api/v3",
  });

  const body = {
    title: "@private-file",
    enabled: false,
    count: 3,
    nested: [null, "{owner}"],
  };

  const response = await fake.run(
    Api.raw({
      endpoint: "repos/o/r/issues",
      method: "POST",
      hostname: "git.example.test",
      headers: { Accept: "application/vnd.github.raw", "X-Value": "--jq ." },
      query: { title: "@private-file" },
      body,
    }),
  );

  expect(response.text).toBe("plain response");
  expect(fake.requests).toHaveLength(1);

  const [request] = fake.requests;

  expect(request).toMatchObject({
    method: "POST",
    host: "git.example.test",
    path: "api/v3/repos/o/r/issues?title=%40private-file",
    body,
  });
  expect(request?.headers).toMatchObject({
    accept: "application/vnd.github.raw",
    "x-value": "--jq .",
    authorization: "Bearer test-token",
  });
});

test.each([...Api.Method.literals])(
  "raw preserves explicit %s and returns empty responses",
  async (method) => {
    const fake = scriptedHttp([{ body: "" }]);

    const response = await fake.run(Api.raw({ endpoint: "repos/o/r", method }));

    expect(response).toMatchObject({ status: 200, text: "" });
    expect(fake.requests[0]).toMatchObject({
      method,
      host: "api.github.com",
      path: "repos/o/r",
      body: undefined,
    });
  },
);

test("empty, text and headers return the matching part of the response", async () => {
  const fake = scriptedHttp([
    { status: 204, body: "" },
    { body: "file contents\n", headers: { "content-type": "text/plain" } },
    { headers: { ETag: 'W/"one"', "X-RateLimit-Remaining": "7" } },
  ]);

  await fake.run(
    Api.empty({ endpoint: "notifications/threads/1", method: "PATCH" }),
  );

  expect(
    await fake.run(Api.text({ endpoint: "repos/o/r/readme", method: "GET" })),
  ).toBe("file contents\n");

  const headers = await fake.run(
    Api.headers({ endpoint: "repos/o/r", method: "HEAD" }),
  );

  expect(headers).toMatchObject({
    etag: 'W/"one"',
    "x-ratelimit-remaining": "7",
  });
  expect(fake.requests.map((request) => request.method)).toEqual([
    "PATCH",
    "GET",
    "HEAD",
  ]);
});

test("query values are encoded, appended to an existing query and empty arrays add nothing", async () => {
  const fake = scriptedHttp([]);

  await fake.run(
    Api.raw({
      endpoint: "search/issues?existing=1",
      method: "GET",
      query: {
        "q&x": "@file {owner} +&=# 世界",
        labels: ["true", "null"],
        page: 2,
        archived: false,
        omit: [],
      },
    }),
  );

  expect(fake.requests[0]?.path).toBe(
    "search/issues?existing=1&q%26x=%40file+%7Bowner%7D+%2B%26%3D%23+%E4%B8%96%E7%95%8C&labels=true&labels=null&page=2&archived=false",
  );
});

test("null is an explicit JSON body", async () => {
  const fake = scriptedHttp([]);

  await fake.run(Api.raw({ endpoint: "endpoint", method: "PUT", body: null }));

  expect(fake.requests[0]?.body).toBeNull();
});

test.each(["not JSON", '{"id":"wrong"}', ""])(
  "json rejects malformed, mismatched or empty output: %s",
  async (body) => {
    const fake = scriptedHttp([{ body }]);

    const error = await fake.fail(
      Api.json(
        { endpoint: "endpoint", method: "GET" },
        Schema.Struct({ id: Schema.Int }),
      ),
    );

    expect(error._tag).toBe("GitHubDecodeError");
    expect(fake.requests).toHaveLength(1);
  },
);

test("json decodes a mutation response", async () => {
  const fake = scriptedHttp([{ body: { id: 42 } }]);

  expect(
    await fake.run(
      Api.json(
        { endpoint: "endpoint", method: "PATCH", body: { title: "updated" } },
        Schema.Struct({ id: Schema.Int }),
      ),
    ),
  ).toEqual({ id: 42 });
  expect(fake.requests[0]).toMatchObject({
    method: "PATCH",
    path: "endpoint",
    body: { title: "updated" },
  });
});

test("pages follows Link headers and preserves arrays as separate pages", async () => {
  const output = [[{ id: 1 }, { id: 2 }], [{ id: 3 }], []];

  const fake = scriptedHttp([
    {
      body: output[0],
      headers: {
        link: '<https://api.github.com/repos/o/r/issues?per_page=2&page=2>; rel="next"',
      },
    },
    {
      body: output[1],
      headers: {
        link: '<https://api.github.com/repos/o/r/issues?per_page=2&page=3>; rel="next"',
      },
    },
    { body: output[2] },
  ]);

  const result = await fake.run(
    Api.pages(
      { endpoint: "repos/o/r/issues", method: "GET", query: { per_page: 2 } },
      Schema.Array(Schema.Struct({ id: Schema.Int })),
    ),
  );

  expect(result).toEqual(output);
  expect(fake.requests.map((request) => request.path)).toEqual([
    "repos/o/r/issues?per_page=2",
    "repos/o/r/issues?per_page=2&page=2",
    "repos/o/r/issues?per_page=2&page=3",
  ]);
});

test("pages preserves object envelopes and rejects an invalid page", async () => {
  const page = Schema.Struct({
    total_count: Schema.Int,
    items: Schema.Array(Schema.Struct({ id: Schema.Int })),
  });

  const next = {
    link: '<https://api.github.com/search/issues?page=2>; rel="next"',
  };

  const output = [
    { total_count: 2, items: [{ id: 1 }] },
    { total_count: 2, items: [{ id: 2 }] },
  ];

  const fake = scriptedHttp([
    { body: output[0], headers: next },
    { body: output[1] },
  ]);

  expect(
    await fake.run(
      Api.pages({ endpoint: "search/issues", method: "GET" }, page),
    ),
  ).toEqual(output);

  const invalid = scriptedHttp([
    { body: output[0], headers: next },
    { body: { items: [] } },
  ]);

  const error = await invalid.fail(
    Api.pages({ endpoint: "search/issues", method: "GET" }, page),
  );

  expect(error._tag).toBe("GitHubDecodeError");
});

test("json and pages preserve schema decoding service requirements", async () => {
  class Prefix extends Context.Service<Prefix, { readonly value: string }>()(
    "test/api/Prefix",
  ) {}

  const schema = Schema.String.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.map(Prefix, (prefix) => prefix.value + value),
        encode: (value) => Effect.succeed(value),
      }),
    ),
  );

  const single: Effect.Effect<string, GitHubError, GitHub | Prefix> = Api.json(
    { endpoint: "endpoint", method: "GET" },
    schema,
  );

  const multiple: Effect.Effect<
    ReadonlyArray<string>,
    GitHubError,
    GitHub | Prefix
  > = Api.pages({ endpoint: "endpoint", method: "GET" }, schema);

  const provide = Effect.provideService(Prefix, { value: "prefix-" });

  expect(await scriptedHttp([{ body: '"one"' }]).run(provide(single))).toBe(
    "prefix-one",
  );
  expect(
    await scriptedHttp([{ body: '"two"' }]).run(provide(multiple)),
  ).toEqual(["prefix-two"]);
});

test("invalid query values and non-JSON bodies fail before sending", async () => {
  const cyclic: Record<string, Schema.Json> = {};
  cyclic.self = cyclic;

  const requests: ReadonlyArray<Api.Request> = [
    { endpoint: "endpoint", method: "GET", query: { n: Infinity } },
    { endpoint: "endpoint", method: "POST", body: cyclic },
    { endpoint: "endpoint", method: "POST", body: { n: NaN } },
  ];

  const fake = scriptedHttp([]);

  for (const request of requests)
    expect((await fake.fail(Api.raw(request)))._tag).toBe(
      "GitHubInvalidOptionsError",
    );

  expect(fake.requests).toHaveLength(0);
});

test("pages rejects writes, bodies and GraphQL before sending", async () => {
  const requests: ReadonlyArray<Api.Request> = [
    { endpoint: "endpoint", method: "POST" },
    { endpoint: "endpoint", method: "GET", body: {} },
    { endpoint: "graphql", method: "GET" },
    { endpoint: "/graphql?query=x", method: "GET" },
  ];

  const fake = scriptedHttp([]);

  for (const request of requests) {
    // @ts-expect-error Also verify JavaScript callers cannot paginate mutations or bodies.
    const effect = Api.pages(request, Schema.Unknown);

    expect((await fake.fail(effect))._tag).toBe("GitHubInvalidOptionsError");
  }

  expect(fake.requests).toHaveLength(0);
});

test.each([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] satisfies ReadonlyArray<Api.Method>)(
  "failed %s requests are never retried",
  async (method) => {
    const fake = scriptedHttp([
      { status: 503, body: { message: "retry later" } },
    ]);

    const error = await fake.fail(
      Api.json(
        { endpoint: "endpoint", method, body: { value: "once" } },
        Schema.Unknown,
      ),
    );

    expect(error).toBeInstanceOf(GitHubHttpError);
    expect(error).toMatchObject({
      status: 503,
      message: "retry later",
    });
    expect(fake.requests).toHaveLength(1);
  },
);

test("conditional sends validators and returns the new ones with the decoded body", async () => {
  const fake = scriptedHttp([
    {
      body: { id: 1 },
      headers: {
        etag: 'W/"two"',
        "last-modified": "Thu, 05 Nov 2026 12:00:00 GMT",
        "x-poll-interval": "60",
      },
    },
  ]);

  const result = await fake.run(
    Api.conditional(
      { endpoint: "notifications", query: { all: false } },
      Schema.Struct({ id: Schema.Int }),
      { etag: 'W/"one"', lastModified: "Thu, 05 Nov 2026 11:00:00 GMT" },
    ),
  );

  expect(fake.requests[0]).toMatchObject({
    method: "GET",
    path: "notifications?all=false",
  });
  expect(fake.requests[0]?.headers).toMatchObject({
    "if-none-match": 'W/"one"',
    "if-modified-since": "Thu, 05 Nov 2026 11:00:00 GMT",
  });
  expect(result._tag).toBe("Modified");

  if (Predicate.isTagged(result, "Modified")) {
    expect(result.value).toEqual({ id: 1 });
    expect(result.validators).toEqual({
      etag: 'W/"two"',
      lastModified: "Thu, 05 Nov 2026 12:00:00 GMT",
    });
    expect(result.headers).toMatchObject({ "x-poll-interval": "60" });
  }
});

test("conditional treats a 304 as not modified and still fails other statuses", async () => {
  const fake = scriptedHttp([
    { status: 304, body: "", headers: { etag: 'W/"one"' } },
    { status: 404, body: { message: "Not Found" } },
  ]);

  const request = { endpoint: "repos/o/r" } as const;

  const unchanged = await fake.run(
    Api.conditional(request, Schema.Unknown, { etag: 'W/"one"' }),
  );

  expect(unchanged._tag).toBe("NotModified");
  expect(unchanged.headers).toMatchObject({ etag: 'W/"one"' });

  const error = await fake.fail(Api.conditional(request, Schema.Unknown));

  expect(error).toBeInstanceOf(GitHubHttpError);
  expect(error).toMatchObject({ status: 404 });
});
