import { expect, test } from "bun:test";
import * as Cache from "../src/cache.js";
import { scriptedHttp } from "./helpers.js";

const cache = {
  id: 1234,
  key: "node-modules-abc",
  ref: "refs/heads/main",
  version: "0a1b",
  sizeInBytes: 4096,
  createdAt: "2026-10-26T18:02:47Z",
  lastAccessedAt: "2026-11-01T09:00:00Z",
};

const rest = {
  id: 1234,
  key: "node-modules-abc",
  ref: "refs/heads/main",
  version: "0a1b",
  size_in_bytes: 4096,
  created_at: "2026-10-26T18:02:47Z",
  last_accessed_at: "2026-11-01T09:00:00Z",
};

test("list decodes caches and passes filters as query parameters", async () => {
  const fake = scriptedHttp([
    { body: { total_count: 1, actions_caches: [rest] } },
  ]);

  expect(
    await fake.run(
      Cache.list({
        repo: "owner/repo",
        limit: 5,
        key: "node-",
        sort: "size_in_bytes",
        order: "asc",
      }),
    ),
  ).toEqual([cache]);
  expect(fake.requests[0]?.path).toBe(
    "repos/owner/repo/actions/caches?per_page=100&sort=size_in_bytes&direction=asc&key=node-",
  );
});

test("remove deletes by id, by key and ref, or all", async () => {
  const fake = scriptedHttp([
    { body: { total_count: 0, actions_caches: [] } },
    { body: { total_count: 0, actions_caches: [] } },
    { body: { total_count: 1, actions_caches: [rest] } },
  ]);

  await fake.run(Cache.remove({ repo: "owner/repo", id: 1234 }));
  await fake.run(
    Cache.remove({ repo: "owner/repo", key: "k", ref: "refs/heads/main" }),
  );
  await fake.run(Cache.remove({ repo: "owner/repo", all: true }));
  expect(fake.requests.map(({ method, path }) => ({ method, path }))).toEqual([
    { method: "DELETE", path: "repos/owner/repo/actions/caches/1234" },
    {
      method: "DELETE",
      path: "repos/owner/repo/actions/caches?key=k&ref=refs%2Fheads%2Fmain",
    },
    {
      method: "GET",
      path: "repos/owner/repo/actions/caches?per_page=100&sort=last_accessed_at&direction=desc",
    },
    { method: "DELETE", path: "repos/owner/repo/actions/caches/1234" },
  ]);
});

test("remove all fails without caches unless told to succeed", async () => {
  const empty = { body: { total_count: 0, actions_caches: [] } };
  const fake = scriptedHttp([empty, empty]);

  expect(
    (await fake.fail(Cache.remove({ repo: "owner/repo", all: true })))._tag,
  ).toBe("GitHubInvalidOptionsError");
  await fake.run(
    Cache.remove({ repo: "owner/repo", all: true, succeedOnNoCaches: true }),
  );
});
