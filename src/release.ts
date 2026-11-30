import { Effect, Predicate, Schema, Stream, Struct } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** Every `gh release view --json` field the typed read can select. */
export const Fields = Schema.Struct({
  id: Schema.String,
  databaseId: Schema.Int,
  tagName: Schema.String,
  name: Schema.String,
  url: Schema.String,
  apiUrl: Schema.String,
  uploadUrl: Schema.String,
  tarballUrl: Schema.String,
  zipballUrl: Schema.String,
  body: Schema.String,
  author: Schema.Struct({ id: Schema.String, login: Schema.String }),
  isDraft: Schema.Boolean,
  isPrerelease: Schema.Boolean,
  isImmutable: Schema.Boolean,
  targetCommitish: Schema.String,
  createdAt: Schema.String,
  publishedAt: Schema.NullOr(Schema.String),
  assets: Schema.Array(
    Schema.Struct({ name: Schema.String, url: Schema.String }),
  ),
});

export interface Fields extends Schema.Schema.Type<typeof Fields> {}

export type Field = keyof typeof Fields.fields;

/** The selected fields of a release. */
export type Selected<F extends ReadonlyArray<Field>> = Pick<Fields, F[number]>;

const RestRelease = Schema.Struct({
  id: Schema.Int,
  node_id: Schema.String,
  tag_name: Schema.String,
  name: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  url: Schema.String,
  upload_url: Schema.String,
  tarball_url: Schema.NullOr(Schema.String),
  zipball_url: Schema.NullOr(Schema.String),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  author: Schema.Struct({ node_id: Schema.String, login: Schema.String }),
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  immutable: Schema.optionalKey(Schema.Boolean),
  target_commitish: Schema.String,
  created_at: Schema.String,
  published_at: Schema.NullOr(Schema.String),
  assets: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      name: Schema.String,
      browser_download_url: Schema.String,
    }),
  ),
});

type RestRelease = typeof RestRelease.Type;

const toFields = (release: RestRelease): Fields => ({
  id: release.node_id,
  databaseId: release.id,
  tagName: release.tag_name,
  name: release.name ?? "",
  url: release.html_url,
  apiUrl: release.url,
  uploadUrl: release.upload_url,
  tarballUrl: release.tarball_url ?? "",
  zipballUrl: release.zipball_url ?? "",
  body: release.body ?? "",
  author: { id: release.author.node_id, login: release.author.login },
  isDraft: release.draft,
  isPrerelease: release.prerelease,
  isImmutable: release.immutable ?? false,
  targetCommitish: release.target_commitish,
  createdAt: release.created_at,
  publishedAt: release.published_at,
  assets: release.assets.map((asset) => ({
    name: asset.name,
    url: asset.browser_download_url,
  })),
});

const isNotFound = (error: GitHubError) =>
  Predicate.isTagged(error, "GitHubHttpError") && error.status === 404;

const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** The release for a tag, or the latest release without one. Drafts have no tag endpoint, so they are found by listing. */
const find = (repo: string, tag: string | undefined) =>
  tag === undefined
    ? Api.json(
        repoRequest(repo, "releases/latest", { method: "GET" }),
        RestRelease,
      )
    : Api.json(
        repoRequest(repo, `releases/tags/${encodeURIComponent(tag)}`, {
          method: "GET",
        }),
        RestRelease,
      ).pipe(
        Effect.catchIf(isNotFound, (error) =>
          Api.pages(
            repoPages(repo, "releases"),
            Schema.Array(RestRelease),
          ).pipe(
            Effect.map((pages) =>
              pages.flat().find((release) => release.tag_name === tag),
            ),
            Effect.flatMap((release) =>
              release === undefined
                ? Effect.fail(error)
                : Effect.succeed(release),
            ),
          ),
        ),
      );

/** View a release, or the latest release when `tag` is omitted, returning exactly the selected fields. */
export const view = Effect.fn("Release.view")(function* <
  const F extends ReadonlyArray<Field>,
>(input: {
  readonly repo: string;
  readonly tag?: string;
  readonly fields: F;
}): Effect.fn.Return<Selected<F>, GitHubError, GitHub> {
  const release = yield* find(input.repo, input.tag);

  return Struct.pick(toFields(release), input.fields);
});

/** Whether a release exists for the tag. Other failures stay failures. */
export const exists = Effect.fn("Release.exists")(function* (input: {
  readonly repo: string;
  readonly tag: string;
}): Effect.fn.Return<boolean, GitHubError, GitHub> {
  return yield* find(input.repo, input.tag).pipe(
    Effect.as(true),
    Effect.catchIf(isNotFound, () => Effect.succeed(false)),
  );
});

/** A release as `gh release list` returned it. */
export const ListItem = Schema.Struct({
  tagName: Schema.String,
  /** Empty when the release has no title. */
  name: Schema.String,
  isDraft: Schema.Boolean,
  isPrerelease: Schema.Boolean,
  isLatest: Schema.Boolean,
  isImmutable: Schema.Boolean,
  createdAt: Schema.String,
  /** A zero time (`0001-01-01T00:00:00Z`) for drafts. */
  publishedAt: Schema.String,
});

export interface ListItem extends Schema.Schema.Type<typeof ListItem> {}

/** Input for {@link list}. */
export interface ListInput {
  readonly repo: string;
  /** At most this many releases, 30 by default. */
  readonly limit?: number;
  readonly excludeDrafts?: boolean;
  readonly excludePrereleases?: boolean;
  /** By creation time, newest first (`desc`) by default. */
  readonly order?: "asc" | "desc";
}

/** List a repository's releases. */
export const list = Effect.fn("Release.list")(function* (
  input: ListInput,
): Effect.fn.Return<ReadonlyArray<ListItem>, GitHubError, GitHub> {
  const limit = input.limit ?? 30;

  const wanted = (release: RestRelease) =>
    !(input.excludeDrafts && release.draft) &&
    !(input.excludePrereleases && release.prerelease);

  const latest = yield* Api.json(
    repoRequest(input.repo, "releases/latest", { method: "GET" }),
    RestRelease,
  ).pipe(
    Effect.map((release) => release.id),
    Effect.catchIf(isNotFound, () => Effect.undefined),
  );

  const request = repoPages(input.repo, "releases", {
    per_page: Math.min(Math.max(limit, 1), 100),
  });

  const releases =
    input.order === "asc"
      ? (yield* Api.pages(request, Schema.Array(RestRelease)))
          .flat()
          .reverse()
          .filter(wanted)
          .slice(0, limit)
      : yield* Api.pageStream(request, Schema.Array(RestRelease)).pipe(
          Stream.flattenIterable,
          Stream.filter(wanted),
          Stream.take(limit),
          Stream.runCollect,
        );

  return releases.map((release) => ({
    tagName: release.tag_name,
    name: release.name ?? "",
    isDraft: release.draft,
    isPrerelease: release.prerelease,
    isLatest: release.id === latest,
    isImmutable: release.immutable ?? false,
    createdAt: release.created_at,
    publishedAt: release.published_at ?? "0001-01-01T00:00:00Z",
  }));
});

/** Delete a release, and its tag too with `cleanupTag`. */
export const remove = Effect.fn("Release.remove")(function* (input: {
  readonly repo: string;
  readonly tag: string;
  readonly cleanupTag?: boolean;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  const release = yield* find(input.repo, input.tag);

  yield* Api.empty(
    repoRequest(input.repo, `releases/${release.id}`, { method: "DELETE" }),
  );

  if (input.cleanupTag)
    yield* Api.empty(
      repoRequest(input.repo, `git/refs/tags/${encodePath(input.tag)}`, {
        method: "DELETE",
      }),
    );
});

/** Delete one asset from a release. */
export const removeAsset = Effect.fn("Release.removeAsset")(function* (input: {
  readonly repo: string;
  readonly tag: string;
  readonly asset: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  const release = yield* find(input.repo, input.tag);
  const asset = release.assets.find((entry) => entry.name === input.asset);

  if (asset === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(`Release ${input.tag} has no asset ${input.asset}`),
    });

  yield* Api.empty(
    repoRequest(input.repo, `releases/assets/${asset.id}`, {
      method: "DELETE",
    }),
  );
});

/** Settings shared by {@link create} and {@link edit}. */
export interface ReleaseSettings {
  readonly title?: string;
  readonly notes?: string;
  /** Branch or commit SHA the tag is created from. */
  readonly target?: string;
  readonly prerelease?: boolean;
  readonly draft?: boolean;
}

const settingBody = (settings: ReleaseSettings, notes: string | undefined) => ({
  ...(settings.title !== undefined && { name: settings.title }),
  ...(notes !== undefined && { body: notes }),
  ...(settings.target !== undefined && { target_commitish: settings.target }),
  ...(settings.prerelease !== undefined && { prerelease: settings.prerelease }),
  ...(settings.draft !== undefined && { draft: settings.draft }),
});

/** Input for {@link create}. */
export interface CreateInput extends ReleaseSettings {
  readonly repo: string;
  readonly tag: string;
  /** Fail unless the tag already exists on the remote. */
  readonly verifyTag?: boolean;
  /** Generate notes from merged pull requests. */
  readonly generateNotes?: boolean;
  /** Start generated notes after this tag instead of the previous release. */
  readonly notesStartTag?: string;
}

const GeneratedNotes = Schema.Struct({
  name: Schema.String,
  body: Schema.String,
});

/** Create a release and return its URL. Assets are not uploaded. */
export const create = Effect.fn("Release.create")(function* (
  input: CreateInput,
): Effect.fn.Return<{ readonly url: string }, GitHubError, GitHub> {
  if (input.verifyTag)
    yield* Api.empty(
      repoRequest(input.repo, `git/ref/tags/${encodePath(input.tag)}`, {
        method: "GET",
      }),
    );

  const notes = input.notes;

  const generated =
    input.generateNotes && input.notesStartTag !== undefined
      ? yield* Api.json(
          repoRequest(input.repo, "releases/generate-notes", {
            method: "POST",
            body: {
              tag_name: input.tag,
              previous_tag_name: input.notesStartTag,
              ...(input.target !== undefined && {
                target_commitish: input.target,
              }),
            },
          }),
          GeneratedNotes,
        )
      : undefined;

  const body = settingBody(
    {
      ...input,
      ...(generated !== undefined &&
        input.title === undefined && { title: generated.name }),
    },
    generated === undefined
      ? notes
      : [notes, generated.body]
          .filter((part) => part !== undefined)
          .join("\n\n"),
  );

  const created = yield* Api.json(
    repoRequest(input.repo, "releases", {
      method: "POST",
      body: {
        tag_name: input.tag,
        ...body,
        ...(input.generateNotes &&
          generated === undefined && { generate_release_notes: true }),
      },
    }),
    Schema.Struct({ html_url: Schema.String }),
  );

  return { url: created.html_url };
});

/** Change an existing release. */
export const edit = Effect.fn("Release.edit")(function* (
  input: ReleaseSettings & { readonly repo: string; readonly tag: string },
): Effect.fn.Return<void, GitHubError, GitHub> {
  const release = yield* find(input.repo, input.tag);
  const notes = input.notes;

  yield* Api.empty(
    repoRequest(input.repo, `releases/${release.id}`, {
      method: "PATCH",
      body: settingBody(input, notes),
    }),
  );
});
