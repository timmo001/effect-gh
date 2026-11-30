import { Data, Effect, Schema, Stream } from "effect";
import { GitHubDecodeError, GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import { GitHub, Method, type RestRequest, type RestResponse } from "./http.js";

export { Method };

const queryValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

const requestSchema = Schema.Struct({
  endpoint: Schema.NonEmptyString,
  method: Method,
  hostname: Schema.optionalKey(Schema.NonEmptyString),
  query: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Union([queryValue, Schema.Array(queryValue)]),
    ),
  ),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.Json),
});

export interface Request extends Schema.Schema.Type<typeof requestSchema> {}

export interface PageRequest extends Omit<Request, "method" | "body"> {
  readonly method: "GET";
  readonly body?: never;
}

const pageRequestSchema = Schema.Struct({
  ...requestSchema.fields,
  endpoint: Schema.NonEmptyString.check(
    Schema.isPattern(/^(?!\/?graphql(?:[?#]|$))/),
  ),
  method: Schema.Literal("GET"),
  body: Schema.optionalKey(Schema.Never),
});

const prepare = Effect.fn("Api.prepare")(function* (request: Request) {
  yield* Schema.decodeEffect(requestSchema)(request).pipe(
    Effect.mapError((cause) => new GitHubInvalidOptionsError({ cause })),
  );

  return request satisfies RestRequest;
});

/** Returns the status, lower-cased headers and body text of a successful response, including empty or non-JSON ones. Never retries. */
export const raw = Effect.fn("Api.raw")(function* (
  request: Request,
): Effect.fn.Return<RestResponse, GitHubError, GitHub> {
  const github = yield* GitHub;

  return yield* github.send(yield* prepare(request));
});

/** Runs a request whose response body is not needed, such as a 204 mutation. Never retries. */
export const empty = Effect.fn("Api.empty")(function* (
  request: Request,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* raw(request);
});

/** Returns the response body as text, for raw file contents and other non-JSON media types. Never retries. */
export const text = Effect.fn("Api.text")(function* (
  request: Request,
): Effect.fn.Return<string, GitHubError, GitHub> {
  return (yield* raw(request)).text;
});

/** Returns the response headers with lower-cased names. Use method HEAD to skip the body. Never retries. */
export const headers = Effect.fn("Api.headers")(function* (
  request: Request,
): Effect.fn.Return<Readonly<Record<string, string>>, GitHubError, GitHub> {
  return (yield* raw(request)).headers;
});

/** Cache validators from an earlier response, sent back as `If-None-Match` and `If-Modified-Since`. */
export interface Validators {
  readonly etag?: string;
  readonly lastModified?: string;
}

/** A conditional GET's outcome. Both carry the response headers with lower-cased names, such as `x-poll-interval`. */
export type Conditional<A> = Data.TaggedEnum<{
  Modified: {
    readonly value: A;
    /** Validators for the next request; empty when the response sent none. */
    readonly validators: Validators;
    readonly headers: Readonly<Record<string, string>>;
  };
  NotModified: { readonly headers: Readonly<Record<string, string>> };
}>;

interface ConditionalDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: Conditional<this["A"]>;
}

export const Conditional = Data.taggedEnum<ConditionalDefinition>();

/**
 * A REST GET that sends the validators from an earlier response. GitHub answers
 * 304 when nothing changed, which costs no primary rate limit. Decodes the body
 * only on a 200. Never retries.
 */
export const conditional = Effect.fn("Api.conditional")(function* <
  S extends Schema.Constraint,
>(
  request: Omit<PageRequest, "method">,
  schema: S,
  validators: Validators = {},
): Effect.fn.Return<
  Conditional<S["Type"]>,
  GitHubError,
  GitHub | S["DecodingServices"]
> {
  const response = yield* raw({
    ...request,
    method: "GET",
    headers: {
      ...request.headers,
      ...(validators.etag !== undefined && {
        "If-None-Match": validators.etag,
      }),
      ...(validators.lastModified !== undefined && {
        "If-Modified-Since": validators.lastModified,
      }),
    },
  });

  if (response.status === 304)
    return Conditional.NotModified({ headers: response.headers });

  const value = yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
    response.text,
  ).pipe(Effect.mapError((cause) => new GitHubDecodeError({ cause })));

  return Conditional.Modified({
    value,
    validators: {
      ...(response.headers.etag !== undefined && {
        etag: response.headers.etag,
      }),
      ...(response.headers["last-modified"] !== undefined && {
        lastModified: response.headers["last-modified"],
      }),
    },
    headers: response.headers,
  });
});

/** Decodes one JSON response. Request validation failures are GitHubInvalidOptionsError and body failures GitHubDecodeError; requests never retry. */
export const json = Effect.fn("Api.json")(function* <
  S extends Schema.Constraint,
>(
  request: Request,
  schema: S,
): Effect.fn.Return<S["Type"], GitHubError, GitHub | S["DecodingServices"]> {
  const github = yield* GitHub;

  return yield* github.rest(yield* prepare(request), schema);
});

/** Fetches REST GET pages, following `Link: rel="next"`. The schema describes each page, preserving envelopes. Never retries. */
export const pages = Effect.fn("Api.pages")(function* <
  S extends Schema.Constraint,
>(
  request: PageRequest,
  schema: S,
): Effect.fn.Return<
  ReadonlyArray<S["Type"]>,
  GitHubError,
  GitHub | S["DecodingServices"]
> {
  yield* Schema.decodeEffect(pageRequestSchema)(request).pipe(
    Effect.mapError((cause) => new GitHubInvalidOptionsError({ cause })),
  );
  const github = yield* GitHub;

  return yield* Stream.runCollect(github.restPages(request, schema));
});

/** Streams REST GET pages as they arrive, following `Link: rel="next"`. Never retries. */
export const pageStream = <S extends Schema.Constraint>(
  request: PageRequest,
  schema: S,
): Stream.Stream<S["Type"], GitHubError, GitHub | S["DecodingServices"]> =>
  Stream.unwrap(
    Effect.gen(function* () {
      yield* Schema.decodeEffect(pageRequestSchema)(request).pipe(
        Effect.mapError((cause) => new GitHubInvalidOptionsError({ cause })),
      );
      const github = yield* GitHub;

      return github.restPages(request, schema);
    }),
  );
