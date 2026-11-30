import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";

/** Input for {@link add}: the armored public key text. */
export interface AddInput {
  readonly key: string;
  readonly title?: string;
}

/** Add a GPG key to your account. */
export const add = Effect.fn("GpgKey.add")(function* (
  input: AddInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty({
    endpoint: "user/gpg_keys",
    method: "POST",
    body: {
      armored_public_key: input.key,
      ...(input.title !== undefined && { name: input.title }),
    },
  });
});

/** A GPG key on your account. */
export const GpgKey = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  keyId: Schema.String,
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
});

export interface GpgKey extends Schema.Schema.Type<typeof GpgKey> {}

const RestGpgKey = Schema.Struct({
  id: Schema.Int,
  name: Schema.NullOr(Schema.String),
  key_id: Schema.String,
  created_at: Schema.String,
  expires_at: Schema.NullOr(Schema.String),
});

/** Your GPG keys. */
export const list = Effect.fn("GpgKey.list")(function* (): Effect.fn.Return<
  ReadonlyArray<GpgKey>,
  GitHubError,
  GitHub
> {
  const pages = yield* Api.pages(
    { endpoint: "user/gpg_keys", method: "GET", query: { per_page: 100 } },
    Schema.Array(RestGpgKey),
  );

  return pages.flat().map((key) => ({
    id: key.id,
    title: key.name ?? "",
    keyId: key.key_id,
    createdAt: key.created_at,
    expiresAt: key.expires_at,
  }));
});

/** Delete a GPG key by key ID. */
export const remove = Effect.fn("GpgKey.remove")(function* (
  keyId: string,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const key = (yield* list()).find(
    (candidate) => candidate.keyId.toLowerCase() === keyId.toLowerCase(),
  );

  if (key === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(`No GPG key with key ID ${keyId}`),
    });

  yield* Api.empty({ endpoint: `user/gpg_keys/${key.id}`, method: "DELETE" });
});
