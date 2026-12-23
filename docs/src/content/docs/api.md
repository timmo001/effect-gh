---
title: API requests
description: REST and GraphQL requests, pagination, conditional requests, retries and rate limits.
---

## REST

`Api.json(request, schema)` decodes one JSON response. `Api.empty(request)` runs a request whose body isn't needed, such as a 204 mutation. `Api.text(request)` returns the body as text, and `Api.headers(request)` returns the response headers with lower-cased names. `Api.raw(request)` returns the status, headers and body text. Every request names its method.

```ts
import { Api } from "@timmo001/effect-gh";
import { Schema } from "effect";

const viewer = Api.json(
  { endpoint: "user", method: "GET" },
  Schema.Struct({ login: Schema.String }),
);
```

Requests accept `hostname`, `headers`, `query` and a JSON `body`. `hostname` can only name the [layer's own host](/core).

`Api.pages(request, pageSchema)` runs a bodyless GET, follows `Link` headers and returns an array of decoded pages, not flattened items. `Api.pageStream` gives the pages as a `Stream`.

`Api.conditional(request, schema, validators?)` sends the `etag` and `lastModified` from an earlier response and returns `Modified` or `NotModified`. A 304 costs no primary rate limit.

## GraphQL

`Graphql.query(document, variables, schema, options?)` posts through the `GitHub` service and decodes `data`. A response with `errors` fails with `GitHubGraphQLError`.

`Graphql.operations(document)` parses a document without running it and returns each operation's kind, name and top-level fields, so you can tell reads from writes.

## Retries

`send`, `rest`, `graphql` and every operation fail on the first error and never retry, because a mutation may have taken effect even when the connection drops. `GitHub.retryTransient(options?)` retries known-transient failures on idempotent reads: timeouts, network failures, HTTP 408 and 5xx statuses, and rate limits. It defaults to three retries (`times`) with jittered exponential backoff; pass `schedule` to change that.

A 403 or 429 with `retry-after` or `x-ratelimit-remaining: 0` is a rate limit. The retry waits until the reset plus one second instead of backing off, and gives up with the original error when that wait is longer than `maxWait`, 60 seconds by default.

```ts
import { Api, GitHub } from "@timmo001/effect-gh";
import { Schema } from "effect";

const viewer = Api.json(
  { endpoint: "user", method: "GET" },
  Schema.Struct({ login: Schema.String }),
).pipe(GitHub.retryTransient({ times: 2, maxWait: "30 seconds" }));
```

## Rate limits

`RateLimit.get(resource?)` reads the `core`, `graphql` or `search` quota from the last response's headers, falling back to `GET /rate_limit`, which doesn't count against it. `RateLimit.cached(timeToLive)` caches those reads and `RateLimit.guard(cache, options?)` waits for the reset, or fails with `RateLimitExhausted`, once the remaining requests run low.
