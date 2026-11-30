import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPath, restRequest } from "./internal.js";

/** A secret as `gh secret list` returns it. Names only; values are never readable. */
export const Item = Schema.Struct({
  name: Schema.String,
  /** Empty for repository, environment and user secrets without a visibility. */
  visibility: Schema.String,
  numSelectedRepos: Schema.Int,
  selectedReposURL: Schema.String,
  updatedAt: Schema.String,
});

export interface Item extends Schema.Schema.Type<typeof Item> {}

export type App = "actions" | "codespaces" | "dependabot";

/**
 * Where a secret lives: a repository, or one of its environments, an
 * organisation or the user. Give `repo` (with `environment` for an environment
 * secret), `organization`, or `user`. User secrets are Codespaces secrets.
 */
export interface Level {
  readonly repo?: string;
  readonly environment?: string;
  readonly organization?: string;
  readonly user?: boolean;
  /** `actions` by default. */
  readonly app?: App;
}

const secretsRequest = Effect.fn("Secret.secretsRequest")(function* (
  level: Level,
  rest: string,
  request: Omit<Api.Request, "endpoint" | "hostname">,
): Effect.fn.Return<Api.Request, GitHubInvalidOptionsError> {
  const app = level.app ?? "actions";
  const suffix = rest === "" ? "secrets" : `secrets/${rest}`;

  if (level.user === true)
    return { ...request, endpoint: `user/codespaces/${suffix}` };

  if (level.organization !== undefined)
    return {
      ...request,
      endpoint: `orgs/${level.organization}/${app}/${suffix}`,
    };

  if (level.repo !== undefined) {
    const { path, hostname } = repoPath(level.repo);

    return restRequest(
      {
        ...request,
        endpoint:
          level.environment === undefined
            ? `${path}/${app}/${suffix}`
            : `${path}/environments/${encodeURIComponent(level.environment)}/${suffix}`,
      },
      hostname,
    );
  }

  return yield* new GitHubInvalidOptionsError({
    cause: new Error("A secret needs a repo, organization or user"),
  });
});

const RestSecret = Schema.Struct({
  name: Schema.String,
  updated_at: Schema.String,
  visibility: Schema.optionalKey(Schema.String),
  selected_repositories_url: Schema.optionalKey(Schema.String),
});

const RestPage = Schema.Struct({ secrets: Schema.Array(RestSecret) });

const RepositoryCount = Schema.Struct({ total_count: Schema.Int });

/** List secret names at a level. */
export const list = Effect.fn("Secret.list")(function* (
  input: Level,
): Effect.fn.Return<ReadonlyArray<Item>, GitHubError, GitHub> {
  const { endpoint, hostname } = yield* secretsRequest(input, "", {
    method: "GET",
  });

  const pages = yield* Api.pages(
    {
      endpoint,
      method: "GET",
      query: { per_page: 100 },
      ...(hostname !== undefined && { hostname }),
    },
    RestPage,
  );

  return yield* Effect.forEach(
    pages.flatMap((page) => page.secrets),
    Effect.fn("Secret.toItem")(function* (secret) {
      const selected = secret.visibility === "selected";

      const count = selected
        ? (yield* Api.json(
            yield* secretsRequest(input, `${secret.name}/repositories`, {
              method: "GET",
              query: { per_page: 1 },
            }),
            RepositoryCount,
          )).total_count
        : 0;

      return {
        name: secret.name,
        visibility: secret.visibility ?? "",
        numSelectedRepos: count,
        selectedReposURL: secret.selected_repositories_url ?? "",
        updatedAt: secret.updated_at,
      };
    }),
  );
});

/** The public key to encrypt a secret's value with, as libsodium sealed-box input. */
export const PublicKey = Schema.Struct({
  keyId: Schema.String,
  /** Base64 Curve25519 public key. */
  key: Schema.String,
});

export interface PublicKey extends Schema.Schema.Type<typeof PublicKey> {}

const RestPublicKey = Schema.Struct({
  key_id: Schema.String,
  key: Schema.String,
});

/** The public key at a level, which a secret's value is encrypted with before it is set. */
export const publicKey = Effect.fn("Secret.publicKey")(function* (
  input: Level,
): Effect.fn.Return<PublicKey, GitHubError, GitHub> {
  const key = yield* Api.json(
    yield* secretsRequest(input, "public-key", { method: "GET" }),
    RestPublicKey,
  );

  return { keyId: key.key_id, key: key.key };
});

/** Delete a secret. */
export const remove = Effect.fn("Secret.remove")(function* (
  input: Level & { readonly name: string },
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    yield* secretsRequest(input, encodeURIComponent(input.name), {
      method: "DELETE",
    }),
  );
});
