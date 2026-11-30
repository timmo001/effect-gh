import { Effect } from "effect";
import { Gh, type GhOptions } from "./gh.js";

/** Input for {@link clone} and {@link cloneInteractive}. */
export interface CloneInput {
  /** [HOST/]OWNER/REPO or a clone URL. */
  readonly repository: string;
  readonly directory: string;
  /** Extra `git clone` flags, such as `--depth 1`. */
  readonly gitArgs?: ReadonlyArray<string>;
}

const cloneArgs = (input: CloneInput) => [
  "repo",
  "clone",
  input.repository,
  input.directory,
  ...(input.gitArgs?.length ? ["--", ...input.gitArgs] : []),
];

/** Clone with captured output. Captured stdio cannot answer prompts, so pass non-interactive git settings in `env`. */
export const clone = Effect.fn("Repository.clone")(function* (
  input: CloneInput,
  options?: GhOptions,
) {
  const gh = yield* Gh;
  const output = yield* gh.execute(cloneArgs(input), options);

  return { stdout: output.stdout, stderr: output.stderr };
});

/** Clone on the terminal, so git can show progress and ask for credentials. */
export const cloneInteractive = Effect.fn("Repository.cloneInteractive")(
  function* (
    input: CloneInput,
    options?: Omit<GhOptions, "stdin" | "maxOutputBytes">,
  ) {
    const gh = yield* Gh;

    yield* gh.interactive(cloneArgs(input), options);
  },
);

/** Open a repository, or one of its sections, in the browser. */
export const browse = Effect.fn("Repository.browse")(function* (
  input: {
    readonly repo: string;
    readonly section?:
      "actions" | "projects" | "releases" | "settings" | "wiki";
  },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "browse",
      ...(input.section === undefined ? [] : [`--${input.section}`]),
      "--repo",
      input.repo,
    ],
    options,
  );
});

/** Set the working directory's default repository, from `OWNER/REPO` or a git remote name. */
export const setDefault = Effect.fn("Repository.setDefault")(function* (
  input: { readonly repo: string },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(["repo", "set-default", "--", input.repo], options);
});

/** Unset the working directory's default repository. */
export const unsetDefault = Effect.fn("Repository.unsetDefault")(function* (
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(["repo", "set-default", "--unset"], options);
});

/** The working directory's default repository, as gh prints it. */
export const viewDefault = Effect.fn("Repository.viewDefault")(function* (
  options?: GhOptions,
) {
  const gh = yield* Gh;
  const output = yield* gh.execute(["repo", "set-default", "--view"], options);

  return output.stdout.trim();
});
