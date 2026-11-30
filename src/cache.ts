import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** A GitHub Actions cache as `gh cache list` returns it. */
export const Item = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
  ref: Schema.String,
  version: Schema.String,
  sizeInBytes: Schema.Int,
  createdAt: Schema.String,
  lastAccessedAt: Schema.String,
});

export interface Item extends Schema.Schema.Type<typeof Item> {}

const RestPage = Schema.Struct({
  actions_caches: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      key: Schema.String,
      ref: Schema.String,
      version: Schema.String,
      size_in_bytes: Schema.Int,
      created_at: Schema.String,
      last_accessed_at: Schema.String,
    }),
  ),
});

/** Input for {@link list}. */
export interface ListInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** At most this many caches, 30 by default. */
  readonly limit?: number;
  /** Only caches whose key starts with this prefix. */
  readonly key?: string;
  /** `refs/heads/<branch>` or `refs/pull/<number>/merge`. */
  readonly ref?: string;
  /** `last_accessed_at` by default. */
  readonly sort?: "created_at" | "last_accessed_at" | "size_in_bytes";
  /** `desc` by default. */
  readonly order?: "asc" | "desc";
}

/** List a repository's Actions caches. */
export const list = Effect.fn("Cache.list")(function* (
  input: ListInput,
): Effect.fn.Return<ReadonlyArray<Item>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    repoPages(input.repo, "actions/caches", {
      sort: input.sort ?? "last_accessed_at",
      direction: input.order ?? "desc",
      ...(input.key !== undefined && { key: input.key }),
      ...(input.ref !== undefined && { ref: input.ref }),
    }),
    RestPage,
  );

  return pages
    .flatMap((page) => page.actions_caches)
    .slice(0, input.limit ?? 30)
    .map((cache) => ({
      id: cache.id,
      key: cache.key,
      ref: cache.ref,
      version: cache.version,
      sizeInBytes: cache.size_in_bytes,
      createdAt: cache.created_at,
      lastAccessedAt: cache.last_accessed_at,
    }));
});

/** Input for {@link remove}: one cache by ID, one by key, or every cache. */
export type RemoveInput =
  | { readonly repo: string; readonly id: number }
  | {
      readonly repo: string;
      readonly key: string;
      /** Only the cache with this key on this ref. */
      readonly ref?: string;
    }
  | {
      readonly repo: string;
      readonly all: true;
      /** Only the caches of this ref. */
      readonly ref?: string;
      /** Succeed instead of failing when there are no caches. */
      readonly succeedOnNoCaches?: boolean;
    };

/** Delete a cache by ID or key, or all caches with `all`. */
export const remove = Effect.fn("Cache.remove")(function* (
  input: RemoveInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  if ("id" in input) {
    yield* Api.empty(
      repoRequest(input.repo, `actions/caches/${input.id}`, {
        method: "DELETE",
      }),
    );

    return;
  }

  if ("key" in input) {
    yield* Api.empty(
      repoRequest(input.repo, "actions/caches", {
        method: "DELETE",
        query: {
          key: input.key,
          ...(input.ref !== undefined && { ref: input.ref }),
        },
      }),
    );

    return;
  }

  const caches = yield* list({
    repo: input.repo,
    limit: Number.POSITIVE_INFINITY,
    ...(input.ref !== undefined && { ref: input.ref }),
  });

  if (caches.length === 0 && !input.succeedOnNoCaches)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error("No caches to delete"),
    });

  for (const cache of caches) yield* remove({ repo: input.repo, id: cache.id });
});
