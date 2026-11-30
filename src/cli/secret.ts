import { Effect } from "effect";
import { Gh, type GhOptions } from "./gh.js";

export type App = "actions" | "agents" | "codespaces" | "dependabot";

/**
 * Where a secret lives: the repository by default, or one of an environment,
 * an organisation or the user. Pick at most one of `environment`,
 * `organization` and `user`.
 */
export interface Level {
  readonly repo?: string;
  readonly environment?: string;
  readonly organization?: string;
  readonly user?: boolean;
  readonly app?: App;
}

const levelArgs = (level: Level) => [
  ...(level.repo === undefined ? [] : ["--repo", level.repo]),
  ...(level.environment === undefined ? [] : ["--env", level.environment]),
  ...(level.organization === undefined ? [] : ["--org", level.organization]),
  ...(level.user ? ["--user"] : []),
  ...(level.app === undefined ? [] : ["--app", level.app]),
];

/** Input for {@link set}. */
export interface SetInput extends Level {
  readonly name: string;
  /** Sent through stdin, so it never appears in the process arguments. */
  readonly value: string;
  /** Organisation secret visibility, `private` by default. */
  readonly visibility?: "all" | "private" | "selected";
  /** Repositories that can access an organisation or user secret. */
  readonly repos?: ReadonlyArray<string>;
  /** Let no repository access the organisation secret. */
  readonly noReposSelected?: boolean;
}

/** Set a secret, encrypted locally by gh before it is sent. */
export const set = Effect.fn("Secret.set")(function* (
  input: SetInput,
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "secret",
      "set",
      ...levelArgs(input),
      ...(input.visibility === undefined
        ? []
        : ["--visibility", input.visibility]),
      ...(input.repos === undefined ? [] : ["--repos", input.repos.join(",")]),
      ...(input.noReposSelected ? ["--no-repos-selected"] : []),
      "--",
      input.name,
    ],
    { ...options, stdin: input.value },
  );
});
