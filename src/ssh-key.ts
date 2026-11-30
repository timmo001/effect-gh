import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";

/** Input for {@link add}: the public key text. */
export interface AddInput {
  readonly key: string;
  readonly title?: string;
  /** Use the key for `authentication` (the default) or commit `signing`. */
  readonly type?: "authentication" | "signing";
}

const endpoints = {
  authentication: "user/keys",
  signing: "user/ssh_signing_keys",
} as const;

/** Add an SSH key to your account. */
export const add = Effect.fn("SshKey.add")(function* (
  input: AddInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty({
    endpoint: endpoints[input.type ?? "authentication"],
    method: "POST",
    body: {
      key: input.key,
      ...(input.title !== undefined && { title: input.title }),
    },
  });
});

/** Delete an SSH key by ID, whether it authenticates or signs. */
export const remove = Effect.fn("SshKey.remove")(function* (
  id: string,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const key = encodeURIComponent(id);

  yield* Api.empty({
    endpoint: `${endpoints.authentication}/${key}`,
    method: "DELETE",
  }).pipe(
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 404
        ? Api.empty({
            endpoint: `${endpoints.signing}/${key}`,
            method: "DELETE",
          })
        : Effect.fail(error),
    ),
  );
});

/** An SSH key on your account. */
export const SshKey = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
  title: Schema.String,
  type: Schema.Literals(["authentication", "signing"]),
  createdAt: Schema.String,
});

export interface SshKey extends Schema.Schema.Type<typeof SshKey> {}

const RestSshKey = Schema.Struct({
  id: Schema.Int,
  key: Schema.String,
  title: Schema.String,
  created_at: Schema.optionalKey(Schema.String),
});

const listType = Effect.fn("SshKey.listType")(function* (
  type: SshKey["type"],
): Effect.fn.Return<ReadonlyArray<SshKey>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    { endpoint: endpoints[type], method: "GET", query: { per_page: 100 } },
    Schema.Array(RestSshKey),
  );

  return pages.flat().map((key) => ({
    id: key.id,
    key: key.key,
    title: key.title,
    type,
    createdAt: key.created_at ?? "",
  }));
});

/** Your SSH keys, authentication keys first, then signing keys. */
export const list = Effect.fn("SshKey.list")(function* (): Effect.fn.Return<
  ReadonlyArray<SshKey>,
  GitHubError,
  GitHub
> {
  return [
    ...(yield* listType("authentication")),
    ...(yield* listType("signing")),
  ];
});
