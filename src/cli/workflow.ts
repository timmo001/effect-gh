import { Effect, Schema } from "effect";
import { GhInvalidOptionsError } from "./errors.js";
import { Gh, type GhOptions } from "./gh.js";

const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));

const repository = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-zA-Z0-9.-]+(?::[0-9]+)?\/)?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/,
  ),
);

const openOptions = Schema.Struct({ repo: repository, runId: positiveInteger });

export interface OpenOptions extends Schema.Schema.Type<typeof openOptions> {}

const downloadOptions = Schema.Struct({
  repo: repository,
  runId: positiveInteger,
  directory: Schema.NonEmptyString,
  /** Artifact names; any match is downloaded. */
  names: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Artifact glob patterns; any match is downloaded. */
  patterns: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

export interface DownloadOptions extends Schema.Schema.Type<
  typeof downloadOptions
> {}

const decodeOptions = Effect.fn("Workflow.decodeOptions")(function* <
  S extends Schema.Constraint,
>(schema: S, input: S["Type"]) {
  return yield* Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError((cause) => new GhInvalidOptionsError({ cause })),
  );
});

/** Open a run in the browser. */
export const open = Effect.fn("Workflow.open")(function* (
  input: OpenOptions,
  options?: GhOptions,
) {
  const query = yield* decodeOptions(openOptions, input);
  const gh = yield* Gh;

  yield* gh.execute(
    ["run", "view", String(query.runId), "--repo", query.repo, "--web"],
    options,
  );
});

/**
 * Download a run's artifacts into `directory`, filtered by artifact `names`
 * or glob `patterns`. Each artifact is extracted into its own directory unless
 * only one is selected.
 */
export const download = Effect.fn("Workflow.download")(function* (
  input: DownloadOptions,
  options?: GhOptions,
) {
  const query = yield* decodeOptions(downloadOptions, input);
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "run",
      "download",
      String(query.runId),
      "--repo",
      query.repo,
      "--dir",
      query.directory,
      ...(query.names ?? []).flatMap((name) => ["--name", name]),
      ...(query.patterns ?? []).flatMap((pattern) => ["--pattern", pattern]),
    ],
    options,
  );
});
