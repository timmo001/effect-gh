import { Effect } from "effect";
import { Gh, type GhOptions } from "./gh.js";

const repoArgs = (repository: string | undefined) =>
  repository === undefined ? [] : [`--repo=${repository}`];

/** Input for {@link checkout}. */
export interface CheckoutInput {
  /** [HOST/]OWNER/REPO. Defaults to the working directory's repository. */
  readonly repository?: string;
  /** Local branch name to use, instead of the head branch's name. */
  readonly branch?: string;
  /** Check out with a detached HEAD. */
  readonly detach?: boolean;
  /** Reset the existing local branch to the pull request's latest state. */
  readonly force?: boolean;
  readonly recurseSubmodules?: boolean;
  /** Check out into a worktree at this path. */
  readonly worktree?: string;
}

/** Check a pull request out in git. Set `cwd` in the options to choose the checkout. */
export const checkout = Effect.fn("PullRequest.checkout")(function* (
  selector: number | string,
  input: CheckoutInput = {},
  options?: GhOptions,
) {
  const gh = yield* Gh;
  const args = ["pr", "checkout", ...repoArgs(input.repository)];

  if (input.branch !== undefined) args.push(`--branch=${input.branch}`);

  if (input.detach) args.push("--detach");

  if (input.force) args.push("--force");

  if (input.recurseSubmodules) args.push("--recurse-submodules");

  if (input.worktree !== undefined) args.push(`--worktree=${input.worktree}`);
  args.push("--", String(selector));
  yield* gh.execute(args, options);
});
