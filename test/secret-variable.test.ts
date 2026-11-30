import { expect, test } from "bun:test";
import * as Secret from "../src/secret.js";
import * as Variable from "../src/variable.js";
import { scriptedHttp } from "./helpers.js";

const selectedUrl =
  "https://api.github.com/orgs/acme/dependabot/secrets/TOKEN/repositories";

test("secret list decodes names and counts selected repositories", async () => {
  const fake = scriptedHttp([
    {
      body: {
        total_count: 2,
        secrets: [
          {
            name: "TOKEN",
            updated_at: "2026-10-26T18:02:47Z",
            visibility: "selected",
            selected_repositories_url: selectedUrl,
          },
          { name: "PLAIN", updated_at: "2026-10-26T18:02:47Z" },
        ],
      },
    },
    { body: { total_count: 2, repositories: [] } },
  ]);

  expect(
    await fake.run(Secret.list({ organization: "acme", app: "dependabot" })),
  ).toEqual([
    {
      name: "TOKEN",
      visibility: "selected",
      numSelectedRepos: 2,
      selectedReposURL: selectedUrl,
      updatedAt: "2026-10-26T18:02:47Z",
    },
    {
      name: "PLAIN",
      visibility: "",
      numSelectedRepos: 0,
      selectedReposURL: "",
      updatedAt: "2026-10-26T18:02:47Z",
    },
  ]);
  expect(fake.requests.map((request) => request.path)).toEqual([
    "orgs/acme/dependabot/secrets?per_page=100",
    "orgs/acme/dependabot/secrets/TOKEN/repositories?per_page=1",
  ]);
});

test("secret publicKey and remove pick the endpoint for the level", async () => {
  const fake = scriptedHttp([
    { body: { key_id: "568250167242549743", key: "base64key" } },
    { status: 204, body: "" },
    { status: 204, body: "" },
  ]);

  expect(
    await fake.run(
      Secret.publicKey({ repo: "owner/repo", environment: "prod" }),
    ),
  ).toEqual({ keyId: "568250167242549743", key: "base64key" });
  await fake.run(Secret.remove({ user: true, name: "TOKEN" }));
  await fake.run(Secret.remove({ repo: "owner/repo", name: "T" }));
  expect(fake.requests.map(({ method, path }) => ({ method, path }))).toEqual([
    {
      method: "GET",
      path: "repos/owner/repo/environments/prod/secrets/public-key",
    },
    { method: "DELETE", path: "user/codespaces/secrets/TOKEN" },
    { method: "DELETE", path: "repos/owner/repo/actions/secrets/T" },
  ]);
});

test("secret calls without a level fail as invalid options", async () => {
  expect((await scriptedHttp([]).fail(Secret.list({})))._tag).toBe(
    "GitHubInvalidOptionsError",
  );
});

const variable = {
  name: "MODE",
  value: "fast",
  visibility: "",
  numSelectedRepos: 0,
  selectedReposURL: "",
  createdAt: "2026-10-26T18:02:47Z",
  updatedAt: "2026-10-27T18:02:47Z",
};

const restVariable = {
  name: "MODE",
  value: "fast",
  created_at: "2026-10-26T18:02:47Z",
  updated_at: "2026-10-27T18:02:47Z",
};

test("variable list and get decode variables", async () => {
  const fake = scriptedHttp([
    { body: { total_count: 1, variables: [restVariable] } },
    { body: restVariable },
  ]);

  expect(await fake.run(Variable.list({ repo: "owner/repo" }))).toEqual([
    variable,
  ]);
  expect(
    await fake.run(
      Variable.get({ repo: "owner/repo", environment: "prod", name: "MODE" }),
    ),
  ).toEqual(variable);
  expect(fake.requests.map((request) => request.path)).toEqual([
    "repos/owner/repo/actions/variables?per_page=30",
    "repos/owner/repo/environments/prod/variables/MODE",
  ]);
});

test("variable set creates, then updates on conflict, and remove deletes by name", async () => {
  const fake = scriptedHttp([
    { status: 201, body: {} },
    { status: 409, body: { message: "Already exists" } },
    { status: 204, body: "" },
    { status: 204, body: "" },
  ]);

  await fake.run(
    Variable.set({ repo: "owner/repo", name: "MODE", value: "fast" }),
  );
  await fake.run(
    Variable.set({ repo: "owner/repo", name: "MODE", value: "slow" }),
  );
  await fake.run(Variable.remove({ organization: "acme", name: "MODE" }));
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "repos/owner/repo/actions/variables",
      body: { name: "MODE", value: "fast" },
    },
    {
      method: "POST",
      path: "repos/owner/repo/actions/variables",
      body: { name: "MODE", value: "slow" },
    },
    {
      method: "PATCH",
      path: "repos/owner/repo/actions/variables/MODE",
      body: { name: "MODE", value: "slow" },
    },
    {
      method: "DELETE",
      path: "orgs/acme/actions/variables/MODE",
      body: undefined,
    },
  ]);
});

test("organisation variable set resolves selected repository IDs", async () => {
  const fake = scriptedHttp([{ body: { id: 42 } }, { status: 201, body: {} }]);

  await fake.run(
    Variable.set({
      organization: "acme",
      name: "MODE",
      value: "fast",
      visibility: "selected",
      repos: ["api"],
    }),
  );
  expect(fake.requests[0]?.path).toBe("repos/acme/api");
  expect(fake.requests[1]?.body).toEqual({
    name: "MODE",
    value: "fast",
    visibility: "selected",
    selected_repository_ids: [42],
  });
});
