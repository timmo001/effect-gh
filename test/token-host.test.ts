import { expect, test } from "bun:test";
import { Effect, Schema, Stream } from "effect";
import * as Api from "../src/api.js";
import { GitHubInvalidOptionsError, type GitHubError } from "../src/errors.js";
import * as Graphql from "../src/graphql.js";
import { GitHub, type Interface } from "../src/http.js";
import * as Repository from "../src/repository.js";
import { scriptedHttp } from "./helpers.js";

const use = <A, E>(operation: (github: Interface) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* operation(yield* GitHub);
  });

const get = (endpoint: string, hostname?: string) =>
  Api.raw({
    endpoint,
    method: "GET",
    ...(hostname !== undefined && { hostname }),
  });

const upload = use((github) =>
  github.upload({
    repositoryId: 1,
    path: import.meta.path,
    contentType: "text/plain",
  }),
);

const enterprise = { baseUrl: "https://ghe.invalid/api/v3" };

const expectRefused = (error: GitHubError, host: string, owner: string) => {
  expect(error).toBeInstanceOf(GitHubInvalidOptionsError);

  const message = String("cause" in error && error.cause);

  expect(message).toContain(`to ${host}`);
  expect(message).toContain(`token is for ${owner}`);

  for (const secret of ["test-token", "demo", "hunter2", "private"])
    expect(message).not.toContain(secret);
};

test.each([
  ["a hostname", get("user", "elsewhere.invalid")],
  ["a repository", Repository.view("elsewhere.invalid/owner/repo")],
  [
    "a repository with userinfo",
    Repository.view("demo:hunter2@elsewhere.invalid/owner/repo"),
  ],
  ["a URL", get("https://demo:hunter2@elsewhere.invalid/user?access=private")],
  [
    "a GraphQL hostname",
    Graphql.query("{ x }", {}, Schema.Unknown, {
      hostname: "elsewhere.invalid",
    }),
  ],
])("another host named by %s is refused before sending", async (_, call) => {
  const fake = scriptedHttp([]);

  expectRefused(await fake.fail(call), "elsewhere.invalid", "github.com");
  expect(fake.requests).toHaveLength(0);
});

test.each([
  [
    "https://api.github.com.elsewhere.invalid/user",
    "api.github.com.elsewhere.invalid",
  ],
  ["https://api.github.com@elsewhere.invalid/user", "elsewhere.invalid"],
  ["http://api.github.com/user", "api.github.com without https"],
])("%s is refused before sending", async (endpoint, host) => {
  const fake = scriptedHttp([]);

  expectRefused(await fake.fail(get(endpoint)), host, "github.com");
  expect(fake.requests).toHaveLength(0);
});

test("a next page on another host is refused without requesting it", async () => {
  const fake = scriptedHttp([
    {
      body: [],
      headers: { link: '<https://elsewhere.invalid/page/2>; rel="next"' },
    },
  ]);

  const error = await fake.fail(
    use((github) =>
      github
        .restPages({ method: "GET", endpoint: "user/repos" }, Schema.Unknown)
        .pipe(Stream.runDrain),
    ),
  );

  expectRefused(error, "elsewhere.invalid", "github.com");
  expect(fake.requests.map((request) => request.host)).toEqual([
    "api.github.com",
  ]);
});

test("a default layer accepts github.com by name", async () => {
  const fake = scriptedHttp([]);

  await fake.run(get("user", "github.com"));
  await fake.run(get("https://api.github.com/user"));

  expect(fake.requests.map((request) => request.host)).toEqual([
    "api.github.com",
    "api.github.com",
  ]);
});

test("an Enterprise layer sends to its own host however it is named", async () => {
  const fake = scriptedHttp([{}, {}, {}, { body: { data: {} } }], enterprise);

  await fake.run(get("user"));
  await fake.run(get("user", "ghe.invalid"));
  await fake.run(get("https://ghe.invalid/api/v3/user"));
  await fake.run(
    Graphql.query("{ x }", {}, Schema.Unknown, { hostname: "ghe.invalid" }),
  );

  expect(fake.requests.map((request) => request.host)).toEqual(
    Array(4).fill("ghe.invalid"),
  );
});

test.each<[string, Effect.Effect<unknown, GitHubError, GitHub>, string]>([
  ["a github.com URL", get("https://api.github.com/user"), "api.github.com"],
  ["an upload", upload, "uploads.github.com"],
])("an Enterprise layer refuses %s", async (_, call, host) => {
  const fake = scriptedHttp([], enterprise);

  expectRefused(await fake.fail(call), host, "ghe.invalid");
  expect(fake.requests).toHaveLength(0);
});

// The error with its cause's message and every own property, as a log would see it.
const serialise = (error: GitHubError) => {
  expect(error).toBeInstanceOf(GitHubInvalidOptionsError);

  const cause = "cause" in error ? error.cause : undefined;

  if (!(cause instanceof Error)) throw new Error("expected an Error cause");

  expect(cause.cause).toBeUndefined();

  const text = [error, cause]
    .flatMap((value) => [
      String(value),
      ...Object.entries(Object.getOwnPropertyDescriptors(value)).map(
        ([name, property]) => `${name}: ${String(property.value)}`,
      ),
    ])
    .join("\n");

  for (const secret of ["test-token", "demo", "hunter2", "access=private"])
    expect(text).not.toContain(secret);

  return text;
};

const unparsable = "https://demo:hunter2@ghe.invalid:port/?access=private";

test.each<
  [string, Effect.Effect<unknown, GitHubError, GitHub>, string, string]
>([
  [
    "an invalid request URL",
    get(unparsable),
    "request URL is not a valid URL",
    "https://api.github.com",
  ],
  [
    "an invalid hostname",
    get("user", "demo:hunter2@ghe.invalid:port"),
    "request URL is not a valid URL",
    "https://api.github.com",
  ],
  ["an invalid baseUrl", get("user"), "baseUrl is not a valid URL", unparsable],
  [
    "a file: baseUrl",
    get("user"),
    "baseUrl must use http or https",
    "file:///tmp",
  ],
  [
    "userinfo in baseUrl",
    get("user"),
    "baseUrl must not have a username or password",
    "https://demo:hunter2@ghe.invalid/api/v3",
  ],
  [
    "userinfo on the layer's own host",
    get("https://demo:hunter2@api.github.com/user?access=private"),
    "request URL must not have a username or password",
    "https://api.github.com",
  ],
  [
    "a Host header",
    Api.raw({
      endpoint: "user",
      method: "GET",
      headers: { HoSt: "elsewhere.invalid" },
    }),
    "its own Host header",
    "https://api.github.com",
  ],
])("%s is refused before sending", async (_, call, reason, baseUrl) => {
  const fake = scriptedHttp([], { baseUrl });

  expect(serialise(await fake.fail(call))).toContain(reason);
  expect(fake.requests).toHaveLength(0);
});

test("an invalid next-page link is refused without requesting it", async () => {
  const fake = scriptedHttp([
    { body: [], headers: { link: `<${unparsable}>; rel="next"` } },
  ]);

  const error = await fake.fail(
    Api.pages({ method: "GET", endpoint: "user/repos" }, Schema.Unknown),
  );

  expect(serialise(error)).toContain("request URL is not a valid URL");
  expect(fake.requests).toHaveLength(1);
});

test("a stub on http keeps working for its own origin", async () => {
  const fake = scriptedHttp(
    [
      {
        body: [],
        headers: { link: '<http://127.0.0.1:4010/page/2>; rel="next"' },
      },
    ],
    { baseUrl: "http://127.0.0.1:4010" },
  );

  await fake.run(
    Api.pages({ method: "GET", endpoint: "user/repos" }, Schema.Unknown),
  );

  expect(fake.requests.map((request) => request.host)).toEqual([
    "127.0.0.1:4010",
    "127.0.0.1:4010",
  ]);
});
