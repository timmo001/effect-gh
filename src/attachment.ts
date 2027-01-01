import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import { GitHub } from "./http.js";
import { decodeOptions, restRequest, splitRepository } from "./internal.js";

/** The repository is private, so its attachments would 404 for everyone without access to it. */
export class PrivateRepositoryError extends Schema.TaggedError<PrivateRepositoryError>()(
  "AttachmentPrivateRepositoryError",
  { repository: Schema.String },
) {}

const contentTypes = new Map([
  ["apng", "image/apng"],
  ["avif", "image/avif"],
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["svg", "image/svg+xml"],
  ["webp", "image/webp"],
  ["mov", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
  ["csv", "text/csv"],
  ["log", "text/plain"],
  ["md", "text/markdown"],
  ["txt", "text/plain"],
  ["json", "application/json"],
  ["pdf", "application/pdf"],
  ["zip", "application/zip"],
  ["gz", "application/gzip"],
]);

const uploadOptions = Schema.Struct({
  /** OWNER/REPO that the post lives in, or a public fork of it. */
  repository: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  ),
  /** Local file to upload. */
  path: Schema.NonEmptyString.check(Schema.isPattern(/^(?!-$)/)),
  /** MIME type; inferred from the extension, falling back to application/octet-stream. */
  contentType: Schema.optionalKey(Schema.NonEmptyString),
  /** The file's bytes, when already read: `path` then only gives its name and type. */
  bytes: Schema.optionalKey(Schema.Uint8Array),
});

export interface UploadOptions extends Schema.Schema.Type<
  typeof uploadOptions
> {}

/** The content type for a file name, from its extension. */
export const contentType = (path: string) =>
  contentTypes.get(path.split(".").at(-1)?.toLowerCase() ?? "") ??
  "application/octet-stream";

const Repo = Schema.Struct({ id: Schema.Int, private: Schema.Boolean });

const repositoryOf = (repository: string) => {
  const { owner, name, hostname } = splitRepository(repository);

  return Api.json(
    restRequest(
      { endpoint: `repos/${owner}/${name}`, method: "GET" },
      hostname,
    ),
    Repo,
  );
};

/**
 * Upload a file as a user attachment, the way the web editor does, and return
 * its URL for use in Markdown. Works for review bodies, inline comments and
 * discussions. Refuses private repositories. The asset 404s until it is used
 * in a post. A 404 from the upload means the token can't write to the
 * repository. Never retries.
 */
export const upload = Effect.fn("Attachment.upload")(function* (
  input: UploadOptions,
): Effect.fn.Return<string, GitHubError | PrivateRepositoryError, GitHub> {
  const query = yield* decodeOptions(uploadOptions, input);
  const repo = yield* repositoryOf(query.repository);

  if (repo.private)
    return yield* new PrivateRepositoryError({ repository: query.repository });

  const github = yield* GitHub;
  const name = query.path.split(/[\\/]/).at(-1) ?? query.path;

  return yield* github.upload({
    repositoryId: repo.id,
    path: query.path,
    ...(query.bytes !== undefined && { bytes: query.bytes }),
    contentType: query.contentType ?? contentType(name),
  });
});

/** Markdown for an uploaded file: an image, a bare video URL for the player, or a link. */
export const markdownLink = (path: string, alt: string, url: string) => {
  const type = contentType(path);

  if (type.startsWith("image/")) return `![${alt}](${url})`;

  return type.startsWith("video/") ? url : `[${alt}](${url})`;
};

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Files to upload with a text write, as `<file>` or `<file>#<alt text>`. */
export interface AttachmentInput {
  readonly attachments?: ReadonlyArray<string>;
}

const parseAttachment = (spec: string) => {
  const hash = spec.indexOf("#");
  const path = hash === -1 ? spec : spec.slice(0, hash);

  return {
    path,
    alt:
      hash === -1 ? (path.split(/[\\/]/).at(-1) ?? path) : spec.slice(hash + 1),
  };
};

/**
 * Upload each attachment against `repo` and swap each local path in the texts
 * for its URL. A file no text references is added to the end of the first
 * text. Returns the texts unchanged when there are no attachments, without
 * sending a request.
 */
export const attach = Effect.fn("Attachment.attach")(function* (
  texts: ReadonlyArray<string>,
  attachments: ReadonlyArray<string> | undefined,
  input: { readonly repo: string },
): Effect.fn.Return<ReadonlyArray<string>, GitHubError, GitHub> {
  if (attachments === undefined || attachments.length === 0) return texts;

  const github = yield* GitHub;
  const repo = yield* repositoryOf(input.repo);
  const result = [...texts];

  for (const spec of attachments) {
    const file = parseAttachment(spec);

    const url = yield* github.upload({
      repositoryId: repo.id,
      path: file.path,
      contentType: contentType(file.path),
    });

    const pattern = new RegExp(
      `(?:\\./)?${escapeRegExp(file.path.replace(/^\.\//, ""))}`,
      "g",
    );

    if (result.some((text) => new RegExp(pattern.source).test(text))) {
      for (const [index, text] of result.entries())
        result[index] = text.replace(pattern, url);
    } else {
      result[0] =
        `${result[0] ?? ""}\n\n${markdownLink(file.path, file.alt, url)}`.trimStart();
    }
  }

  return result;
});

/** {@link attach} for a single text. */
export const attachOne = Effect.fn("Attachment.attachOne")(function* (
  text: string,
  attachments: ReadonlyArray<string> | undefined,
  input: { readonly repo: string },
) {
  return (yield* attach([text], attachments, input))[0] ?? text;
});
