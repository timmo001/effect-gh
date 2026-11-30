import { expect, test } from "bun:test";
import type { Schema } from "effect";
import { GitHubHttpError } from "../src/errors.js";
import * as Release from "../src/release.js";
import { scriptedHttp } from "./helpers.js";

const rest = (tag: string, extra: Record<string, Schema.Json> = {}) => ({
  id: 9,
  node_id: "RE_9",
  tag_name: tag,
  name: null,
  html_url: `https://github.com/owner/repo/releases/tag/${tag}`,
  url: "https://api.github.com/repos/owner/repo/releases/9",
  upload_url: "https://uploads.github.com/repos/owner/repo/releases/9/assets",
  tarball_url: null,
  zipball_url: null,
  author: { node_id: "U_1", login: "octocat" },
  draft: false,
  prerelease: false,
  target_commitish: "main",
  created_at: "2026-10-26T18:02:47Z",
  published_at: "2026-10-26T18:05:00Z",
  assets: [
    {
      id: 4,
      name: "a.tar.gz",
      browser_download_url: "https://github.com/owner/repo/a.tar.gz",
    },
  ],
  ...extra,
});

test("view maps the REST release to the selected gh fields", async () => {
  const fake = scriptedHttp([{ body: rest("v1") }]);

  expect(
    await fake.run(
      Release.view({
        repo: "owner/repo",
        tag: "v1",
        fields: ["tagName", "databaseId", "name", "isImmutable", "assets"],
      }),
    ),
  ).toEqual({
    tagName: "v1",
    databaseId: 9,
    name: "",
    isImmutable: false,
    assets: [
      { name: "a.tar.gz", url: "https://github.com/owner/repo/a.tar.gz" },
    ],
  });
  expect(fake.requests[0]?.path).toBe("repos/owner/repo/releases/tags/v1");
});

test("exists is true for a release and false only for a 404", async () => {
  const fake = scriptedHttp([
    { body: rest("v1") },
    { status: 404, body: { message: "Not Found" } },
    { body: [] },
    { status: 403, body: { message: "Forbidden" } },
  ]);

  const input = { repo: "owner/repo", tag: "v1" };

  expect(await fake.run(Release.exists(input))).toBe(true);
  expect(await fake.run(Release.exists(input))).toBe(false);
  const forbidden = await fake.fail(Release.exists(input));

  expect(forbidden).toBeInstanceOf(GitHubHttpError);
  expect(forbidden).toMatchObject({ status: 403 });
});

test("create posts the settings and returns the URL", async () => {
  const fake = scriptedHttp([
    {},
    { body: { html_url: "https://github.com/owner/repo/releases/tag/v1" } },
  ]);

  expect(
    await fake.run(
      Release.create({
        repo: "owner/repo",
        tag: "v1",
        title: "v1",
        target: "abc123",
        prerelease: true,
        verifyTag: true,
        generateNotes: true,
      }),
    ),
  ).toEqual({ url: "https://github.com/owner/repo/releases/tag/v1" });
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "GET",
      path: "repos/owner/repo/git/ref/tags/v1",
      body: undefined,
    },
    {
      method: "POST",
      path: "repos/owner/repo/releases",
      body: {
        tag_name: "v1",
        name: "v1",
        target_commitish: "abc123",
        prerelease: true,
        generate_release_notes: true,
      },
    },
  ]);
});

test("list pages, filters and marks the latest release", async () => {
  const fake = scriptedHttp([
    { body: rest("v2", { id: 10, draft: true, published_at: null }) },
    {
      body: [
        rest("v2", { id: 10, draft: true, published_at: null }),
        rest("v1", { prerelease: true, id: 8 }),
        rest("v0"),
      ],
    },
  ]);

  expect(
    await fake.run(
      Release.list({ repo: "owner/repo", limit: 5, excludePrereleases: true }),
    ),
  ).toEqual([
    {
      tagName: "v2",
      name: "",
      isDraft: true,
      isPrerelease: false,
      isLatest: true,
      isImmutable: false,
      createdAt: "2026-10-26T18:02:47Z",
      publishedAt: "0001-01-01T00:00:00Z",
    },
    {
      tagName: "v0",
      name: "",
      isDraft: false,
      isPrerelease: false,
      isLatest: false,
      isImmutable: false,
      createdAt: "2026-10-26T18:02:47Z",
      publishedAt: "2026-10-26T18:05:00Z",
    },
  ]);
  expect(fake.requests[1]?.path).toBe("repos/owner/repo/releases?per_page=5");
});

test("remove deletes the release and its tag, and removeAsset the asset", async () => {
  const fake = scriptedHttp([
    { body: rest("v1") },
    {},
    {},
    { body: rest("v1") },
    {},
  ]);

  await fake.run(
    Release.remove({ repo: "owner/repo", tag: "v1", cleanupTag: true }),
  );
  await fake.run(
    Release.removeAsset({ repo: "owner/repo", tag: "v1", asset: "a.tar.gz" }),
  );
  expect(fake.requests.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "GET", path: "repos/owner/repo/releases/tags/v1" },
    { method: "DELETE", path: "repos/owner/repo/releases/9" },
    { method: "DELETE", path: "repos/owner/repo/git/refs/tags/v1" },
    { method: "GET", path: "repos/owner/repo/releases/tags/v1" },
    { method: "DELETE", path: "repos/owner/repo/releases/assets/4" },
  ]);
});
