import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPath, restRequest } from "./internal.js";

/** An Actions variable as `gh variable list` and `gh variable get` return it. */
export const Variable = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  /** Empty for repository and environment variables. */
  visibility: Schema.String,
  numSelectedRepos: Schema.Int,
  selectedReposURL: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export interface Variable extends Schema.Schema.Type<typeof Variable> {}

/**
 * Where a variable lives: a repository, or one of its environments or an
 * organisation. Give `repo` (with `environment` for an environment variable)
 * or `organization`.
 */
export interface Level {
  readonly repo?: string;
  readonly environment?: string;
  readonly organization?: string;
}

const variablesRequest = Effect.fn("Variable.variablesRequest")(function* (
  level: Level,
  rest: string,
  request: Omit<Api.Request, "endpoint" | "hostname">,
): Effect.fn.Return<Api.Request, GitHubInvalidOptionsError> {
  const suffix = rest === "" ? "variables" : `variables/${rest}`;

  if (level.organization !== undefined)
    return {
      ...request,
      endpoint: `orgs/${level.organization}/actions/${suffix}`,
    };

  if (level.repo !== undefined) {
    const { path, hostname } = repoPath(level.repo);

    return restRequest(
      {
        ...request,
        endpoint:
          level.environment === undefined
            ? `${path}/actions/${suffix}`
            : `${path}/environments/${encodeURIComponent(level.environment)}/${suffix}`,
      },
      hostname,
    );
  }

  return yield* new GitHubInvalidOptionsError({
    cause: new Error("A variable needs a repo or organization"),
  });
});

const RestVariable = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  visibility: Schema.optionalKey(Schema.String),
  selected_repositories_url: Schema.optionalKey(Schema.String),
});

const RepositoryCount = Schema.Struct({ total_count: Schema.Int });

const toVariable = Effect.fn("Variable.toVariable")(function* (
  level: Level,
  variable: typeof RestVariable.Type,
): Effect.fn.Return<Variable, GitHubError, GitHub> {
  const count =
    variable.visibility === "selected"
      ? (yield* Api.json(
          yield* variablesRequest(
            level,
            `${encodeURIComponent(variable.name)}/repositories`,
            { method: "GET", query: { per_page: 1 } },
          ),
          RepositoryCount,
        )).total_count
      : 0;

  return {
    name: variable.name,
    value: variable.value,
    visibility: variable.visibility ?? "",
    numSelectedRepos: count,
    selectedReposURL: variable.selected_repositories_url ?? "",
    createdAt: variable.created_at,
    updatedAt: variable.updated_at,
  };
});

/** List variables at a level. */
export const list = Effect.fn("Variable.list")(function* (
  input: Level,
): Effect.fn.Return<ReadonlyArray<Variable>, GitHubError, GitHub> {
  const { endpoint, hostname } = yield* variablesRequest(input, "", {
    method: "GET",
  });

  const pages = yield* Api.pages(
    {
      endpoint,
      method: "GET",
      query: { per_page: 30 },
      ...(hostname !== undefined && { hostname }),
    },
    Schema.Struct({ variables: Schema.Array(RestVariable) }),
  );

  return yield* Effect.forEach(
    pages.flatMap((page) => page.variables),
    (variable) => toVariable(input, variable),
  );
});

/** Read one variable. */
export const get = Effect.fn("Variable.get")(function* (
  input: Level & { readonly name: string },
): Effect.fn.Return<Variable, GitHubError, GitHub> {
  return yield* toVariable(
    input,
    yield* Api.json(
      yield* variablesRequest(input, encodeURIComponent(input.name), {
        method: "GET",
      }),
      RestVariable,
    ),
  );
});

/** Input for {@link set}. */
export interface SetInput extends Level {
  readonly name: string;
  readonly value: string;
  /** Organisation variable visibility, `private` by default. */
  readonly visibility?: "all" | "private" | "selected";
  /** Repositories that can access an organisation variable, as `OWNER/REPO` or names in the organisation. */
  readonly repos?: ReadonlyArray<string>;
}

/** Create or update a variable. */
export const set = Effect.fn("Variable.set")(function* (
  input: SetInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const organization = input.organization;

  const visibility =
    organization === undefined
      ? {}
      : {
          visibility: input.visibility ?? "private",
          ...(input.repos !== undefined && {
            selected_repository_ids: yield* Effect.forEach(
              input.repos,
              (name) =>
                Api.json(
                  {
                    endpoint: `repos/${name.includes("/") ? name : `${organization}/${name}`}`,
                    method: "GET",
                  },
                  Schema.Struct({ id: Schema.Int }),
                ).pipe(Effect.map((repository) => repository.id)),
            ),
          }),
        };

  yield* Api.empty(
    yield* variablesRequest(input, "", {
      method: "POST",
      body: { name: input.name, value: input.value, ...visibility },
    }),
  ).pipe(
    Effect.catchTag(
      "GitHubHttpError",
      Effect.fn("Variable.update")(function* (error) {
        if (error.status !== 409) return yield* error;

        yield* Api.empty(
          yield* variablesRequest(input, encodeURIComponent(input.name), {
            method: "PATCH",
            body: { name: input.name, value: input.value, ...visibility },
          }),
        );
      }),
    ),
  );
});

/** Delete a variable. */
export const remove = Effect.fn("Variable.remove")(function* (
  input: Level & { readonly name: string },
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    yield* variablesRequest(input, encodeURIComponent(input.name), {
      method: "DELETE",
    }),
  );
});
