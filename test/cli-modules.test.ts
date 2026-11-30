import { expect, test } from "bun:test";
import * as Gist from "../src/cli/gist.js";
import * as IssueArtifact from "../src/cli/issue-artifact.js";
import * as PullRequest from "../src/cli/pull-request.js";
import * as Release from "../src/cli/release.js";
import * as Repository from "../src/cli/repository.js";
import * as Secret from "../src/cli/secret.js";
import * as Status from "../src/cli/status.js";
import * as Workflow from "../src/cli/workflow.js";
import { scriptedSpawner } from "./helpers.js";

test("release verify and verifyAsset pass the tag and file after --", async () => {
  const gh = scriptedSpawner([{ stdout: "" }, { stdout: "" }]);

  await gh.run(Release.verify({ repo: "o/r", tag: "v1" }));
  await gh.run(Release.verifyAsset({ repo: "o/r", file: "a.tgz" }));
  expect(gh.args()).toEqual([
    ["release", "verify", "--repo", "o/r", "--", "v1"],
    ["release", "verify-asset", "--repo", "o/r", "--", "a.tgz"],
  ]);
});

test("setDefault, unsetDefault and viewDefault pass their flags", async () => {
  const gh = scriptedSpawner([
    { stdout: "" },
    { stdout: "" },
    { stdout: "owner/repo\n" },
  ]);

  await gh.run(Repository.setDefault({ repo: "owner/repo" }));
  await gh.run(Repository.unsetDefault());
  expect(await gh.run(Repository.viewDefault())).toBe("owner/repo");
  expect(gh.args()).toEqual([
    ["repo", "set-default", "--", "owner/repo"],
    ["repo", "set-default", "--unset"],
    ["repo", "set-default", "--view"],
  ]);
});

test("run download passes the run and flags", async () => {
  const gh = scriptedSpawner([]);
  const repo = "owner/repo";

  await gh.run(
    Workflow.download({
      repo,
      runId: 5,
      directory: "out",
      names: ["dist"],
      patterns: ["logs-*"],
    }),
  );
  expect(gh.args()).toEqual([
    [
      "run",
      "download",
      "5",
      "--repo",
      repo,
      "--dir",
      "out",
      "--name",
      "dist",
      "--pattern",
      "logs-*",
    ],
  ]);
});

test("gist clone builds its argv", async () => {
  const gh = scriptedSpawner([]);

  await gh.run(Gist.clone({ gist: "abc123", directory: "work" }));
  expect(gh.args()).toEqual([["gist", "clone", "abc123", "work"]]);
});

test("checkout passes exact argv", async () => {
  const gh = scriptedSpawner([]);

  await gh.run(
    PullRequest.checkout(
      42,
      {
        repository: "owner/repo",
        branch: "local",
        detach: true,
        recurseSubmodules: true,
      },
      { cwd: "/work/repo" },
    ),
  );
  await gh.run(PullRequest.checkout("feature", { force: true }));
  expect(gh.args()).toEqual([
    [
      "pr",
      "checkout",
      "--repo=owner/repo",
      "--branch=local",
      "--detach",
      "--recurse-submodules",
      "--",
      "42",
    ],
    ["pr", "checkout", "--force", "--", "feature"],
  ]);
});

test("issue artifact results keep artifacts saved before gh failed", () => {
  expect(
    IssueArtifact.parseResults(
      [
        "created\t3\tplan.md\tdocs/plan.md\t",
        "created\t4\tnotes\tnotes.md\tcould not upload ./a.png",
        "failed\t\t\tmissing.md\tno such file",
        "",
      ].join("\n"),
    ),
  ).toEqual([
    {
      status: "created",
      number: 3,
      name: "plan.md",
      source: "docs/plan.md",
      reason: "",
    },
    {
      status: "created",
      number: 4,
      name: "notes",
      source: "notes.md",
      reason: "could not upload ./a.png",
    },
    {
      status: "failed",
      name: "",
      source: "missing.md",
      reason: "no such file",
    },
  ]);
});

test("secret set sends the value through stdin, not argv", async () => {
  const gh = scriptedSpawner([]);

  await gh.run(
    Secret.set({
      organization: "acme",
      name: "TOKEN",
      value: "s3cret",
      visibility: "selected",
      repos: ["a", "b"],
    }),
  );
  await gh.run(
    Secret.set({
      repo: "owner/repo",
      environment: "prod",
      name: "T",
      value: "v",
    }),
  );
  expect(gh.args()).toEqual([
    [
      "secret",
      "set",
      "--org",
      "acme",
      "--visibility",
      "selected",
      "--repos",
      "a,b",
      "--",
      "TOKEN",
    ],
    ["secret", "set", "--repo", "owner/repo", "--env", "prod", "--", "T"],
  ]);
  expect(gh.stdins).toEqual(["s3cret", "v"]);
});

test("status passes its filters", async () => {
  const gh = scriptedSpawner([{ stdout: "Assigned Issues\n" }]);

  expect(
    await gh.run(Status.get({ exclude: ["cli/cli", "cli/go-gh"], org: "cli" })),
  ).toBe("Assigned Issues\n");
  expect(gh.args()).toEqual([
    ["status", "--exclude", "cli/cli,cli/go-gh", "--org", "cli"],
  ]);
});
