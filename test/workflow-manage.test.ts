import { expect, test } from "bun:test";
import * as Workflow from "../src/workflow.js";
import { scriptedHttp } from "./helpers.js";

const repo = "owner/repo";

test("run cancel and delete call their endpoints", async () => {
  const fake = scriptedHttp([]);

  await fake.run(Workflow.cancel({ repo, runId: 5, force: true }));
  await fake.run(Workflow.remove({ repo, runId: 5 }));
  expect(fake.requests.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "POST", path: "repos/owner/repo/actions/runs/5/force-cancel" },
    { method: "DELETE", path: "repos/owner/repo/actions/runs/5" },
  ]);
});

test("listWorkflows filters disabled workflows unless all is set", async () => {
  const workflow = {
    id: 161335,
    name: "CI",
    path: ".github/workflows/ci.yml",
    state: "active",
  };

  const off = { ...workflow, id: 2, state: "disabled_manually" };

  const fake = scriptedHttp([
    { body: { workflows: [workflow, off] } },
    { body: { workflows: [workflow, off] } },
  ]);

  expect(await fake.run(Workflow.listWorkflows({ repo }))).toEqual([workflow]);
  expect(
    await fake.run(Workflow.listWorkflows({ repo, limit: 10, all: true })),
  ).toEqual([workflow, off]);
});

test("viewWorkflow reads the YAML at a ref, and enable and disable use PUT", async () => {
  const workflow = {
    id: 1,
    name: "CI",
    path: ".github/workflows/ci.yml",
    state: "active",
  };

  const fake = scriptedHttp([
    { body: workflow },
    { body: "name: CI\n" },
    {},
    {},
  ]);

  expect(
    await fake.run(
      Workflow.viewWorkflow({
        repo,
        workflow: "ci.yml",
        ref: "main",
        yaml: true,
      }),
    ),
  ).toBe("name: CI\n");
  await fake.run(Workflow.enable({ repo, workflow: "ci.yml" }));
  await fake.run(Workflow.disable({ repo, workflow: "ci.yml" }));
  expect(fake.requests.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "GET", path: "repos/owner/repo/actions/workflows/ci.yml" },
    {
      method: "GET",
      path: "repos/owner/repo/contents/.github/workflows/ci.yml?ref=main",
    },
    { method: "PUT", path: "repos/owner/repo/actions/workflows/ci.yml/enable" },
    {
      method: "PUT",
      path: "repos/owner/repo/actions/workflows/ci.yml/disable",
    },
  ]);
});
