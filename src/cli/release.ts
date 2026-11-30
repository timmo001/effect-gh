import { Effect } from "effect";
import { Gh, type GhOptions } from "./gh.js";

/** `--repo` arguments; gh selects the working directory's repository without them. */
const repoArgs = (repo: string | undefined) =>
  repo === undefined ? [] : ["--repo", repo];

/** Upload assets to a release, replacing assets with the same name when `clobber` is set. */
export const upload = Effect.fn("Release.upload")(function* (
  input: {
    readonly repo?: string;
    readonly tag: string;
    readonly assets: ReadonlyArray<string>;
    readonly clobber?: boolean;
  },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "release",
      "upload",
      input.tag,
      ...input.assets,
      ...repoArgs(input.repo),
      ...(input.clobber ? ["--clobber"] : []),
    ],
    options,
  );
});

/** Download release assets matching glob patterns into a directory. */
export const download = Effect.fn("Release.download")(function* (
  input: {
    readonly repo?: string;
    readonly tag: string;
    readonly patterns: ReadonlyArray<string>;
    readonly directory: string;
  },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "release",
      "download",
      input.tag,
      ...repoArgs(input.repo),
      ...input.patterns.flatMap((pattern) => ["--pattern", pattern]),
      "--dir",
      input.directory,
    ],
    options,
  );
});

/**
 * Verify a release's attestation, or the latest release's when `tag` is
 * omitted. gh exits non-zero when verification fails.
 */
export const verify = Effect.fn("Release.verify")(function* (
  input: { readonly repo?: string; readonly tag?: string } = {},
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "release",
      "verify",
      ...repoArgs(input.repo),
      ...(input.tag === undefined ? [] : ["--", input.tag]),
    ],
    options,
  );
});

/**
 * Verify that a local file matches an asset of a release attestation. gh exits
 * non-zero when verification fails.
 */
export const verifyAsset = Effect.fn("Release.verifyAsset")(function* (
  input: {
    readonly repo?: string;
    readonly tag?: string;
    readonly file: string;
  },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "release",
      "verify-asset",
      ...repoArgs(input.repo),
      "--",
      ...(input.tag === undefined ? [] : [input.tag]),
      input.file,
    ],
    options,
  );
});
