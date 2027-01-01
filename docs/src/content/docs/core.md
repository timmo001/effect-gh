---
title: Core SDK
description: The GitHub service, tokens, errors, attachments and the cli subpath.
---

`GitHub` is the service tag. Its layer holds a token and sends requests with `fetch`; nothing runs until an operation does. You choose the runtime, and no platform adapter is needed.

```ts
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, Schema } from "effect";
import { Auth, GitHub } from "@timmo001/effect-gh";

const program = Effect.gen(function* () {
  const github = yield* GitHub;
  return yield* github.rest(
    { endpoint: "user", method: "GET" },
    Schema.Struct({ login: Schema.String }),
  );
}).pipe(
  Effect.provide(Auth.layerFromEnv().pipe(Layer.provide(NodeServices.layer))),
);
```

## Tokens

```ts
import { Redacted } from "effect";
import { Auth, layer } from "@timmo001/effect-gh";

const fromEnv = Auth.layerFromEnv();
const fromToken = layer({ token: Redacted.make("ghp_...") });
const fromGhCli = Auth.layerFromGhCli();
```

- `Auth.layerFromEnv(settings?)` reads `GH_TOKEN`, then `GITHUB_TOKEN`.
- `layer({ token })` takes a `Redacted` token, so it can't reach logs or errors. It also accepts `baseUrl` (`https://HOST/api/v3` for Enterprise Server), `userAgent` and `timeout`. Like the other two it needs a `FileSystem`, such as `NodeServices.layer`, for uploads.
- `Auth.layerFromGhCli({ hostname?, ...settings }, ghOptions?)` runs `gh auth token` once when the layer builds, then talks to the API directly. It needs a `ChildProcessSpawner` from your platform layer.
  A layer's token is only sent to one host: github.com, or `baseUrl`'s. A request that a `hostname`, `HOST/OWNER/REPO` repository, URL or `Link` header would send elsewhere, or without the https of the layer's root, fails with `GitHubInvalidOptionsError` before anything is sent. So does a request with a `Host` header, userinfo in its URL or `baseUrl`, or a scheme other than http and https. To talk to two hosts, build two layers. Uploads work on github.com only.

`Auth.scopes()` returns the token's classic OAuth scopes, or `None` for fine-grained and installation tokens. `layerHttpClient` builds the layer on an Effect `HttpClient` you supply.

## Service methods

- `send(request)` returns the status, lower-cased headers and body text.
- `rest(request, schema)` decodes one JSON response.
- `restPages(request, pageSchema)` follows `Link` headers and streams each decoded page.
- `graphql(query, variables, schema, { hostname }?)` decodes `data`.
- `upload({ repositoryId, path, contentType })` uploads an attachment.
- `rateLimit(resource)` returns an `Option` of the quota the last response reported.

Prefer the typed operations. Reach for these only for something they don't cover.

## Errors

Errors are tagged, and `GitHubError` is their union:

| Error                       | When                                                              |
| --------------------------- | ----------------------------------------------------------------- |
| `GitHubHttpError`           | A non-success status, with `status`, `retryAfter` and `rateLimit` |
| `GitHubGraphQLError`        | A GraphQL response with `errors`                                  |
| `GitHubNetworkError`        | No response arrived                                               |
| `GitHubTimeoutError`        | The layer's `timeout` elapsed                                     |
| `GitHubDecodeError`         | Invalid JSON or a Schema mismatch                                 |
| `GitHubInvalidOptionsError` | Operation options rejected before sending                         |
| `GitHubFileError`           | A local file for an upload couldn't be read                       |

Interruptions stay Effect interruptions rather than becoming SDK errors.

## Attachments

`Attachment.upload({ repository, path, contentType?, bytes? })` uploads a file the way the web editor does and returns its URL for Markdown. Pass `bytes` to upload what you've already read, so a file that changes afterwards isn't what goes up; `path` then only gives the name and content type. Text writes that take `attachments` do the same for each `<file>` or `<file>#<alt text>`, swap the local path in the text for the URL and append files the text doesn't reference.

Private repositories fail with `AttachmentPrivateRepositoryError`. A 404 from the upload means the token can't write to the repository. Uploads never retry.

## The cli subpath

Everything that needs the `gh` executable or git lives in `@timmo001/effect-gh/cli`: its own `Gh` service and `layer` (with `GhOptions`, `execute`, `json`, `stream` and `interactive`), the `Gh*` errors, and the modules for `Auth` login and logout, `Config`, `Alias`, `Extension`, `Stack`, `Status`, `Skill`, `AgentTask`, `Attestation`, `Codespace` and `Version`. It also holds the operations that touch local files or git: `Repository.clone`, `PullRequest.checkout`, `Workflow.open` and `download`, `Release.upload`, `download` and the verifiers, `Gist.clone`, `Secret.set` and `IssueArtifact.download`.

```ts
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { Stack, layer } from "@timmo001/effect-gh/cli";

const ghLayer = layer({ timeout: "30 seconds" }).pipe(
  Layer.provide(NodeServices.layer),
);

const program = Stack.view({ cwd: "/path/to/checkout" }).pipe(
  Effect.provide(ghLayer),
);
```

## Migrating from 0.x

- `Gh`, `GhOptions` and the `Gh*` errors left the main entry. Provide `GitHub` instead and handle `GitHubError`. They remain on the cli subpath.
- The per-call `options` argument is gone. Set `timeout` and `userAgent` on the layer.
- `repo` is required wherever 0.x fell back to the working directory.
- Pull request selectors are numbers or URLs, not branch names.
- `GpgKey`, `SshKey`, `Ruleset` and `Template` return structured values.
- `Workflow.watch` streams `Run` values.
- `Gist.create` and `Gist.edit` take file contents, not paths.
- `IssueArtifact` bodies are text only.
- `Api.raw` returns the status, headers and body text, and `Api.pages` follows `Link` headers.
- Use `GitHub.retryTransient` where you used `Gh.retryTransient`.
