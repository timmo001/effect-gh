---
title: Agents
description: The effect-gh agent skill and the OpenCode plugin.
---

## Skill

[The effect-gh skill](https://github.com/timmo001/effect-gh/blob/main/skills/effect-gh/SKILL.md) guides Effect integrations towards the package and its current documentation. It follows the [Agent Skills specification](https://agentskills.io/specification).

```sh
npx skills add timmo001/effect-gh
```

Or import the complete `skills/effect-gh/` directory unchanged into your skill collection.

## OpenCode plugin

`opencode-plugin/` ships the SDK as OpenCode's `gh` Code Mode namespace, so an agent can call typed GitHub tools instead of the `gh` CLI.

### Permission rules

A call that writes asks for `gh.write` with a resource naming the tool and what it acts on, such as `gh_issue_close owner/repo`. Calls that only read don't ask.

- The repository is the one written to. A pull request URL names its own, and a `repo` that disagrees with it is refused. Review threads and discussion replies are named after the repository they're in.
- A renamed or transferred repository is named, and written to, under its current name. A repository that can't be read is refused before anything is asked.
- A repository on another host keeps the host, such as `ghe.example.com/owner/repo`. `repo` takes only `OWNER/REPO` or `HOST/OWNER/REPO`.
- A call that reaches further repositories asks for each as well: issue relationships given as URLs, the parent `issue_edit` removes, the fork `pr_close` deletes a branch in, where attachments are uploaded when that isn't the repository itself, and `repo_fork` into an organisation. With `as: "bot"` and no `uploadRepository`, attachments ask for the bot's fork.
- `issue_close`, `issue_reopen`, `pr_close` and `pr_reopen` put `comment` before the repository when they post one, such as `gh_issue_close comment owner/repo`.
- Some tools add more after the repository, such as the merge method for `pr_merge`. `stack_*` tools name the checkout's directory rather than a repository, and `graphql` names the mutation's fields.

### What `pr_create` and `pr_edit` show

Both send the whole call with the permission, as `metadata.call` beside the short preview in `metadata.command`, and fix it before asking. `pr_create` fixes the head branch and its commit, the base and the attachments' bytes, and opens nothing if the branch moved in the meantime. `pr_edit` fixes the number, the title, text and base it's editing and the attachments, and changes nothing if any of those three are different by the time it's allowed. An edit that changes nothing is refused before asking.

### Posting as a bot

`pr_comment`, `pr_review`, `review_thread_reply`, `issue_comment`, `discussion_comment` and `comment_edit` take `as: "bot"` to post as a bot account instead of you. Agents should pass it only when you ask for a post to come from the bot, and post as you otherwise. Set the bot up in the plugin's options in your OpenCode config:

```json
{
  "plugins": [
    {
      "package": "github:timmo001/effect-gh#main::path:opencode-plugin",
      "options": {
        "bot": {
          "login": "example-bot",
          "tokenCommand": ["op", "read", "op://Vault/Item/credential"],
          "uploadRepository": "example-bot/attachments"
        }
      }
    }
  ]
}
```

- `tokenCommand` prints the bot's token. It runs without a shell on every bot call, so a password manager that asks before handing out a secret asks each time. Its output never appears in errors.
- Before posting, the tool checks that the token belongs to `login`.
- Posts as the bot ask through the `gh.bot` permission rather than `gh.write`, so rules that allow `gh.write` don't cover them. To make sure they always ask, add `{ "action": "gh.bot *", "resource": "*", "effect": "ask" }` to `permissions`.
- `uploadRepository` is optional: a public repository the bot can write to, such as one it owns. GitHub only takes an upload against a repository the token can write to, and the bot usually can't write to the one it posts in, so its attachments upload against this one instead. It only has to exist; nothing is committed to it. A call's own `uploadRepository` takes precedence, and without either the bot needs to be able to push to the repository it posts in.

## Docs for agents

These docs are served as `llms.txt`, `llms-full.txt` and a read-only MCP endpoint at `https://effect-gh.timmo.dev/mcp`. See the [overview](/#machine-readable-docs).
