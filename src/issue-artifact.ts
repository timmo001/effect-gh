import { Effect, Predicate, Schema } from "effect";
import * as Api from "./api.js";
import { attachOne } from "./attachment.js";
import { GitHubInvalidOptionsError, type GitHubError } from "./errors.js";
import {
  decodeOptions,
  positiveInteger,
  repoRequest,
  repository,
  resolveReference,
} from "./internal.js";

/**
 * Issue artifacts are in public preview: GitHub refuses them on repositories
 * that aren't enrolled.
 */
export const Type = Schema.Literals([
  "generic",
  "plan",
  "link",
  "embedded_html",
]);

export type Type = typeof Type.Type;

/** A user or app that created or changed an artifact; null when deleted. */
export const Actor = Schema.NullOr(
  Schema.Struct({ id: Schema.Int, login: Schema.String }),
);

export type Actor = typeof Actor.Type;

export const Artifact = Schema.Struct({
  id: Schema.Int,
  number: positiveInteger,
  name: Schema.String,
  type: Type,
  description: Schema.String,
  /** Markdown or HTML for a document, the URL for a link. */
  body: Schema.String,
  bodyHtml: Schema.String,
  url: Schema.String,
  creator: Actor,
  createdAt: Schema.NullOr(Schema.String),
  updatedByActor: Actor,
  updatedAt: Schema.NullOr(Schema.String),
});

export interface Artifact extends Schema.Schema.Type<typeof Artifact> {}

/** One entry of an artifact's edit history. */
export const Version = Schema.Struct({
  version: positiveInteger,
  name: Schema.String,
  body: Schema.String,
  bodyHtml: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  actor: Actor,
});

export interface Version extends Schema.Schema.Type<typeof Version> {}

/** An artifact and its edit history, newest first. */
export const ArtifactWithVersions = Schema.Struct({
  ...Artifact.fields,
  versions: Schema.Array(Version),
});

export interface ArtifactWithVersions extends Schema.Schema.Type<
  typeof ArtifactWithVersions
> {}

const RestArtifact = Schema.Struct({
  id: Schema.Int,
  html_url: Schema.optionalKey(Schema.String),
  number: positiveInteger,
  type: Type,
  name: Schema.String,
  body: Schema.String,
  body_html: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.String,
  creator: Actor,
  updated_by_actor: Actor,
  created_at: Schema.NullOr(Schema.String),
  updated_at: Schema.NullOr(Schema.String),
});

const RestVersion = Schema.Struct({
  version: positiveInteger,
  name: Schema.String,
  body: Schema.String,
  body_html: Schema.optionalKey(Schema.NullOr(Schema.String)),
  created_at: Schema.NullOr(Schema.String),
  actor: Actor,
});

const RestArtifactPage = Schema.Struct({
  artifact: RestArtifact,
  has_next_page: Schema.Boolean,
  versions: Schema.Array(RestVersion),
});

const fromRest = (
  artifact: typeof RestArtifact.Type,
): typeof Artifact.Type => ({
  id: artifact.id,
  number: artifact.number,
  name: artifact.name,
  type: artifact.type,
  description: artifact.description,
  body: artifact.body,
  bodyHtml: artifact.body_html ?? "",
  url: artifact.html_url ?? "",
  creator: artifact.creator,
  createdAt: artifact.created_at,
  updatedByActor: artifact.updated_by_actor,
  updatedAt: artifact.updated_at,
});

const versionFromRest = (version: typeof RestVersion.Type): Version => ({
  version: version.version,
  name: version.name,
  body: version.body,
  bodyHtml: version.body_html ?? "",
  createdAt: version.created_at,
  actor: version.actor,
});

/** What happened to one artifact. */
export interface Result {
  readonly status: "created" | "updated" | "restored" | "skipped" | "failed";
  readonly number?: number;
  /** The artifact's name. */
  readonly name: string;
  /** What the artifact was made from, empty when it was given directly. */
  readonly source: string;
  /** Why it was skipped or failed; empty otherwise. */
  readonly reason: string;
}

const IssueReference = Schema.Union([positiveInteger, Schema.NonEmptyString]);

/** Options shared by every artifact function. */
export interface RepoOptions {
  /** [HOST/]OWNER/REPO. Optional only when the issue is given as a URL. */
  readonly repo?: string;
}

const Target = Schema.Struct({
  issue: IssueReference,
  repo: Schema.optionalKey(repository),
});

const targetOf = Effect.fn("IssueArtifact.target")(function* (
  issue: number | string,
  repo: string | undefined,
) {
  const checked = yield* decodeOptions(Target, {
    issue,
    ...(repo !== undefined && { repo }),
  });

  return yield* resolveReference(checked.issue, checked.repo);
});

const artifactPath = (issue: { readonly number: number }, artifact?: number) =>
  artifact === undefined
    ? `issues/${issue.number}/artifacts`
    : `issues/${issue.number}/artifacts/${artifact}`;

const ListOptions = Schema.Struct({
  type: Schema.optionalKey(Type),
  limit: Schema.optionalKey(positiveInteger),
});

/** Options for {@link list}. */
export interface ListOptions extends RepoOptions {
  /** Only this type. */
  readonly type?: Type;
  /** Maximum artifacts; every artifact is listed without it. */
  readonly limit?: number;
}

/** List an issue's artifacts in number order. The issue is a number or URL. */
export const list = Effect.fn("IssueArtifact.list")(function* (
  issue: number | string,
  options: ListOptions = {},
) {
  const target = yield* targetOf(issue, options.repo);

  const { type, limit } = yield* decodeOptions(ListOptions, {
    ...(options.type !== undefined && { type: options.type }),
    ...(options.limit !== undefined && { limit: options.limit }),
  });

  const perPage = Math.min(limit ?? 100, 100);
  const artifacts: Array<Artifact> = [];

  for (let page = 1; ; page++) {
    const items = yield* Api.json(
      repoRequest(target.repo, artifactPath(target), {
        method: "GET",
        query: { per_page: perPage, page, ...(type !== undefined && { type }) },
      }),
      Schema.Array(RestArtifact),
    );

    artifacts.push(...items.map(fromRest));

    if (
      items.length < perPage ||
      (limit !== undefined && artifacts.length >= limit)
    )
      break;
  }

  return limit === undefined ? artifacts : artifacts.slice(0, limit);
});

const ArtifactNumber = Schema.Struct({ artifact: positiveInteger });

const fetchArtifact = Effect.fn("IssueArtifact.fetch")(function* (
  issue: number | string,
  artifact: number,
  repo: string | undefined,
) {
  const target = yield* targetOf(issue, repo);
  yield* decodeOptions(ArtifactNumber, { artifact });

  const request = (page: number) =>
    repoRequest(target.repo, artifactPath(target, artifact), {
      method: "GET",
      query: { per_page: 100, page },
    });

  const first = yield* Api.json(
    request(1),
    Schema.Union([RestArtifactPage, RestArtifact]),
  );

  if (!("artifact" in first))
    return {
      target,
      found: { ...fromRest(first), versions: [] },
    };

  const versions = first.versions.map(versionFromRest);
  let more = first.has_next_page;

  for (let page = 2; more; page++) {
    const next = yield* Api.json(request(page), RestArtifactPage);
    versions.push(...next.versions.map(versionFromRest));
    more = next.has_next_page;
  }

  return { target, found: { ...fromRest(first.artifact), versions } };
});

/** View an artifact with its edit history, newest version first. */
export const view = Effect.fn("IssueArtifact.view")(function* (
  issue: number | string,
  artifact: number,
  options: RepoOptions = {},
) {
  const { found } = yield* fetchArtifact(issue, artifact, options.repo);

  return found satisfies ArtifactWithVersions;
});

/** Content shared by {@link create} and {@link edit}. */
export interface ContentInput {
  /** The document's text, or a link's URL. */
  readonly body?: string;
  /** Image or video files to upload and reference, as `<file>` or `<file>#<alt text>`. */
  readonly attachments?: ReadonlyArray<string>;
}

/** Input for {@link create}. */
export interface CreateInput extends RepoOptions, ContentInput {
  /** The artifact's name. */
  readonly name: string;
  /** The document's text, or a link's URL. */
  readonly body: string;
  /** Defaults to `generic`. */
  readonly type?: Type;
}

const describe = (error: GitHubError) =>
  Predicate.isTagged(error, "GitHubHttpError") ? error.message : error._tag;

/** Create one artifact from `name` and `body`, and return its {@link Result}. */
export const create = Effect.fn("IssueArtifact.create")(function* (
  issue: number | string,
  input: CreateInput,
) {
  const target = yield* targetOf(issue, input.repo);
  const body = yield* attachOne(input.body, input.attachments, target);

  return yield* Api.json(
    repoRequest(target.repo, artifactPath(target), {
      method: "POST",
      body: {
        name: input.name,
        body,
        ...(input.type !== undefined && { type: input.type }),
      },
    }),
    RestArtifact,
  ).pipe(
    Effect.match({
      onFailure: (error): Result => ({
        status: "failed",
        name: input.name,
        source: "",
        reason: describe(error),
      }),
      onSuccess: (created): Result => ({
        status: "created",
        number: created.number,
        name: created.name,
        source: "",
        reason: "",
      }),
    }),
  );
});

/**
 * Input for {@link edit}. `restoreVersion` saves an earlier version as a new
 * one and can't be combined with the other changes.
 */
export interface EditInput extends RepoOptions, ContentInput {
  readonly name?: string;
  readonly restoreVersion?: number;
}

/** Rename an artifact, replace its content or restore an earlier version. */
export const edit = Effect.fn("IssueArtifact.edit")(function* (
  issue: number | string,
  artifact: number,
  input: EditInput,
) {
  const checked = yield* decodeOptions(
    Schema.Struct({
      ...ArtifactNumber.fields,
      restoreVersion: Schema.optionalKey(positiveInteger),
    }),
    {
      artifact,
      ...(input.restoreVersion !== undefined && {
        restoreVersion: input.restoreVersion,
      }),
    },
  );

  const { target, found } = yield* fetchArtifact(issue, artifact, input.repo);

  const restored =
    checked.restoreVersion === undefined
      ? undefined
      : found.versions.find(
          (version) => version.version === checked.restoreVersion,
        );

  if (checked.restoreVersion !== undefined && restored === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(
        `Artifact ${artifact} has no version ${checked.restoreVersion}`,
      ),
    });

  const body =
    restored !== undefined
      ? restored.body
      : input.body === undefined
        ? undefined
        : yield* attachOne(input.body, input.attachments, target);

  const name = restored?.name ?? input.name;

  const updated = yield* Api.json(
    repoRequest(target.repo, artifactPath(target, artifact), {
      method: "PATCH",
      body: {
        ...(name !== undefined && { name }),
        ...(body !== undefined && { body }),
      },
    }),
    RestArtifact,
  );

  return {
    status: restored === undefined ? "updated" : "restored",
    number: updated.number,
    name: updated.name,
    source: "",
    reason: "",
  } satisfies Result;
});

/**
 * Read one artifact's content, or an earlier version's: a document's text or
 * a link's URL.
 */
export const content = Effect.fn("IssueArtifact.content")(function* (
  issue: number | string,
  artifact: number,
  options: RepoOptions & { readonly version?: number } = {},
) {
  const { found } = yield* fetchArtifact(issue, artifact, options.repo);

  if (options.version === undefined) return found.body;

  const version = found.versions.find(
    (entry) => entry.version === options.version,
  );

  if (version === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(
        `Artifact ${artifact} has no version ${options.version}`,
      ),
    });

  return version.body;
});

/** Delete artifacts from an issue. Deleted artifacts can't be restored. */
export const remove = Effect.fn("IssueArtifact.remove")(function* (
  issue: number | string,
  artifacts: ReadonlyArray<number>,
  options: RepoOptions = {},
) {
  const checked = yield* decodeOptions(
    Schema.Struct({
      artifacts: Schema.Array(positiveInteger).check(Schema.isMinLength(1)),
    }),
    { artifacts },
  );

  const target = yield* targetOf(issue, options.repo);

  for (const artifact of checked.artifacts)
    yield* Api.empty(
      repoRequest(target.repo, artifactPath(target, artifact), {
        method: "DELETE",
      }),
    );
});
