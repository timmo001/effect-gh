import { Effect, Schema } from "effect";
import { GhInvalidOptionsError } from "./errors.js";
import { Gh, type GhOptions } from "./gh.js";

const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));

const repository = Schema.String.check(
  Schema.isPattern(
    /^(?:[a-zA-Z0-9.-]+(?::[0-9]+)?\/)?[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/,
  ),
);

const decodeOptions = Effect.fn("IssueArtifact.decodeOptions")(function* <
  S extends Schema.Constraint,
>(schema: S, input: S["Type"]) {
  return yield* Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError((cause) => new GhInvalidOptionsError({ cause })),
  );
});

/** What gh did with one artifact, from a piped create, edit or download line. */
export interface Result {
  readonly status: "created" | "updated" | "restored" | "skipped" | "failed";
  /** Absent for a failure that never got a number, such as a create that failed. */
  readonly number?: number;
  /** The artifact's name, or the path a download wrote. */
  readonly name: string;
  /** The file or URL as given, empty when there was none. */
  readonly source: string;
  /** Why it was skipped or failed, or what else failed for a saved artifact; empty otherwise. */
  readonly reason: string;
}

const statuses: ReadonlyArray<Result["status"]> = [
  "created",
  "updated",
  "restored",
  "skipped",
  "failed",
];

const isStatus = (value: string): value is Result["status"] =>
  statuses.some((status) => status === value);

/**
 * Parse piped `gh issue artifact create`, `edit` and `download` output: one
 * tab-separated `status number name source reason` line per artifact. gh exits
 * 1 after any failure, so pass `GhCommandError.stdout` here to see which
 * artifacts were still saved.
 */
export const parseResults = (output: string): ReadonlyArray<Result> =>
  output.split("\n").flatMap((line): ReadonlyArray<Result> => {
    const [status = "", number = "", name = "", source = "", reason = ""] =
      line.split("\t");

    if (!isStatus(status)) return [];

    const parsed = Number(number);

    return [
      number !== "" && Number.isInteger(parsed)
        ? { status, number: parsed, name, source, reason }
        : { status, name, source, reason },
    ];
  });

const IssueReference = Schema.Union([positiveInteger, Schema.NonEmptyString]);

const repoArgs = (repo: string | undefined) =>
  repo === undefined ? [] : ["--repo", repo];

/** Options shared by every artifact command. */
export interface RepoOptions {
  /** Select [HOST/]OWNER/REPO instead of the working directory's repository. */
  readonly repo?: string;
}

const DownloadOptions = Schema.Struct({
  issue: IssueReference,
  repo: Schema.optionalKey(repository),
  artifacts: Schema.optionalKey(Schema.Array(positiveInteger)),
  version: Schema.optionalKey(positiveInteger),
});

/** Input for {@link download}. */
export interface DownloadInput extends RepoOptions {
  /** Artifact numbers; every artifact on the issue without them. */
  readonly artifacts?: ReadonlyArray<number>;
  /** Directory for `<number>-<name>` files, defaults to the working directory. */
  readonly directory?: string;
  /** Path for a single artifact instead of `directory`. */
  readonly output?: string;
  /** Overwrite existing files. */
  readonly clobber?: boolean;
  /** Leave existing files alone and report them as skipped. */
  readonly skipExisting?: boolean;
  /** An earlier version of a single artifact. */
  readonly version?: number;
}

const downloadArgs = (
  checked: typeof DownloadOptions.Type,
  input: Omit<DownloadInput, "artifacts" | "repo" | "version">,
) => [
  "issue",
  "artifact",
  "download",
  ...repoArgs(checked.repo),
  ...(input.directory === undefined ? [] : ["--dir", input.directory]),
  ...(input.output === undefined ? [] : ["--output", input.output]),
  ...(input.clobber ? ["--clobber"] : []),
  ...(input.skipExisting ? ["--skip-existing"] : []),
  ...(checked.version === undefined
    ? []
    : ["--version", String(checked.version)]),
  "--",
  String(checked.issue),
  ...(checked.artifacts ?? []).map(String),
];

/** Download artifacts to files and return a {@link Result} for each, named by the path written. */
export const download = Effect.fn("IssueArtifact.download")(function* (
  issue: number | string,
  input: DownloadInput = {},
  execution?: GhOptions,
) {
  const checked = yield* decodeOptions(DownloadOptions, { ...input, issue });
  const gh = yield* Gh;
  const output = yield* gh.execute(downloadArgs(checked, input), execution);

  return parseResults(output.stdout);
});
