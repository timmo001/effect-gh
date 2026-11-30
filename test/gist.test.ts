import { expect, test } from "bun:test";
import * as Gist from "../src/gist.js";
import { scriptedHttp } from "./helpers.js";

const url = "https://gist.github.com/octocat/abc123";

const rest = (id: string, description: string | null, isPublic: boolean) => ({
  id,
  description,
  public: isPublic,
  updated_at: "2026-10-26T18:02:47Z",
  files: { "a.md": {}, "b.md": {} },
});

test("create posts files or one named content and returns the URL", async () => {
  const fake = scriptedHttp([
    { status: 201, body: { html_url: url } },
    { status: 201, body: { html_url: url } },
  ]);

  expect(
    await fake.run(
      Gist.create({
        content: "hello",
        filename: "hello.txt",
        description: "greeting",
        public: true,
      }),
    ),
  ).toEqual({ url });
  expect(await fake.run(Gist.create({ files: { "a.md": "A" } }))).toEqual({
    url,
  });
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "gists",
      body: {
        description: "greeting",
        public: true,
        files: { "hello.txt": { content: "hello" } },
      },
    },
    {
      method: "POST",
      path: "gists",
      body: { public: false, files: { "a.md": { content: "A" } } },
    },
  ]);
});

test("list filters and maps gists", async () => {
  const fake = scriptedHttp([
    {
      body: [
        rest("abc123", "my notes", false),
        rest("def456", null, true),
        rest("ghi789", "other", false),
      ],
    },
  ]);

  expect(
    await fake.run(
      Gist.list({ limit: 5, filter: "notes", visibility: "secret" }),
    ),
  ).toEqual([
    {
      id: "abc123",
      description: "my notes",
      files: 2,
      public: false,
      updatedAt: "2026-10-26T18:02:47Z",
    },
  ]);
  expect(fake.requests[0]?.path).toBe("gists?per_page=100");
});

test("remove, edit and rename patch the gist by ID", async () => {
  const fake = scriptedHttp([
    { status: 204, body: "" },
    { body: {} },
    { body: {} },
  ]);

  await fake.run(Gist.remove(url));
  await fake.run(
    Gist.edit({
      gist: "abc123",
      description: "new",
      files: { "a.py": "print('hi')" },
      remove: "b.py",
    }),
  );
  await fake.run(
    Gist.rename({ gist: "abc123", oldFilename: "a.py", newFilename: "b.py" }),
  );
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    { method: "DELETE", path: "gists/abc123", body: undefined },
    {
      method: "PATCH",
      path: "gists/abc123",
      body: {
        description: "new",
        files: { "a.py": { content: "print('hi')" }, "b.py": null },
      },
    },
    {
      method: "PATCH",
      path: "gists/abc123",
      body: { files: { "a.py": { filename: "b.py" } } },
    },
  ]);
});

test("view reads file contents and viewFiles the names", async () => {
  const gist = {
    files: { "a.py": { content: "A" }, "b.py": { content: "B" } },
  };

  const fake = scriptedHttp([{ body: gist }, { body: gist }, { body: gist }]);

  expect(await fake.run(Gist.view({ gist: "abc123", filename: "b.py" }))).toBe(
    "B",
  );
  expect(await fake.run(Gist.view({ gist: "abc123" }))).toBe("AB");
  expect(await fake.run(Gist.viewFiles("abc123"))).toEqual(["a.py", "b.py"]);
});
