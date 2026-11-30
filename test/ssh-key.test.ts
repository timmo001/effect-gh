import { expect, test } from "bun:test";
import * as GpgKey from "../src/gpg-key.js";
import * as SshKey from "../src/ssh-key.js";
import { scriptedHttp } from "./helpers.js";

test("ssh-key add posts the key and remove falls back to signing keys", async () => {
  const fake = scriptedHttp([
    { status: 201, body: {} },
    { status: 201, body: {} },
    { status: 404, body: { message: "Not Found" } },
    { status: 204, body: "" },
  ]);

  await fake.run(
    SshKey.add({ key: "ssh-ed25519 AAAA", title: "laptop", type: "signing" }),
  );
  await fake.run(SshKey.add({ key: "ssh-ed25519 BBBB" }));
  await fake.run(SshKey.remove("123"));
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "user/ssh_signing_keys",
      body: { key: "ssh-ed25519 AAAA", title: "laptop" },
    },
    { method: "POST", path: "user/keys", body: { key: "ssh-ed25519 BBBB" } },
    { method: "DELETE", path: "user/keys/123", body: undefined },
    { method: "DELETE", path: "user/ssh_signing_keys/123", body: undefined },
  ]);
});

test("ssh-key list tags authentication and signing keys", async () => {
  const fake = scriptedHttp([
    {
      body: [
        { id: 1, key: "k1", title: "a", created_at: "2026-10-26T18:02:47Z" },
      ],
    },
    { body: [{ id: 2, key: "k2", title: "b" }] },
  ]);

  expect(await fake.run(SshKey.list())).toEqual([
    {
      id: 1,
      key: "k1",
      title: "a",
      type: "authentication",
      createdAt: "2026-10-26T18:02:47Z",
    },
    { id: 2, key: "k2", title: "b", type: "signing", createdAt: "" },
  ]);
});

test("gpg-key add posts the armored key and remove resolves the key ID", async () => {
  const fake = scriptedHttp([
    { status: 201, body: {} },
    {
      body: [
        {
          id: 9,
          name: "work",
          key_id: "ABCD1234",
          created_at: "2026-10-26T18:02:47Z",
          expires_at: null,
        },
      ],
    },
    { status: 204, body: "" },
  ]);

  await fake.run(GpgKey.add({ key: "-----BEGIN PGP-----", title: "work" }));
  await fake.run(GpgKey.remove("abcd1234"));
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "user/gpg_keys",
      body: { armored_public_key: "-----BEGIN PGP-----", name: "work" },
    },
    { method: "GET", path: "user/gpg_keys?per_page=100", body: undefined },
    { method: "DELETE", path: "user/gpg_keys/9", body: undefined },
  ]);
});
