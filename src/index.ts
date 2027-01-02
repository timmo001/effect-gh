/**
 * An Effect v4 client for GitHub's REST and GraphQL APIs, with typed errors,
 * retries and uploads.
 *
 * @module
 */

export {
  GitHub,
  layer,
  layerHttpClient,
  rateLimitHeaders,
  type GraphQLOptions,
  type Interface,
  type LayerOptions,
  type RateLimitSnapshot,
  type RestRequest,
  type RestResponse,
  type UploadInput,
} from "./http.js";

export {
  GitHubDecodeError,
  GitHubFileError,
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubInvalidOptionsError,
  GitHubNetworkError,
  GitHubTimeoutError,
  GraphQLErrorEntry,
  type GitHubError,
  type RateLimitHeaders,
} from "./errors.js";

export {
  defaultRetrySchedule,
  httpStatus,
  isRateLimited,
  isTransient,
  rateLimitWait,
  type RetryTransientOptions,
} from "./transient.js";

/** Token configuration and layers, from a value, the environment or `gh`. */
export * as Auth from "./auth.js";

/** Helpers that build GraphQL field selections and flatten connections. */
export * as Fields from "./fields.js";

/** Raw REST requests, with pagination and conditional requests. */
export * as Api from "./api.js";

/** Read rate limits and guard work against running out of quota. */
export * as RateLimit from "./rate-limit.js";

/** View, create, fork, sync and manage repositories and read their files. */
export * as Repository from "./repository.js";

/** List, create, edit and manage issues. */
export * as Issue from "./issue.js";

/** Manage the artifacts attached to issues. */
export * as IssueArtifact from "./issue-artifact.js";

/** List, create, review, merge and manage pull requests. */
export * as PullRequest from "./pull-request.js";

/** GitHub Actions workflows, runs, jobs and logs. */
export * as Workflow from "./workflow.js";

/** Create, edit, list and clone repository labels. */
export * as Label from "./label.js";

/** Create, edit, list and remove releases and their assets. */
export * as Release from "./release.js";

/** Search code, commits, issues, pull requests and repositories. */
export * as Search from "./search.js";

/** Run GraphQL documents and list their operations. */
export * as Graphql from "./graphql.js";

/** Submit pull request reviews and manage review threads. */
export * as Review from "./review.js";

/** List, create and reply to GitHub Discussions. */
export * as Discussion from "./discussion.js";

/** List, edit and remove comments. */
export * as Comment from "./comment.js";

/** Upload files as attachments and link to them from Markdown. */
export * as Attachment from "./attachment.js";

/** Manage a repository's autolink references. */
export * as Autolink from "./autolink.js";

/** List and remove GitHub Actions caches. */
export * as Cache from "./cache.js";

/** Manage a repository's deploy keys. */
export * as DeployKey from "./deploy-key.js";

/** Create, view, edit and remove gists. */
export * as Gist from "./gist.js";

/** Manage the authenticated user's GPG keys. */
export * as GpgKey from "./gpg-key.js";

/** List organisations. */
export * as Org from "./org.js";

/** Manage GitHub Projects, their fields and their items. */
export * as Project from "./project.js";

/** View repository and organisation rulesets. */
export * as Ruleset from "./ruleset.js";

/** List and remove GitHub secrets and read public keys. */
export * as Secret from "./secret.js";

/** Manage the authenticated user's SSH keys. */
export * as SshKey from "./ssh-key.js";

/** Read GitHub's gitignore and licence templates. */
export * as Template from "./template.js";

/** Manage GitHub Actions variables. */
export * as Variable from "./variable.js";
