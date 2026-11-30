---
title: GitHub operations
description: The typed operations for repositories, issues, pull requests, workflows, reviews and more.
---

Each operation takes a required `repo` (or `repository`), as `OWNER/REPO` or `HOST/OWNER/REPO`; there is no working-directory fallback. Issues and pull requests are numbers or URLs. Selectors are validated before sending and fail with `GitHubInvalidOptionsError`.

| Module                                         | Covers                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `Repository`                                   | View, create, edit, fork, list, read files and directories               |
| `Issue`, `IssueArtifact`                       | List, query, create, edit, comment, close, link branches and artifacts   |
| `PullRequest`                                  | List, query, create, edit, merge, checks, diff and status                |
| `Workflow`                                     | Runs, jobs, logs, watch, dispatch, rerun and the workflows themselves    |
| `Cache`, `Secret`, `Variable`                  | Actions caches, secrets and variables                                    |
| `Review`, `Comment`, `Discussion`              | Review threads, submitted reviews, conversation comments and discussions |
| `Attachment`                                   | Upload an image or video for use in a post                               |
| `Auth`                                         | Layers and the token's scopes                                            |
| `Release`, `Label`, `Search`                   | Releases, labels and search                                              |
| `Project`                                      | Projects v2 through GraphQL                                              |
| `Gist`, `SshKey`, `GpgKey`, `DeployKey`, `Org` | Gists, keys and organisations                                            |
| `Autolink`, `Ruleset`, `Template`              | Autolinks, rulesets and templates                                        |

```ts
import { Issue, PullRequest, Repository } from "@timmo001/effect-gh";

const repository = Repository.view("owner/repo");
const issues = Issue.list({ repo: "owner/repo", state: "open", limit: 50 });
const checks = PullRequest.checks(42, {
  repository: "owner/repo",
  required: true,
});
```

`Workflow.watch` is a `Stream` of `Run`, and `Gist.create` and `Gist.edit` take file contents. Mutations never retry. See the [README](https://github.com/timmo001/effect-gh#readme) for the details of each module.

## The cli subpath

`Config`, `Alias`, `Extension`, `Stack`, `Status`, `Skill`, `AgentTask`, `Attestation`, `Codespace`, `Version` and the operations that touch git or local files are on `@timmo001/effect-gh/cli`. See [Core SDK](/core).

## Commands left out on purpose

These gh commands only make sense on a terminal or in a browser, so the SDK doesn't wrap them: `browse`, `completion`, `copilot`, `licenses`, `preview`, `extension browse`, the interactive `auth login`, `codespace ssh`, `code`, `jupyter` and `ports forward`. Use `Gh.interactive` from the cli subpath to run one on the terminal.
