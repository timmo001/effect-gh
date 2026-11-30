import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";

/** The gist ID from an ID or a gist URL. */
const gistId = (gist: string) =>
  encodeURIComponent(
    gist
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
      .split("/")
      .at(-1) ?? gist,
  );

const invalid = (message: string) =>
  new GitHubInvalidOptionsError({ cause: new Error(message) });

/** Input for {@link create}: files by name with their contents, or one file's `content`. */
export type CreateInput = (
  | {
      /** File contents by file name. */
      readonly files: Readonly<Record<string, string>>;
    }
  | {
      readonly content: string;
      /** Name of the file the content becomes, `gistfile1.txt` by default. */
      readonly filename?: string;
    }
) & {
  readonly description?: string;
  /** List the gist publicly; gists are secret by default. */
  readonly public?: boolean;
};

const Created = Schema.Struct({ html_url: Schema.String });

/** Create a gist and return its URL. */
export const create = Effect.fn("Gist.create")(function* (
  input: CreateInput,
): Effect.fn.Return<{ readonly url: string }, GitHubError, GitHub> {
  const files =
    "files" in input
      ? input.files
      : { [input.filename ?? "gistfile1.txt"]: input.content };

  const created = yield* Api.json(
    {
      endpoint: "gists",
      method: "POST",
      body: {
        ...(input.description !== undefined && {
          description: input.description,
        }),
        public: input.public === true,
        files: Object.fromEntries(
          Object.entries(files).map(([name, content]) => [name, { content }]),
        ),
      },
    },
    Created,
  );

  return { url: created.html_url };
});

/** Delete a gist by ID or URL. */
export const remove = Effect.fn("Gist.remove")(function* (
  gist: string,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty({ endpoint: `gists/${gistId(gist)}`, method: "DELETE" });
});

/** Input for {@link edit}. */
export interface EditInput {
  /** Gist ID or URL. */
  readonly gist: string;
  readonly description?: string;
  /** File contents by name, added to the gist or replacing the file of that name. */
  readonly files?: Readonly<Record<string, string>>;
  /** Name of a file to remove from the gist. */
  readonly remove?: string;
}

/** Change a gist's description or files. */
export const edit = Effect.fn("Gist.edit")(function* (
  input: EditInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty({
    endpoint: `gists/${gistId(input.gist)}`,
    method: "PATCH",
    body: {
      ...(input.description !== undefined && {
        description: input.description,
      }),
      ...((input.files !== undefined || input.remove !== undefined) && {
        files: {
          ...Object.fromEntries(
            Object.entries(input.files ?? {}).map(([name, content]) => [
              name,
              { content },
            ]),
          ),
          ...(input.remove !== undefined && { [input.remove]: null }),
        },
      }),
    },
  });
});

/** A gist as a `gh gist list` row. */
export const Gist = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  /** Number of files. */
  files: Schema.Finite,
  public: Schema.Boolean,
  updatedAt: Schema.String,
});

export interface Gist extends Schema.Schema.Type<typeof Gist> {}

const RestGist = Schema.Struct({
  id: Schema.String,
  description: Schema.NullOr(Schema.String),
  files: Schema.Record(Schema.String, Schema.Unknown),
  public: Schema.Boolean,
  updated_at: Schema.String,
});

/** Your gists, up to `limit` (10 by default). */
export const list = Effect.fn("Gist.list")(function* (
  input: {
    readonly limit?: number;
    /** Only gists whose description or file names match this regular expression. */
    readonly filter?: string;
    readonly visibility?: "public" | "secret";
  } = {},
): Effect.fn.Return<ReadonlyArray<Gist>, GitHubError, GitHub> {
  const pattern = yield* Effect.try({
    try: () =>
      input.filter === undefined ? undefined : new RegExp(input.filter),
    catch: (cause) => new GitHubInvalidOptionsError({ cause }),
  });

  const pages = yield* Api.pages(
    { endpoint: "gists", method: "GET", query: { per_page: 100 } },
    Schema.Array(RestGist),
  );

  return pages
    .flat()
    .filter(
      (gist) =>
        (input.visibility === undefined ||
          gist.public === (input.visibility === "public")) &&
        (pattern === undefined ||
          pattern.test(gist.description ?? "") ||
          Object.keys(gist.files).some((name) => pattern.test(name))),
    )
    .slice(0, input.limit ?? 10)
    .map((gist) => ({
      id: gist.id,
      description: gist.description ?? "",
      files: Object.keys(gist.files).length,
      public: gist.public,
      updatedAt: gist.updated_at,
    }));
});

/** Rename a file in a gist. */
export const rename = Effect.fn("Gist.rename")(function* (input: {
  /** Gist ID or URL. */
  readonly gist: string;
  readonly oldFilename: string;
  readonly newFilename: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty({
    endpoint: `gists/${gistId(input.gist)}`,
    method: "PATCH",
    body: { files: { [input.oldFilename]: { filename: input.newFilename } } },
  });
});

const GistFiles = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({ content: Schema.optionalKey(Schema.String) }),
  ),
});

const files = (gist: string) =>
  Api.json(
    { endpoint: `gists/${gistId(gist)}`, method: "GET" },
    GistFiles,
  ).pipe(Effect.map((found) => found.files));

/**
 * The contents of a gist, or of one file with `filename`. Without a filename the
 * files are joined in order. Files too large for the API's inline content come
 * back empty.
 */
export const view = Effect.fn("Gist.view")(function* (input: {
  readonly gist: string;
  readonly filename?: string;
}): Effect.fn.Return<string, GitHubError, GitHub> {
  const found = yield* files(input.gist);

  if (input.filename === undefined)
    return Object.values(found)
      .map((file) => file.content ?? "")
      .join("");

  const file = found[input.filename];

  if (file === undefined)
    return yield* invalid(`No file ${input.filename} in gist ${input.gist}`);

  return file.content ?? "";
});

/** The file names in a gist. */
export const viewFiles = Effect.fn("Gist.viewFiles")(function* (
  gist: string,
): Effect.fn.Return<ReadonlyArray<string>, GitHubError, GitHub> {
  return Object.keys(yield* files(gist));
});
