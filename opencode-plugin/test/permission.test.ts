import { afterAll, describe, expect, test } from "bun:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Result, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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

const files = <A, E>(
  use: (
    fs: FileSystem.FileSystem,
  ) => Effect.Effect<A, E, NodeServices.NodeServices>,
) =>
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
let sent: Record<string, string> = {};

globalThis.fetch = Object.assign(
  async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (answers === undefined) return realFetch(url, init);

    const { pathname } = new URL(url instanceof Request ? url.url : url);
    const request = `${init?.method ?? "GET"} ${pathname}`;
    requests.push(request);
    sent[request] = await new Response(init?.body).text();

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
  sent = {};

  return requests;
};

type Input = Parameters<(typeof tools)[number]["prepare"]>[0];

// Only prepares calls: nothing is written unless a test runs one, into the stand-in
const prepare = (name: string, input: Input, directory = process.cwd()) => {
  const tool = tools.find((entry) => entry.name === name);

  if (tool === undefined) throw new Error(`No tool named ${name}`);

  return Effect.runPromise(
    Effect.result(tool.prepare(input, directory, Result.succeed(undefined))),
  );
};

const prepared = async (
  name: string,
  input: Input,
  directory = process.cwd(),
) => {
  const result = await prepare(name, input, directory);

  if (Result.isFailure(result)) throw result.failure;

  return result.success;
};

const resource = async (name: string, input: Input) =>
  (await prepared(name, input)).resource;

const elsewhere = "https://github.com/other/project/pull/1";

describe("target repository", () => {
  for (const name of ["pr_edit", "pr_ready", "pr_close", "pr_reopen"]) {
    test(`${name} names the URL's repository`, async () => {
      // An edit reads the pull request before asking, and must change something
      rest({
        "GET /repos/other/project/pulls/1": {
          title: "Old",
          body: null,
          base: { ref: "main" },
        },
      });

      expect(
        await resource(name, {
          number: elsewhere,
          ...(name === "pr_edit" && { title: "New" }),
        }),
      ).toBe("other/project");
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

describe("pull requests fixed before asking", () => {
  const long = "word ".repeat(2000);
  const assets = "POST /user-attachments/assets";

  const decodeBody = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ body: Schema.String })),
  );

  const repository = {
    id: 42,
    name: "repo",
    full_name: "owner/repo",
    html_url: "https://github.com/owner/repo",
    default_branch: "main",
    private: false,
    permissions: { push: true },
  };

  /** A checkout on feature/x with a body file and an attachment. */
  const checkout = () =>
    files((fs) =>
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectory({
          directory: bin,
          prefix: "checkout-",
        });

        const spawner = yield* Effect.service(
          ChildProcessSpawner.ChildProcessSpawner,
        );

        yield* spawner.exitCode(
          ChildProcess.make("git", [
            "init",
            "--initial-branch=feature/x",
            directory,
          ]),
        );
        yield* fs.writeFileString(`${directory}/body.md`, long);
        yield* fs.writeFileString(`${directory}/shot.png`, "first bytes");

        return directory;
      }),
    );

  const overwrite = (directory: string) =>
    files((fs) =>
      Effect.all([
        fs.writeFileString(`${directory}/body.md`, "later"),
        fs.writeFileString(`${directory}/shot.png`, "later bytes"),
      ]),
    );

  const shot = {
    path: "shot.png",
    alt: "Shot",
    sha256: new Bun.CryptoHasher("sha256").update("first bytes").digest("hex"),
    size: 11,
  };

  test("pr_create shows the whole call and sends what it showed", async () => {
    const directory = await checkout();

    const requests = rest({
      "GET /repos/owner/repo": repository,
      "GET /repos/owner/repo/git/ref/heads/feature/x": {
        object: { sha: "aaa" },
      },
      [assets]: { url: "https://github.com/user-attachments/assets/abc" },
      "POST /repos/owner/repo/pulls": {
        number: 43,
        html_url: "https://github.com/owner/repo/pull/43",
        head: { sha: "bbb" },
      },
    });

    const call = await prepared(
      "pr_create",
      {
        repo: "owner/repo",
        title: "Title",
        bodyFile: "body.md",
        attachments: [{ path: "shot.png", alt: "Shot" }],
      },
      directory,
    );

    expect(call.shown).toEqual({
      v: 1,
      tool: "pr_create",
      repo: "owner/repo",
      headRepo: "owner/repo",
      branch: "feature/x",
      headSha: "aaa",
      base: "main",
      title: "Title",
      body: `${long}\n\n![Shot](shot.png)`,
      draft: false,
      attachments: [shot],
      uploadRepository: "owner/repo",
    });
    expect(call.summary.length).toBeLessThan(4100);

    await overwrite(directory);

    expect(await Effect.runPromise(call.run)).toEqual({
      number: 43,
      url: "https://github.com/owner/repo/pull/43",
      warning:
        "The branch moved as the pull request was opened: it's at bbb, not the aaa that was approved",
    });
    expect(sent[assets]).toBe("first bytes");
    // What's sent is what was shown, with the file's URL where its path was
    expect(decodeBody(sent["POST /repos/owner/repo/pulls"]).body).toBe(
      (call.shown?.body ?? "").replace(
        "shot.png",
        "https://github.com/user-attachments/assets/abc",
      ),
    );
    expect(requests).toContain("POST /repos/owner/repo/pulls");
  });

  test("pr_create refuses a branch that moved while it asked", async () => {
    const fork = "GET /repos/me/renamed/git/ref/heads/feature";

    rest({
      "POST /graphql": {
        data: {
          repository: {
            ref: {
              compare: {
                headTarget: { repository: { nameWithOwner: "me/renamed" } },
              },
            },
          },
        },
      },
      [fork]: { object: { sha: "aaa" } },
    });

    const call = await prepared("pr_create", {
      repo: "owner/repo",
      head: "me:feature",
      base: "main",
      title: "Title",
      body: "Body",
    });

    expect(call.shown).toMatchObject({
      headRepo: "me/renamed",
      branch: "feature",
      headSha: "aaa",
    });

    const requests = rest({ [fork]: { object: { sha: "bbb" } } });

    await expect(Effect.runPromise(call.run)).rejects.toThrow(
      "it was at aaa and is now at bbb",
    );
    expect(requests).toEqual([fork]);
  });

  test("pr_edit shows the branch's pull request as it is, and refuses an edit of nothing", async () => {
    const pull = { title: "Old", body: "Old body", base: { ref: "main" } };

    rest({
      "POST /graphql": {
        data: {
          search: {
            nodes: [{ number: 5 }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
      "GET /repos/owner/repo/pulls/5": pull,
    });

    const call = await prepared("pr_edit", {
      repo: "owner/repo",
      number: "feature",
      body: long,
      addLabels: ["bug"],
    });

    expect(call.shown).toEqual({
      v: 1,
      tool: "pr_edit",
      repo: "owner/repo",
      number: 5,
      before: { title: "Old", body: "Old body", base: "main" },
      body: long,
      addLabels: ["bug"],
    });

    const unchanged: ReadonlyArray<Input> = [
      {},
      { title: "Old", body: "Old body", base: "main" },
    ];

    for (const input of unchanged)
      await expect(
        prepared("pr_edit", { repo: "owner/repo", number: 5, ...input }),
      ).rejects.toThrow("Nothing to change");
  });

  test("pr_edit refuses a pull request that changed while it asked", async () => {
    const pull = { title: "Old", body: null, base: { ref: "main" } };

    rest({ "GET /repos/owner/repo/pulls/5": pull });

    const call = await prepared("pr_edit", {
      repo: "owner/repo",
      number: 5,
      title: "New",
    });

    const requests = rest({
      "GET /repos/owner/repo/pulls/5": {
        ...pull,
        title: "Theirs",
        base: { ref: "next" },
      },
    });

    await expect(Effect.runPromise(call.run)).rejects.toThrow(
      'its title was "Old" and is now "Theirs", its base was main and is now next',
    );
    expect(requests).toEqual(["GET /repos/owner/repo/pulls/5"]);
  });
});

const failure = async (name: string, input: Input) => {
  const result = await prepare(name, input);

  if (Result.isSuccess(result)) throw new Error(`${name} didn't fail`);

  return String(result.failure.message);
};

describe("gh.api fields", () => {
  test("path is an alias for endpoint, and the request goes where the permission said", async () => {
    rest({ "POST /repos/owner/repo/issues": { number: 1 } });

    const call = await prepared("api", {
      path: "repos/owner/repo/issues",
      method: "post",
      body: { title: "New" },
    });

    expect(call.resource).toBe("POST repos/owner/repo/issues");
    await Effect.runPromise(call.run);
    expect(requests).toEqual(["POST /repos/owner/repo/issues"]);
  });

  test("the method names the same resource in any accepted casing", async () => {
    const endpoint = "repos/owner/repo/issues/1";

    expect(await resource("api", { path: endpoint })).toBe(
      "GET repos/owner/repo/issues/{number}",
    );
    expect(await resource("api", { endpoint, method: "get" })).toBe(
      "GET repos/owner/repo/issues/{number}",
    );
    expect(await resource("api", { endpoint, method: "POST" })).toBe(
      "POST repos/owner/repo/issues/{number}",
    );
    expect(await resource("api", { path: endpoint, method: "post" })).toBe(
      "POST repos/owner/repo/issues/{number}",
    );
  });

  test("exactly one of endpoint and path", async () => {
    const message = "Pass endpoint (or path), not both";

    expect(await failure("api", { endpoint: "user", path: "user" })).toBe(
      message,
    );
    expect(await failure("api", {})).toBe(message);
  });

  test("path can't reach GraphQL", async () => {
    expect(await failure("api", { path: "graphql", method: "post" })).toBe(
      "Use the graphql tool for GraphQL",
    );
  });
});

describe("gh.graphql fields", () => {
  test("query is an alias for document", async () => {
    rest({ "POST /graphql": { data: { viewer: { login: "me" } } } });

    const document = "query { viewer { login } }";
    const call = await prepared("graphql", { query: document });

    expect(call.resource).toBe("query viewer");
    expect(call.resource).toBe(await resource("graphql", { document }));
    await Effect.runPromise(call.run);
    expect(sent["POST /graphql"]).toContain(document);
  });

  test("a mutation passed as query is classified as one", async () => {
    const document = 'mutation { addStar(input: {starrableId: "x"}) { id } }';

    expect(await resource("graphql", { query: document })).toBe(
      "mutation addStar",
    );
    expect(await resource("graphql", { document })).toBe("mutation addStar");
  });

  test("exactly one of document and query", async () => {
    const message = "Pass document (or query), not both";
    const document = "query { viewer { login } }";

    expect(await failure("graphql", { document, query: document })).toBe(
      message,
    );
    expect(await failure("graphql", {})).toBe(message);
  });
});

describe("gh.run_list workflow", () => {
  const repo = "owner/repo";
  const workflows = "/repos/owner/repo/actions/workflows";

  const item = (id: number, name: string, file: string) => ({
    id,
    name,
    path: `.github/workflows/${file}`,
    state: "active",
  });

  const list = async (workflow: string) => {
    const call = await prepared("run_list", { repo, workflow });

    return Effect.runPromise(call.run);
  };

  test("drops a leading .github/workflows/", async () => {
    rest({ [`GET ${workflows}/ci.yml/runs`]: { workflow_runs: [] } });

    expect(await list(".github/workflows/ci.yml")).toEqual([]);
    expect(requests).toEqual([`GET ${workflows}/ci.yml/runs`]);
  });

  for (const given of ["build and test", "CI.yml"]) {
    test(`resolves ${given} to its ID after a 404`, async () => {
      rest({
        [`GET ${workflows}`]: {
          workflows: [item(7, "Build and Test", "ci.yml")],
        },
        [`GET ${workflows}/7/runs`]: { workflow_runs: [] },
      });

      expect(await list(given)).toEqual([]);
      expect(requests.at(-1)).toBe(`GET ${workflows}/7/runs`);
    });
  }

  test("lists the workflows when none matches", async () => {
    rest({
      [`GET ${workflows}`]: { workflows: [item(7, "Build", "ci.yml")] },
    });

    await expect(list("Deploy")).rejects.toThrow(
      "No workflow matches Deploy in owner/repo. Its workflows:\nBuild (ci.yml, 7)",
    );
  });

  test("lists the workflows when more than one matches", async () => {
    rest({
      [`GET ${workflows}`]: {
        workflows: [item(7, "Build", "ci.yml"), item(8, "build", "b.yml")],
      },
    });

    await expect(list("Build")).rejects.toThrow(
      "More than one workflow matches Build in owner/repo. Its workflows:\nBuild (ci.yml, 7)\nbuild (b.yml, 8)",
    );
  });

  test("an unknown ID stays a 404", async () => {
    rest({});

    await expect(list("99")).rejects.toThrow("GitHub 404");
    expect(requests).toEqual([`GET ${workflows}/99/runs`]);
  });
});
