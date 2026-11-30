import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** A deploy key as `gh repo deploy-key list --json` returns it. */
export const DeployKey = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  key: Schema.String,
  readOnly: Schema.Boolean,
  createdAt: Schema.String,
});

export interface DeployKey extends Schema.Schema.Type<typeof DeployKey> {}

const RestDeployKey = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  key: Schema.String,
  read_only: Schema.Boolean,
  created_at: Schema.String,
});

/** Input for {@link add}. */
export interface AddInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** The public key text, such as `ssh-ed25519 AAAA...`. */
  readonly key: string;
  readonly title?: string;
  /** Allow write access for the key. */
  readonly allowWrite?: boolean;
}

/** Add a deploy key to a repository. */
export const add = Effect.fn("DeployKey.add")(function* (
  input: AddInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, "keys", {
      method: "POST",
      body: {
        key: input.key,
        read_only: input.allowWrite !== true,
        ...(input.title !== undefined && { title: input.title }),
      },
    }),
  );
});

/** Delete a deploy key. */
export const remove = Effect.fn("DeployKey.remove")(function* (input: {
  readonly repo: string;
  readonly id: number;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, `keys/${input.id}`, { method: "DELETE" }),
  );
});

/** Every deploy key on a repository. */
export const list = Effect.fn("DeployKey.list")(function* (input: {
  readonly repo: string;
}): Effect.fn.Return<ReadonlyArray<DeployKey>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    repoPages(input.repo, "keys"),
    Schema.Array(RestDeployKey),
  );

  return pages.flat().map((key) => ({
    id: key.id,
    title: key.title,
    key: key.key,
    readOnly: key.read_only,
    createdAt: key.created_at,
  }));
});
