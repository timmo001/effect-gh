import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  GitHubDecodeError,
  GitHubFileError,
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubInvalidOptionsError,
  GitHubNetworkError,
  GitHubTimeoutError,
  GraphQLErrorEntry,
  type GitHubError,
  type RateLimitHeaders,
} from "./errors.js";
import { retryTransient } from "./transient.js";

/** The HTTP methods a REST request can use. */
export const Method = Schema.Literals([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "TRACE",
]);

/** An HTTP method a REST request can use. */
export type Method = typeof Method.Type;

/** A single query string value. */
export type QueryValue = string | number | boolean;

/** A REST request. `endpoint` is a path under the API root, such as `repos/owner/name/issues`. */
export interface RestRequest {
  readonly method: Method;
  /** A path under the API root, or an absolute URL on the layer's host. */
  readonly endpoint: string;
  /**
   * The host the request is for, where `github.com` means the layer's own API
   * root. The layer only sends to its own host, so any other fails with
   * GitHubInvalidOptionsError.
   */
  readonly hostname?: string;
  readonly query?: Readonly<
    Record<string, QueryValue | ReadonlyArray<QueryValue>>
  >;
  readonly headers?: Readonly<Record<string, string>>;
  /** JSON body. */
  readonly body?: Schema.Json;
}

/** A successful (2xx, or 304 for conditional requests) response before decoding. */
export interface RestResponse {
  readonly status: number;
  /** Header names are lower-cased. */
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

/** The quota GitHub last reported for one rate-limit resource. */
export const RateLimitSnapshot = Schema.Struct({
  limit: Schema.Int,
  used: Schema.Int,
  remaining: Schema.Int,
  /** Reset time in epoch seconds. */
  reset: Schema.Int,
});

export interface RateLimitSnapshot extends Schema.Schema.Type<
  typeof RateLimitSnapshot
> {}

/** Options for a GraphQL query or mutation. */
export interface GraphQLOptions {
  /** The host the query is for, which must be the layer's own. */
  readonly hostname?: string;
}

/** A file to upload as a user attachment. */
export interface UploadInput {
  /** The numeric id of the repository the post lives in. */
  readonly repositoryId: number;
  /** Local file to upload. */
  readonly path: string;
  /** The file's bytes, when already read: `path` then only gives its name. */
  readonly bytes?: Uint8Array;
  readonly contentType: string;
}

/** The operations of the {@link GitHub} service. */
export interface Interface {
  /** Sends a request and returns the response undecoded. Never retries. */
  readonly send: (
    request: RestRequest,
  ) => Effect.Effect<RestResponse, GitHubError>;
  /** Sends a request and decodes the JSON response body. Never retries. */
  readonly rest: <S extends Schema.Constraint>(
    request: RestRequest,
    schema: S,
  ) => Effect.Effect<S["Type"], GitHubError, S["DecodingServices"]>;
  /**
   * Follows `Link: rel="next"` from a GET and emits each decoded page. The
   * schema describes one page, so envelopes such as `{ workflow_runs }` work.
   */
  readonly restPages: <S extends Schema.Constraint>(
    request: RestRequest,
    page: S,
  ) => Stream.Stream<S["Type"], GitHubError, S["DecodingServices"]>;
  /** Runs a query or mutation and decodes `data`. A response with `errors` fails with GitHubGraphQLError. */
  readonly graphql: <S extends Schema.Constraint>(
    query: string,
    variables: Readonly<Record<string, Schema.Json>>,
    schema: S,
    options?: GraphQLOptions,
  ) => Effect.Effect<S["Type"], GitHubError, S["DecodingServices"]>;
  /**
   * Uploads a file as a user attachment and returns its URL for use in Markdown.
   * github.com only.
   */
  readonly upload: (input: UploadInput) => Effect.Effect<string, GitHubError>;
  /** The quota of a rate-limit resource as of the last response that reported it. */
  readonly rateLimit: (
    resource: string,
  ) => Effect.Effect<Option.Option<RateLimitSnapshot>>;
}

/** The GitHub API client service, provided by {@link layer} or {@link layerHttpClient}. */
export class GitHub extends Context.Service<GitHub, Interface>()(
  "@timmo001/effect-gh/GitHub",
) {
  /** Retries transient failures, waiting out rate limits. See {@link retryTransient}. */
  static readonly retryTransient = retryTransient;
}

/** Configuration for the {@link GitHub} layer. */
export interface LayerOptions {
  /** Only sent to one host: github.com, or `baseUrl`'s. */
  readonly token: Redacted.Redacted;
  /** REST API root. Defaults to `https://api.github.com`; Enterprise Server uses `https://HOST/api/v3`. */
  readonly baseUrl?: string;
  readonly userAgent?: string;
  /** Per-request limit, covering headers and body. None by default. */
  readonly timeout?: Duration.Input;
}

const defaultBaseUrl = "https://api.github.com";
const uploadsUrl = "https://uploads.github.com/user-attachments/assets";

// github.com serves its site, API and uploads from separate hosts.
const githubHosts = new Set([
  "github.com",
  "api.github.com",
  "uploads.github.com",
]);

const tokenHost = (url: URL) =>
  githubHosts.has(url.host) ? "github.com" : url.host;

type UrlName = "baseUrl" | "request URL";

// The runtime's own parse error carries the whole address, so it is never used.
const parseUrl = (value: string, name: UrlName) => {
  if (!URL.canParse(value)) throw new Error(`The ${name} is not a valid URL.`);

  return new URL(value);
};

const requireWebUrl = (url: URL, name: UrlName) => {
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`The ${name} must use http or https.`);

  if (url.username !== "" || url.password !== "")
    throw new Error(`The ${name} must not have a username or password.`);
};

/**
 * `target` parsed, once it is known to be on the host the layer's token is for,
 * to keep the https of the layer's own root, and to be http or https without
 * userinfo, as the root must be too.
 */
const tokenUrl = (target: string, baseUrl: string) =>
  Effect.try({
    try: () => {
      const root = parseUrl(baseUrl, "baseUrl");

      requireWebUrl(root, "baseUrl");

      const url = parseUrl(target, "request URL");
      const owner = tokenHost(root);

      if (tokenHost(url) !== owner)
        throw new Error(
          `Refused to send a request to ${url.host}: this layer's token is for ${owner}. Build another layer for another host.`,
        );

      if (root.protocol === "https:" && url.protocol !== "https:")
        throw new Error(
          `Refused to send a request to ${url.host} without https: this layer's token is for ${owner}.`,
        );

      requireWebUrl(url, "request URL");

      return url.href;
    },
    catch: (cause) => new GitHubInvalidOptionsError({ cause }),
  });

const apiRoot = (hostname: string | undefined, baseUrl: string) =>
  hostname === undefined || hostname === "github.com"
    ? baseUrl
    : `https://${hostname}/api/v3`;

const graphqlUrl = (root: string) =>
  root.replace(/\/+$/, "").endsWith("/api/v3")
    ? `${root.replace(/\/+$/, "").slice(0, -"/v3".length)}/graphql`
    : `${root.replace(/\/+$/, "")}/graphql`;

const buildUrl = (request: RestRequest, baseUrl: string) => {
  // Checked first, so a failure below is the request's.
  parseUrl(baseUrl, "baseUrl");

  const url = parseUrl(
    /^https?:\/\//.test(request.endpoint)
      ? request.endpoint
      : `${apiRoot(request.hostname, baseUrl).replace(/\/+$/, "")}/${request.endpoint.replace(/^\/+/, "")}`,
    "request URL",
  );

  for (const [key, value] of Object.entries(request.query ?? {}))
    for (const item of Array.isArray(value) ? value : [value])
      url.searchParams.append(key, String(item));

  return url.toString();
};

const numberHeader = (
  headers: Readonly<Record<string, string>>,
  name: string,
) => {
  const raw = headers[name];

  if (raw === undefined) return undefined;
  const value = Number(raw);

  return Number.isFinite(value) ? value : undefined;
};

/**
 * The URL in a `Link` header's `rel="next"` entry, which is how GitHub pages
 * REST lists. Parsed here rather than with `HttpClientResponse.link`, which
 * Effect 4.1.0 doesn't have and the peer range still allows.
 */
export const nextLink = (
  headers: Readonly<Record<string, string>>,
): Option.Option<string> => {
  for (const entry of (headers["link"] ?? "").split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?([^";]+)"?/.exec(entry);

    if (
      match?.[1] !== undefined &&
      match[2]?.trim().split(/\s+/).includes("next") === true
    )
      return Option.some(match[1]);
  }

  return Option.none();
};

/** The `x-ratelimit-remaining` and `x-ratelimit-reset` headers, when both are present. */
export const rateLimitHeaders = (
  headers: Readonly<Record<string, string>>,
): RateLimitHeaders | null => {
  const remaining = numberHeader(headers, "x-ratelimit-remaining");
  const reset = numberHeader(headers, "x-ratelimit-reset");

  return remaining === undefined || reset === undefined
    ? null
    : { remaining, reset };
};

const snapshotOf = (
  headers: Readonly<Record<string, string>>,
): RateLimitSnapshot | undefined => {
  const limit = numberHeader(headers, "x-ratelimit-limit");
  const remaining = numberHeader(headers, "x-ratelimit-remaining");
  const reset = numberHeader(headers, "x-ratelimit-reset");

  if (limit === undefined || remaining === undefined || reset === undefined)
    return undefined;

  return {
    limit,
    remaining,
    reset,
    used: numberHeader(headers, "x-ratelimit-used") ?? limit - remaining,
  };
};

const errorBody = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    documentation_url: Schema.optionalKey(Schema.String),
  }),
);

const failure = (
  method: string,
  url: string,
  response: RestResponse,
  message?: string,
) => {
  const body = Schema.decodeUnknownOption(errorBody)(response.text);

  return new GitHubHttpError({
    status: response.status,
    method,
    url,
    message:
      message ??
      Option.flatMapNullishOr(body, (parsed) => parsed.message).pipe(
        Option.getOrElse(() => response.text.slice(0, 500)),
      ),
    documentationUrl: Option.flatMapNullishOr(
      body,
      (parsed) => parsed.documentation_url,
    ).pipe(Option.getOrNull),
    retryAfter: numberHeader(response.headers, "retry-after") ?? null,
    rateLimit: rateLimitHeaders(response.headers),
  });
};

const decodeJson = <S extends Schema.Constraint>(schema: S, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new GitHubDecodeError({ cause })),
  );

const envelope = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.optionalKey(Schema.Unknown),
    errors: Schema.optionalKey(Schema.Array(GraphQLErrorEntry)),
  }),
);

/**
 * The GitHub service over an `HttpClient`, which tests can stub. Uploads read
 * local files through the `FileSystem` service.
 */
export const layerHttpClient = (
  options: LayerOptions,
): Layer.Layer<GitHub, never, HttpClient.HttpClient | FileSystem.FileSystem> =>
  Layer.effect(
    GitHub,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseUrl = options.baseUrl ?? defaultBaseUrl;

      const limits = yield* Ref.make<
        Readonly<Record<string, RateLimitSnapshot>>
      >({});

      const baseHeaders = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": options.userAgent ?? "@timmo001/effect-gh",
      };

      // The only place the token is added to a request, after its host is checked.
      const transport = Effect.fnUntraced(function* (
        request: HttpClientRequest.HttpClientRequest,
      ) {
        const url = yield* tokenUrl(request.url, baseUrl);

        // Bun sends a Host header as given, beside the token.
        if (request.headers["host"] !== undefined)
          return yield* new GitHubInvalidOptionsError({
            cause: new Error(
              "Refused to send a request with its own Host header: the URL alone names the host.",
            ),
          });

        const response = yield* client
          .execute(
            request.pipe(
              HttpClientRequest.setUrl(url),
              HttpClientRequest.bearerToken(Redacted.value(options.token)),
            ),
          )
          .pipe(Effect.mapError((cause) => new GitHubNetworkError({ cause })));

        const text = yield* response.text.pipe(
          Effect.mapError((cause) => new GitHubNetworkError({ cause })),
        );

        const headers: Record<string, string> = {};

        for (const [name, value] of Object.entries(response.headers))
          if (Predicate.isString(value)) headers[name.toLowerCase()] = value;

        const snapshot = snapshotOf(headers);

        if (snapshot !== undefined)
          yield* Ref.update(limits, (current) => ({
            ...current,
            [headers["x-ratelimit-resource"] ?? "core"]: snapshot,
          }));

        return { response, result: { status: response.status, headers, text } };
      });

      const timeout = options.timeout;

      const limited = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        timeout === undefined
          ? effect
          : effect.pipe(
              Effect.timeoutOrElse({
                duration: timeout,
                orElse: () =>
                  Effect.fail(
                    new GitHubTimeoutError({
                      timeoutMs: Duration.toMillis(timeout),
                    }),
                  ),
              }),
            );

      const send: Interface["send"] = (request) =>
        Effect.gen(function* () {
          const url = yield* Effect.try({
            try: () => buildUrl(request, baseUrl),
            catch: (cause) => new GitHubInvalidOptionsError({ cause }),
          });

          const headers = {
            ...baseHeaders,
            ...Object.fromEntries(
              Object.entries(request.headers ?? {}).map(([name, value]) => [
                name.toLowerCase(),
                value,
              ]),
            ),
          };

          const base = HttpClientRequest.make(request.method)(url, { headers });

          const http =
            request.body === undefined
              ? base
              : HttpClientRequest.bodyJsonUnsafe(base, request.body);

          const { result } = yield* transport(http);

          if (
            (result.status >= 200 && result.status < 300) ||
            result.status === 304
          )
            return result;

          return yield* failure(request.method, url, result);
        }).pipe(limited, Effect.withSpan("GitHub.send"));

      const rest = Effect.fn("GitHub.rest")(function* <
        S extends Schema.Constraint,
      >(request: RestRequest, schema: S) {
        const response = yield* send(request);

        return yield* decodeJson(schema, response.text);
      });

      const restPages: Interface["restPages"] = (request, page) =>
        Stream.paginate(request, (current) =>
          Effect.gen(function* () {
            const url = yield* Effect.try({
              try: () => buildUrl(current, baseUrl),
              catch: (cause) => new GitHubInvalidOptionsError({ cause }),
            });

            const { result } = yield* transport(
              HttpClientRequest.get(url, {
                headers: {
                  ...baseHeaders,
                  ...current.headers,
                },
              }),
            );

            if (result.status < 200 || result.status >= 300)
              return yield* failure("GET", url, result);

            const value = yield* decodeJson(page, result.text);

            const next = nextLink(result.headers).pipe(
              Option.map((target): RestRequest => ({
                method: "GET",
                endpoint: target,
                ...(current.hostname !== undefined && {
                  hostname: current.hostname,
                }),
                ...(current.headers !== undefined && {
                  headers: current.headers,
                }),
              })),
            );

            return [[value], next] as const;
          }).pipe(limited),
        );

      const graphql: Interface["graphql"] = (
        query,
        variables,
        schema,
        graphqlOptions,
      ) =>
        Effect.gen(function* () {
          const root = apiRoot(graphqlOptions?.hostname, baseUrl);
          const url = graphqlUrl(root);

          const body = yield* Schema.decodeUnknownEffect(Schema.Json)({
            query,
            variables,
          }).pipe(
            Effect.mapError(
              (cause) => new GitHubInvalidOptionsError({ cause }),
            ),
          );

          const { result } = yield* transport(
            HttpClientRequest.post(url, { headers: baseHeaders }).pipe(
              HttpClientRequest.bodyJsonUnsafe(body),
            ),
          );

          const parsed = yield* Schema.decodeEffect(envelope)(result.text).pipe(
            Effect.mapError((cause) =>
              result.status >= 200 && result.status < 300
                ? new GitHubDecodeError({ cause })
                : failure("POST", url, result),
            ),
          );

          if (parsed.errors !== undefined && parsed.errors.length > 0)
            return yield* new GitHubGraphQLError({ errors: parsed.errors });

          if (result.status < 200 || result.status >= 300)
            return yield* failure("POST", url, result);

          return yield* Schema.decodeUnknownEffect(schema)(parsed.data).pipe(
            Effect.mapError((cause) => new GitHubDecodeError({ cause })),
          );
        }).pipe(limited, Effect.withSpan("GitHub.graphql"));

      const upload: Interface["upload"] = (input) =>
        Effect.gen(function* () {
          const bytes =
            input.bytes ??
            (yield* fileSystem
              .readFile(input.path)
              .pipe(
                Effect.mapError(
                  (cause) => new GitHubFileError({ path: input.path, cause }),
                ),
              ));

          const name = input.path.split(/[\\/]/).at(-1) ?? input.path;

          const url = `${uploadsUrl}?${new URLSearchParams({
            name,
            content_type: input.contentType,
            repository_id: String(input.repositoryId),
          }).toString()}`;

          const { result } = yield* transport(
            HttpClientRequest.post(url, {
              headers: {
                ...baseHeaders,
                "content-type": "application/octet-stream",
              },
            }).pipe(HttpClientRequest.bodyUint8Array(bytes)),
          );

          if (result.status === 404)
            return yield* failure(
              "POST",
              url,
              result,
              `This token can't write to repository ${input.repositoryId}, so it can't upload attachments there.`,
            );

          if (result.status < 200 || result.status >= 300)
            return yield* failure("POST", url, result);

          return (yield* decodeJson(
            Schema.Struct({ url: Schema.String }),
            result.text,
          )).url;
        }).pipe(limited, Effect.withSpan("GitHub.upload"));

      const rateLimit: Interface["rateLimit"] = (resource) =>
        Ref.get(limits).pipe(
          Effect.map((current) => Option.fromNullishOr(current[resource])),
        );

      return GitHub.of({ send, rest, restPages, graphql, upload, rateLimit });
    }),
  );

/**
 * The GitHub service with `fetch` as its transport, for Bun, Node and plugins.
 * Provide a `FileSystem`, such as `NodeServices.layer`, for uploads.
 */
export const layer = (
  options: LayerOptions,
): Layer.Layer<GitHub, never, FileSystem.FileSystem> =>
  layerHttpClient(options).pipe(Layer.provide(FetchHttpClient.layer));
