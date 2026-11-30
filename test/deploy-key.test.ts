import { expect, test } from "bun:test";
import * as DeployKey from "../src/deploy-key.js";
import { scriptedHttp } from "./helpers.js";

const key = {
  id: 7,
  title: "ci",
  key: "ssh-ed25519 AAAA",
  readOnly: true,
  createdAt: "2026-10-26T18:02:47Z",
};

test("add, remove and list call the deploy key endpoints", async () => {
  const fake = scriptedHttp([
    { status: 201, body: {} },
    { status: 204, body: "" },
    {
      body: [
        {
          id: 7,
          title: "ci",
          key: "ssh-ed25519 AAAA",
          read_only: true,
          created_at: "2026-10-26T18:02:47Z",
        },
      ],
    },
  ]);

  await fake.run(
    DeployKey.add({
      repo: "owner/repo",
      key: "ssh-ed25519 AAAA",
      title: "ci",
      allowWrite: true,
    }),
  );
  await fake.run(DeployKey.remove({ repo: "owner/repo", id: 7 }));
  expect(await fake.run(DeployKey.list({ repo: "owner/repo" }))).toEqual([key]);
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "repos/owner/repo/keys",
      body: { key: "ssh-ed25519 AAAA", read_only: false, title: "ci" },
    },
    { method: "DELETE", path: "repos/owner/repo/keys/7", body: undefined },
    {
      method: "GET",
      path: "repos/owner/repo/keys?per_page=100",
      body: undefined,
    },
  ]);
});
