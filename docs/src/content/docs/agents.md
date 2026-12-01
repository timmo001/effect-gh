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
          "tokenCommand": ["op", "read", "op://Vault/Item/credential"]
        }
      }
    }
  ]
}
```

- `tokenCommand` prints the bot's token. It runs without a shell on every bot call, so a password manager that asks before handing out a secret asks each time. Its output never appears in errors.
- Before posting, the tool checks that the token belongs to `login`.
- Posts as the bot ask through the `gh.bot` permission rather than `gh.write`, so rules that allow `gh.write` don't cover them. To make sure they always ask, add `{ "action": "gh.bot *", "resource": "*", "effect": "ask" }` to `permissions`.
- Attachments aren't supported as the bot yet: the bot usually can't upload to the repository it posts in.

## Docs for agents

These docs are served as `llms.txt`, `llms-full.txt` and a read-only MCP endpoint at `https://effect-gh.timmo.dev/mcp`. See the [overview](/#machine-readable-docs).
