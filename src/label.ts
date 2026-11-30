import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** Input for {@link create}. */
export interface CreateInput {
  readonly repo: string;
  readonly name: string;
  /** Hex colour without `#`. */
  readonly color?: string;
  readonly description?: string;
  /** Update the label instead of failing when it already exists. */
  readonly force?: boolean;
}

const labelBody = (input: {
  readonly color?: string | undefined;
  readonly description?: string | undefined;
}) => ({
  ...(input.color !== undefined && { color: input.color.replace(/^#/, "") }),
  ...(input.description !== undefined && { description: input.description }),
});

/** Create a label, or update it with `force`. */
export const create = Effect.fn("Label.create")(function* (
  input: CreateInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const create = Api.empty(
    repoRequest(input.repo, "labels", {
      method: "POST",
      body: { name: input.name, ...labelBody(input) },
    }),
  );

  if (!input.force) return yield* create;

  yield* create.pipe(
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 422
        ? Api.empty(
            repoRequest(
              input.repo,
              `labels/${encodeURIComponent(input.name)}`,
              {
                method: "PATCH",
                body: labelBody(input),
              },
            ),
          )
        : Effect.fail(error),
    ),
  );
});

/** Delete a label without prompting. */
export const remove = Effect.fn("Label.remove")(function* (input: {
  readonly repo: string;
  readonly name: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, `labels/${encodeURIComponent(input.name)}`, {
      method: "DELETE",
    }),
  );
});

/** A label with its name, colour and description. */
export const Label = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.String,
});

export interface Label extends Schema.Schema.Type<typeof Label> {}

const RestLabel = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.NullOr(Schema.String),
});

const toLabel = (label: typeof RestLabel.Type): Label => ({
  name: label.name,
  color: label.color,
  description: label.description ?? "",
});

/** Every label on a repository, up to `limit` (1000 by default). */
export const list = Effect.fn("Label.list")(function* (input: {
  readonly repo: string;
  readonly limit?: number;
  /** Only labels whose name or description contains this, ignoring case. */
  readonly search?: string;
}): Effect.fn.Return<ReadonlyArray<Label>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    repoPages(input.repo, "labels"),
    Schema.Array(RestLabel),
  );

  const search = input.search?.toLowerCase();

  return pages
    .flat()
    .map(toLabel)
    .filter(
      (label) =>
        search === undefined ||
        label.name.toLowerCase().includes(search) ||
        label.description.toLowerCase().includes(search),
    )
    .slice(0, input.limit ?? 1000);
});

/** Input for {@link edit}. */
export interface EditInput {
  readonly repo: string;
  /** The label's current name. */
  readonly name: string;
  /** Rename the label, keeping it on its issues and pull requests. */
  readonly newName?: string;
  /** Hex colour without `#`. */
  readonly color?: string;
  readonly description?: string;
}

/** Change a label's name, colour or description in place. */
export const edit = Effect.fn("Label.edit")(function* (
  input: EditInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, `labels/${encodeURIComponent(input.name)}`, {
      method: "PATCH",
      body: {
        ...(input.newName !== undefined && { new_name: input.newName }),
        ...labelBody(input),
      },
    }),
  );
});

/**
 * Copy every label from `source` to `repo`. Existing labels are skipped, or
 * overwritten with `force`; labels only in `repo` are left alone.
 */
export const clone = Effect.fn("Label.clone")(function* (input: {
  readonly repo: string;
  readonly source: string;
  readonly force?: boolean;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  const labels = yield* list({ repo: input.source });

  for (const label of labels)
    yield* create({
      repo: input.repo,
      name: label.name,
      color: label.color,
      description: label.description,
      force: input.force === true,
    }).pipe(
      Effect.catchTag("GitHubHttpError", (error) =>
        !input.force && error.status === 422 ? Effect.void : Effect.fail(error),
      ),
    );
});
