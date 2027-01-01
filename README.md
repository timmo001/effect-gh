# effect-gh

An Effect v4 client for GitHub's REST and GraphQL APIs, with typed errors,
retries and uploads.

Inspired by the Effect-native API in
[dmmulroy/herdr-ts-sdk](https://github.com/dmmulroy/herdr-ts-sdk).

## Requirements

- Effect matching `peerDependencies.effect` in [package.json](package.json).
- A GitHub token: a personal access token, an app installation token or the
  token of a signed-in GitHub CLI. See [Authentication](#authentication).
- An ESM consumer. Bun runs the TypeScript source directly; Node uses the compiled
  JavaScript in a built package.

The main entry sends requests with `fetch`, so it needs no platform adapter and
runs anywhere `fetch` does. The GitHub CLI is only needed for
`Auth.layerFromGhCli` and the [`/cli` subpath](#the-cli-subpath).

## Install

### Bun

Run from your application directory:

```sh
bun add github:timmo001/effect-gh
bun add "effect@$(bun -p 'require("@timmo001/effect-gh/package.json").peerDependencies.effect')"
```

Commit `package.json` and `bun.lock` in your application to preserve the resolved
GitHub revision and dependency versions. The `bun` export resolves to
`src/index.ts`, and types resolve to the same source. GitHub installs need no
build step or consumer patch.

### Node

Run from your application directory to build and install a package from source
with the [mise](https://mise.jdx.dev/getting-started.html)-pinned tools:

```sh
git clone https://github.com/timmo001/effect-gh.git .effect-gh
(
  cd .effect-gh &&
    mise install &&
    mise run install &&
    mise exec -- npm pack --pack-destination ..
)
bun add ./timmo001-effect-gh-*.tgz
bun add "effect@$(bun -p 'require("@timmo001/effect-gh/package.json").peerDependencies.effect')"
```

Keep the archive with your application for repeatable installs. The `.effect-gh`
checkout is only needed to build it.

The first npm publication is pending. After publication, either runtime can
install directly from npm:

```sh
bun add @timmo001/effect-gh
bun add "effect@$(bun -p 'require("@timmo001/effect-gh/package.json").peerDependencies.effect')"
```

## Authentication

The `GitHub` service needs a token. Pick where it comes from:

```ts
import { Redacted } from "effect";
import { Auth, layer } from "@timmo001/effect-gh";

// GH_TOKEN, then GITHUB_TOKEN, from the environment.
const fromEnv = Auth.layerFromEnv();

// A token you already hold. Always a Redacted, so it can't reach logs or errors.
const fromToken = layer({ token: Redacted.make(process.env.MY_TOKEN ?? "") });

// The account the GitHub CLI is signed in to. Runs `gh auth token` once when the
// layer builds, then talks to the API directly. Needs a ChildProcessSpawner.
const fromGhCli = Auth.layerFromGhCli();
```

Every layer here needs a `FileSystem` too, which uploads use to read local files.
Provide one such as `NodeServices.layer` from `@effect/platform-node`.

`layer(options)` takes `token`, and optionally `baseUrl`, `userAgent` and
`timeout` (an Effect duration, none by default). `Auth.layerFromEnv(settings?)`
and `Auth.layerFromGhCli({ hostname?, ...settings }, ghOptions?)` take the same
settings without the token. `Auth.Token.fromEnv` and `Auth.Token.fromGhCli` give
the token itself. `Auth.scopes()` returns the token's classic OAuth scopes from
the `x-oauth-scopes` header, or `None` for fine-grained and installation tokens.

For GitHub Enterprise Server, set `baseUrl` to `https://HOST/api/v3`, or pass
`hostname` to `Auth.layerFromGhCli`.

A layer's token is only sent to one host: github.com, or `baseUrl`'s. A request
that a `hostname`, `HOST/OWNER/REPO` repository, URL or `Link` header would send
elsewhere, or without the https of the layer's root, fails with
`GitHubInvalidOptionsError` before anything is sent. So does a request with a
`Host` header, userinfo in its URL or `baseUrl`, or a scheme other than http and
https. To talk to two hosts, build two layers.

`layerFromGhCli` is the only part of the main entry that runs `gh`. Provide the
platform layer for its `ChildProcessSpawner`, for example `NodeServices.layer`
from `@effect/platform-node`.

## Core SDK

`GitHub` is the service tag. Its layer holds the token and sends requests with
`fetch`; nothing runs until an operation does. Consumers choose the runtime.

```ts
import { Effect, Schema } from "effect";
import { Auth, GitHub } from "@timmo001/effect-gh";

const program = Effect.gen(function* () {
  const github = yield* GitHub;
  return yield* github.rest(
    { endpoint: "user", method: "GET" },
    Schema.Struct({ login: Schema.String }),
  );
}).pipe(Effect.provide(Auth.layerFromEnv()));
```

- `send(request)` returns the status, lower-cased headers and body text.
- `rest(request, schema)` decodes one JSON response.
- `restPages(request, pageSchema)` follows `Link` headers and streams each
  decoded page.
- `graphql(query, variables, schema, { hostname }?)` posts a document and decodes
  `data`.
- `upload({ repositoryId, path, contentType })` uploads an attachment.
- `rateLimit(resource)` returns an `Option` of the quota the last response for
  that resource reported.

A request has a `method`, an `endpoint` and optionally `hostname`, `query`,
`headers` and a JSON `body`. Prefer the typed operations below and the
[`Api`](#api-requests) helpers; reach for the service methods when you need
something they don't cover.

`layerHttpClient` builds the same layer on top of an Effect `HttpClient`, for
consumers that supply their own.

Errors are tagged and form the union `GitHubError`:

- `GitHubHttpError`: a non-success status, with `status`, `method`, `url`,
  `message`, `documentationUrl`, `retryAfter` and `rateLimit` headers.
- `GitHubGraphQLError`: a GraphQL response with `errors`, each with its message,
  type and path.
- `GitHubNetworkError`: the request never got a response.
- `GitHubTimeoutError`: the layer's `timeout` elapsed.
- `GitHubDecodeError`: a response that isn't JSON or doesn't match the schema.
- `GitHubInvalidOptionsError`: operation options rejected before sending.
- `GitHubFileError`: a local file for an upload couldn't be read.

Interruption stays an Effect interruption rather than becoming an SDK error.

## API requests

`Api.json(request, schema)` decodes one JSON response. `Api.empty(request)` runs
a request whose body is not needed, such as a 204 mutation. `Api.text(request)`
returns the body as text, for raw file contents and other non-JSON media types.
`Api.headers(request)` returns the response headers with lower-cased names; use
method `HEAD` to skip the body. `Api.raw(request)` returns the status, headers
and body text. Every request specifies a method.

```ts
import { Api } from "@timmo001/effect-gh";
import { Schema } from "effect";

const viewer = Api.json(
  { endpoint: "user", method: "GET" },
  Schema.Struct({ login: Schema.String }),
);

const subscription = Api.empty({
  endpoint: "notifications/threads/123/subscription",
  method: "PUT",
  body: { ignored: true },
});
```

Requests accept `hostname`, `headers`, `query` and a JSON `body`. Query values
are URL-encoded; arrays repeat the key.

`Api.pages(request, pageSchema)` runs a bodyless REST GET and follows `Link`
headers. The result is an array of decoded **pages**, not flattened items: use an
array schema for array endpoints, or an object schema for envelopes such as
`{ workflow_runs: [...] }`. It buffers all pages and does not provide a
snapshot-consistency guarantee. `Api.pageStream(request, pageSchema)` gives the
pages as a `Stream`. For GraphQL, use [`Graphql.query`](#graphql).

`Api.conditional(request, schema, validators?)` runs a REST GET that sends the
`etag` and `lastModified` from an earlier response as `If-None-Match` and
`If-Modified-Since`. It returns `Modified` with the decoded body and the
validators for next time, or `NotModified` when GitHub answers 304, which costs
no primary rate limit. Both carry the response headers, such as
`x-poll-interval` for notifications. GraphQL has no conditional requests.

```ts
import { Api } from "@timmo001/effect-gh";
import { Effect, Schema } from "effect";

const poll = (validators: Api.Validators) =>
  Api.conditional(
    { endpoint: "notifications", method: "GET" },
    Schema.Array(Schema.Struct({ id: Schema.String })),
    validators,
  ).pipe(
    Effect.map(
      Api.Conditional.$match({
        Modified: ({ value, validators }) => ({ value, validators }),
        NotModified: () => null,
      }),
    ),
  );
```

### Retries

`send`, `rest`, `graphql` and every operation fail on the first error and never
retry by themselves. Mutations can have taken effect even when the connection
drops, so only retry known-idempotent reads.

`GitHub.retryTransient(options?)` retries an effect failing with `GitHubError`
while `isTransient` holds: timeouts, network failures, HTTP 408 and 5xx gateway
statuses, and rate limits. It defaults to three retries (`times`) with jittered
exponential backoff from 250 milliseconds, capped at 10 seconds
(`defaultRetrySchedule`); pass `schedule` or `times` to change either. Decode
errors, authentication failures and other 4xx statuses are not transient.

A 403 or 429 is a rate limit when it carries `retry-after` or
`x-ratelimit-remaining: 0`. The retry then waits until the reset (or the
`retry-after` seconds) plus one second instead of backing off, and gives up with
the original error when that wait is longer than `maxWait`, 60 seconds by
default.

```ts
import { Api, GitHub } from "@timmo001/effect-gh";
import { Schema } from "effect";

const viewer = Api.json(
  { endpoint: "user", method: "GET" },
  Schema.Struct({ login: Schema.String }),
).pipe(GitHub.retryTransient({ times: 2, maxWait: "30 seconds" }));
```

`isTransient(error)`, `isRateLimited(error)`, `rateLimitWait(error)` and
`httpStatus(error)` expose the same classification for consumers mapping
`GitHubError` into their own errors.

### Rate limits

`RateLimit.get(resource?)` reads the `core` (default), `graphql` or `search`
quota. It uses the `x-ratelimit-*` headers of the last response for that
resource, and falls back to `GET /rate_limit`, which does not count against it.
`RateLimit.cached(timeToLive)` builds an Effect `Cache` of those reads keyed by
resource. Failed reads are not kept, and `Cache.invalidate` forces a fresh read
after a rate-limited failure. `RateLimit.guard(cache, options?)` checks that
cache before a request: once remaining requests drop to `minRemaining` (default 0) it sleeps until the reset when that is within `maxWait` (default 60 seconds),
and otherwise fails with `RateLimitExhausted`.

## Repository and issues

```ts
import { Issue, Repository } from "@timmo001/effect-gh";

const repository = Repository.view("owner/repo");
const issues = Issue.list({ repo: "owner/repo", state: "open", limit: 50 });
const issue = Issue.view(42, { repo: "owner/repo" });
```

Repositories are `OWNER/REPO`, or `HOST/OWNER/REPO` for Enterprise Server. There
is no working-directory fallback, so `repo` is required wherever an operation
needs one. Issues are numbers or issue URLs, which name their own repository.
Invalid selectors and numeric options fail with `GitHubInvalidOptionsError`
before any request.

`Repository.view(repo)` returns the repository name, URL, privacy and nullable
default branch. `Issue.list` defaults to 30 open issues and supports state,
limit, labels, assignee and search filters. `Issue.view` includes the body.

`Issue.get` and `Issue.query` take a `fields` tuple, such as
`["number", "body", "labels", "comments"]`, and decode exactly those fields,
including `assignees`, `milestone`, `stateReason`, `issueType`, `parent`,
`subIssues`, `subIssuesSummary`, `blockedBy` and `blocking`. `PullRequest.get`
and `PullRequest.query` work the same way, with `files`, `milestone`,
`additions`, `deletions`, `changedFiles`, `mergeable`, `mergedBy` and more.
Fields that need Projects or reactions (`projectCards`, `projectItems`,
`reactionGroups`), plus `statusCheckRollup` (use `PullRequest.checks`),
`latestReviews`, `reviewRequests` and `closingIssuesReferences`, aren't selectable.

Authors of issues and pull requests (and `mergedBy`) read through GraphQL name a
Bot as `app/<login>`, such as `app/renovate`, like `gh` does. Comment and review
authors stay plain (`renovate`), as in `gh`, and REST reads (`Comment`, `Review`,
releases and search) keep GitHub's `renovate[bot]`. Match each form if you
compare logins across surfaces.

`Issue.create` returns the new issue's URL; `edit`, `comment`,
`close` and `reopen` cover the common mutations. `Issue.remove` deletes without a
prompt, and can't be undone. `lock`, `unlock`, `pin`, `unpin`, `transfer`,
`linkedBranches`, `develop` and `status` cover the rest.

`create`, `edit` and `comment` on issues and pull requests upload image and
video [`attachments`](#attachments).

`Repository.readFile({ repo, path, ref? })` reads a text file and
`Repository.readDir({ repo, path?, ref? })` lists a directory, both without
cloning. `Repository.create`, `edit`, `remove` (needs the `delete_repo` scope),
`fork`, `list`, `archive`, `unarchive`, `rename` and `sync` cover the rest.
`Autolink` and `DeployKey` manage a repository's autolinks and deploy keys.
`Template` returns `.gitignore` and licence templates and `Ruleset` lists and
views rulesets, both as structured values.

### Issue artifacts

```ts
import { IssueArtifact } from "@timmo001/effect-gh";

const artifacts = IssueArtifact.list(142, { repo: "owner/repo" });
const plan = IssueArtifact.view(142, 2, { repo: "owner/repo" });
```

Issue artifacts are in public preview: GitHub refuses them on repositories that
aren't enrolled. Bodies are text only; there are no file sources. `list`,
`view`, `create`, `edit`, `content` and `remove` take an issue, an artifact and
`repo`. Downloading artifacts to disk and parsing the CLI's results moved to the
[`/cli` subpath](#the-cli-subpath).

## Pull requests

```ts
import { PullRequest } from "@timmo001/effect-gh";

const pullRequests = PullRequest.list({ repository: "owner/repo" });
const pullRequest = PullRequest.view(42, { repository: "owner/repo" });
const checks = PullRequest.checks(42, {
  repository: "owner/repo",
  required: true,
});
```

Pull requests are numbers or URLs; branch names are not selectors. Options take
`repository`. Lists default to 30 open PRs, with optional state, limit, base and
head filters.

`PullRequest.get` and `PullRequest.query` take a `fields` tuple and decode
exactly those fields. `create` returns the URL; `edit`, `merge` (now or
`auto`), `disableAutoMerge`, `diff`, `close`, `reopen`, `ready`, `comment`,
`lock`, `unlock`, `revert`, `review`, `updateBranch` and `status` cover the
rest. `PullRequest.checkout` needs git, so it is on the
[`/cli` subpath](#the-cli-subpath).

## Workflow runs

```ts
import { Workflow } from "@timmo001/effect-gh";

const runs = Workflow.list({ repo: "owner/repo", branch: "main", limit: 20 });
const run = Workflow.view({ repo: "owner/repo", runId: 123, attempt: 2 });
const logs = Workflow.logs({
  repo: "owner/repo",
  runId: 123,
  attempt: 2,
  failedOnly: true,
});
const progress = Workflow.watch({
  repo: "owner/repo",
  runId: 123,
  interval: 3,
});
```

Workflow operations require `repo`. Lists default to at most 20 runs, with
branch, commit, workflow and status filters. A run has `databaseId`, `attempt`,
`headBranch`, `headSha`, `status`, `conclusion`, `url`, `workflowName`, `name`
and `event`. `Workflow.logs` returns buffered text and supports an explicit
attempt and job.

`Workflow.watch` is a `Stream` of `Run`: it views the run every `interval`
seconds (three by default) and emits each poll until the run completes. Use REST
page schemas through `Api` when a consumer needs snake_case fields, page
envelopes or attempt-specific jobs.

`Workflow.jobs` returns a run's jobs and steps. `Workflow.dispatch` starts a
`workflow_dispatch` run with an optional ref and string inputs, and
`Workflow.rerun` reruns a run, only its failed jobs (`failedOnly`) or one `job`.
`Workflow.cancel` (with `force`) and `Workflow.remove` manage a run.
`Workflow.listWorkflows`, `viewWorkflow`, `enable` and `disable` manage
workflows by file name, name or ID. `Workflow.open` and `Workflow.download` are
on the [`/cli` subpath](#the-cli-subpath).

### Caches, secrets and variables

```ts
import { Cache, Secret, Variable } from "@timmo001/effect-gh";

const caches = Cache.list({ repo: "owner/repo", key: "node-" });
const removed = Cache.remove({ repo: "owner/repo", all: true });
const secrets = Secret.list({ organization: "acme" });
const vars = Variable.list({ repo: "owner/repo", environment: "prod" });
const mode = Variable.get({ repo: "owner/repo", name: "MODE" });
```

`Cache.remove` takes an `id`, a `key` (with `ref`) or `all`. `Secret` and
`Variable` act on a `repo` (with an `environment` for an environment's), an
`organization` or, for secrets, the `user`. Secret lists return names only, and `Secret.publicKey`
returns the key for encrypting a value. Setting a secret needs local encryption,
so `Secret.set` is on the [`/cli` subpath](#the-cli-subpath); `Variable.set` is
here.

## Reviews, comments and discussions

```ts
import { Comment, Discussion, Review } from "@timmo001/effect-gh";

const threads = Review.threads({
  repo: "owner/repo",
  number: 42,
  unresolvedOnly: true,
});
const resolve = Review.resolve({ threadId: "PRRT_..." });
const review = Review.submit({
  repo: "owner/repo",
  number: 42,
  event: "COMMENT",
  body: "A few notes",
  comments: [{ path: "src/a.ts", line: 12, startLine: 10, body: "Rename" }],
});
const comments = Comment.list({ repo: "owner/repo", number: 42 });
const discussions = Discussion.list({ repo: "owner/repo", limit: 10 });
```

- `Review.list` returns every review. `Review.threads` returns every review
  thread with resolution, outdated state, path, line and its first 100
  comments; `unresolvedOnly` drops resolved threads. `Review.reply`,
  `Review.resolve` and `Review.unresolve` take a thread's node ID.
  `Review.submit` posts an `APPROVE`, `REQUEST_CHANGES` or `COMMENT` review with
  inline comments.
- `Comment.list` returns a pull request's or issue's conversation comments.
  `Comment.edit` and `Comment.remove` take a comment's numeric ID, with
  `kind: "review"` for inline review comments.
- `Discussion.view`, `list`, `comments`, `comment`, `reply`, `create` and `edit`
  use GraphQL.

Mutations never retry.

## GraphQL

`Graphql.query(document, variables, schema, options?)` posts through the
`GitHub` service and decodes `data` with the schema. A response with `errors`
fails with `GitHubGraphQLError`, carrying each error's message, type and path.
Pass `hostname` in the options to name the layer's GitHub Enterprise Server host.

`Graphql.operations(document)` parses a document with the `graphql` package,
without running it, and returns each operation's kind (`query`, `mutation` or
`subscription`), name and top-level field names, with aliases resolved and
fragments expanded. Use it to tell reads from writes. Invalid syntax fails with
`GraphqlParseError`.

## Attachments

`Attachment.upload({ repository, path, contentType?, bytes? })` uploads a file
the way the web editor does and returns its URL for Markdown. Pass `bytes` to
upload what you've already read, so a file that changes afterwards isn't what
goes up; `path` then only gives the name and content type. `GitHub.upload` is the
lower-level call it uses, taking the repository ID.

`PullRequest.create` returns the pull request's `url`, and `head.sha`, the
commit GitHub opened it at.

Text writes that take `attachments` (`Issue.create`, `edit` and `comment`,
`PullRequest.create`, `edit` and `comment`, `Discussion.create` and `edit`,
and `IssueArtifact.edit`) upload each file as `<file>` or `<file>#<alt text>`,
swap its local path in the text for the URL, and append any file the text
doesn't reference. The content type is inferred from the extension unless given.
`Attachment.attach`, `attachOne`, `markdownLink` and `contentType` are the
pieces.

Private repositories fail with `AttachmentPrivateRepositoryError`, because their
assets 404 for anyone without access. Assets 404 until they are used in a post.
A 404 from the upload means the token can't write to the repository. Uploads go
to `uploads.github.com`, so they only work on a github.com layer. They never
retry, and fail with `GitHubFileError` when the file can't be read.

## Other modules

- `Label`: `list`, `create`, `edit`, `remove` and `clone`.
- `Release`: `view`, `exists`, `list`, `create`, `edit`, `remove` and
  `removeAsset`. Uploading, downloading and verifying assets are on the
  [`/cli` subpath](#the-cli-subpath).
- `Search`: `code`, `commits`, `issues`, `prs` and `repos`.
- `Gist`: `create` and `edit` take file contents, not paths. `list`, `view`,
  `viewFiles`, `rename` and `remove` cover the rest.
- `SshKey` and `GpgKey`: `add` (the key text), `remove` and a structured `list`.
- `Org.list` returns the logins of your organisations.
- `Project` decodes Projects v2 through GraphQL: `view`, `list`, `create`,
  `copy`, `edit`, `close`, `remove`, `markTemplate`, `link`, `unlink`, the
  `field*` operations and the `item*` operations.
- `Fields` holds the field schemas the typed reads select.

## The `/cli` subpath

Everything that needs the `gh` executable, git or the local file system lives in
`@timmo001/effect-gh/cli`. It has its own `Gh` service and `layer`, which need a
consumer-provided `ChildProcessSpawner`, and its own errors: `GhCommandError`,
`GhPlatformError`, `GhTimeoutError`, `GhOutputLimitError`, `GhDecodeError` and
`GhInvalidOptionsError`, with the union `GhError`.

```ts
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Gh, Stack, layer } from "@timmo001/effect-gh/cli";

const ghLayer = layer({ timeout: "30 seconds" }).pipe(
  Layer.provide(NodeServices.layer),
);

const program = Stack.view({ cwd: "/path/to/checkout" }).pipe(
  Effect.provide(ghLayer),
);
```

`Gh` has `execute`, `json`, `stream` and `interactive`, and `GhOptions` accepts
`executable`, `cwd`, `env`, `stdin`, `timeout` and `maxOutputBytes`. It keeps
the CLI's own `retryTransient`, `isTransient`, `isRateLimited`, `httpStatus` and
`defaultRetrySchedule` for `GhError`.

| Module            | Contents                                                                            |
| ----------------- | ----------------------------------------------------------------------------------- |
| `Auth`            | `status`, `hasToken`, `login`, `logout`, `refresh`, `setupGit`, `switchAccount`     |
| `Version`         | `version`, the installed gh version                                                 |
| `Config`, `Alias` | gh's settings and aliases                                                           |
| `Extension`       | List, install, remove, upgrade, search, exec and create extensions                  |
| `Stack`           | The [gh-stack](https://github.com/github/gh-stack) extension: stacked pull requests |
| `Status`          | gh's status report                                                                  |
| `Skill`           | The `gh skill` commands                                                             |
| `AgentTask`       | The preview `gh agent-task` commands                                                |
| `Attestation`     | Download and verify attestations                                                    |
| `Codespace`       | Codespaces                                                                          |
| `Repository`      | `clone`, `cloneInteractive`, `browse`, `setDefault`, `unsetDefault`, `viewDefault`  |
| `PullRequest`     | `checkout`                                                                          |
| `Workflow`        | `open`, `download`                                                                  |
| `Release`         | `upload`, `download`, `verify`, `verifyAsset`                                       |
| `Gist`            | `clone`                                                                             |
| `Secret`          | `set`                                                                               |
| `IssueArtifact`   | `download`, `parseResults`                                                          |

These gh commands only make sense on a terminal or in a browser, so the SDK
doesn't wrap them: `browse`, `completion`, `copilot`, `licenses`, `preview`,
`extension browse`, the interactive `auth login` (use `Auth.login` with a
token), `codespace ssh`, `code`, `jupyter` and `ports forward`. Use
`Gh.interactive` to run one on the terminal.

## Migrating from 0.x

0.x wrapped the `gh` executable; 1.0 talks to the API with a token.

- `Gh`, `GhOptions` and the `Gh*` errors are no longer in the main entry. Provide
  `GitHub` through `layer`, `Auth.layerFromEnv` or `Auth.layerFromGhCli`
  instead, and handle `GitHubError`. They remain on `@timmo001/effect-gh/cli`.
- The per-call `options` argument is gone. Set `timeout` and `userAgent` on the
  layer, and use `GitHub.retryTransient` for retries.
- `Gh.retryTransient` retries `GhError`. Use `GitHub.retryTransient` for
  `GitHubError`, which also waits out rate limits.
- `repo` is required wherever 0.x fell back to the working directory, such as
  `Repository.view`, `Issue.list` and `Secret.list`.
- Pull request selectors are numbers or URLs. Branch names no longer work.
- `GpgKey`, `SshKey`, `Ruleset` and `Template` return structured values instead
  of gh's text.
- `Workflow.watch` is a `Stream` of `Run` rather than stdout chunks. It no
  longer needs `--compact` support or fails when the run does.
- `Gist.create` and `Gist.edit` take file contents, not paths.
- `IssueArtifact` bodies are text only: `sources` and `bodyFile` are gone.
- `Api.pages` follows `Link` headers instead of `--paginate --slurp`, and
  `Api.raw` returns the status, headers and body text instead of stdout and an
  exit code.
- `Cli.version`, `Auth` (other than `scopes`), `Config`, `Alias`, `Stack`,
  `Status`, `Extension`, `AgentTask`, `Attestation`, `Codespace`, `Skill`,
  `Repository.clone` and friends, `PullRequest.checkout`, `Workflow.open` and
  `download`, `Release.upload`, `download` and the verifiers, `Gist.clone`,
  `Secret.set` and `IssueArtifact.download` moved to the cli subpath.

## Consumer examples

- [Notifications](https://github.com/timmo001/effect-gh/blob/main/examples/notifications.ts): nullable notification fields,
  single-page counts, mark-read/done and subscription requests with empty
  responses, and building the layer from a token.
- [Workflow runs](https://github.com/timmo001/effect-gh/blob/main/examples/workflow-runs.ts): REST page envelopes, branch and SHA
  filtering, retained run attempts, attempt-specific jobs and failed logs.

These examples are typechecked and tested against fixtures matching the dotfiles
and Herdr Workflow Watch contracts. They preserve the data needed by those
consumers; filtering policy, reconciliation, completeness checks and runtime
ownership stay with the application. They are migration references, not drop-in
replacements for either existing service.

## Agent skill

[The effect-gh skill](https://github.com/timmo001/effect-gh/blob/main/skills/effect-gh/SKILL.md)
guides Effect integrations towards the package and its current documentation.
It follows the [Agent Skills specification](https://agentskills.io/specification).
Install it with:

```sh
npx skills add timmo001/effect-gh
```

Or import the complete `skills/effect-gh/` directory unchanged into your skill
collection; it has no client-specific configuration or local path dependencies.

## Development

Use the tool versions pinned in [mise.toml](mise.toml) and Bun for dependencies.

```sh
mise run check ::: build
```

### Tooling drift

[tooling.yml](tooling.yml) records the gh release the SDK was last reviewed
against, and [tooling/gh](tooling/gh) holds a snapshot of the help and `--json`
fields of every wrapped command at that release, plus the help of gh itself and
of each command group the SDK wraps, so a new command or subcommand shows up
too. Upkeep's
[`drift` job](https://upkeep.timmo.dev/running#drift) compares the reviewed
release with the latest [cli/cli](https://github.com/cli/cli/releases) release
and flags it when it moves.

To review a new release, run `mise run tooling:refresh <tag>`, which downloads
that gh release through [scripts/gh-contract.ts](scripts/gh-contract.ts) and
regenerates the snapshot. Review the diff against the wrappers in `src/`; a
change here may also need one in the repositories that use the SDK. Record the
review by setting `reviewed` in [tooling.yml](tooling.yml) and pushing. Add a
command to the list in that script when the SDK starts wrapping it, and its
group when the SDK wraps a new one.

The [gh-stack](https://github.com/github/gh-stack) extension is tracked the
same way: [tooling/gh-stack](tooling/gh-stack) holds the help of every
`gh stack` command at the reviewed release, plus `source.txt`, the parts of its
source no help page shows: the `view --json` structure, the exit codes and how
`sync` reports its end. Run `mise run tooling:refresh:stack <tag>` to refresh
it from a release. The refresh fails when that source no longer matches, since
`Stack` may read it wrongly too.

## Releases

To inspect the package locally, run `mise exec -- npm pack --dry-run`; the pack
hook builds `dist/`.
The package includes only the ESM build, declarations, README, licence and package
metadata.

Before the first automated publication, configure npm trusted publishing for
`timmo001/effect-gh` and workflow filename `release.yml`. An initial package
publication may be needed before that configuration is available. The release
workflow uses the shared npm publisher and resolves Bun and Node versions from
`mise.toml` through mise.

For a release, set the package version, keep `bun.lock` in sync, and pass
`mise run check` and `mise run build`. Commit and push the reviewed version, then
publish a GitHub release with a tag matching the version exactly, such as `0.1.0`.
The publisher verifies the tag against the package version, validates and builds
the package, then publishes to npm with provenance.
