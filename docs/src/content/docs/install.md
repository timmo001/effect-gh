---
title: Install
description: Install effect-gh with Bun or Node and provide a GitHub token.
---

## Requirements

- Effect matching `peerDependencies.effect` in the package's `package.json`.
- A GitHub token: a personal access token, an app installation token or the token of a signed-in GitHub CLI.
- An ESM consumer. Bun runs the TypeScript source directly; Node uses the compiled JavaScript in a built package.

The main entry sends requests with `fetch`. Every token layer needs a `FileSystem`, which uploads use to read local files, such as `NodeServices.layer` from `@effect/platform-node`. The GitHub CLI is only needed for `Auth.layerFromGhCli` and the `@timmo001/effect-gh/cli` subpath.

## Bun

Run from your application directory:

```sh
bun add github:timmo001/effect-gh
bun add "effect@$(bun -p 'require("@timmo001/effect-gh/package.json").peerDependencies.effect')"
```

Commit `package.json` and `bun.lock` to keep the resolved GitHub revision and dependency versions. The `bun` export resolves to `src/index.ts`, so a GitHub install needs no build step.

## Node

Build a package from source with the [mise](https://mise.jdx.dev/getting-started.html)-pinned tools:

```sh
git clone https://github.com/timmo001/effect-gh.git .effect-gh
(
  cd .effect-gh &&
    mise install &&
    mise run install &&
    mise exec -- npm pack --pack-destination ..
)
npm install ./timmo001-effect-gh-*.tgz
```

Keep the archive with your application for repeatable installs.

## Authentication

Choose where the token comes from:

- `Auth.layerFromEnv()` reads `GH_TOKEN`, then `GITHUB_TOKEN`.
- `layer({ token: Redacted.make(token) })` uses a token you hold.
- `Auth.layerFromGhCli()` reads the token of the account `gh` is signed in to, once, with `gh auth token`. Install [GitHub CLI](https://cli.github.com/) and run `gh auth login` first, and provide a `ChildProcessSpawner`.

For GitHub Enterprise Server, set `baseUrl` to `https://HOST/api/v3`, or pass `hostname` to `Auth.layerFromGhCli`. A layer only talks to [its own host](/core), so build one layer for each.
