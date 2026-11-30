import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** An autolink reference as `gh repo autolink list --json` returns it. */
export const Autolink = Schema.Struct({
  id: Schema.Int,
  isAlphanumeric: Schema.Boolean,
  keyPrefix: Schema.String,
  urlTemplate: Schema.String,
});

export interface Autolink extends Schema.Schema.Type<typeof Autolink> {}

const RestAutolink = Schema.Struct({
  id: Schema.Int,
  is_alphanumeric: Schema.Boolean,
  key_prefix: Schema.String,
  url_template: Schema.String,
});

const toAutolink = (autolink: typeof RestAutolink.Type): Autolink => ({
  id: autolink.id,
  isAlphanumeric: autolink.is_alphanumeric,
  keyPrefix: autolink.key_prefix,
  urlTemplate: autolink.url_template,
});

/** Input for {@link create}. */
export interface CreateInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** The prefix that generates a link, such as `TICKET-`. */
  readonly keyPrefix: string;
  /** The target URL, containing `<num>` for the reference number. */
  readonly urlTemplate: string;
  /** Match digits only, instead of letters, digits and `-`. */
  readonly numeric?: boolean;
}

/** Create an autolink reference. */
export const create = Effect.fn("Autolink.create")(function* (
  input: CreateInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, "autolinks", {
      method: "POST",
      body: {
        key_prefix: input.keyPrefix,
        url_template: input.urlTemplate,
        is_alphanumeric: input.numeric !== true,
      },
    }),
  );
});

/** Delete an autolink reference. */
export const remove = Effect.fn("Autolink.remove")(function* (input: {
  readonly repo: string;
  readonly id: number;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, `autolinks/${input.id}`, { method: "DELETE" }),
  );
});

/** Every autolink reference on a repository. Only administrators can read them. */
export const list = Effect.fn("Autolink.list")(function* (input: {
  readonly repo: string;
}): Effect.fn.Return<ReadonlyArray<Autolink>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    repoPages(input.repo, "autolinks"),
    Schema.Array(RestAutolink),
  );

  return pages.flat().map(toAutolink);
});

/** View one autolink reference. */
export const view = Effect.fn("Autolink.view")(function* (input: {
  readonly repo: string;
  readonly id: number;
}): Effect.fn.Return<Autolink, GitHubError, GitHub> {
  return toAutolink(
    yield* Api.json(
      repoRequest(input.repo, `autolinks/${input.id}`, { method: "GET" }),
      RestAutolink,
    ),
  );
});
