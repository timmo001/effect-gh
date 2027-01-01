import { beforeAll, expect, test } from "bun:test";
import { GitHubInvalidOptionsError } from "../src/errors.js";
import * as Attachment from "../src/attachment.js";
import { scriptedHttp } from "./helpers.js";

const directory = "/tmp/opencode/timmo001-effect-gh-main/attachment-test";
const shot = `${directory}/Before Fix.PNG`;
const clip = `${directory}/clip.webm`;
const assetUrl = "https://github.com/user-attachments/assets/abc";

beforeAll(async () => {
  await Bun.write(shot, "png bytes");
  await Bun.write(clip, "webm bytes");
});

test("upload looks up the repository ID and posts the file bytes", async () => {
  const fake = scriptedHttp([
    { body: { id: 42, private: false } },
    { body: { url: assetUrl } },
  ]);

  expect(
    await fake.run(Attachment.upload({ repository: "owner/repo", path: shot })),
  ).toBe(assetUrl);

  expect(fake.requests[0]).toMatchObject({
    method: "GET",
    path: "repos/owner/repo",
  });
  expect(fake.requests[1]).toMatchObject({
    method: "POST",
    host: "uploads.github.com",
    path: "user-attachments/assets?name=Before+Fix.PNG&content_type=image%2Fpng&repository_id=42",
  });
  expect(fake.requests[1]?.headers["content-type"]).toBe(
    "application/octet-stream",
  );
  expect(new TextDecoder().decode(fake.requests[1]?.bytes)).toBe("png bytes");
});

test("upload posts the bytes it was given, not what the file holds now", async () => {
  const path = `${directory}/read-first.png`;

  await Bun.write(path, "first bytes");

  const bytes = await Bun.file(path).bytes();

  await Bun.write(path, "later bytes");

  const fake = scriptedHttp([
    { body: { id: 42, private: false } },
    { body: { url: assetUrl } },
  ]);

  await fake.run(Attachment.upload({ repository: "owner/repo", path, bytes }));

  expect(new TextDecoder().decode(fake.requests[1]?.bytes)).toBe("first bytes");
});

test("upload refuses private repositories before posting", async () => {
  const fake = scriptedHttp([{ body: { id: 42, private: true } }]);

  const error = await fake.fail(
    Attachment.upload({ repository: "owner/private", path: shot }),
  );

  expect(error).toBeInstanceOf(Attachment.PrivateRepositoryError);
  expect(fake.requests).toHaveLength(1);
});

test("upload rejects stdin and host-qualified repositories", async () => {
  const fake = scriptedHttp([]);

  for (const input of [
    { repository: "owner/repo", path: "-" },
    { repository: "github.example/owner/repo", path: "a.png" },
  ])
    expect(await fake.fail(Attachment.upload(input))).toBeInstanceOf(
      GitHubInvalidOptionsError,
    );

  expect(fake.requests).toHaveLength(0);
});

test("attach swaps referenced local paths and appends unreferenced files", async () => {
  const fake = scriptedHttp([
    { body: { id: 42, private: false } },
    { body: { url: assetUrl } },
    { body: { url: "https://github.com/user-attachments/assets/def" } },
  ]);

  const result = await fake.run(
    Attachment.attach(
      [`Before: ![x](${shot}) done`, "second"],
      [`${shot}#Before`, `${clip}#Demo`],
      { repo: "owner/repo" },
    ),
  );

  expect(result).toEqual([
    `Before: ![x](${assetUrl}) done\n\nhttps://github.com/user-attachments/assets/def`,
    "second",
  ]);
  expect(fake.requests).toHaveLength(3);
  expect(fake.requests[2]?.path).toContain("content_type=video%2Fwebm");
});

test("attach appends an image link and sends nothing without attachments", async () => {
  const fake = scriptedHttp([
    { body: { id: 7, private: false } },
    { body: { url: assetUrl } },
  ]);

  expect(
    await fake.run(
      Attachment.attachOne("Body", [`${shot}#Screenshot`], {
        repo: "owner/repo",
      }),
    ),
  ).toBe(`Body\n\n![Screenshot](${assetUrl})`);

  const none = scriptedHttp([]);

  expect(
    await none.run(Attachment.attachOne("Body", undefined, { repo: "o/r" })),
  ).toBe("Body");
  expect(none.requests).toHaveLength(0);
});

test("contentType falls back to octet-stream", () => {
  expect(Attachment.contentType("clip.webm")).toBe("video/webm");
  expect(Attachment.contentType("notes")).toBe("application/octet-stream");
});
