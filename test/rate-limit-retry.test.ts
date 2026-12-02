import { NodeServices } from "@effect/platform-node";
import { beforeAll, expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as Api from "../src/api.js";
import { GitHubHttpError } from "../src/errors.js";
import { GitHub } from "../src/http.js";
import { scriptedHttp } from "./helpers.js";

const directory = "/tmp/opencode/timmo001-effect-gh-main";
const path = `${directory}/rate-limit-retry.png`;

beforeAll(async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path, "png bytes");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

test("retryTransient waits out a rate limit until its reset, then succeeds", async () => {
  const fake = scriptedHttp([
    {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "5" },
      body: { message: "API rate limit exceeded" },
    },
    { body: { ok: true } },
  ]);

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Api.text({
        endpoint: "repos/o/r",
        method: "GET",
      }).pipe(
        GitHub.retryTransient({ maxWait: "10 seconds" }),
        Effect.forkChild,
      );

      yield* TestClock.adjust("4 seconds");
      yield* Effect.yieldNow;
      expect(fake.requests).toHaveLength(1);

      yield* TestClock.adjust("2 seconds");

      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(Layer.merge(fake.layer, TestClock.layer()))),
  );

  expect(result).toBe('{"ok":true}');
  expect(fake.requests).toHaveLength(2);
});

test("upload explains a 404 as a token that can't write to the repository", async () => {
  const fake = scriptedHttp([{ status: 404, body: { message: "Not Found" } }]);

  const error = await fake.fail(
    GitHub.use((github) =>
      github.upload({ repositoryId: 42, path, contentType: "image/png" }),
    ),
  );

  expect(error).toBeInstanceOf(GitHubHttpError);
  expect(error).toMatchObject({
    status: 404,
    message:
      "This token can't write to repository 42, so it can't upload attachments there.",
  });
});
