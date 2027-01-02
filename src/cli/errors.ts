import { Schema } from "effect";

/** `gh` exited with a non-zero status. */
export class GhCommandError extends Schema.TaggedError<GhCommandError>()(
  "GhCommandError",
  {
    executable: Schema.String,
    exitCode: Schema.Int,
    stdout: Schema.String,
    stdoutTruncated: Schema.Boolean,
    stderr: Schema.String,
    stderrTruncated: Schema.Boolean,
  },
) {}

/** `gh` could not be run, such as when the executable is missing. */
export class GhPlatformError extends Schema.TaggedError<GhPlatformError>()(
  "GhPlatformError",
  { executable: Schema.String, cause: Schema.Defect() },
) {}

/** `gh` ran for longer than the timeout. */
export class GhTimeoutError extends Schema.TaggedError<GhTimeoutError>()(
  "GhTimeoutError",
  { executable: Schema.String, timeoutMs: Schema.Finite },
) {}

/** Output from `gh` could not be decoded, for example when it did not match the schema. */
export class GhDecodeError extends Schema.TaggedError<GhDecodeError>()(
  "GhDecodeError",
  { cause: Schema.Defect() },
) {}

/** Stdout grew past `GhOptions.maxOutputBytes`; the command was stopped. */
export class GhOutputLimitError extends Schema.TaggedError<GhOutputLimitError>()(
  "GhOutputLimitError",
  { executable: Schema.String, limitBytes: Schema.Int },
) {}

/** Operation options failed schema validation before any command was spawned. */
export class GhInvalidOptionsError extends Schema.TaggedError<GhInvalidOptionsError>()(
  "GhInvalidOptionsError",
  { cause: Schema.Defect() },
) {}

/** Every error the `Gh` service can fail with. */
export type GhError =
  | GhCommandError
  | GhPlatformError
  | GhTimeoutError
  | GhDecodeError
  | GhOutputLimitError
  | GhInvalidOptionsError;
