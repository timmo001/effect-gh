import { Schema } from "effect";

/** The rate-limit headers of a response, when it carried them. */
export const RateLimitHeaders = Schema.Struct({
  remaining: Schema.Int,
  /** Reset time in epoch seconds. */
  reset: Schema.Int,
});

export interface RateLimitHeaders extends Schema.Schema.Type<
  typeof RateLimitHeaders
> {}

/** GitHub answered with a non-success status. */
export class GitHubHttpError extends Schema.TaggedError<GitHubHttpError>()(
  "GitHubHttpError",
  {
    status: Schema.Int,
    method: Schema.String,
    url: Schema.String,
    message: Schema.String,
    documentationUrl: Schema.NullOr(Schema.String),
    /** Seconds from the `retry-after` header. */
    retryAfter: Schema.NullOr(Schema.Finite),
    rateLimit: Schema.NullOr(RateLimitHeaders),
  },
) {}

/** One entry of a GraphQL response's `errors`. */
export const GraphQLErrorEntry = Schema.Struct({
  message: Schema.String,
  type: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(
    Schema.Array(Schema.Union([Schema.String, Schema.Int])),
  ),
});

export interface GraphQLErrorEntry extends Schema.Schema.Type<
  typeof GraphQLErrorEntry
> {}

/** The GraphQL response carried `errors`, such as NOT_FOUND. */
export class GitHubGraphQLError extends Schema.TaggedError<GitHubGraphQLError>()(
  "GitHubGraphQLError",
  { errors: Schema.Array(GraphQLErrorEntry) },
) {}

/** The request never produced a response: DNS, TLS, connection or abort failures. */
export class GitHubNetworkError extends Schema.TaggedError<GitHubNetworkError>()(
  "GitHubNetworkError",
  { cause: Schema.Defect() },
) {}

/** A request took longer than the layer's timeout. */
export class GitHubTimeoutError extends Schema.TaggedError<GitHubTimeoutError>()(
  "GitHubTimeoutError",
  { timeoutMs: Schema.Finite },
) {}

/** A response could not be decoded, for example when it did not match the schema. */
export class GitHubDecodeError extends Schema.TaggedError<GitHubDecodeError>()(
  "GitHubDecodeError",
  { cause: Schema.Defect() },
) {}

/** Operation options failed schema validation before any request was sent. */
export class GitHubInvalidOptionsError extends Schema.TaggedError<GitHubInvalidOptionsError>()(
  "GitHubInvalidOptionsError",
  { cause: Schema.Defect() },
) {}

/** A local file for an upload could not be read. */
export class GitHubFileError extends Schema.TaggedError<GitHubFileError>()(
  "GitHubFileError",
  { path: Schema.String, cause: Schema.Defect() },
) {}

/** Every error the {@link GitHub} service can fail with. */
export type GitHubError =
  | GitHubHttpError
  | GitHubGraphQLError
  | GitHubNetworkError
  | GitHubFileError
  | GitHubTimeoutError
  | GitHubDecodeError
  | GitHubInvalidOptionsError;
