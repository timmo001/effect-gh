import { Effect, Predicate, Schema, SchemaTransformation } from "effect";
import type * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type * as Graphql from "./graphql.js";

export const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));

/** [HOST/]OWNER/REPO, refusing option-like and empty values. */
export const repository = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-zA-Z0-9.-]+(?::[0-9]+)?\/)?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/,
  ),
);

export const decodeOptions = Effect.fn("decodeOptions")(function* <
  S extends Schema.Constraint,
>(schema: S, input: S["Type"]) {
  return yield* Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError((cause) => new GitHubInvalidOptionsError({ cause })),
  );
});

/** A decoded [HOST/]OWNER/REPO split into its parts. */
export interface RepositoryParts {
  readonly owner: string;
  readonly name: string;
  readonly hostname?: string;
}

export const splitRepository = (repo: string): RepositoryParts => {
  const parts = repo.split("/");
  const [owner = "", name = ""] = parts.slice(-2);
  const hostname = parts.length === 3 ? parts[0] : undefined;

  return hostname === undefined ? { owner, name } : { owner, name, hostname };
};

/** GraphQL query options for an optional Enterprise Server host. */
export const onHost = (hostname: string | undefined): Graphql.QueryOptions =>
  hostname === undefined ? {} : { hostname };

/** A REST request for an optional Enterprise Server host. */
export const restRequest = (
  request: Api.Request,
  hostname: string | undefined,
): Api.Request => (hostname === undefined ? request : { ...request, hostname });

/** `repos/OWNER/NAME` for a [HOST/]OWNER/REPO, with the host split out. */
export const repoPath = (repo: string) => {
  const { owner, name, hostname } = splitRepository(repo);

  return { path: `repos/${owner}/${name}`, owner, name, hostname };
};

/**
 * A REST request under `repos/OWNER/NAME`. `rest` is the part after the
 * repository, such as `issues/3/comments`.
 */
export const repoRequest = (
  repo: string,
  rest: string,
  request: Omit<Api.Request, "endpoint" | "hostname">,
): Api.Request => {
  const { path, hostname } = repoPath(repo);

  return restRequest(
    {
      ...request,
      endpoint: rest === "" ? path : `${path}/${rest}`,
    },
    hostname,
  );
};

/** An issue, pull request or discussion by number or by URL. */
export type Reference = number | string;

export interface ResolvedReference extends RepositoryParts {
  readonly number: number;
  /** `[HOST/]OWNER/NAME` of the reference. */
  readonly repo: string;
}

const urlReference =
  /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/(?:issues|pull|discussions)\/(\d+)(?:[/?#].*)?$/;

/**
 * Resolves a number (against `repo`) or an issue, pull request or discussion
 * URL (which names its own repository) to a repository and number.
 */
export const resolveReference = Effect.fn("resolveReference")(function* (
  reference: Reference,
  repo: string | undefined,
): Effect.fn.Return<ResolvedReference, GitHubInvalidOptionsError> {
  const fail = (message: string) =>
    new GitHubInvalidOptionsError({ cause: new Error(message) });

  if (Predicate.isString(reference)) {
    const match = urlReference.exec(reference);

    if (match !== null) {
      const [, host = "", owner = "", name = "", number = ""] = match;
      const hostname = host === "github.com" ? undefined : host;

      return {
        owner,
        name,
        number: Number(number),
        repo:
          hostname === undefined
            ? `${owner}/${name}`
            : `${host}/${owner}/${name}`,
        ...(hostname !== undefined && { hostname }),
      };
    }

    if (!/^\d+$/.test(reference))
      return yield* fail(`Not an issue number or URL: ${reference}`);
  }

  const number = Number(reference);

  if (!Number.isInteger(number) || number <= 0)
    return yield* fail(`Not a positive issue number: ${String(reference)}`);

  if (repo === undefined)
    return yield* fail(`A number needs a repository: ${String(reference)}`);

  return { ...splitRepository(repo), number, repo };
});

/** A paged REST GET under `repos/OWNER/NAME`, 100 items a page. */
export const repoPages = (
  repo: string,
  rest: string,
  query: Api.PageRequest["query"] = {},
): Api.PageRequest => {
  const { path, hostname } = repoPath(repo);

  return {
    endpoint: rest === "" ? path : `${path}/${rest}`,
    method: "GET",
    query: { per_page: 100, ...query },
    ...(hostname !== undefined && { hostname }),
  };
};

export const Author = Schema.NullOr(Schema.Struct({ login: Schema.String }));

/** The GraphQL selection of an actor: its login and whether it is a Bot. */
export const actorSelection = "{ login actorType: __typename }";

/**
 * An issue or pull request actor from GraphQL, which names a Bot `renovate`
 * where gh says `app/renovate`. Bots decode as gh's `app/` form. Comment and
 * review authors stay plain, as they do in gh.
 */
export const GraphqlActor = Schema.Struct({
  login: Schema.String,
  actorType: Schema.optionalKey(Schema.String),
}).pipe(
  Schema.decodeTo(
    Schema.Struct({ login: Schema.String }),
    SchemaTransformation.transform({
      decode: ({ login, actorType }) => ({
        login: actorType === "Bot" ? `app/${login}` : login,
      }),
      encode: ({ login }) => ({ login }),
    }),
  ),
);

/** A milestone as gh's `--json milestone` has it. */
export const Milestone = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  dueOn: Schema.NullOr(Schema.String),
});

export const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});

export const connection = <S extends Schema.Top>(node: S) =>
  Schema.Struct({ nodes: Schema.Array(node), pageInfo: PageInfo });

export interface Page<A> {
  readonly nodes: ReadonlyArray<A>;
  readonly pageInfo: typeof PageInfo.Type;
}

/** Follow a GraphQL connection's cursor until it ends or `limit` nodes are collected. */
export const collectPages = Effect.fnUntraced(function* <A, E, R>(
  page: (after: string | null) => Effect.Effect<Page<A>, E, R>,
  limit = Number.POSITIVE_INFINITY,
) {
  const items: Array<A> = [];
  let after: string | null = null;

  while (true) {
    const result: Page<A> = yield* page(after);
    items.push(...result.nodes);

    if (
      !result.pageInfo.hasNextPage ||
      result.pageInfo.endCursor === null ||
      items.length >= limit
    )
      return items.slice(0, limit);

    after = result.pageInfo.endCursor;
  }
});
