import { afterAll, describe, expect, test } from "bun:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Result, Schema } from "effect";
import { tools } from "../src/gh";

const realFetch = globalThis.fetch;
const path = process.env.PATH;

// A gh that only answers reads: owner/old was transferred, owner/gone can't be read, and the checkout is on an Enterprise host
const stub = `#!/bin/sh
case "$*" in
  "auth token"*) echo stub ;;
  "repo view --json url") echo '{"url":"https://ghe.example.com/owner/repo"}' ;;
  "repo view owner/old --json url") echo '{"url":"https://github.com/other/new"}' ;;
  "repo view owner/gone --json url") echo 'Not found' >&2; exit 1 ;;
  "repo view github.com/owner/old --json url") echo '{"url":"https://github.com/other/new"}' ;;
  "repo view github.com/owner/gone --json url") echo 'Not found' >&2; exit 1 ;;
  "repo view github.com/OWNER/Project --json url") echo '{"url":"https://github.com/owner/project"}' ;;
  "repo view "*/*/*) printf '{"url":"https://%s"}\\n' "$3" ;;
  "repo view "*) printf '{"url":"https://github.com/%s"}\\n' "$3" ;;
  *) exit 1 ;;
esac
`;

const files = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(FileSystem.FileSystem), use).pipe(
      Effect.provide(NodeServices.layer),
    ),
  );

const bin = await files((fs) =>
  Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectory({ prefix: "effect-gh-" });

    yield* fs.writeFileString(`${directory}/gh`, stub);
    yield* fs.chmod(`${directory}/gh`, 0o755);

    return directory;
  }),
);

process.env.PATH = `${bin}:${path}`;

// Effect keeps the first fetch it reads, so one stand-in serves every test here and passes through after them
let answers: Record<string, Schema.Json> | undefined = {};
let requests: string[] = [];

globalThis.fetch = Object.assign(
  async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (answers === undefined) return realFetch(url, init);

    const { pathname } = new URL(url instanceof Request ? url.url : url);
    const request = `${init?.method ?? "GET"} ${pathname}`;
    requests.push(request);

    return Response.json(answers[request] ?? {}, {
      status: request in answers ? 200 : 404,
    });
  },
  { preconnect: realFetch.preconnect },
);

afterAll(async () => {
  answers = undefined;
  globalThis.fetch = realFetch;
  process.env.PATH = path;
  await files((fs) => fs.remove(bin, { recursive: true }));
});

/** Answer REST requests from `responses`, keyed by method and path, and record them. No request leaves. */
const rest = (responses: Record<string, Schema.Json>) => {
  answers = responses;
  requests = [];

  return requests;
};

type Input = Parameters<(typeof tools)[number]["prepare"]>[0];

// Only prepares calls, so nothing is written
const prepare = (name: string, input: Input) => {
  const tool = tools.find((entry) => entry.name === name);

  if (tool === undefined) throw new Error(`No tool named ${name}`);

  return Effect.runPromise(
    Effect.result(
      tool.prepare(input, process.cwd(), Result.succeed(undefined)),
    ),
  );
};

const prepared = async (name: string, input: Input) => {
  const result = await prepare(name, input);

  if (Result.isFailure(result)) throw result.failure;

  return result.success;
};

const resource = async (name: string, input: Input) =>
  (await prepared(name, input)).resource;

const elsewhere = "https://github.com/other/project/pull/1";

describe("target repository", () => {
  for (const name of ["pr_edit", "pr_ready", "pr_close", "pr_reopen"]) {
    test(`${name} names the URL's repository`, async () => {
      expect(await resource(name, { number: elsewhere })).toBe("other/project");
    });

    test(`${name} refuses a repo the URL disagrees with`, async () => {
      const prepared = await prepare(name, {
        repo: "owner/repo",
        number: elsewhere,
      });

      expect(Result.isFailure(prepared)).toBe(true);
    });
  }

  test("another host doesn't read as a github.com repository", async () => {
    expect(
      await resource("pr_close", {
        number: "https://ghe.example.com/owner/repo/pull/1",
      }),
    ).toBe("ghe.example.com/owner/repo");
  });

  test("repo can't climb into another repository, even to read", async () => {
    for (const repo of [
      "owner/repo/other/project",
      "owner/../other/project",
      "owner/repo/../../other/project",
    ])
      for (const name of ["issue_close", "issue_view"])
        expect(Result.isFailure(await prepare(name, { repo, number: 1 }))).toBe(
          true,
        );
  });

  test("an issue in another repository is asked for too", async () => {
    const prepared = await prepare("issue_create", {
      repo: "owner/repo",
      title: "Title",
      body: "Body",
      parent: "https://github.com/other/project/issues/1",
    });

    if (Result.isFailure(prepared)) throw prepared.failure;

    expect(prepared.success.also).toEqual(["other/project"]);
  });
});

describe("comment ending", () => {
  for (const name of ["issue_close", "issue_reopen", "pr_close", "pr_reopen"]) {
    test(`${name} says when it comments`, async () => {
      const input = { repo: "owner/repo", number: 1 };

      expect(await resource(name, input)).toBe("owner/repo");
      // Ahead of the repository, out of reach of a rule ending in * after an owner
      expect(await resource(name, { ...input, comment: "Done" })).toBe(
        "comment owner/repo",
      );
    });
  }
});

describe("repositories a write reaches", () => {
  test("a transferred repository is named, and written to, as it is now", async () => {
    const call = await prepared("issue_close", {
      repo: "owner/old",
      number: 1,
    });

    expect(call.resource).toBe("other/new");

    const requests = rest({
      "PATCH /repos/other/new/issues/1": { state: "closed" },
    });

    await Effect.runPromise(Effect.result(call.run));

    expect(requests.at(-1)).toContain("/repos/other/new/");
  });

  test("a repository that can't be read is refused before asking", async () => {
    expect(
      Result.isFailure(
        await prepare("issue_close", { repo: "owner/gone", number: 1 }),
      ),
    ).toBe(true);
  });

  const post = (endpoint: string) =>
    resource("api", { endpoint, method: "POST" });

  test("api writes name another case or an encoded letter as GitHub does", async () => {
    expect(await post("repos/OWNER/Project/labels")).toBe(
      "POST repos/owner/project/labels",
    );
    expect(await post("repos/owner/%70roject")).toBe(
      "POST repos/owner/project",
    );
    expect(
      await post("https://api.github.com/repos/OWNER/Project/labels/"),
    ).toBe("POST repos/owner/project/labels/");
    expect(
      await post(
        "https://uploads.github.com/repos/OWNER/Project/releases/1/assets",
      ),
    ).toBe(
      "POST uploads.github.com/repos/owner/project/releases/{number}/assets",
    );
  });

  test("api writes to an old name, and are sent to, the current one", async () => {
    const call = await prepared("api", {
      endpoint: "repos/owner/old/issues/1/labels?per_page=1",
      method: "POST",
    });

    expect(call.resource).toBe("POST repos/other/new/issues/{number}/labels");

    const requests = rest({});

    await Effect.runPromise(Effect.result(call.run));

    expect(requests).toEqual(["POST /repos/other/new/issues/1/labels"]);
  });

  test("api keeps reserved characters encoded", async () => {
    expect(
      await post("repos/owner/project/labels/good%20first%20issue%2A%252e"),
    ).toBe("POST repos/owner/project/labels/good%20first%20issue%2A%252e");
  });

  test("api refuses a write it can't name, before asking", async () => {
    for (const endpoint of [
      "repos/owner%2Fproject/labels",
      "repos/owner%2Fproject",
      "repos/owner/project%2Flabels",
      "repos/owner//project/labels",
      "repos//owner/project/labels",
      "repos/owner/project//labels",
      "repos/owner/gone/labels",
    ])
      expect(
        Result.isFailure(await prepare("api", { endpoint, method: "DELETE" })),
      ).toBe(true);
  });

  test("api refuses a header that asks for another method", async () => {
    const call = (header: string) =>
      prepare("api", {
        endpoint: "repos/owner/project/labels",
        method: "POST",
        headers: { [header]: "DELETE" },
      });

    expect(Result.isFailure(await call("X-HTTP-Method-Override"))).toBe(true);
    expect(Result.isFailure(await call("x-method-override"))).toBe(true);
    expect(Result.isFailure(await call("X-GitHub-Api-Version"))).toBe(false);
  });

  test("api reads look nothing up, and only decode what means the same", async () => {
    expect(
      await resource("api", { endpoint: "repos/owner/gone/l%61bels" }),
    ).toBe("GET repos/owner/gone/labels");
    expect(await resource("api", { endpoint: "repos/OWNER/Project//x" })).toBe(
      "GET repos/OWNER/Project//x",
    );
    expect(
      await resource("api", { endpoint: "repos/owner%2Fproject/labels" }),
    ).toBe("GET repos/owner%2Fproject/labels");
  });

  test("api names another host", async () => {
    expect(
      await post("https://ghe.example.com/repos/OWNER/Project/labels"),
    ).toBe("POST ghe.example.com/repos/OWNER/Project/labels");
  });

  test("the checkout's repository keeps its host", async () => {
    expect(await resource("issue_close", { number: 1 })).toBe(
      "ghe.example.com/owner/repo",
    );
  });

  test("closing with deleteBranch asks for the fork the branch is in", async () => {
    rest({
      "GET /repos/owner/repo/pulls/1": {
        head: { repo: { full_name: "other/fork" } },
      },
    });

    const call = await prepared("pr_close", {
      repo: "owner/repo",
      number: 1,
      deleteBranch: true,
    });

    expect(call.also).toEqual(["other/fork"]);
  });

  test("attachments ask for the fork they upload to", async () => {
    rest({
      "GET /repos/owner/repo": {
        name: "repo",
        private: false,
        permissions: { push: false },
      },
      "GET /user": { login: "me" },
    });

    const call = await prepared("issue_comment", {
      repo: "owner/repo",
      number: 1,
      body: "Body",
      attachments: [{ path: "shot.png", alt: "Shot" }],
    });

    expect(call.also).toEqual(["me/repo"]);
  });

  test("removeParent detaches from the parent it asked about", async () => {
    const parent = (number: number) => ({
      id: number,
      number,
      repository_url: "https://api.github.com/repos/other/project",
    });

    rest({ "GET /repos/owner/repo/issues/2/parent": parent(7) });

    const call = await prepared("issue_edit", {
      repo: "owner/repo",
      number: 2,
      removeParent: true,
    });

    expect(call.also).toEqual(["other/project"]);

    // The parent has changed since the permission was asked
    const requests = rest({
      "GET /repos/owner/repo/issues/2/parent": parent(8),
      "GET /repos/owner/repo/issues/2": { ...parent(2), node_id: "I_2" },
      "GET /repos/other/project/issues/7": { ...parent(7), node_id: "I_7" },
      "DELETE /repos/other/project/issues/7/sub_issue": {},
    });

    await Effect.runPromise(Effect.result(call.run));

    expect(requests).toContain(
      "DELETE /repos/other/project/issues/7/sub_issue",
    );
  });
});
