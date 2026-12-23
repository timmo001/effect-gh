import { expect, test } from "bun:test";
import { GitHubHttpError, GitHubInvalidOptionsError } from "../src/errors.js";
import * as Repository from "../src/repository.js";
import { scriptedHttp } from "./helpers.js";

const rest = {
  full_name: "owner/repo",
  html_url: "https://github.com/owner/repo",
  default_branch: "main",
  private: false,
};

const repository = {
  nameWithOwner: "owner/repo",
  url: "https://github.com/owner/repo",
  defaultBranchRef: { name: "main" },
  isPrivate: false,
};

test("view maps the repository and sends Enterprise hosts to their own API", async () => {
  const fake = scriptedHttp([{ body: rest }]);

  const enterprise = scriptedHttp([{ body: rest }], {
    baseUrl: "https://enterprise.example/api/v3",
  });

  expect(await fake.run(Repository.view("owner/repo"))).toEqual(repository);
  await enterprise.run(Repository.view("enterprise.example/owner/repo"));
  expect(
    [...fake.requests, ...enterprise.requests].map(
      ({ method, host, path }) => ({ method, host, path }),
    ),
  ).toEqual([
    { method: "GET", host: "api.github.com", path: "repos/owner/repo" },
    {
      method: "GET",
      host: "enterprise.example",
      path: "api/v3/repos/owner/repo",
    },
  ]);
});

test("view accepts a null default branch", async () => {
  const fake = scriptedHttp([{ body: { ...rest, default_branch: null } }]);

  expect(await fake.run(Repository.view("owner/repo"))).toEqual({
    ...repository,
    defaultBranchRef: null,
  });
});

test("view rejects invalid output and propagates HTTP failures", async () => {
  const fake = scriptedHttp([
    { body: { ...rest, private: "false" } },
    { status: 404, body: { message: "Not Found" } },
  ]);

  expect((await fake.fail(Repository.view("owner/repo")))._tag).toBe(
    "GitHubDecodeError",
  );

  const missing = await fake.fail(Repository.view("owner/missing"));

  expect(missing).toBeInstanceOf(GitHubHttpError);
  expect(missing).toMatchObject({ status: 404 });
});

test("readFile asks for raw contents and readDir maps entries", async () => {
  const fake = scriptedHttp([
    { body: "hello\n" },
    {
      body: [
        { name: "a.ts", path: "src/a.ts", type: "file", size: 3, sha: "abc" },
        { name: "lib", path: "src/lib", type: "dir", size: 0, sha: "def" },
      ],
    },
  ]);

  expect(
    await fake.run(
      Repository.readFile({
        repo: "owner/repo",
        path: "src/a b.ts",
        ref: "dev",
      }),
    ),
  ).toBe("hello\n");

  expect(
    await fake.run(Repository.readDir({ repo: "owner/repo", path: "src" })),
  ).toEqual([
    {
      name: "a.ts",
      path: "src/a.ts",
      type: "file",
      size: 3,
      gitSHA: "abc",
      modeOctal: "100644",
    },
    {
      name: "lib",
      path: "src/lib",
      type: "dir",
      size: 0,
      gitSHA: "def",
      modeOctal: "040000",
    },
  ]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/contents/src/a%20b.ts?ref=dev",
  );
  expect(fake.requests[0]?.headers.accept).toBe(
    "application/vnd.github.raw+json",
  );
  expect(fake.requests[1]?.path).toBe("repos/owner/repo/contents/src");
});

test("create posts to the user, an organisation or a template", async () => {
  const fake = scriptedHttp([
    { body: { html_url: "https://github.com/me/new" } },
    { body: { type: "Organization" } },
    { body: { id: 7 } },
    { body: { html_url: "https://github.com/org/new" } },
    { body: { html_url: "https://github.com/org/gen" } },
  ]);

  expect(
    await fake.run(
      Repository.create({
        name: "new",
        visibility: "private",
        description: "A repo",
        addReadme: true,
        license: "mit",
      }),
    ),
  ).toEqual({ url: "https://github.com/me/new" });

  expect(
    await fake.run(
      Repository.create({
        name: "org/new",
        visibility: "internal",
        team: "core",
      }),
    ),
  ).toEqual({ url: "https://github.com/org/new" });

  await fake.run(
    Repository.create({
      name: "org/gen",
      visibility: "public",
      template: "owner/template",
    }),
  );

  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "user/repos",
      body: {
        name: "new",
        private: true,
        description: "A repo",
        auto_init: true,
        license_template: "mit",
      },
    },
    { method: "GET", path: "users/org", body: undefined },
    { method: "GET", path: "orgs/org/teams/core", body: undefined },
    {
      method: "POST",
      path: "orgs/org/repos",
      body: {
        name: "new",
        private: true,
        visibility: "internal",
        team_id: 7,
      },
    },
    {
      method: "POST",
      path: "repos/owner/template/generate",
      body: { name: "gen", owner: "org", private: false },
    },
  ]);
});

test("edit patches settings and rewrites the topics", async () => {
  const fake = scriptedHttp([{}, { body: { names: ["a", "old"] } }, {}]);

  await fake.run(
    Repository.edit({
      repo: "owner/repo",
      visibility: "public",
      addTopics: ["a", "b"],
      removeTopics: ["old"],
      enableWiki: false,
      deleteBranchOnMerge: true,
      squashMergeCommitMessage: "pr-title",
      enableSecretScanning: true,
    }),
  );
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "PATCH",
      path: "repos/owner/repo",
      body: {
        visibility: "public",
        squash_merge_commit_title: "PR_TITLE",
        squash_merge_commit_message: "BLANK",
        delete_branch_on_merge: true,
        has_wiki: false,
        security_and_analysis: { secret_scanning: { status: "enabled" } },
      },
    },
    { method: "GET", path: "repos/owner/repo/topics", body: undefined },
    {
      method: "PUT",
      path: "repos/owner/repo/topics",
      body: { names: ["a", "b"] },
    },
  ]);
});

test("remove refuses a private repository with forks unless accepted", async () => {
  const fake = scriptedHttp([
    { body: { ...rest, private: true, forks_count: 2 } },
    {},
  ]);

  expect(
    await fake.fail(Repository.remove({ repo: "owner/repo" })),
  ).toBeInstanceOf(GitHubInvalidOptionsError);
  expect(fake.requests).toHaveLength(1);

  await fake.run(
    Repository.remove({
      repo: "owner/repo",
      acceptCascadingDeletionOfPrivateForks: true,
    }),
  );
  expect(fake.requests[1]).toMatchObject({
    method: "DELETE",
    path: "repos/owner/repo",
  });
});

test("archive, unarchive, rename and fork send their bodies", async () => {
  const fake = scriptedHttp([]);

  await fake.run(Repository.archive({ repo: "owner/repo" }));
  await fake.run(Repository.unarchive({ repo: "owner/repo" }));
  await fake.run(Repository.rename({ repo: "owner/repo", newName: "other" }));
  await fake.run(
    Repository.fork({
      repo: "owner/repo",
      org: "team",
      defaultBranchOnly: true,
    }),
  );
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    { method: "PATCH", path: "repos/owner/repo", body: { archived: true } },
    { method: "PATCH", path: "repos/owner/repo", body: { archived: false } },
    { method: "PATCH", path: "repos/owner/repo", body: { name: "other" } },
    {
      method: "POST",
      path: "repos/owner/repo/forks",
      body: { organization: "team", default_branch_only: true },
    },
  ]);
});

test("list pages through GraphQL and filters by language and topic", async () => {
  const node = (name: string, language: string | null, topics: string[]) => ({
    name,
    nameWithOwner: `owner/${name}`,
    description: null,
    url: `https://github.com/owner/${name}`,
    visibility: "PUBLIC",
    isPrivate: false,
    isFork: false,
    isArchived: false,
    updatedAt: "2026-10-26T18:02:47Z",
    primaryLanguage: language === null ? null : { name: language },
    repositoryTopics: {
      nodes: topics.map((topic) => ({ topic: { name: topic } })),
    },
  });

  const fake = scriptedHttp([
    {
      body: {
        data: {
          repositoryOwner: {
            repositories: {
              nodes: [node("a", "TypeScript", ["effect"]), node("b", "Go", [])],
              pageInfo: { hasNextPage: true, endCursor: "c1" },
            },
          },
        },
      },
    },
    {
      body: {
        data: {
          repositoryOwner: {
            repositories: {
              nodes: [node("c", "typescript", ["effect", "x"])],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    },
  ]);

  const result = await fake.run(
    Repository.list({
      owner: "owner",
      fork: false,
      language: "TypeScript",
      topics: ["effect"],
    }),
  );

  expect(result.map((item) => item.name)).toEqual(["a", "c"]);
  expect(result[0]).toEqual({
    name: "a",
    nameWithOwner: "owner/a",
    description: "",
    url: "https://github.com/owner/a",
    visibility: "PUBLIC",
    isPrivate: false,
    isFork: false,
    isArchived: false,
    updatedAt: "2026-10-26T18:02:47Z",
  });
  expect(fake.requests[0]?.path).toBe("graphql");
  expect(fake.requests[0]?.body).toMatchObject({
    query: expect.stringContaining("repositoryOwner(login: $login)"),
    variables: { login: "owner", isFork: false, after: null },
  });
  expect(fake.requests[1]?.body).toMatchObject({
    variables: { after: "c1" },
  });
});

test("sync fast-forwards from the parent or resets from a source", async () => {
  const fake = scriptedHttp([
    {},
    { body: { ...rest, parent: { full_name: "upstream/repo" } } },
    { body: { object: { sha: "abc" } } },
    {},
  ]);

  await fake.run(Repository.sync({ repo: "owner/fork", branch: "main" }));
  await fake.run(
    Repository.sync({ repo: "owner/fork", branch: "main", force: true }),
  );
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "repos/owner/fork/merge-upstream",
      body: { branch: "main" },
    },
    { method: "GET", path: "repos/owner/fork", body: undefined },
    {
      method: "GET",
      path: "repos/upstream/repo/git/ref/heads/main",
      body: undefined,
    },
    {
      method: "PATCH",
      path: "repos/owner/fork/git/refs/heads/main",
      body: { sha: "abc", force: true },
    },
  ]);
});
