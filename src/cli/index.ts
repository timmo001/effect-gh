/**
 * Typed Effect wrappers around the `gh` command line tool, for work that needs
 * the local binary rather than the API.
 *
 * @module
 */

export {
  Gh,
  GhChunk,
  GhOutput,
  layer,
  type GhOptions,
  type Interface,
} from "./gh.js";

export {
  GhCommandError,
  GhDecodeError,
  GhInvalidOptionsError,
  GhOutputLimitError,
  GhPlatformError,
  GhTimeoutError,
  type GhError,
} from "./errors.js";

export {
  defaultRetrySchedule,
  httpStatus,
  isRateLimited,
  isTransient,
  type RetryTransientOptions,
} from "./transient.js";

/** Log in, log out and inspect `gh` authentication. */
export * as Auth from "./auth.js";

/** Read the installed `gh` version. */
export * as Version from "./version.js";

/** Install, upgrade, search and run `gh` extensions. */
export * as Extension from "./extension.js";

/** Create, list and view agent tasks. */
export * as AgentTask from "./agent-task.js";

/** Manage `gh` command aliases. */
export * as Alias from "./alias.js";

/** Download and verify artifact attestations. */
export * as Attestation from "./attestation.js";

/** Create, manage and connect to codespaces. */
export * as Codespace from "./codespace.js";

/** Read and write `gh` configuration. */
export * as Config from "./config.js";

/** Search, install, update and publish agent skills. */
export * as Skill from "./skill.js";

/** Work with stacked pull requests through the `gh stack` extension. */
export * as Stack from "./stack.js";

/** Read the `gh status` overview. */
export * as Status from "./status.js";

/** Upload, download and verify release assets. */
export * as Release from "./release.js";

/** Clone and browse repositories and set the default one. */
export * as Repository from "./repository.js";

/** Open workflow runs in the browser and download their artifacts. */
export * as Workflow from "./workflow.js";

/** Clone gists. */
export * as Gist from "./gist.js";

/** Check out pull requests. */
export * as PullRequest from "./pull-request.js";

/** Download issue artifacts. */
export * as IssueArtifact from "./issue-artifact.js";

/** Set GitHub secrets. */
export * as Secret from "./secret.js";
