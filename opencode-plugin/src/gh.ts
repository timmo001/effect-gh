import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Tool } from "@opencode/schema/tool";
import {
  Api,
  Attachment,
  Auth,
  Autolink,
  Cache,
  Comment,
  DeployKey,
  Discussion,
  Gist,
  GitHub,
  GitHubDecodeError,
  GitHubFileError,
  GitHubGraphQLError,
  GitHubHttpError,
  GitHubInvalidOptionsError,
  GitHubNetworkError,
  GitHubTimeoutError,
  GpgKey,
  Graphql,
  Issue,
  IssueArtifact,
  Label,
  Org,
  Project,
  PullRequest,
  Release,
  Repository,
  Review,
  Ruleset,
  Search,
  Secret,
  SshKey,
  Template,
  Variable,
  Workflow,
} from "@timmo001/effect-gh";
import {
  AgentTask,
  Alias,
  Codespace,
  Config,
  Gh,
  GhCommandError,
  GhDecodeError,
  GhInvalidOptionsError,
  GhOutputLimitError,
  GhPlatformError,
  GhTimeoutError,
  layer as ghClientLayer,
  PullRequest as CliPullRequest,
  Release as CliRelease,
  Repository as CliRepository,
  Secret as CliSecret,
  Skill,
  Stack,
  Status,
} from "@timmo001/effect-gh/cli";
import {
  type Duration,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Predicate,
  Result,
  Schedule,
  Schema,
  SchemaAST,
  Struct,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { assertBot, type BotConfig, botLayer } from "./bot";
import {
  type ClientTool,
  plain,
  type PreparedCall,
  type ShownCall,
  strictInput,
  tailLines,
  type ToolAccess,
  type ToolInput,
  toToolError,
} from "./tool";

const cliLayer = ghClientLayer().pipe(Layer.provide(NodeServices.layer));

/** The REST and GraphQL client, with the token read from gh once per call, beside the gh CLI for what the API can't do. */
const ghLayer = Layer.mergeAll(
  Auth.layerFromGhCli().pipe(Layer.provide(NodeServices.layer)),
  cliLayer,
);

/** What a gh tool's effects need. */
type Services = GitHub | Gh;

/** Where one gh tool call runs. */
interface GhCall {
  /** The session directory, where gh runs. */
  readonly cwd: string;
  /** [HOST/]OWNER/REPO, or empty when the tool doesn't resolve one and none was given. */
  readonly repo: string;
}

/**
 * How a tool finds its repository: `resolve` uses `repo` or the session directory's repository,
 * `local` passes `repo` through so gh picks the repository and current branch itself, and `none`
 * has no repository.
 */
type RepoMode = "resolve" | "local" | "none";

/** A call's access and permission resource, when they depend on more than its input's shape. */
interface Classified {
  readonly access: ToolAccess;
  readonly resource: string;
}

const toGhError = (cause: unknown): Tool.Error => {
  if (cause instanceof Tool.Error) return cause;

  if (cause instanceof GhCommandError)
    return new Tool.Error({
      message: `gh exited ${cause.exitCode}\n${tailLines([cause.stderr, cause.stdout].filter(Boolean).join("\n"))}`,
      error: cause,
    });

  if (cause instanceof GitHubHttpError)
    return new Tool.Error({
      message: `GitHub ${cause.status} on ${cause.method} ${cause.url}: ${cause.message}${cause.documentationUrl === null ? "" : `\n${cause.documentationUrl}`}`,
      error: cause,
    });

  if (cause instanceof GitHubGraphQLError)
    return new Tool.Error({
      message: cause.errors.map((entry) => entry.message).join("\n"),
      error: cause,
    });

  if (cause instanceof Attachment.PrivateRepositoryError)
    return new Tool.Error({
      message: `${cause.repository} is private, so attachments uploaded against it 404 for everyone else. Pass a public repository, such as your fork, as uploadRepository.`,
      error: cause,
    });

  if (cause instanceof GitHubTimeoutError)
    return new Tool.Error({
      message: `GitHub timed out after ${cause.timeoutMs}ms`,
      error: cause,
    });

  if (cause instanceof GhTimeoutError)
    return new Tool.Error({
      message: `gh timed out after ${cause.timeoutMs}ms`,
      error: cause,
    });

  if (cause instanceof GitHubNetworkError)
    return new Tool.Error({
      message: `Could not reach GitHub: ${String(cause.cause)}`,
      error: cause,
    });

  if (cause instanceof GitHubFileError)
    return new Tool.Error({
      message: `Could not read ${cause.path}: ${String(cause.cause)}`,
      error: cause,
    });

  if (cause instanceof GhOutputLimitError)
    return new Tool.Error({
      message: `gh printed more than ${cause.limitBytes} bytes`,
      error: cause,
    });

  if (cause instanceof GhPlatformError)
    return new Tool.Error({
      message: `Could not run ${cause.executable}: ${String(cause.cause)}`,
      error: cause,
    });

  if (
    cause instanceof GitHubInvalidOptionsError ||
    cause instanceof GitHubDecodeError ||
    cause instanceof GhInvalidOptionsError ||
    cause instanceof GhDecodeError
  )
    return new Tool.Error({
      message: `${cause._tag}: ${String(cause.cause)}`,
      error: cause,
    });

  return toToolError(cause);
};

/** [HOST/]OWNER/REPO as `gh repo view` finds it, under its current name after any rename or transfer. */
const viewRepository = (cwd: string, repo?: string) =>
  Effect.flatMap(Effect.service(Gh), (gh) =>
    gh.json(
      ["repo", "view", ...(repo === undefined ? [] : [repo]), "--json", "url"],
      Schema.Struct({ url: Schema.String }),
      { cwd },
    ),
  ).pipe(
    Effect.map(({ url }) => url.replace(/^https:\/\/(github\.com\/)?/, "")),
  );

/** The session directory's repository, as gh sees it (its remotes and default). */
const currentRepository = (cwd: string) => viewRepository(cwd);

/**
 * The current name of a repository a write was given. GitHub follows an old name
 * to its new owner, so the permission and the write both use this one.
 */
const canonicalRepository = (cwd: string, repo: string) =>
  viewRepository(cwd, repo).pipe(
    Effect.mapError(
      (error) =>
        new Tool.Error({
          message: `Could not read ${repo}, so the permission can't name where this would write. ${toGhError(error).message}`,
          error,
        }),
    ),
  );

const WithRepository = Schema.Struct({ repo: Schema.String });

const preview = (input: ToolInput) => {
  const text = JSON.stringify(input, null, 2);

  return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
};

/** Markdown fields a tool also takes from a local file, as `<field>File`. */
const textFields = ["body", "notes"];

/** A tool input's fields, which decode without services. */
type InputFields = Readonly<Record<string, Schema.Codec<unknown>>>;

/**
 * A tool's input with `<field>File` beside each top-level Markdown field, which
 * becomes optional since either one gives it. Long text is easier to write to a
 * file than to quote in a call.
 */
const withTextFiles = (input: Schema.Struct<InputFields>) => {
  const names = textFields.filter((name) => {
    const field = input.fields[name];

    return field !== undefined && SchemaAST.isString(field.ast);
  });

  if (names.length === 0) return { names, input };

  const fields = Object.fromEntries(
    names.flatMap((name) => {
      const field = input.fields[name];

      if (field === undefined) return [];

      return [
        [
          name,
          SchemaAST.isOptional(field.ast) ? field : Schema.optionalKey(field),
        ],
        [
          `${name}File`,
          Schema.optionalKey(Schema.String).annotate({
            description: `A local file to read ${name} from instead, relative to the session directory. Pass ${name} or ${name}File`,
          }),
        ],
      ];
    }),
  );

  return { names, input: Schema.Struct({ ...input.fields, ...fields }) };
};

/** Replace each `<field>File` with the file's contents as `<field>`. */
const readTextFiles = (
  input: ToolInput,
  names: readonly string[],
  directory: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const read = yield* Effect.forEach(names, (name) => {
      const file = input[`${name}File`];

      if (!Predicate.isString(file)) return Effect.succeed([]);

      if (input[name] !== undefined)
        return Effect.fail(
          new Tool.Error({ message: `Pass ${name} or ${name}File, not both` }),
        );

      return fs.readFileString(resolve(directory, file)).pipe(
        Effect.map((text) => [[name, text] as const]),
        Effect.mapError(
          (error) =>
            new Tool.Error({
              message: `Could not read ${name}File ${file}: ${error.message}`,
              error,
            }),
        ),
      );
    });

    const fileKeys = new Set(names.map((name) => `${name}File`));

    return Object.fromEntries([
      ...Object.entries(input).filter(([key]) => !fileKeys.has(key)),
      ...read.flat(),
    ]);
  }).pipe(Effect.provide(NodeServices.layer));

/** The `as` input of tools that can post as the bot. */
const asBot = Schema.optionalKey(Schema.Literals(["bot"])).annotate({
  description:
    "Post as the bot account set up in the plugin's options, instead of you. Only when the user asks for the post to come from the bot; leave it out otherwise. Its attachments upload as the bot against the bot's uploadRepository from the plugin's options, unless the call gives one",
});

/** The bot's settings for a call with `as: "bot"`, or why it can't post as the bot. */
const botSettings = (bot: BotConfig) =>
  Result.match(bot, {
    onFailure: (problem) =>
      Effect.fail(
        new Tool.Error({
          message: `The effect-gh plugin's bot options are invalid: ${problem}`,
        }),
      ),
    onSuccess: (settings) =>
      settings === undefined
        ? Effect.fail(
            new Tool.Error({
              message:
                "No bot is set up: add bot { login, tokenCommand } to the effect-gh plugin's options",
            }),
          )
        : Effect.succeed(settings),
  });

/**
 * [HOST/]OWNER/REPO. A host has a dot or a port, so it can't read as an owner,
 * and neither name can be `..`, which would address another repository.
 */
const repositoryName =
  /^(?:(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?|[A-Za-z0-9-]+:\d+)\/)?[A-Za-z0-9_-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

const checkRepository = (repo: string) =>
  repositoryName.test(repo)
    ? Effect.succeed(repo)
    : Effect.fail(
        new Tool.Error({
          message: `Not a repository: ${repo}. Pass [HOST/]OWNER/REPO`,
        }),
      );

/** The repository an issue, pull request or discussion URL names, and its number, parsed as the SDK parses it. */
const linked = (reference: number | string) => {
  const match =
    /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/(?:issues|pull|discussions)\/(\d+)(?:[/?#].*)?$/.exec(
      String(reference),
    );

  if (match === null) return undefined;

  const [, host = "", path = "", number = ""] = match;

  return {
    repo: host === "github.com" ? path : `${host}/${path}`,
    number: Number(number),
  };
};

const sameRepository = (one: string, other: string) => {
  const key = (repo: string) =>
    repo.toLowerCase().replace(/^github\.com\//, "");

  return key(one) === key(other);
};

/** The repository a call writes to, refusing a `repo` that names a different one. */
const agreeing = (found: string, named: string | undefined, what: string) => {
  if (named === undefined) return checkRepository(found);

  return sameRepository(found, named)
    ? Effect.succeed(named)
    : Effect.fail(
        new Tool.Error({
          message: `${what} is in ${found}, not ${named}. Pass repo as ${found}, or leave it out`,
        }),
      );
};

/** The fields that decide where a call writes, beside `repo`. */
const WithTargets = Schema.Struct({
  number: Schema.optionalKey(Schema.Union([Schema.Int, Schema.String])),
  uploadRepository: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

const HttpMethod = Schema.Literals([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/** Define a gh tool, resolving its repository before the permission check so the prompt can name it. */
const ghTool = <S extends Schema.Struct<InputFields>, A, E, P = never>(tool: {
  readonly name: string;
  readonly description: string;
  readonly access: ToolAccess;
  readonly pinned?: boolean;
  readonly timeout?: Duration.Input;
  readonly repo?: RepoMode;
  /** The tool takes `as: "bot"` to post as the bot from the plugin's options. */
  readonly bot?: true;
  readonly input: S;
  /** The call's access and resource, for tools that read or write depending on their input. */
  readonly classify?: (
    input: S["Type"],
    cwd: string,
  ) => Effect.Effect<
    // `input` replaces the call's, so the run acts on what was classified
    Classified & { readonly input?: S["Type"] },
    Tool.Error | Graphql.ParseError,
    Gh
  >;
  /** The permission resource after the tool id; the repository when unset. */
  readonly resource?: (input: S["Type"], repo: string) => string | undefined;
  /** The repository the call writes to, for tools where `repo` doesn't decide it. */
  readonly target?: (
    input: S["Type"],
    call: { readonly cwd: string; readonly named: string | undefined },
  ) => Effect.Effect<string, unknown, Services>;
  /**
   * What the call acts on that could change before it runs, read once so the
   * permission and the write can't disagree. Keep it above `also` and `run`,
   * which take their type from it.
   */
  readonly pin?: (
    input: S["Type"],
    call: GhCall,
  ) => Effect.Effect<P, unknown, Services>;
  /** Other repositories the call writes to, each of which needs permission too. */
  readonly also?: (
    input: S["Type"],
    call: GhCall,
    pinned: P | undefined,
  ) => Effect.Effect<ReadonlyArray<string>, unknown, Services>;
  /** The whole call, with what `pin` read, for the permission to be shown with. */
  readonly shown?: (
    input: S["Type"],
    call: GhCall,
    pinned: P | undefined,
  ) => ShownCall | undefined;
  readonly run: (
    input: S["Type"],
    call: GhCall,
    pinned: P | undefined,
  ) => Effect.Effect<A, E, Services>;
}): ClientTool => {
  const text = withTextFiles(tool.input);

  return {
    name: tool.name,
    description: tool.description,
    access: tool.access,
    pinned: tool.pinned ?? false,
    timeout: tool.timeout ?? "2 minutes",
    input:
      tool.bot === true
        ? Schema.Struct({ ...text.input.fields, as: asBot })
        : text.input,
    prepare: (given, directory, bot) =>
      Effect.gen(function* () {
        if (tool.bot !== true || given.as === undefined)
          return { raw: given, settings: undefined };

        const settings = yield* botSettings(bot);
        const raw = Struct.omit(given, ["as"]);

        // The bot can't write to most repositories it posts in, so its uploads go to its own
        const upload =
          Array.isArray(given.attachments) &&
          given.attachments.length > 0 &&
          given.uploadRepository === undefined
            ? settings.uploadRepository
            : undefined;

        return {
          raw:
            upload === undefined ? raw : { ...raw, uploadRepository: upload },
          settings,
        };
      }).pipe(
        Effect.flatMap(({ raw, settings }) =>
          readTextFiles(raw, text.names, directory).pipe(
            Effect.flatMap((input) =>
              Schema.decodeUnknownEffect(tool.input)(input, strictInput).pipe(
                Effect.mapError(
                  (error) =>
                    new Tool.Error({
                      message: `Invalid input for ${tool.name}: ${error.message}`,
                    }),
                ),
                Effect.flatMap((decoded: S["Type"]) =>
                  Effect.gen(function* () {
                    const named = Option.getOrUndefined(
                      Option.map(
                        Schema.decodeUnknownOption(WithRepository)(decoded),
                        (input) => input.repo,
                      ),
                    );

                    const writes = tool.access === "write";

                    const fields = Option.getOrUndefined(
                      Schema.decodeUnknownOption(WithTargets)(decoded),
                    );

                    // Reads too: only the last two parts of a longer path are kept
                    if (named !== undefined) yield* checkRepository(named);

                    if (fields?.uploadRepository !== undefined)
                      yield* checkRepository(fields.uploadRepository);

                    const mode = tool.repo ?? "resolve";

                    const current = (repo: string) =>
                      writes
                        ? canonicalRepository(directory, repo)
                        : Effect.succeed(repo);

                    const repoName =
                      named === undefined ? undefined : yield* current(named);

                    // The bot's own uploadRepository comes from the plugin's options
                    const passed =
                      given.uploadRepository === undefined
                        ? undefined
                        : fields?.uploadRepository;

                    const uploadName =
                      passed === undefined ? undefined : yield* current(passed);

                    // A URL names its own repository, which gh writes to whatever `repo` says
                    const url =
                      writes &&
                      mode !== "none" &&
                      Predicate.isString(fields?.number) &&
                      /^https?:/.test(fields.number)
                        ? fields.number
                        : undefined;

                    const link = url === undefined ? undefined : linked(url);

                    if (url !== undefined && link === undefined)
                      return yield* new Tool.Error({
                        message: `Not a pull request URL: ${url}`,
                      });

                    // The number goes on alone, so nothing after this can act on the URL's repository
                    const checked = {
                      ...decoded,
                      ...(link !== undefined && { number: link.number }),
                      ...(repoName !== undefined && { repo: repoName }),
                      ...(uploadName !== undefined && {
                        uploadRepository: uploadName,
                      }),
                    };

                    const repo =
                      tool.target !== undefined
                        ? yield* tool
                            .target(checked, {
                              cwd: directory,
                              named: repoName,
                            })
                            .pipe(Effect.provide(ghLayer))
                        : link !== undefined
                          ? yield* agreeing(
                              yield* current(link.repo),
                              repoName,
                              `${url}`,
                            )
                          : mode === "none"
                            ? ""
                            : (repoName ??
                              (mode === "resolve"
                                ? yield* currentRepository(directory)
                                : yield* currentRepository(directory).pipe(
                                    Effect.orElseSucceed(() => ""),
                                  )));

                    const classified =
                      tool.classify === undefined
                        ? undefined
                        : yield* tool.classify(checked, directory);

                    const call = { cwd: directory, repo };

                    const pinned =
                      tool.pin === undefined
                        ? undefined
                        : yield* tool
                            .pin(checked, call)
                            .pipe(Effect.provide(ghLayer));

                    const referenced =
                      tool.also === undefined
                        ? []
                        : yield* tool
                            .also(checked, call, pinned)
                            .pipe(Effect.provide(ghLayer));

                    const attaches = (fields?.attachments?.length ?? 0) > 0;

                    // Without uploadRepository, attachments go to a fork when the repository can't take them
                    const unnamed =
                      attaches &&
                      repo !== "" &&
                      fields?.uploadRepository === undefined &&
                      "uploadRepository" in tool.input.fields;

                    const chosen =
                      unnamed && settings === undefined
                        ? yield* uploadTarget(repo).pipe(
                            Effect.provide(ghLayer),
                          )
                        : undefined;

                    // Whether the bot can push isn't readable without its token, so its fork is always named
                    const botFork =
                      unnamed && settings !== undefined
                        ? onHost(
                            repo,
                            `${settings.login}/${repo.split("/").at(-1)}`,
                          )
                        : undefined;

                    const uploads = attaches
                      ? [uploadName, chosen, botFork]
                      : [];

                    const also = yield* Effect.forEach(
                      [...referenced, ...uploads].filter(Predicate.isString),
                      checkRepository,
                    );

                    const acted = {
                      ...(classified?.input ?? checked),
                      // The upload goes where the permission said it would
                      ...(chosen !== undefined && { uploadRepository: chosen }),
                    };

                    // Only the write itself runs as the bot; finding the repository above only reads
                    const run =
                      settings === undefined
                        ? tool
                            .run(acted, call, pinned)
                            .pipe(
                              Effect.provide(ghLayer),
                              Effect.mapError(toGhError),
                            )
                        : assertBot(settings).pipe(
                            Effect.andThen(tool.run(acted, call, pinned)),
                            Effect.provide(botLayer(settings)),
                            Effect.mapError(toGhError),
                          );

                    return {
                      access: classified?.access,
                      actor: settings === undefined ? undefined : "bot",
                      also: [...new Set(also)].filter(
                        (other) => !sameRepository(other, repo),
                      ),
                      resource:
                        classified?.resource ??
                        (tool.resource === undefined
                          ? repo || undefined
                          : tool.resource(acted, repo)),
                      summary: `${tool.name}${repo ? ` ${repo}` : ""}${settings === undefined ? "" : ` as ${settings.login}`}\n${preview(input)}`,
                      shown: tool.shown?.(acted, call, pinned),
                      run: run.pipe(
                        Effect.map((output) =>
                          output === undefined ? { ok: true } : plain(output),
                        ),
                        Effect.timeoutOrElse({
                          duration: tool.timeout ?? "2 minutes",
                          orElse: () =>
                            Effect.fail(
                              new Tool.Error({
                                message: `${tool.name} timed out`,
                              }),
                            ),
                        }),
                      ),
                    } satisfies PreparedCall;
                  }).pipe(Effect.provide(cliLayer), Effect.mapError(toGhError)),
                ),
              ),
            ),
          ),
        ),
      ),
  };
};

const withGh = <A, E>(f: (gh: Gh["Service"]) => Effect.Effect<A, E>) =>
  Effect.flatMap(Effect.service(Gh), f);

/** The session directory's current branch, for tools whose head defaults to it. */
const currentBranch = (cwd: string) =>
  Effect.flatMap(
    Effect.service(ChildProcessSpawner.ChildProcessSpawner),
    (spawner) =>
      spawner.string(
        ChildProcess.make("git", ["branch", "--show-current"], { cwd }),
      ),
  ).pipe(
    Effect.map((branch) => branch.trim()),
    Effect.provide(NodeServices.layer),
  );

/** The call's repository, or the session directory's when the tool left it for gh to pick. */
const callRepository = (call: GhCall) =>
  call.repo === "" ? currentRepository(call.cwd) : Effect.succeed(call.repo);

/**
 * A pull request's number or URL as the API takes it. A branch, or nothing for
 * the session directory's current branch, becomes the number of that branch's
 * newest pull request.
 */
const pullSelector = Effect.fn("gh.pullSelector")(function* (
  selected: number | string | undefined,
  call: GhCall,
) {
  if (Predicate.isNumber(selected)) return selected;

  if (selected !== undefined && /^(?:\d+|https?:\/\/.+)$/.test(selected))
    return selected;

  const branch = selected ?? (yield* currentBranch(call.cwd));

  if (branch === "")
    return yield* new Tool.Error({
      message:
        "Pass a pull request number, URL or branch: the session directory has no branch checked out",
    });

  const found = yield* PullRequest.query({
    repository: yield* callRepository(call),
    fields: ["number"],
    state: "all",
    head: branch,
    limit: 1,
  });

  const [pull] = found;

  if (pull === undefined)
    return yield* new Tool.Error({
      message: `No pull request has ${branch} as its head branch`,
    });

  return pull.number;
});

/** The number a pull request selector from {@link pullSelector} ends in. */
const pullNumber = (selected: number | string) =>
  Predicate.isNumber(selected)
    ? selected
    : Number(/(\d+)\/?$/.exec(selected)?.[1]);

/** Split reviewers into users and `OWNER/TEAM` team slugs, as the API takes them. */
const reviewers = (names: readonly string[]) => ({
  reviewers: names.filter((name) => !name.includes("/")),
  team_reviewers: names.flatMap((name) =>
    name.includes("/") ? [name.split("/").at(-1) ?? name] : [],
  ),
});

/** The REST path and host of [HOST/]OWNER/REPO. */
const restTarget = (repo: string) => {
  const parts = repo.split("/");

  return parts.length === 3
    ? { path: parts.slice(1).join("/"), hostname: parts[0] }
    : { path: repo };
};

/** OWNER/REPO on the same host as `repo`. */
const onHost = (repo: string, name: string) => {
  const { hostname } = restTarget(repo);

  return hostname === undefined ? name : `${hostname}/${name}`;
};

/** A REST request under `repos/OWNER/REPO` of [HOST/]OWNER/REPO; `path` follows the repository, such as `/forks`. */
const repoRequest = (
  repo: string,
  path: string,
  request: Omit<Api.Request, "endpoint">,
): Api.Request => {
  const target = restTarget(repo);
  const endpoint = `repos/${target.path}${path}`;

  return target.hostname === undefined
    ? { ...request, endpoint }
    : { ...request, endpoint, hostname: target.hostname };
};

const OpenPullRequests = Schema.Struct({
  repository: Schema.Struct({ viewerPermission: Schema.String }),
  open: Schema.Struct({ issueCount: Schema.Int }),
  drafts: Schema.Struct({ issueCount: Schema.Int }),
});

/**
 * Fail with GitHub's refusal to open or ready a pull request, adding that its
 * cap on open pull requests is the likely reason. The cap only binds people
 * without write access, so the refusal stays as it was with push access, with
 * none open, or when the repository or the counts can't be read.
 */
const explainRefusal = <E>(
  repo: string,
  refusal: E,
  { refused, advice }: { readonly refused: string; readonly advice: string[] },
) => {
  const target = restTarget(repo);
  const [owner = "", name = ""] = target.path.split("/");
  const open = `repo:${target.path} is:pr is:open author:@me`;

  return Graphql.query(
    "query($owner:String!,$name:String!,$open:String!,$drafts:String!){repository(owner:$owner,name:$name){viewerPermission}open:search(type:ISSUE,query:$open){issueCount}drafts:search(type:ISSUE,query:$drafts){issueCount}}",
    { owner, name, open, drafts: `${open} draft:true` },
    OpenPullRequests,
    target.hostname === undefined ? {} : { hostname: target.hostname },
  ).pipe(
    // Short of the tool's own timeout, which would replace the refusal
    Effect.timeout("10 seconds"),
    Effect.option,
    Effect.flatMap((found) =>
      Effect.fail(
        Option.isSome(found) &&
          ["READ", "TRIAGE"].includes(
            found.value.repository.viewerPermission,
          ) &&
          found.value.open.issueCount > 0
          ? new Tool.Error({
              message: [
                `GitHub refused ${refused} although the repository is readable. A likely reason is the repository's cap on open pull requests for people without write access.`,
                `The signed-in user's open pull requests in ${target.path}: ${found.value.open.issueCount}, of which drafts: ${found.value.drafts.issueCount}.`,
                ...advice,
                toGhError(refusal).message,
              ].join("\n"),
              error: refusal,
            })
          : refusal,
      ),
    ),
  );
};

const RepositoryResponse = Schema.Struct({
  full_name: Schema.String,
  html_url: Schema.String,
  private: Schema.Boolean,
  default_branch: Schema.String,
});

const repositorySummary = (response: typeof RepositoryResponse.Type) => ({
  repo: response.full_name,
  url: response.html_url,
  private: response.private,
  defaultBranch: response.default_branch,
});

/** A pull request's place in a stack; position 1 is the bottom, based on the stack's base. */
const PullStack = Schema.Struct({ id: Schema.Int, position: Schema.Int });

/** The REST fields of a pull request that place it in a stack. */
const StackedPull = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  stack: Schema.optionalKey(Schema.NullOr(PullStack)),
});

/** An asynchronous merge request; `details` carries the uuid while pending and the commit once merged. */
const MergeAsync = Schema.Struct({
  status: Schema.Literals(["pending", "merged", "enqueued", "failed"]),
  details: Schema.Struct({
    message: Schema.optionalKey(Schema.String),
    uuid: Schema.optionalKey(Schema.String),
    sha: Schema.optionalKey(Schema.String),
  }),
});

const MergeState = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          state: Schema.String,
          mergedAt: Schema.NullOr(Schema.String),
          mergeable: Schema.String,
          mergeStateStatus: Schema.String,
          isInMergeQueue: Schema.Boolean,
          autoMergeRequest: Schema.NullOr(
            Schema.Struct({
              enabledAt: Schema.NullOr(Schema.String),
              mergeMethod: Schema.String,
            }),
          ),
        }),
      ),
    }),
  ),
});

/**
 * Report where a merge that GitHub refused with a 405 or 409 stands, from the
 * pull request itself since the error carries only a message: merged, in the
 * merge queue, or pending with auto-merge or a merge GitHub is still working
 * on. Fails with the original error when nothing is pending.
 */
const pendingMerge = Effect.fn("gh.pendingMerge")(function* (
  call: GhCall,
  number: number,
  error: GitHubHttpError,
) {
  const target = restTarget(call.repo);
  const [owner = "", name = ""] = target.path.split("/");

  const data = yield* Graphql.query(
    "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state mergedAt mergeable mergeStateStatus isInMergeQueue autoMergeRequest{enabledAt mergeMethod}}}}",
    { owner, name, number },
    MergeState,
    target.hostname === undefined ? {} : { hostname: target.hostname },
  ).pipe(Effect.catch(() => Effect.fail(error)));

  const pull = data.repository?.pullRequest;

  if (pull === null || pull === undefined) return yield* Effect.fail(error);

  const status = (() => {
    if (pull.state === "MERGED") return "merged";

    if (pull.isInMergeQueue) return "enqueued";

    if (
      pull.autoMergeRequest !== null ||
      /pending|in progress/i.test(error.message)
    )
      return "pending";

    return undefined;
  })();

  if (status === undefined) return yield* Effect.fail(error);

  return {
    status,
    alreadyPending: status === "pending",
    message: error.message,
    state: pull.state,
    mergeable: pull.mergeable,
    mergeStateStatus: pull.mergeStateStatus,
    autoMergeRequest: pull.autoMergeRequest,
  };
});

/**
 * Merge a stacked pull request through the asynchronous merge API, the only
 * way GitHub merges one. It merges every open pull request below it too, so
 * those must be opted into. Polls for up to a minute, then reports the result
 * or the uuid of the request still pending.
 */
const mergeStacked = Effect.fn("gh.mergeStacked")(function* (
  input: {
    readonly number: number;
    readonly method: "squash" | "merge" | "rebase";
    readonly headSha: string;
    readonly auto?: boolean;
    readonly includeDownstack?: boolean;
  },
  call: GhCall,
  stack: typeof PullStack.Type,
) {
  const target = restTarget(call.repo);

  if (input.auto)
    return yield* Effect.fail(
      new Tool.Error({
        message: `#${input.number} is stacked, and stacked pull requests can't auto-merge. Merge it once it's ready, or use stack_merge.`,
      }),
    );

  const downstack = (yield* Api.pages(
    {
      endpoint: `repos/${target.path}/pulls`,
      method: "GET",
      query: { state: "open", per_page: 100 },
      ...(target.hostname !== undefined && { hostname: target.hostname }),
    },
    Schema.Array(StackedPull),
  ))
    .flat()
    .filter(
      (pull) =>
        pull.stack?.id === stack.id && pull.stack.position < stack.position,
    )
    .map((pull) => ({
      number: pull.number,
      title: pull.title,
      url: pull.html_url,
    }));

  if (downstack.length > 0 && !input.includeDownstack)
    return yield* Effect.fail(
      new Tool.Error({
        message: `Merging #${input.number} also merges the open pull requests below it in its stack: ${downstack
          .map((pull) => `#${pull.number} ${pull.title}`)
          .join(
            ", ",
          )}. Pass includeDownstack once they're reviewed, or merge them first.`,
      }),
    );

  const status = (uuid: string) =>
    Api.json(
      repoRequest(call.repo, `/pulls/${input.number}/merge-async/${uuid}`, {
        method: "GET",
      }),
      MergeAsync,
    );

  // A 409 can mean a merge is already pending. The error has no body to poll, so ask the pull request.
  const response = yield* Api.json(
    repoRequest(call.repo, `/pulls/${input.number}/merge-async`, {
      method: "PUT",
      body: {
        sha: input.headSha,
        merge_method: input.method,
        merge_action: "default",
      },
    }),
    MergeAsync,
  ).pipe(
    Effect.map((requested) => ({ requested })),
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 409
        ? Effect.map(pendingMerge(call, input.number, error), (pending) => ({
            pending,
          }))
        : Effect.fail(error),
    ),
  );

  if ("pending" in response) return { ...response.pending, downstack };

  const { requested } = response;
  const { uuid } = requested.details;

  const result =
    requested.status !== "pending" || uuid === undefined
      ? requested
      : yield* status(uuid).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (current) => current.status !== "pending",
            times: 29,
          }),
        );

  return {
    status: result.status,
    ...(result.details.message !== undefined && {
      message: result.details.message,
    }),
    ...(result.details.sha !== undefined && { sha: result.details.sha }),
    ...(result.status === "pending" && { uuid }),
    downstack,
  };
});

const repo = Schema.optionalKey(Schema.String).annotate({
  description:
    "OWNER/REPO, or HOST/OWNER/REPO. Defaults to the session directory's repository",
});

const number = (what: string) =>
  Schema.Int.annotate({ description: `The ${what} number` });

const selector = Schema.Union([Schema.Int, Schema.String]).annotate({
  description: "The pull request's number, URL or branch",
});

const body = (what: string) =>
  Schema.String.annotate({
    description: `The ${what} in GitHub Markdown. Reference attachments by their local path`,
  });

const headSha = Schema.String.annotate({
  description:
    "The head commit you reviewed (headRefOid from pr_view). The call fails if the branch has moved since",
});

const Attachments = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description:
          "The local file, written the same way the text references it",
      }),
      alt: Schema.String.annotate({
        description: "Alt text, used when the text doesn't reference the path",
      }),
    }),
  ),
).annotate({
  description:
    "Images, videos or other files to upload with this write. Each local path in the text is replaced with the file's URL, and a file the text doesn't reference is added at the end. Uploads go against the target repository when you can push to it, otherwise your fork of it, which must be public",
});

const uploadRepository = Schema.optionalKey(Schema.String).annotate({
  description:
    "A public OWNER/REPO to upload attachments against, instead of the target repository or your fork",
});

type AttachmentList = typeof Attachments.Type | undefined;

/** An attachment, with its bytes when they were read before the permission check. */
type Upload = NonNullable<AttachmentList>[number] & {
  readonly bytes?: Uint8Array;
};

/** Read attachments before the permission check, so what it shows is what's uploaded. */
const readAttachments = (attachments: AttachmentList, cwd: string) =>
  Effect.forEach(attachments ?? [], (file) =>
    Effect.flatMap(Effect.service(FileSystem.FileSystem), (fs) =>
      fs.readFile(resolve(cwd, file.path)),
    ).pipe(
      Effect.map((bytes) => ({ ...file, bytes })),
      Effect.mapError(
        (error) =>
          new Tool.Error({
            message: `Could not read the attachment ${file.path}: ${error.message}`,
            error,
          }),
      ),
    ),
  ).pipe(Effect.provide(NodeServices.layer));

type ReadAttachments = Effect.Success<ReturnType<typeof readAttachments>>;

/** A call's attachments as the permission shows them, with where they upload to. */
const shownAttachments = (
  attachments: ReadAttachments,
  uploadRepository: string | undefined,
) =>
  attachments.length === 0
    ? {}
    : {
        attachments: attachments.map(({ path, alt, bytes }) => ({
          path,
          alt,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.byteLength,
        })),
        ...(uploadRepository !== undefined && { uploadRepository }),
      };

/** What `pin` read, which a tool with one always has by the time it runs. */
const fixed = <P>(pinned: P | undefined) =>
  pinned === undefined
    ? Effect.fail(
        new Tool.Error({
          message: "The call wasn't read before the permission check",
        }),
      )
    : Effect.succeed(pinned);

/** The commit a branch is at on GitHub, or undefined when it isn't there. */
const branchHead = (repo: string, branch: string) =>
  Api.json(
    repoRequest(
      repo,
      `/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
      { method: "GET" },
    ),
    Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }),
  ).pipe(
    Effect.map(({ object }): string | undefined => object.sha),
    Effect.catchTag("GitHubHttpError", (error) =>
      error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  );

const HeadRepository = Schema.Struct({
  repository: Schema.Struct({
    ref: Schema.NullOr(
      Schema.Struct({
        compare: Schema.Struct({
          headTarget: Schema.Struct({
            repository: Schema.Struct({ nameWithOwner: Schema.String }),
          }),
        }),
      }),
    ),
  }),
});

/**
 * The repository an OWNER:BRANCH head is in. A fork can be named differently
 * from `repo`, so GitHub is asked which one it compares against.
 */
const headRepository = Effect.fn("gh.headRepository")(function* (
  repo: string,
  base: string,
  head: string,
) {
  const target = restTarget(repo);
  const [owner = "", name = ""] = target.path.split("/");
  const github = yield* GitHub;

  const { repository } = yield* github.graphql(
    `query($owner: String!, $name: String!, $base: String!, $head: String!) {
      repository(owner: $owner, name: $name) {
        ref(qualifiedName: $base) {
          compare(headRef: $head) { headTarget { repository { nameWithOwner } } }
        }
      }
    }`,
    { owner, name, base: `refs/heads/${base}`, head },
    HeadRepository,
    target.hostname === undefined ? {} : { hostname: target.hostname },
  );

  if (repository.ref === null)
    return yield* new Tool.Error({
      message: `The base branch ${base} isn't on ${repo}`,
    });

  return onHost(
    repo,
    repository.ref.compare.headTarget.repository.nameWithOwner,
  );
});

/** A pull request's title, text and base, which an edit is shown against. */
const pullState = (repo: string, number: number) =>
  Api.json(
    repoRequest(repo, `/pulls/${number}`, { method: "GET" }),
    Schema.Struct({
      title: Schema.String,
      body: Schema.NullOr(Schema.String),
      base: Schema.Struct({ ref: Schema.String }),
    }),
  ).pipe(
    Effect.map(({ title, body, base }) => ({
      title,
      body: body ?? "",
      base: base.ref,
    })),
  );

/** Where attachments for a post in `repo` go: the repository itself when you can push to it, otherwise your fork. */
const uploadTarget = Effect.fn("gh.uploadTarget")(function* (repo: string) {
  const target = yield* Api.json(
    repoRequest(repo, "", { method: "GET" }),
    Schema.Struct({
      name: Schema.String,
      private: Schema.Boolean,
      permissions: Schema.optionalKey(Schema.Struct({ push: Schema.Boolean })),
    }),
  );

  if (target.permissions?.push === true || target.private) return repo;

  const { hostname } = restTarget(repo);

  const user = yield* Api.json(
    {
      endpoint: "user",
      method: "GET",
      ...(hostname !== undefined && { hostname }),
    },
    Schema.Struct({ login: Schema.String }),
  );

  return onHost(repo, `${user.login}/${target.name}`);
});

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Put one attachment into the texts: `link` stands in for each reference to its
 * path, and a file no text references is added to the end of the first text. The
 * upload and what the permission shows both use this, so they can't differ.
 */
const placeAttachment = (
  texts: readonly string[],
  file: { readonly path: string; readonly alt: string },
  link: (reference: string) => string,
) => {
  const pattern = new RegExp(
    `(?:\\./)?${escapeRegExp(file.path.replace(/^\.\//, ""))}`,
    "g",
  );

  if (texts.some((text) => new RegExp(pattern.source).test(text)))
    return texts.map((text) => text.replace(pattern, link));

  const [first = "", ...others] = texts;

  return [
    `${first}\n\n${Attachment.markdownLink(file.path, file.alt, link(file.path))}`.trimStart(),
    ...others,
  ];
};

/** `text` as it will be sent, with each attachment's local path where its URL will go. */
const shownText = (
  text: string,
  attachments: ReadonlyArray<{ readonly path: string; readonly alt: string }>,
) => {
  // Stand-ins for the URLs, so a later path isn't found in an earlier file's link
  const references: string[] = [];

  const [placed = text] = attachments.reduce<readonly string[]>(
    (texts, file) =>
      placeAttachment(
        texts,
        file,
        (reference) => `\uFFFF${references.push(reference) - 1}\uFFFF`,
      ),
    [text],
  );

  return placed.replace(
    /\uFFFF(\d+)\uFFFF/g,
    (token, index: string) => references[Number(index)] ?? token,
  );
};

/**
 * Upload attachments and swap each local path in the texts for its URL. Files no text references
 * are added to the end of the first text.
 */
const attach = Effect.fn("gh.attach")(function* (
  texts: readonly string[],
  attachments: ReadonlyArray<Upload> | undefined,
  call: GhCall,
  upload: string | undefined,
) {
  if (attachments === undefined || attachments.length === 0) return texts;

  const target =
    upload ??
    (yield* uploadTarget(call.repo || (yield* currentRepository(call.cwd))));

  let result = texts;

  for (const file of attachments) {
    const url = yield* Attachment.upload({
      repository: target,
      path: resolve(call.cwd, file.path),
      ...(file.bytes !== undefined && { bytes: file.bytes }),
    });

    result = placeAttachment(result, file, () => url);
  }

  return result;
});

const attachOne = (
  text: string,
  attachments: ReadonlyArray<Upload> | undefined,
  call: GhCall,
  upload: string | undefined,
) =>
  attach([text], attachments, call, upload).pipe(
    Effect.map((texts) => texts[0] ?? text),
  );

/** Review threads and discussion comments, by node ID. */
const NodeRepository = Schema.Struct({
  node: Schema.NullOr(
    Schema.Struct({
      repository: Schema.optionalKey(
        Schema.Struct({ nameWithOwner: Schema.String }),
      ),
      discussion: Schema.optionalKey(
        Schema.Struct({
          repository: Schema.Struct({ nameWithOwner: Schema.String }),
        }),
      ),
    }),
  ),
});

/** The repository holding a review thread or discussion comment, which a write to its node ID lands in. */
const nodeTarget = (id: string, named: string | undefined, what: string) =>
  Graphql.query(
    "query($id:ID!){node(id:$id){...on PullRequestReviewThread{repository{nameWithOwner}}...on DiscussionComment{discussion{repository{nameWithOwner}}}}}",
    { id },
    NodeRepository,
  ).pipe(
    Effect.flatMap(({ node }) => {
      const found = node?.repository ?? node?.discussion?.repository;

      return found === undefined
        ? Effect.fail(
            new Tool.Error({ message: `${id} isn't ${what.toLowerCase()}` }),
          )
        : agreeing(found.nameWithOwner, named, what);
    }),
  );

/** The other repositories that issue URLs in a call's relationships name. */
const referencedRepositories = (
  references: ReadonlyArray<number | string | undefined>,
  cwd: string,
) =>
  Effect.forEach(
    [
      ...new Set(
        references.flatMap((reference) => {
          const found = reference === undefined ? undefined : linked(reference);

          return found === undefined ? [] : [found.repo];
        }),
      ),
    ],
    (repo) =>
      checkRepository(repo).pipe(
        Effect.andThen(canonicalRepository(cwd, repo)),
      ),
  );

/**
 * Refuse a pull request URL outside the checkout's repository, which a stack
 * tool's resource, naming only the directory, wouldn't show.
 */
const insideCheckout = (
  references: ReadonlyArray<number | string>,
  cwd: string,
) =>
  Effect.gen(function* () {
    const urls = references.flatMap((reference) => {
      const item = String(reference);

      return /^https?:/.test(item) ? [item] : [];
    });

    if (urls.length === 0) return [];

    const current = yield* currentRepository(cwd);

    for (const item of urls) {
      const found = linked(item);

      if (found === undefined || !sameRepository(found.repo, current))
        return yield* new Tool.Error({
          message: `${item} isn't a pull request in ${current}, the checkout's repository`,
        });
    }

    return [];
  });

/** A comment posted with a close or reopen shows in the resource, apart from the change alone. */
const withComment = (
  input: { readonly comment?: string | undefined },
  repo: string,
) =>
  // Ahead of the repository, so a rule ending in * after an owner can't cover a comment
  input.comment === undefined ? repo : `comment ${repo}`;

const postComment = (repo: string, issue: number, text: string) =>
  Api.json(
    repoRequest(repo, `/issues/${issue}/comments`, {
      method: "POST",
      body: { body: text },
    }),
    Schema.Struct({ id: Schema.Int, html_url: Schema.String }),
  ).pipe(Effect.map((comment) => ({ id: comment.id, url: comment.html_url })));

/** An API endpoint with {owner} and {repo} filled from the session directory's repository. */
const fillEndpoint = (endpoint: string, cwd: string) =>
  /\{(?:owner|repo)\}/.test(endpoint)
    ? currentRepository(cwd).pipe(
        Effect.map((current) => {
          const [owner = "", name = ""] = current.split("/").slice(-2);

          return endpoint
            .replaceAll("{owner}", owner)
            .replaceAll("{repo}", name);
        }),
      )
    : Effect.succeed(endpoint);

/** A path with its encoded unreserved characters decoded, once, since they mean the same either way. */
const decodeUnreserved = (path: string) =>
  path.replace(/%([0-9a-f]{2})/gi, (encoded, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));

    return /[A-Za-z0-9._~-]/.test(character) ? character : encoded;
  });

/**
 * An API endpoint's URL, parsed as the request will be, so `..` can't name one repository and reach
 * another, and its path as permission rules read it.
 */
const parseEndpoint = (endpoint: string) => {
  const address = /^https?:\/\//.test(endpoint)
    ? endpoint
    : `https://api.github.com/${endpoint.replace(/^\/+/, "")}`;

  if (!URL.canParse(address))
    return Effect.fail(
      new Tool.Error({ message: `Not a valid endpoint: ${endpoint}` }),
    );

  const url = new URL(address);

  // GitHub ignores extra leading slashes
  return Effect.succeed({
    url,
    path: decodeUnreserved(url.pathname.replace(/^\/+/, "")),
  });
};

// The hosts the token is sent to
const githubHosts = new Set([
  "api.github.com",
  "uploads.github.com",
  "github.com",
]);

/**
 * A write's endpoint with its repository under the current name, so the permission and the request
 * both use it: GitHub ignores case and follows old names, while rules match text exactly.
 */
const writeEndpoint = (endpoint: string, cwd: string) =>
  Effect.gen(function* () {
    const { url, path } = yield* parseEndpoint(endpoint);

    if (path.includes("//"))
      return yield* new Tool.Error({
        message: `A write's endpoint can't have an empty segment: ${endpoint}`,
      });

    const [root, owner, name] = path.split("/");

    if (root !== "repos") return endpoint;

    if (owner?.includes("%") || name?.includes("%"))
      return yield* new Tool.Error({
        message: `A write's owner and repository can't be percent-encoded: ${endpoint}`,
      });

    if (!owner || !name || !githubHosts.has(url.host)) return endpoint;

    yield* checkRepository(`${owner}/${name}`);

    // Looked up on the host the request goes to, whatever gh's default host is
    const current = yield* canonicalRepository(
      cwd,
      `github.com/${owner}/${name}`,
    );

    const rest = url.pathname.replace(/^\/+/, "").split("/").slice(3);
    url.pathname = `/${["repos", restTarget(current).path, ...rest].join("/")}`;

    return /^https?:\/\//.test(endpoint)
      ? url.href
      : `${url.pathname.slice(1)}${url.search}`;
  });

/**
 * An API endpoint's path with numbers and SHAs as placeholders, so "always allow" covers its shape
 * in the repository it names and no other.
 */
const endpointPattern = (endpoint: string) =>
  Effect.map(parseEndpoint(endpoint), ({ url, path: decoded }) => {
    // A saved * would match anything
    const path = decoded.replaceAll("*", "%2A");

    // Names and IDs can be all digits too, so they stay out of the placeholders
    const [target = ""] =
      /^(?:repos\/[^/]+\/[^/]+|(?:repositories|organizations|orgs|users)\/[^/]+)/.exec(
        path,
      ) ?? [];

    const pattern = `${target}${path
      .slice(target.length)
      .replace(/\/[0-9a-f]{40}(?=\/|$)/g, "/{sha}")
      .replace(/\/\d+(?=\/|$)/g, "/{number}")}`;

    return url.host === "api.github.com" ? pattern : `${url.host}/${pattern}`;
  });

/** The value of a field or its alias, which exactly one of must be passed. */
const oneOf = (
  name: string,
  value: string | undefined,
  alias: string,
  other: string | undefined,
) => {
  const given = value ?? other;

  return given === undefined || (value !== undefined && other !== undefined)
    ? Effect.fail(
        new Tool.Error({ message: `Pass ${name} (or ${alias}), not both` }),
      )
    : Effect.succeed(given);
};

/** The method as the permission names it and the request sends it; GET when unset. */
const httpMethod = (method = "GET") =>
  Schema.decodeUnknownSync(HttpMethod)(method.toUpperCase());

/** A repository's recent runs, naming the workflow by file, ID or, failing those, display name. */
const listRuns = (input: Workflow.ListOptions) => {
  const workflow = input.workflow?.replace(/^\.github\/workflows\//, "");

  const options = {
    ...input,
    ...(workflow !== undefined && { workflow }),
  };

  return Workflow.list(options).pipe(
    Effect.catchTag("GitHubHttpError", (error) =>
      Effect.gen(function* () {
        if (
          error.status !== 404 ||
          workflow === undefined ||
          /^\d+$/.test(workflow)
        )
          return yield* error;

        const workflows = yield* Workflow.listWorkflows({
          repo: input.repo,
          all: true,
          // Every workflow, past the default 50, so a match can't be missed or look unique
          limit: Number.MAX_SAFE_INTEGER,
        });

        const file = (path: string) => path.split("/").at(-1) ?? path;
        const wanted = workflow.toLowerCase();

        const matches = workflows.filter(
          (entry) =>
            entry.name.toLowerCase() === wanted ||
            file(entry.path).toLowerCase() === wanted,
        );

        const [match] = matches;

        if (match !== undefined && matches.length === 1)
          return yield* Workflow.list({
            ...options,
            workflow: String(match.id),
          });

        const listed = workflows
          .map((entry) => `${entry.name} (${file(entry.path)}, ${entry.id})`)
          .join("\n");

        return yield* new Tool.Error({
          message: `${matches.length === 0 ? "No workflow matches" : "More than one workflow matches"} ${workflow} in ${input.repo}. Its workflows:\n${listed}`,
        });
      }),
    ),
  );
};

const prViewFields = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "author",
  "headRefName",
  "headRefOid",
  "baseRefName",
  "body",
  "reviewDecision",
  "mergeStateStatus",
  "labels",
  "assignees",
  "mergedAt",
  "autoMergeRequest",
] as const;

const prListFields = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "author",
  "headRefName",
  "labels",
] as const;

const issueViewFields = [
  "number",
  "title",
  "url",
  "state",
  "updatedAt",
  "author",
  "labels",
  "body",
  "issueType",
  "parent",
  "subIssuesSummary",
  "blockedBy",
  "blocking",
] as const;

const issueListFields = [
  "number",
  "title",
  "url",
  "state",
  "updatedAt",
  "author",
  "labels",
] as const;

const releaseFields = [
  "tagName",
  "name",
  "url",
  "body",
  "isDraft",
  "isPrerelease",
  "targetCommitish",
  "publishedAt",
  "assets",
] as const;

const issueReference = Schema.Union([Schema.Int, Schema.String]).annotate({
  description: "An issue's number or URL, which may be in another repository",
});

const issueReferences = (description: string) =>
  Schema.optionalKey(Schema.Array(issueReference)).annotate({ description });

const issueType = Schema.optionalKey(Schema.String).annotate({
  description:
    "The issue type by name, such as Bug, where the repository's organisation has issue types",
});

const artifactNumber = Schema.Int.annotate({
  description: "The artifact's number on the issue, from issue_artifact_list",
});

/** An artifact without its rendered HTML, which repeats the body. */
const withoutHtml = <A extends { readonly bodyHtml: string }>(artifact: A) =>
  Struct.omit(artifact, ["bodyHtml"]);

/** Attachments as gh's `--attach` takes them, `<file>#<alt text>`. */
const ghAttachments = (attachments: AttachmentList) =>
  attachments?.map((file) => `${file.path}#${file.alt}`);

const artifactAttachments = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({
        description: "The local image or video file",
      }),
      alt: Schema.String.annotate({ description: "Alt text" }),
    }),
  ),
).annotate({
  description:
    "Images or videos for a Markdown document. gh uploads them and swaps a reference to each path in the document for its URL, or adds it at the end",
});

const runStatus = Schema.Literals([
  "queued",
  "completed",
  "in_progress",
  "requested",
  "waiting",
  "pending",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
]);

const secretApp = Schema.optionalKey(
  Schema.Literals(["actions", "dependabot"]),
).annotate({
  description: "Which secrets (default: actions)",
});

const projectOwner = Schema.optionalKey(Schema.String).annotate({
  description: "The project owner's login, or @me (the default) for your own",
});

const rulesetParents = Schema.optionalKey(Schema.Boolean).annotate({
  description: "Include rulesets configured at higher levels (default: true)",
});

const InlineComment = Schema.Struct({
  path: Schema.String.annotate({
    description: "The file's path in the repository",
  }),
  line: Schema.Int.annotate({
    description: "The last line of the range the comment applies to",
  }),
  body: body("comment"),
  side: Schema.optionalKey(Schema.Literals(["LEFT", "RIGHT"])).annotate({
    description:
      "RIGHT (the default) for the new side of the diff, LEFT for the old",
  }),
  startLine: Schema.optionalKey(Schema.Int).annotate({
    description: "The first line, for a comment on a range",
  }),
  startSide: Schema.optionalKey(Schema.Literals(["LEFT", "RIGHT"])),
});

const ReleaseSettings = {
  title: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.String).annotate({
    description: "The release notes in GitHub Markdown",
  }),
  target: Schema.optionalKey(Schema.String).annotate({
    description: "The branch or full commit SHA to create the tag from",
  }),
  draft: Schema.optionalKey(Schema.Boolean),
  prerelease: Schema.optionalKey(Schema.Boolean),
};

const stackDirectory = Schema.optionalKey(
  Schema.String.check(Schema.isStartingWith("/")),
).annotate({
  description:
    "The absolute path of the checkout to work in; the session directory without it",
});

const stackRemote = Schema.optionalKey(Schema.String).annotate({
  description:
    "The remote to push to; needed when there are several and remote.pushDefault isn't set",
});

const stackAtomic = Schema.optionalKey(Schema.Boolean).annotate({
  description:
    "Push every branch or none (gh-stack's default); false allows partial updates",
});

const acceptBaseChange = Schema.optionalKey(Schema.Boolean).annotate({
  description:
    "Rebase onto a base GitHub retargeted even when the old base never merged, dropping its commits",
});

/** What every stack tool's input has: the checkout to work in. */
interface StackInput {
  readonly directory?: string | undefined;
}

/** Name gh-stack's exit code in the error, so the agent knows how to recover. */
const withStackReason = <A, E>(effect: Effect.Effect<A, E, Gh>) =>
  effect.pipe(
    Effect.mapError((cause) => {
      if (!(cause instanceof GhCommandError)) return cause;
      const reason = Stack.exitReason(cause);

      return reason === undefined
        ? cause
        : new Tool.Error({
            message: `gh stack failed: ${reason}\n${tailLines([cause.stderr, cause.stdout].filter(Boolean).join("\n"))}`,
            error: cause,
          });
    }),
  );

/**
 * A gh-stack tool, run in `directory` or the session directory. Permissions
 * name the checkout, since these act on its branches.
 */
const stackTool = <
  S extends Schema.Struct<InputFields> & { readonly Type: StackInput },
  A,
  E,
>(tool: {
  readonly name: string;
  readonly description: string;
  readonly access: ToolAccess;
  readonly timeout?: Duration.Input;
  readonly input: S;
  readonly resource?: (input: S["Type"]) => string | undefined;
  /** Pull request URLs among the inputs, which must be in the checkout's repository. */
  readonly links?: (input: S["Type"]) => ReadonlyArray<number | string>;
  readonly run: (
    input: S["Type"],
    options: { readonly cwd: string },
  ) => Effect.Effect<A, E, Gh>;
}) =>
  ghTool({
    name: tool.name,
    description: tool.description,
    access: tool.access,
    timeout: tool.timeout ?? "10 minutes",
    repo: "none",
    input: tool.input,
    resource: (input) =>
      [input.directory ?? "session", tool.resource?.(input)]
        .filter(Predicate.isString)
        .join(" "),
    also: (input, call) =>
      insideCheckout(tool.links?.(input) ?? [], input.directory ?? call.cwd),
    run: (input, call) =>
      withStackReason(tool.run(input, { cwd: input.directory ?? call.cwd })),
  });

/**
 * The gh-stack extension's commands that work without a terminal. `modify`,
 * `switch`, `alias` and `feedback` need a terminal or a browser.
 */
const stackTools: readonly ClientTool[] = [
  stackTool({
    name: "stack_view",
    description:
      "The checked-out branch's stack (gh stack view): the trunk, the current branch and each branch bottom first, with whether it's merged, queued or needs a rebase, and its pull request. Fails with not-in-stack outside one. Needs the github/gh-stack extension.",
    access: "read",
    timeout: "2 minutes",
    input: Schema.Struct({ directory: stackDirectory }),
    run: (_input, options) => Stack.view(options),
  }),
  stackTool({
    name: "stack_init",
    description:
      "Start a stack from branches, bottom first, and check out the top one. Existing branches are adopted, missing ones created on the one before.",
    access: "write",
    timeout: "2 minutes",
    input: Schema.Struct({
      directory: stackDirectory,
      branches: Schema.NonEmptyArray(Schema.String),
      base: Schema.optionalKey(Schema.String).annotate({
        description: "The trunk branch; the repository's default without it",
      }),
    }),
    run: (input, options) =>
      Stack.init(
        input.branches,
        input.base === undefined ? {} : { base: input.base },
        options,
      ),
  }),
  stackTool({
    name: "stack_add",
    description:
      "Add a branch on top of the stack and check it out, optionally committing to it. Give a branch, a message, or both; without a branch its name comes from the message.",
    access: "write",
    timeout: "2 minutes",
    input: Schema.Struct({
      directory: stackDirectory,
      branch: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String).annotate({
        description: "Commit with this message on the new branch",
      }),
      stage: Schema.optionalKey(Schema.Literals(["all", "tracked"])).annotate({
        description:
          "Stage all changes, untracked files included, or only tracked files before committing; needs message",
      }),
    }),
    run: (input, options) =>
      Effect.gen(function* () {
        const commit =
          input.message === undefined
            ? undefined
            : input.stage === undefined
              ? { message: input.message }
              : { message: input.message, stage: input.stage };

        if (input.stage !== undefined && commit === undefined)
          return yield* new Tool.Error({ message: "stage needs a message" });

        if (input.branch !== undefined)
          return yield* Stack.add(
            commit === undefined
              ? { branch: input.branch }
              : { branch: input.branch, commit },
            options,
          );

        if (commit === undefined)
          return yield* new Tool.Error({
            message: "Pass a branch, a message, or both",
          });

        return yield* Stack.add({ commit }, options);
      }),
  }),
  stackTool({
    name: "stack_checkout",
    description:
      "Check out a stack by stack number, pull request number or URL, or branch, fetching it from GitHub when it isn't tracked locally, and return the worktree holding the target branch. A branch checked out in another worktree stays there.",
    access: "write",
    timeout: "5 minutes",
    input: Schema.Struct({
      directory: stackDirectory,
      target: Schema.Union([Schema.Int, Schema.String]).annotate({
        description:
          "A stack number (tried first), a pull request number or URL, or a branch",
      }),
    }),
    resource: (input) => String(input.target),
    links: (input) => [input.target],
    run: (input, options) =>
      Stack.checkoutPath(input.target, options).pipe(
        Effect.map((path) => ({ path })),
      ),
  }),
  stackTool({
    name: "stack_navigate",
    description:
      "Check out another branch of the stack: up (away from the trunk) or down by count, or the top, bottom or trunk. Merged branches are skipped. Returns the worktree holding the target branch, without switching one checked out elsewhere.",
    access: "write",
    timeout: "2 minutes",
    input: Schema.Struct({
      directory: stackDirectory,
      to: Schema.Literals(["up", "down", "top", "bottom", "trunk"]),
      count: Schema.optionalKey(Schema.Int).annotate({
        description: "Branches to move, for up and down; 1 by default",
      }),
    }),
    run: (input, options) =>
      Stack.navigatePath(
        input.to === "up" || input.to === "down"
          ? input.count === undefined
            ? { to: input.to }
            : { to: input.to, count: input.count }
          : { to: input.to },
        options,
      ).pipe(Effect.map((path) => ({ path }))),
  }),
  stackTool({
    name: "stack_submit",
    description:
      "Push every branch of the stack, open a pull request with a generated title for each branch without one, fix their bases and create or update the stack on GitHub. New pull requests are drafts unless open.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      open: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Mark new and existing pull requests ready for review",
      }),
      remote: stackRemote,
      atomic: stackAtomic,
    }),
    run: (input, options) => Stack.submit(input, options),
  }),
  stackTool({
    name: "stack_push",
    description:
      "Push the stack's active branches with --force-with-lease, skipping merged and queued ones.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      remote: stackRemote,
      atomic: stackAtomic,
    }),
    run: (input, options) => Stack.push(input, options),
  }),
  stackTool({
    name: "stack_sync",
    description:
      "Fetch, pull in branches added on GitHub, fast-forward the trunk, rebase every branch onto its parent, push and link the stack on GitHub. Returns stack, branches (no stack on GitHub to update yet) or diverged (the local and GitHub stacks differ; nothing changed, check it out from GitHub with stack_checkout). A conflict restores every branch; run stack_rebase to resolve it.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      prune: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Delete local branches of merged pull requests",
      }),
      acceptBaseChange,
      remote: stackRemote,
      atomic: stackAtomic,
    }),
    run: (input, options) =>
      Stack.sync(input, options).pipe(Effect.map((result) => ({ result }))),
  }),
  stackTool({
    name: "stack_rebase",
    description:
      "Pull the trunk and rebase each branch of the stack onto the one below it. A conflict fails with conflict and pauses: resolve and stage the files, then call again with action continue, or abort.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      action: Schema.optionalKey(
        Schema.Literals(["continue", "abort"]),
      ).annotate({
        description:
          "Continue or abort a paused rebase instead; the other options don't apply",
      }),
      branch: Schema.optionalKey(Schema.String).annotate({
        description:
          "The branch to rebase around; the checked-out one without it",
      }),
      scope: Schema.optionalKey(
        Schema.Literals(["downstack", "upstack"]),
      ).annotate({
        description:
          "Only rebase from the trunk up to the branch, or from it to the top",
      }),
      trunk: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "false skips fetching and rebasing onto the trunk, only rebasing branches onto each other",
      }),
      remote: Schema.optionalKey(Schema.String).annotate({
        description: "The remote to fetch from",
      }),
      acceptBaseChange,
    }),
    resource: (input) => input.action,
    run: (input, options) =>
      Match.value(input.action).pipe(
        Match.when("continue", () => Stack.continueRebase(options)),
        Match.when("abort", () => Stack.abortRebase(options)),
        Match.orElse(() => Stack.rebase(input, options)),
      ),
  }),
  stackTool({
    name: "stack_modify_recover",
    description:
      "Continue or abort a gh stack modify that was interrupted (exit reason modify-recovery-required). modify itself only runs in a terminal.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      action: Schema.Literals(["continue", "abort"]),
    }),
    resource: (input) => input.action,
    run: (input, options) =>
      input.action === "continue"
        ? Stack.continueModify(options)
        : Stack.abortModify(options),
  }),
  stackTool({
    name: "stack_link",
    description:
      "Create or grow a stack on GitHub from branches, pull request numbers or URLs, bottom first, without tracking it locally. Branches are pushed and get pull requests when they have none. Pull requests already in the stack are never removed.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      items: Schema.Array(Schema.Union([Schema.Int, Schema.String])).annotate({
        description:
          "Branches, pull request numbers or URLs, bottom first. At least two, or one with stack",
      }),
      stack: Schema.optionalKey(Schema.Int).annotate({
        description: "Add items to the top of this stack on GitHub",
      }),
      base: Schema.optionalKey(Schema.String).annotate({
        description:
          "The bottom pull request's base; the repository's default branch without it",
      }),
      open: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Mark new and existing pull requests ready for review",
      }),
      remote: stackRemote,
      atomic: stackAtomic,
    }),
    links: (input) => input.items,
    run: (input, options) => Stack.link(input, options),
  }),
  stackTool({
    name: "stack_unstack",
    description:
      "Unstack a stack's pull requests on GitHub and stop tracking it locally, or with local only stop tracking it. Merged and queued pull requests stay stacked.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      stack: Schema.optionalKey(Schema.Int).annotate({
        description:
          "The stack number on GitHub; the checked-out branch's stack without it",
      }),
      local: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Only stop tracking it locally, keeping it on GitHub",
      }),
    }),
    resource: (input) =>
      input.stack === undefined ? undefined : String(input.stack),
    run: (input, options) => Stack.unstack(input, options),
  }),
  stackTool({
    name: "stack_merge",
    description:
      "Merge a stack's pull requests all at once, without asking: the checked-out branch's whole stack, a stack by number, or a pull request and every unmerged one below it. If any can't merge, none do. A merge queue on the base queues it instead.",
    access: "write",
    input: Schema.Struct({
      directory: stackDirectory,
      target: Schema.optionalKey(Schema.Int).annotate({
        description:
          "A stack number (tried first), or a pull request number to merge up to",
      }),
      method: Schema.optionalKey(
        Schema.Literals(["merge", "squash", "rebase"]),
      ).annotate({
        description: "gh-stack reuses the last method without it",
      }),
    }),
    resource: (input) =>
      [input.target, input.method]
        .filter((part) => part !== undefined)
        .join(" ") || undefined,
    run: (input, options) => Stack.merge(input, options),
  }),
];

/** The namespace's description in the Code Mode catalogue. */
export const description =
  "GitHub through the gh CLI: repositories (create, edit, fork, delete, read files), pull requests and their reviews, review threads and comments, stacked pull requests through the gh-stack extension (stack_*), issues, discussions, labels, releases, Actions runs, secrets, variables and caches, and search. Read-only tools cover projects, codespaces, gists, SSH, GPG and deploy keys, rulesets, autolinks, agent tasks, skills, gh's config and aliases, organisations, your status and gitignore and licence templates. `repo` defaults to the session directory's repository. Text writes take `attachments` ([{ path, alt }]), uploaded and swapped in for their local paths, including in reviews, inline review comments and discussions. With a bot set up in the plugin's options, comments, review thread replies, reviews and comment edits take `as: \"bot\"` to post as it instead of you, asking through the gh.bot permission. Only pass it when the user asks for the post to come from the bot; otherwise post as the user. Prefer the typed tools; `api` (REST) and `graphql` are the escape hatches, and run without asking for GET and HEAD requests and query-only documents. To wait for an Actions run outside a pull request, start `gh.run_watch` ({ repo, runId }) with jobs.start; use dot.pr_watch for pull requests.";

/** GitHub through the effect-gh SDK, run in the session directory. */
export const tools: readonly ClientTool[] = [
  ghTool({
    name: "repo_view",
    description:
      "View a repository: its name with owner, URL, default branch and whether it's private.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo }),
    run: (_, call) => Repository.view(call.repo),
  }),
  ghTool({
    name: "pr_view",
    description:
      "View a pull request, or the current branch's: title, body, state, author, head and base, head commit, review decision, merge state, labels and assignees.",
    access: "read",
    pinned: true,
    repo: "local",
    input: Schema.Struct({ repo, number: Schema.optionalKey(selector) }),
    run: (input, call) =>
      pullSelector(input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.get({
            repository: call.repo,
            selector: selected,
            fields: prViewFields,
          }),
        ),
      ),
  }),
  ghTool({
    name: "pr_list",
    description: "List pull requests, 30 open ones by default, newest first.",
    access: "read",
    pinned: true,
    repo: "local",
    input: Schema.Struct({
      repo,
      state: Schema.optionalKey(
        Schema.Literals(["open", "closed", "merged", "all"]),
      ),
      limit: Schema.optionalKey(Schema.Int),
      base: Schema.optionalKey(Schema.String).annotate({
        description: "Only pull requests into this branch",
      }),
      head: Schema.optionalKey(Schema.String).annotate({
        description: "Only pull requests from this branch",
      }),
      search: Schema.optionalKey(Schema.String).annotate({
        description: "GitHub search qualifiers, such as author:@me",
      }),
    }),
    run: ({ ...input }, call) =>
      PullRequest.query({
        ...input,
        repository: call.repo,
        fields: prListFields,
      }),
  }),
  ghTool({
    name: "pr_checks",
    description:
      "A pull request's checks with their state and bucket (pass, fail, pending, skipping, cancel), and the overall status.",
    access: "read",
    input: Schema.Struct({
      repo,
      number: selector,
      required: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Only required checks",
      }),
    }),
    run: (input, call) =>
      pullSelector(input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.checks(selected, {
            repository: call.repo,
            required: input.required,
          }),
        ),
      ),
  }),
  ghTool({
    name: "pr_diff",
    description: "A pull request's unified diff.",
    access: "read",
    input: Schema.Struct({ repo, number: selector }),
    run: (input, call) =>
      pullSelector(input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.diff(selected, { repository: call.repo }),
        ),
      ),
  }),
  ghTool({
    name: "pr_reviews",
    description:
      "Every review on a pull request with its author, state and body, oldest first.",
    access: "read",
    input: Schema.Struct({ repo, number: number("pull request") }),
    run: (input, call) =>
      Review.list({ repo: call.repo, number: input.number }),
  }),
  ghTool({
    name: "pr_review_threads",
    description:
      "Every review thread on a pull request with its ID, path, line, whether it's resolved or outdated, and its comments. Reply with review_thread_reply and resolve with review_thread_resolve by thread ID.",
    access: "read",
    pinned: true,
    input: Schema.Struct({
      repo,
      number: number("pull request"),
      unresolvedOnly: Schema.optionalKey(Schema.Boolean),
    }),
    run: (input, call) => Review.threads({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "pr_comments",
    description:
      "Every conversation comment on a pull request, oldest first, with its numeric ID for comment_edit. Inline review comments are in pr_review_threads.",
    access: "read",
    input: Schema.Struct({ repo, number: number("pull request") }),
    run: (input, call) =>
      Comment.list({ repo: call.repo, number: input.number }),
  }),
  ghTool({
    name: "issue_view",
    description:
      "View an issue with its body, author, labels, issue type, parent, sub-issue progress, and the issues blocking it or blocked by it.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      number: Schema.Union([Schema.Int, Schema.String]).annotate({
        description: "The issue's number or URL",
      }),
    }),
    run: (input, call) =>
      Issue.get(input.number, { repo: call.repo, fields: issueViewFields }),
  }),
  ghTool({
    name: "issue_list",
    description: "List issues, 30 open ones by default.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
      limit: Schema.optionalKey(Schema.Int),
      labels: Schema.optionalKey(Schema.Array(Schema.String)),
      assignee: Schema.optionalKey(Schema.String),
      search: Schema.optionalKey(Schema.String).annotate({
        description: "GitHub search qualifiers",
      }),
      type: issueType,
    }),
    run: ({ ...input }, call) =>
      Issue.query({ ...input, repo: call.repo, fields: issueListFields }),
  }),
  ghTool({
    name: "issue_comments",
    description:
      "Every comment on an issue, oldest first, with its numeric ID for comment_edit.",
    access: "read",
    input: Schema.Struct({ repo, number: number("issue") }),
    run: (input, call) =>
      Comment.list({ repo: call.repo, number: input.number }),
  }),
  ghTool({
    name: "issue_artifact_list",
    description:
      "List an issue's artifacts (Markdown and HTML documents and links attached to it, in preview) in number order, with their bodies. Only works on repositories enrolled in the issue artifacts preview.",
    access: "read",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      type: Schema.optionalKey(
        Schema.Literals(["generic", "plan", "link", "embedded_html"]),
      ),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: ({ number: issue, ...options }, call) =>
      IssueArtifact.list(issue, { ...options, repo: call.repo }).pipe(
        Effect.map((artifacts) => artifacts.map(withoutHtml)),
      ),
  }),
  ghTool({
    name: "issue_artifact_view",
    description:
      "View an issue artifact with its edit history, newest version first.",
    access: "read",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      artifact: artifactNumber,
    }),
    run: (input, call) =>
      IssueArtifact.view(input.number, input.artifact, {
        repo: call.repo,
      }).pipe(
        Effect.map((artifact) => ({
          ...withoutHtml(artifact),
          versions: artifact.versions.map(withoutHtml),
        })),
      ),
  }),
  ghTool({
    name: "discussion_view",
    description:
      "View a discussion with its body, category and whether it's answered.",
    access: "read",
    input: Schema.Struct({ repo, number: number("discussion") }),
    run: (input, call) =>
      Discussion.view({ repo: call.repo, number: input.number }),
  }),
  ghTool({
    name: "discussion_list",
    description:
      "List discussions, 30 open ones by default, most recently updated first.",
    access: "read",
    input: Schema.Struct({
      repo,
      state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: (input, call) => Discussion.list({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "discussion_comments",
    description:
      "Every top-level comment on a discussion with its replies and node ID, which discussion_comment takes as replyTo.",
    access: "read",
    input: Schema.Struct({ repo, number: number("discussion") }),
    run: (input, call) =>
      Discussion.comments({ repo: call.repo, number: input.number }),
  }),
  ghTool({
    name: "release_view",
    description:
      "View a release, or the latest one, with its notes and assets.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo, tag: Schema.optionalKey(Schema.String) }),
    run: (input, call) =>
      Release.view({ repo: call.repo, tag: input.tag, fields: releaseFields }),
  }),
  ghTool({
    name: "release_list",
    description: "List releases, newest first.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo, limit: Schema.optionalKey(Schema.Int) }),
    run: (input, call) =>
      callRepository(call).pipe(
        Effect.flatMap((repo) =>
          Release.list({
            repo,
            ...(input.limit !== undefined && { limit: input.limit }),
          }),
        ),
        Effect.map((releases) =>
          releases.map((release) =>
            Struct.omit(release, ["isImmutable", "createdAt"]),
          ),
        ),
      ),
  }),
  ghTool({
    name: "search_code",
    description:
      "Search code on GitHub with code search, by query, owner, repository or file name.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      query: Schema.String,
      owner: Schema.optionalKey(Schema.String),
      repo: Schema.optionalKey(Schema.String).annotate({
        description: "Only this OWNER/REPO",
      }),
      filename: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: (input) => Search.code(input),
  }),
  ghTool({
    name: "rate_limit",
    description:
      "The REST, GraphQL and search quotas left, with their reset times in epoch seconds.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () =>
      Api.json(
        { endpoint: "rate_limit", method: "GET" },
        Schema.Struct({
          resources: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ).pipe(Effect.map((response) => response.resources)),
  }),
  ghTool({
    name: "repo_list",
    description:
      "List an owner's repositories, or yours, most recently pushed first.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      owner: Schema.optionalKey(Schema.String).annotate({
        description: "A user or organisation. Defaults to you",
      }),
      limit: Schema.optionalKey(Schema.Int),
      visibility: Schema.optionalKey(
        Schema.Literals(["public", "private", "internal"]),
      ),
      archived: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Only archived repositories when true, only unarchived ones when false",
      }),
      fork: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Only forks when true, only sources when false",
      }),
      language: Schema.optionalKey(Schema.String),
      topic: Schema.optionalKey(Schema.String),
    }),
    run: ({ topic, ...input }) =>
      Repository.list({
        ...input,
        ...(topic !== undefined && { topics: [topic] }),
      }),
  }),
  ghTool({
    name: "repo_read_file",
    description:
      "Read a file from a repository on GitHub, at its default branch or a ref, without cloning it.",
    access: "read",
    input: Schema.Struct({
      repo,
      path: Schema.String.annotate({
        description: "The file's path in the repository",
      }),
      ref: Schema.optionalKey(Schema.String).annotate({
        description: "A branch, tag or commit",
      }),
    }),
    run: (input, call) =>
      Api.text(
        repoRequest(
          call.repo,
          `/contents/${input.path.split("/").map(encodeURIComponent).join("/")}`,
          {
            method: "GET",
            headers: { Accept: "application/vnd.github.raw" },
            query: input.ref === undefined ? {} : { ref: input.ref },
          },
        ),
      ),
  }),
  ghTool({
    name: "label_list",
    description:
      "List a repository's labels with their colour and description.",
    access: "read",
    input: Schema.Struct({
      repo,
      limit: Schema.optionalKey(Schema.Int),
      search: Schema.optionalKey(Schema.String).annotate({
        description:
          "Only labels whose name or description matches, best match first",
      }),
    }),
    run: (input, call) =>
      Label.list({ ...input, repo: call.repo, limit: input.limit ?? 100 }),
  }),
  ghTool({
    name: "workflow_list",
    description:
      "List a repository's Actions workflows with their ID, file path and state.",
    access: "read",
    input: Schema.Struct({
      repo,
      all: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Include disabled workflows",
      }),
    }),
    run: (input, call) =>
      Workflow.listWorkflows({
        repo: call.repo,
        ...(input.all !== undefined && { all: input.all }),
      }),
  }),
  ghTool({
    name: "run_download",
    description:
      "Download an Actions run's artifacts, all or those named, into a directory relative to the session directory.",
    access: "write",
    timeout: "10 minutes",
    input: Schema.Struct({
      repo,
      runId: Schema.Int,
      names: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Artifact names (default: all)",
      }),
      directory: Schema.String,
    }),
    run: (input, call) =>
      withGh((gh) =>
        gh.execute(
          [
            "run",
            "download",
            `--repo=${call.repo}`,
            `--dir=${input.directory}`,
            ...(input.names ?? []).map((name) => `--name=${name}`),
            "--",
            String(input.runId),
          ],
          { cwd: call.cwd, timeout: "10 minutes" },
        ),
      ).pipe(Effect.asVoid),
  }),
  ghTool({
    name: "secret_list",
    description:
      "List a repository's Actions or Dependabot secret names and when they were updated. Values are never readable.",
    access: "read",
    input: Schema.Struct({ repo, app: secretApp }),
    run: (input, call) =>
      Secret.list({ repo: call.repo, app: input.app ?? "actions" }),
  }),
  ghTool({
    name: "secret_set",
    description:
      "Create or replace a repository's Actions or Dependabot secret.",
    access: "write",
    input: Schema.Struct({
      repo,
      app: secretApp,
      name: Schema.String,
      value: Schema.String,
    }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) =>
      CliSecret.set(
        {
          repo: call.repo,
          app: input.app ?? "actions",
          name: input.name,
          value: input.value,
        },
        { cwd: call.cwd },
      ),
  }),
  ghTool({
    name: "secret_delete",
    description: "Delete a repository's Actions or Dependabot secret.",
    access: "write",
    input: Schema.Struct({ repo, app: secretApp, name: Schema.String }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) =>
      Secret.remove({
        repo: call.repo,
        app: input.app ?? "actions",
        name: input.name,
      }),
  }),
  ghTool({
    name: "variable_list",
    description: "List a repository's Actions variables with their values.",
    access: "read",
    input: Schema.Struct({ repo }),
    run: (_input, call) => Variable.list({ repo: call.repo }),
  }),
  ghTool({
    name: "variable_set",
    description: "Create or replace a repository's Actions variable.",
    access: "write",
    input: Schema.Struct({ repo, name: Schema.String, value: Schema.String }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) =>
      Variable.set({ repo: call.repo, name: input.name, value: input.value }),
  }),
  ghTool({
    name: "variable_delete",
    description: "Delete a repository's Actions variable.",
    access: "write",
    input: Schema.Struct({ repo, name: Schema.String }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) =>
      Variable.remove({ repo: call.repo, name: input.name }),
  }),
  ghTool({
    name: "cache_list",
    description:
      "List a repository's Actions caches, newest first, optionally for one key prefix or ref.",
    access: "read",
    input: Schema.Struct({
      repo,
      key: Schema.optionalKey(Schema.String).annotate({
        description: "Only caches whose key starts with this",
      }),
      ref: Schema.optionalKey(Schema.String).annotate({
        description: "Only caches for this ref, such as refs/heads/main",
      }),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: (input, call) => Cache.list({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "cache_delete",
    description:
      "Delete an Actions cache by its ID or key, or every cache with all.",
    access: "write",
    input: Schema.Struct({
      repo,
      cache: Schema.optionalKey(Schema.String).annotate({
        description: "The cache's ID or key, from cache_list",
      }),
      all: Schema.optionalKey(Schema.Boolean),
    }),
    resource: (input, repo) =>
      `${repo} ${input.all ? "--all" : (input.cache ?? "")}`,
    run: (input, call) =>
      Effect.gen(function* () {
        if (input.all === true)
          return yield* Cache.remove({ repo: call.repo, all: true });

        if (input.cache === undefined)
          return yield* new Tool.Error({ message: "Pass cache or all" });

        return yield* Cache.remove(
          /^\d+$/.test(input.cache)
            ? { repo: call.repo, id: Number(input.cache) }
            : { repo: call.repo, key: input.cache },
        );
      }),
  }),
  ghTool({
    name: "auth_status",
    description:
      "The account the API token belongs to, per host: login and scopes. The token source and git protocol aren't known to the API.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () =>
      Api.json(
        { endpoint: "user", method: "GET" },
        Schema.Struct({ login: Schema.String }),
      ).pipe(
        Effect.flatMap((user) =>
          Effect.map(Auth.scopes(), (scopes) => ({
            hosts: {
              "github.com": [
                {
                  state: "success",
                  active: true,
                  host: "github.com",
                  login: user.login,
                  scopes: Option.getOrElse(scopes, () => []).join(", "),
                },
              ],
            },
          })),
        ),
      ),
  }),
  ghTool({
    name: "search_issues",
    description:
      "Search issues or pull requests across GitHub with GitHub search syntax, such as is:open author:@me, optionally in one owner or repository.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      query: Schema.String,
      type: Schema.optionalKey(Schema.Literals(["issues", "prs"])).annotate({
        description: "issues by default",
      }),
      owner: Schema.optionalKey(Schema.String),
      repo: Schema.optionalKey(Schema.String).annotate({
        description: "Only this OWNER/REPO",
      }),
      state: Schema.optionalKey(Schema.Literals(["open", "closed"])),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: ({ type, owner, ...input }) =>
      (type === "prs" ? Search.prs : Search.issues)({
        ...input,
        ...(owner !== undefined && { owner: [owner] }),
      }),
  }),
  ghTool({
    name: "search_repos",
    description:
      "Search repositories across GitHub with GitHub search syntax, optionally in one owner.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      query: Schema.String,
      owner: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: ({ owner, ...input }) =>
      Search.repos({
        ...input,
        ...(owner !== undefined && { owner: [owner] }),
      }),
  }),
  ghTool({
    name: "search_commits",
    description:
      "Search commits across GitHub by message with GitHub search syntax, optionally in one owner or repository, by author or by hash.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      query: Schema.optionalKey(Schema.String),
      owner: Schema.optionalKey(Schema.String),
      repo: Schema.optionalKey(Schema.String).annotate({
        description: "Only this OWNER/REPO",
      }),
      author: Schema.optionalKey(Schema.String).annotate({
        description: "The author's login",
      }),
      hash: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: (input) =>
      Search.commits({
        ...input,
        owner: input.owner === undefined ? [] : [input.owner],
        limit: input.limit ?? 30,
      }),
  }),
  ghTool({
    name: "run_list",
    description: "List recent Actions runs, 20 by default, newest first.",
    access: "read",
    pinned: true,
    input: Schema.Struct({
      repo,
      limit: Schema.optionalKey(Schema.Int),
      branch: Schema.optionalKey(Schema.String),
      commit: Schema.optionalKey(Schema.String),
      workflow: Schema.optionalKey(Schema.String).annotate({
        description:
          "The workflow's file name (e.g. ci.yml), ID, or display name",
      }),
      status: Schema.optionalKey(runStatus),
    }),
    run: (input, call) => listRuns({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "run_view",
    description:
      "View an Actions run's status and conclusion, the latest attempt unless attempt is set.",
    access: "read",
    input: Schema.Struct({
      repo,
      runId: Schema.Int,
      attempt: Schema.optionalKey(Schema.Int),
    }),
    run: (input, call) => Workflow.view({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "run_jobs",
    description:
      "An Actions run's jobs and their steps, with their IDs for run_logs and run_rerun.",
    access: "read",
    input: Schema.Struct({
      repo,
      runId: Schema.Int,
      attempt: Schema.optionalKey(Schema.Int),
    }),
    run: (input, call) => Workflow.jobs({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "run_logs",
    description:
      "An Actions run's logs, or only its failed steps' with failedOnly, optionally for one job.",
    access: "read",
    input: Schema.Struct({
      repo,
      runId: Schema.Int,
      attempt: Schema.optionalKey(Schema.Int),
      failedOnly: Schema.optionalKey(Schema.Boolean),
      job: Schema.optionalKey(Schema.Int).annotate({
        description: "The job's ID from run_jobs",
      }),
    }),
    run: (input, call) => Workflow.logs({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "pr_create",
    description:
      "Open a pull request and return its URL. The head defaults to the session directory's current branch, and the base to the repository's default branch; pass head as OWNER:BRANCH for a fork.",
    access: "write",
    input: Schema.Struct({
      repo,
      title: Schema.String,
      body: body("description"),
      base: Schema.optionalKey(Schema.String),
      head: Schema.optionalKey(Schema.String),
      draft: Schema.optionalKey(Schema.Boolean),
      assignees: Schema.optionalKey(Schema.Array(Schema.String)),
      labels: Schema.optionalKey(Schema.Array(Schema.String)),
      attachments: Attachments,
      uploadRepository,
    }),
    pin: (input, call) =>
      Effect.gen(function* () {
        const head = input.head ?? (yield* currentBranch(call.cwd));

        if (head === "")
          return yield* new Tool.Error({
            message:
              "Pass head: the session directory has no branch checked out",
          });

        const base =
          input.base ??
          (yield* Repository.view(call.repo)).defaultBranchRef?.name ??
          "main";

        const colon = head.indexOf(":");
        const branch = head.slice(colon + 1);

        const headRepo =
          colon === -1 ||
          head.slice(0, colon).toLowerCase() ===
            restTarget(call.repo).path.split("/")[0]?.toLowerCase()
            ? call.repo
            : yield* headRepository(call.repo, base, head);

        const headSha = yield* branchHead(headRepo, branch);

        if (headSha === undefined)
          return yield* new Tool.Error({
            message: `The branch ${branch} isn't on ${headRepo}. Push it, then open the pull request`,
          });

        return {
          head,
          base,
          headRepo,
          branch,
          headSha,
          attachments: yield* readAttachments(input.attachments, call.cwd),
        };
      }),
    shown: (input, call, pinned) =>
      pinned && {
        v: 1,
        tool: "pr_create",
        repo: call.repo,
        headRepo: pinned.headRepo,
        branch: pinned.branch,
        headSha: pinned.headSha,
        base: pinned.base,
        title: input.title,
        body: shownText(input.body, pinned.attachments),
        draft: input.draft ?? false,
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.assignees !== undefined && { assignees: input.assignees }),
        ...shownAttachments(pinned.attachments, input.uploadRepository),
      },
    run: (input, call, pinned) =>
      Effect.gen(function* () {
        const { head, base, headRepo, branch, headSha, attachments } =
          yield* fixed(pinned);

        const now = yield* branchHead(headRepo, branch);

        if (now !== headSha)
          return yield* new Tool.Error({
            message: `${branch} on ${headRepo} moved while the permission was being asked: it was at ${headSha} and ${now === undefined ? "is now gone" : `is now at ${now}`}. Nothing was opened, so call pr_create again`,
          });

        const text = yield* attachOne(
          input.body,
          attachments,
          call,
          input.uploadRepository,
        );

        const created = yield* PullRequest.create({
          repository: call.repo,
          base,
          head,
          title: input.title,
          body: text,
          assignees: input.assignees,
          draft: input.draft,
        }).pipe(
          Effect.catchTag("GitHubHttpError", (error) =>
            // Not the assignees request, which follows a created pull request
            error.status === 404 &&
            error.method === "POST" &&
            error.url.endsWith("/pulls")
              ? explainRefusal(call.repo, error, {
                  refused: "the pull request",
                  advice: [
                    "A draft may be refused too, as repositories can count drafts, so don't retry: wait for one of them to merge or close.",
                    `The other thing to check is that the head branch ${head} exists on GitHub.`,
                  ],
                })
              : Effect.fail(error),
          ),
        );

        if (input.labels !== undefined && input.labels.length > 0)
          yield* PullRequest.edit(created.url, {
            repository: call.repo,
            addLabels: input.labels,
          });

        return {
          number: Number(created.url.split("/").at(-1)),
          url: created.url,
          ...(created.head !== undefined &&
            created.head.sha !== headSha && {
              warning: `The branch moved as the pull request was opened: it's at ${created.head.sha}, not the ${headSha} that was approved`,
            }),
        };
      }),
  }),
  ghTool({
    name: "pr_edit",
    description:
      "Change a pull request's title, body, base, labels, assignees or requested reviewers.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: selector,
      title: Schema.optionalKey(Schema.String),
      body: Schema.optionalKey(body("description")),
      base: Schema.optionalKey(Schema.String).annotate({
        description: "The branch to merge into",
      }),
      addLabels: Schema.optionalKey(Schema.Array(Schema.String)),
      removeLabels: Schema.optionalKey(Schema.Array(Schema.String)),
      addAssignees: Schema.optionalKey(Schema.Array(Schema.String)),
      removeAssignees: Schema.optionalKey(Schema.Array(Schema.String)),
      addReviewers: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Users, or OWNER/TEAM for teams, to request a review from",
      }),
      removeReviewers: Schema.optionalKey(Schema.Array(Schema.String)),
      attachments: Attachments,
      uploadRepository,
    }),
    pin: (input, call) =>
      Effect.gen(function* () {
        const number = pullNumber(yield* pullSelector(input.number, call));
        const before = yield* pullState(call.repo, number);

        // Attachments only go up with a body
        const attachments =
          input.body === undefined
            ? []
            : yield* readAttachments(input.attachments, call.cwd);

        const changes =
          (input.title !== undefined && input.title !== before.title) ||
          (input.body !== undefined &&
            (input.body !== before.body || attachments.length > 0)) ||
          (input.base !== undefined && input.base !== before.base) ||
          [
            input.addLabels,
            input.removeLabels,
            input.addAssignees,
            input.removeAssignees,
            input.addReviewers,
            input.removeReviewers,
          ].some((names) => names !== undefined && names.length > 0);

        if (!changes)
          return yield* new Tool.Error({ message: "Nothing to change" });

        return { number, before, attachments };
      }),
    shown: (input, call, pinned) =>
      pinned && {
        ...Struct.omit(input, ["number", "attachments", "uploadRepository"]),
        ...(input.body !== undefined && {
          body: shownText(input.body, pinned.attachments),
        }),
        ...shownAttachments(pinned.attachments, input.uploadRepository),
        v: 1,
        tool: "pr_edit",
        repo: call.repo,
        number: pinned.number,
        before: pinned.before,
      },
    run: (input, call, pinned) =>
      Effect.gen(function* () {
        const { number, before, attachments } = yield* fixed(pinned);
        const now = yield* pullState(call.repo, number);

        const moved = [
          now.title !== before.title &&
            `its title was "${before.title}" and is now "${now.title}"`,
          now.body !== before.body && "its text is no longer what was shown",
          now.base !== before.base &&
            `its base was ${before.base} and is now ${now.base}`,
        ].filter(Predicate.isString);

        if (moved.length > 0)
          return yield* new Tool.Error({
            message: `Pull request ${number} changed while the permission was being asked: ${moved.join(", ")}. Nothing was changed, so call pr_edit again`,
          });

        const text =
          input.body === undefined
            ? undefined
            : yield* attachOne(
                input.body,
                attachments,
                call,
                input.uploadRepository,
              );

        yield* PullRequest.edit(number, {
          repository: call.repo,
          ...(input.title !== undefined && { title: input.title }),
          ...(text !== undefined && { body: text }),
          ...(input.addAssignees !== undefined && {
            addAssignees: input.addAssignees,
          }),
          ...(input.addLabels !== undefined && { addLabels: input.addLabels }),
          ...(input.removeLabels !== undefined && {
            removeLabels: input.removeLabels,
          }),
        });

        if (input.base !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/pulls/${number}`, {
              method: "PATCH",
              body: { base: input.base },
            }),
          );

        if (input.removeAssignees !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/issues/${number}/assignees`, {
              method: "DELETE",
              body: { assignees: [...input.removeAssignees] },
            }),
          );

        if (input.addReviewers !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/pulls/${number}/requested_reviewers`, {
              method: "POST",
              body: reviewers(input.addReviewers),
            }),
          );

        if (input.removeReviewers !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/pulls/${number}/requested_reviewers`, {
              method: "DELETE",
              body: reviewers(input.removeReviewers),
            }),
          );
      }),
  }),
  ghTool({
    name: "pr_ready",
    description:
      "Mark a draft pull request ready for review, or turn it back into a draft with draft.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: selector,
      draft: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Convert to a draft instead",
      }),
    }),
    resource: (input, repo) => `${repo}${input.draft ? " draft" : ""}`,
    run: (input, call) =>
      pullSelector(input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.ready(selected, {
            repository: call.repo,
            ...(input.draft && { undo: true }),
          }).pipe(
            Effect.catchTag("GitHubGraphQLError", (error) =>
              !input.draft &&
              error.errors.some((entry) =>
                entry.message.includes(
                  "does not have the correct permissions to execute",
                ),
              )
                ? explainRefusal(call.repo, error, {
                    refused: "to mark the pull request ready",
                    advice: [
                      "Repositories can count drafts towards the cap, so don't retry: wait for one of them to merge or close.",
                      "The other thing to check is that the pull request is yours: marking someone else's ready needs write access.",
                    ],
                  })
                : Effect.fail(error),
            ),
          ),
        ),
      ),
  }),
  ghTool({
    name: "pr_close",
    description:
      "Close a pull request without merging, optionally with a comment and deleting its branch.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: selector,
      comment: Schema.optionalKey(Schema.String),
      deleteBranch: Schema.optionalKey(Schema.Boolean),
    }),
    resource: withComment,
    // A branch's newest pull request can change while the prompt waits
    pin: (input, call) => pullSelector(input.number, call),
    also: (input, call, pinned) =>
      Effect.gen(function* () {
        if (!input.deleteBranch) return [];

        const selected = yield* pullSelector(pinned ?? input.number, call);

        // A fork's branch is deleted in the fork
        const { head } = yield* Api.json(
          repoRequest(call.repo, `/pulls/${selected}`, { method: "GET" }),
          Schema.Struct({
            head: Schema.Struct({
              repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
            }),
          }),
        );

        return head.repo === null
          ? []
          : [onHost(call.repo, head.repo.full_name)];
      }),
    run: (input, call, pinned) =>
      pullSelector(pinned ?? input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.close(selected, {
            repository: call.repo,
            ...(input.comment !== undefined && { comment: input.comment }),
            ...(input.deleteBranch && { deleteBranch: true }),
          }),
        ),
      ),
  }),
  ghTool({
    name: "pr_reopen",
    description: "Reopen a closed pull request, optionally with a comment.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: selector,
      comment: Schema.optionalKey(Schema.String),
    }),
    resource: withComment,
    run: (input, call) =>
      pullSelector(input.number, call).pipe(
        Effect.flatMap((selected) =>
          PullRequest.reopen(selected, {
            repository: call.repo,
            ...(input.comment !== undefined && { comment: input.comment }),
          }),
        ),
      ),
  }),
  ghTool({
    name: "pr_checkout",
    description:
      "Check out a pull request's branch in a local checkout of its repository, fetching it from a fork when needed. directory is required, so it never switches the session directory's checkout by accident.",
    access: "write",
    repo: "none",
    input: Schema.Struct({
      directory: Schema.String.check(Schema.isStartingWith("/")).annotate({
        description:
          "The absolute path of a local checkout of the pull request's repository",
      }),
      number: selector,
      branch: Schema.optionalKey(Schema.String).annotate({
        description: "The local branch name to use",
      }),
    }),
    resource: (input) => `${input.directory} ${input.number}`,
    run: (input) =>
      CliPullRequest.checkout(
        input.number,
        input.branch === undefined ? {} : { branch: input.branch },
        {
          cwd: input.directory,
        },
      ),
  }),
  ghTool({
    name: "pr_comment",
    description:
      "Comment on a pull request's conversation and return the comment's ID and URL.",
    access: "write",
    bot: true,
    input: Schema.Struct({
      repo,
      number: number("pull request"),
      body: body("comment"),
      attachments: Attachments,
      uploadRepository,
    }),
    run: (input, call) =>
      attachOne(
        input.body,
        input.attachments,
        call,
        input.uploadRepository,
      ).pipe(
        Effect.flatMap((text) => postComment(call.repo, input.number, text)),
      ),
  }),
  ghTool({
    name: "pr_review",
    description:
      "Submit a review on the head commit you read: approve, request changes or comment, with optional inline comments. Fails if the branch has moved.",
    access: "write",
    bot: true,
    input: Schema.Struct({
      repo,
      number: number("pull request"),
      event: Schema.Literals(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
      headSha,
      body: Schema.optionalKey(body("review")).annotate({
        description:
          "The review body in GitHub Markdown. Required to request changes or comment",
      }),
      comments: Schema.optionalKey(Schema.Array(InlineComment)),
      attachments: Attachments,
      uploadRepository,
    }),
    run: (input, call) =>
      Effect.gen(function* () {
        const current = yield* PullRequest.get({
          repository: call.repo,
          selector: input.number,
          fields: ["headRefOid"],
        });

        if (current.headRefOid !== input.headSha)
          return yield* new Tool.Error({
            message: `The head moved from ${input.headSha} to ${current.headRefOid}; review the new commits first.`,
          });

        const comments = input.comments ?? [];

        const [text = "", ...bodies] = yield* attach(
          [input.body ?? "", ...comments.map((comment) => comment.body)],
          input.attachments,
          call,
          input.uploadRepository,
        );

        const review = {
          repo: call.repo,
          number: input.number,
          event: input.event,
          commitId: input.headSha,
        } satisfies Review.SubmitOptions;

        const withBody = text === "" ? review : { ...review, body: text };

        return yield* Review.submit(
          comments.length === 0
            ? withBody
            : {
                ...withBody,
                comments: comments.map((comment, index) => ({
                  ...comment,
                  body: bodies[index] ?? comment.body,
                })),
              },
        );
      }),
  }),
  ghTool({
    name: "pr_merge",
    description:
      "Merge a pull request pinned to the head commit you reviewed, or turn on auto-merge with auto, then return its state. A stacked pull request merges through GitHub's asynchronous merge, together with every open pull request below it, so it needs includeDownstack when any are open; it returns merged with the commit, enqueued, or still pending with the request's uuid.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("pull request"),
      method: Schema.Literals(["squash", "merge", "rebase"]),
      headSha,
      auto: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Merge once its requirements are met instead of now. Not for stacked pull requests",
      }),
      includeDownstack: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "For a stacked pull request, also merge the open pull requests below it, which GitHub merges with it",
      }),
    }),
    resource: (input, repo) =>
      `${repo} ${input.method}${input.includeDownstack ? " downstack" : ""}`,
    run: (input, call) =>
      Effect.gen(function* () {
        const pull = yield* Api.json(
          repoRequest(call.repo, `/pulls/${input.number}`, {
            method: "GET",
          }),
          Schema.Struct({ ...StackedPull.fields, node_id: Schema.String }),
        );

        if (pull.stack) return yield* mergeStacked(input, call, pull.stack);

        const target = restTarget(call.repo);

        const merge = input.auto
          ? Graphql.query(
              "mutation($id:ID!,$method:PullRequestMergeMethod!,$sha:GitObjectID){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$sha}){clientMutationId}}",
              {
                id: pull.node_id,
                method: input.method.toUpperCase(),
                sha: input.headSha,
              },
              Schema.Unknown,
              target.hostname === undefined
                ? {}
                : { hostname: target.hostname },
            )
          : Api.empty(
              repoRequest(call.repo, `/pulls/${input.number}/merge`, {
                method: "PUT",
                body: { merge_method: input.method, sha: input.headSha },
              }),
            );

        const refused = yield* merge.pipe(
          Effect.as(undefined),
          Effect.catchTag("GitHubHttpError", (error) =>
            error.status === 405 || error.status === 409
              ? pendingMerge(call, input.number, error)
              : Effect.fail(error),
          ),
        );

        if (refused !== undefined) return refused;

        return yield* PullRequest.get({
          repository: call.repo,
          selector: input.number,
          fields: ["state", "mergedAt", "autoMergeRequest", "url"],
        });
      }),
  }),
  ghTool({
    name: "review_thread_reply",
    description: "Reply to a review thread by its ID from pr_review_threads.",
    access: "write",
    bot: true,
    repo: "local",
    input: Schema.Struct({
      repo: Schema.optionalKey(Schema.String).annotate({
        description:
          "The thread's OWNER/REPO; the thread decides it, so leave it out",
      }),
      threadId: Schema.String,
      body: body("reply"),
      attachments: Attachments,
      uploadRepository,
    }),
    target: (input, call) =>
      nodeTarget(input.threadId, call.named, "A review thread"),
    run: (input, call) =>
      attachOne(
        input.body,
        input.attachments,
        call,
        input.uploadRepository,
      ).pipe(
        Effect.flatMap((text) =>
          Review.reply({ threadId: input.threadId, body: text }),
        ),
      ),
  }),
  ghTool({
    name: "review_thread_resolve",
    description: "Resolve a review thread by its ID from pr_review_threads.",
    access: "write",
    repo: "none",
    input: Schema.Struct({ threadId: Schema.String }),
    target: (input) => nodeTarget(input.threadId, undefined, "A review thread"),
    run: (input) => Review.resolve({ threadId: input.threadId }),
  }),
  ghTool({
    name: "review_thread_unresolve",
    description: "Unresolve a review thread by its ID from pr_review_threads.",
    access: "write",
    repo: "none",
    input: Schema.Struct({ threadId: Schema.String }),
    target: (input) => nodeTarget(input.threadId, undefined, "A review thread"),
    run: (input) => Review.unresolve({ threadId: input.threadId }),
  }),
  ghTool({
    name: "comment_edit",
    description:
      "Replace the body of your pull request or issue comment, or with kind review your inline review comment, by its numeric ID.",
    access: "write",
    bot: true,
    input: Schema.Struct({
      repo,
      id: Schema.Int.annotate({ description: "The comment's numeric ID" }),
      kind: Schema.optionalKey(Schema.Literals(["issue", "review"])),
      body: body("comment"),
      attachments: Attachments,
      uploadRepository,
    }),
    run: ({ attachments, uploadRepository: upload, ...input }, call) =>
      attachOne(input.body, attachments, call, upload).pipe(
        Effect.flatMap((text) =>
          Comment.edit({ ...input, body: text, repo: call.repo }),
        ),
      ),
  }),
  ghTool({
    name: "comment_delete",
    description:
      "Delete your pull request or issue comment, or with kind review your inline review comment, by its numeric ID.",
    access: "write",
    input: Schema.Struct({
      repo,
      id: Schema.Int,
      kind: Schema.optionalKey(Schema.Literals(["issue", "review"])),
    }),
    run: (input, call) => Comment.remove({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "issue_create",
    description: "Open an issue and return its URL.",
    access: "write",
    input: Schema.Struct({
      repo,
      title: Schema.String,
      body: body("issue"),
      labels: Schema.optionalKey(Schema.Array(Schema.String)),
      type: issueType,
      parent: Schema.optionalKey(issueReference).annotate({
        description: "Make the new issue a sub-issue of this one",
      }),
      blockedBy: issueReferences("Issues blocking the new one"),
      blocking: issueReferences("Issues the new one blocks"),
      attachments: Attachments,
      uploadRepository,
    }),
    also: (input, call) =>
      referencedRepositories(
        [input.parent, ...(input.blockedBy ?? []), ...(input.blocking ?? [])],
        call.cwd,
      ),
    run: (
      { body: issueBody, attachments, uploadRepository: upload, ...input },
      call,
    ) =>
      attachOne(issueBody, attachments, call, upload).pipe(
        Effect.flatMap((text) =>
          Issue.create({ ...input, repo: call.repo, body: text }),
        ),
        Effect.map((created) => ({
          number: Number(created.url.split("/").at(-1)),
          url: created.url,
        })),
      ),
  }),
  ghTool({
    name: "issue_edit",
    description:
      "Change an issue's title, body, labels, assignees, milestone, issue type, parent, sub-issues or blocking relationships.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      title: Schema.optionalKey(Schema.String),
      body: Schema.optionalKey(body("issue")),
      addLabels: Schema.optionalKey(Schema.Array(Schema.String)),
      removeLabels: Schema.optionalKey(Schema.Array(Schema.String)),
      addAssignees: Schema.optionalKey(Schema.Array(Schema.String)),
      removeAssignees: Schema.optionalKey(Schema.Array(Schema.String)),
      milestone: Schema.optionalKey(Schema.String).annotate({
        description: "The milestone's title",
      }),
      type: issueType,
      removeType: Schema.optionalKey(Schema.Boolean),
      parent: Schema.optionalKey(issueReference).annotate({
        description: "Make the issue a sub-issue of this one",
      }),
      removeParent: Schema.optionalKey(Schema.Boolean),
      addSubIssues: issueReferences("Issues to make sub-issues of this one"),
      removeSubIssues: issueReferences("Sub-issues to detach"),
      addBlockedBy: issueReferences("Issues to mark as blocking this one"),
      removeBlockedBy: issueReferences(
        "Issues to no longer mark as blocking this one",
      ),
      addBlocking: issueReferences("Issues to mark as blocked by this one"),
      removeBlocking: issueReferences(
        "Issues to no longer mark as blocked by this one",
      ),
      attachments: Attachments,
      uploadRepository,
    }),
    pin: (input, call) =>
      input.removeParent
        ? Api.json(
            repoRequest(call.repo, `/issues/${input.number}/parent`, {
              method: "GET",
            }),
            Schema.Struct({
              number: Schema.Int,
              repository_url: Schema.String,
            }),
          ).pipe(
            Effect.map((parent) => ({
              number: parent.number,
              repo: onHost(
                call.repo,
                parent.repository_url.split("/").slice(-2).join("/"),
              ),
            })),
          )
        : Effect.succeed(undefined),
    also: (input, call, parent) =>
      referencedRepositories(
        [
          input.parent,
          ...(input.addSubIssues ?? []),
          ...(input.removeSubIssues ?? []),
          ...(input.addBlockedBy ?? []),
          ...(input.removeBlockedBy ?? []),
          ...(input.addBlocking ?? []),
          ...(input.removeBlocking ?? []),
        ],
        call.cwd,
      ).pipe(
        // The parent being left can be in another repository too
        Effect.map((named) =>
          parent === undefined ? named : [...named, parent.repo],
        ),
      ),
    run: (
      { number: issue, attachments, uploadRepository: upload, ...input },
      call,
      parent,
    ) =>
      Effect.gen(function* () {
        const text =
          input.body === undefined
            ? undefined
            : yield* attachOne(input.body, attachments, call, upload);

        const changed = [
          input.title,
          text,
          input.addLabels,
          input.removeLabels,
          input.addAssignees,
          input.removeAssignees,
          input.milestone,
          input.type,
          input.removeType,
          input.parent,
          input.removeParent,
          input.addSubIssues,
          input.removeSubIssues,
          input.addBlockedBy,
          input.removeBlockedBy,
          input.addBlocking,
          input.removeBlocking,
        ].some((value) => value !== undefined);

        if (!changed)
          return yield* new Tool.Error({ message: "Nothing to change" });

        const { addAssignees, removeAssignees, milestone } = input;

        const rest = Struct.omit(input, [
          "body",
          "addAssignees",
          "removeAssignees",
          "milestone",
          "removeParent",
        ]);

        // Detach from the parent the permission named, which fails if it's no longer the parent
        if (parent !== undefined) {
          const { path, hostname } = restTarget(call.repo);

          yield* Issue.edit(parent.number, {
            repo: parent.repo,
            removeSubIssues: [
              `https://${hostname ?? "github.com"}/${path}/issues/${issue}`,
            ],
          });
        }

        yield* Issue.edit(issue, {
          ...rest,
          repo: call.repo,
          ...(text !== undefined && { body: text }),
        });

        if (addAssignees !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/issues/${issue}/assignees`, {
              method: "POST",
              body: { assignees: [...addAssignees] },
            }),
          );

        if (removeAssignees !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, `/issues/${issue}/assignees`, {
              method: "DELETE",
              body: { assignees: [...removeAssignees] },
            }),
          );

        if (milestone !== undefined) {
          const target = restTarget(call.repo);

          const milestones = (yield* Api.pages(
            {
              endpoint: `repos/${target.path}/milestones`,
              method: "GET",
              query: { state: "all", per_page: 100 },
              ...(target.hostname !== undefined && {
                hostname: target.hostname,
              }),
            },
            Schema.Array(
              Schema.Struct({ number: Schema.Int, title: Schema.String }),
            ),
          )).flat();

          const found = milestones.find((entry) => entry.title === milestone);

          if (found === undefined)
            return yield* new Tool.Error({
              message: `${call.repo} has no milestone titled ${milestone}`,
            });

          yield* Api.empty(
            repoRequest(call.repo, `/issues/${issue}`, {
              method: "PATCH",
              body: { milestone: found.number },
            }),
          );
        }
      }),
  }),
  ghTool({
    name: "issue_comment",
    description: "Comment on an issue and return the comment's ID and URL.",
    access: "write",
    bot: true,
    input: Schema.Struct({
      repo,
      number: number("issue"),
      body: body("comment"),
      attachments: Attachments,
      uploadRepository,
    }),
    run: (input, call) =>
      attachOne(
        input.body,
        input.attachments,
        call,
        input.uploadRepository,
      ).pipe(
        Effect.flatMap((text) => postComment(call.repo, input.number, text)),
      ),
  }),
  ghTool({
    name: "issue_artifact_create",
    description:
      "Attach artifacts to an issue (in preview): one per local file or URL in sources, or a single document from body. A .md or text file becomes a document, .html an HTML document, and a URL a link. Returns each artifact's status and number.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      sources: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description:
          "Local files (add #<name> to name one) and URLs, one artifact each. Leave out with body",
      }),
      body: Schema.optionalKey(Schema.String).annotate({
        description: "Markdown for a single document; needs name",
      }),
      name: Schema.optionalKey(Schema.String).annotate({
        description: "The name for a single artifact",
      }),
      type: Schema.optionalKey(
        Schema.Literals(["generic", "plan", "embedded_html"]),
      ),
      attachments: artifactAttachments,
    }),
    run: ({ number: issue, attachments, ...input }, call) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = { repo: call.repo };

        if (input.sources === undefined || input.sources.length === 0) {
          if (input.body === undefined || input.name === undefined)
            return yield* new Tool.Error({
              message: "Pass sources, or body and name for a single document",
            });

          return [
            yield* IssueArtifact.create(issue, {
              ...base,
              name: input.name,
              body: yield* attachOne(input.body, attachments, call, undefined),
              ...(input.type !== undefined && { type: input.type }),
            }),
          ];
        }

        return yield* Effect.forEach(input.sources, (source) => {
          if (/^https?:\/\//.test(source))
            return IssueArtifact.create(issue, {
              ...base,
              name: input.name ?? source,
              body: source,
              type: "link",
            });

          const hash = source.indexOf("#");
          const path = hash === -1 ? source : source.slice(0, hash);

          const name =
            hash === -1
              ? (path.split("/").at(-1) ?? path)
              : source.slice(hash + 1);

          return fs.readFileString(resolve(call.cwd, path)).pipe(
            Effect.flatMap((text) =>
              attachOne(text, attachments, call, undefined),
            ),
            Effect.flatMap((body) =>
              IssueArtifact.create(issue, {
                ...base,
                name,
                body,
                type:
                  input.type ??
                  (/\.html?$/i.test(path) ? "embedded_html" : "generic"),
              }),
            ),
            Effect.catchTag("PlatformError", (error) =>
              Effect.succeed({
                status: "failed" as const,
                name,
                source,
                reason: error.message,
              }),
            ),
            Effect.map((result) => ({ ...result, source })),
          );
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  }),
  ghTool({
    name: "issue_artifact_edit",
    description:
      "Rename an issue artifact, replace its content (a link's URL for a link), or restore an earlier version from issue_artifact_view as a new one.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      artifact: artifactNumber,
      name: Schema.optionalKey(Schema.String),
      body: Schema.optionalKey(Schema.String),
      restoreVersion: Schema.optionalKey(Schema.Int).annotate({
        description:
          "An earlier version's number; can't be combined with the other changes",
      }),
      attachments: artifactAttachments,
    }),
    run: ({ number: issue, artifact, attachments, ...input }, call) =>
      IssueArtifact.edit(issue, artifact, {
        ...input,
        repo: call.repo,
        attachments: ghAttachments(attachments),
      }),
  }),
  ghTool({
    name: "issue_artifact_delete",
    description: "Delete artifacts from an issue. They can't be restored.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      artifacts: Schema.Array(artifactNumber),
    }),
    run: (input, call) =>
      IssueArtifact.remove(input.number, input.artifacts, { repo: call.repo }),
  }),
  ghTool({
    name: "issue_close",
    description:
      "Close an issue as completed or not planned, optionally with a closing comment.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      reason: Schema.optionalKey(Schema.Literals(["completed", "not planned"])),
      comment: Schema.optionalKey(Schema.String),
    }),
    resource: withComment,
    run: ({ number: issue, ...input }, call) =>
      Issue.close(issue, { ...input, repo: call.repo }),
  }),
  ghTool({
    name: "issue_reopen",
    description: "Reopen a closed issue, optionally with a comment.",
    access: "write",
    input: Schema.Struct({
      repo,
      number: number("issue"),
      comment: Schema.optionalKey(Schema.String),
    }),
    resource: withComment,
    run: ({ number: issue, ...input }, call) =>
      Issue.reopen(issue, { ...input, repo: call.repo }),
  }),
  ghTool({
    name: "discussion_comment",
    description:
      "Comment on a discussion, or reply to one of its comments with replyTo, and return the comment's ID and URL.",
    access: "write",
    bot: true,
    input: Schema.Struct({
      repo,
      number: number("discussion"),
      body: body("comment"),
      replyTo: Schema.optionalKey(Schema.String).annotate({
        description:
          "The node ID of the top-level comment to reply to, from discussion_comments",
      }),
      attachments: Attachments,
      uploadRepository,
    }),
    target: (input, call) =>
      input.replyTo !== undefined
        ? nodeTarget(input.replyTo, call.named, "A discussion comment")
        : call.named !== undefined
          ? Effect.succeed(call.named)
          : currentRepository(call.cwd),
    run: (input, call) =>
      attachOne(
        input.body,
        input.attachments,
        call,
        input.uploadRepository,
      ).pipe(
        Effect.flatMap((text) =>
          input.replyTo === undefined
            ? Discussion.comment({
                repo: call.repo,
                number: input.number,
                body: text,
              })
            : Discussion.reply({ commentId: input.replyTo, body: text }),
        ),
      ),
  }),
  ghTool({
    name: "release_create",
    description:
      "Create a release and return its URL. Asset paths are relative to the session directory.",
    access: "write",
    input: Schema.Struct({
      repo,
      tag: Schema.String,
      ...ReleaseSettings,
      generateNotes: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Generate notes from merged pull requests",
      }),
      notesStartTag: Schema.optionalKey(Schema.String),
      verifyTag: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Fail unless the tag already exists on the remote",
      }),
      assets: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    run: (input, call) => Release.create({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "release_edit",
    description:
      "Change a release's title, notes, target, or draft and prerelease state.",
    access: "write",
    input: Schema.Struct({ repo, tag: Schema.String, ...ReleaseSettings }),
    run: (input, call) => Release.edit({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "release_upload",
    description:
      "Upload asset files to a release, replacing ones with the same name with clobber. Paths are relative to the session directory.",
    access: "write",
    timeout: "10 minutes",
    input: Schema.Struct({
      repo,
      tag: Schema.String,
      assets: Schema.Array(Schema.String),
      clobber: Schema.optionalKey(Schema.Boolean),
    }),
    run: (input, call) =>
      CliRelease.upload({ ...input, repo: call.repo }, { cwd: call.cwd }),
  }),
  ghTool({
    name: "run_rerun",
    description:
      "Rerun an Actions run, only its failed jobs with failedOnly, or one job.",
    access: "write",
    input: Schema.Struct({
      repo,
      runId: Schema.Int,
      failedOnly: Schema.optionalKey(Schema.Boolean),
      job: Schema.optionalKey(Schema.Int).annotate({
        description: "The job's ID from run_jobs",
      }),
    }),
    run: (input, call) => Workflow.rerun({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "workflow_dispatch",
    description:
      "Start a workflow_dispatch run of a workflow, by file name or ID.",
    access: "write",
    input: Schema.Struct({
      repo,
      workflow: Schema.String,
      ref: Schema.optionalKey(Schema.String),
      inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
    resource: (input, repo) => `${repo} ${input.workflow}`,
    run: (input, call) => Workflow.dispatch({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "label_create",
    description: "Create a label, or update it with force.",
    access: "write",
    input: Schema.Struct({
      repo,
      name: Schema.String,
      color: Schema.optionalKey(Schema.String).annotate({
        description: "A hex colour without #",
      }),
      description: Schema.optionalKey(Schema.String),
      force: Schema.optionalKey(Schema.Boolean),
    }),
    run: (input, call) => Label.create({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "label_delete",
    description:
      "Delete a label from a repository, removing it from every issue and pull request.",
    access: "write",
    input: Schema.Struct({ repo, name: Schema.String }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) => Label.remove({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "label_edit",
    description:
      "Rename a label or change its colour or description, keeping it on its issues and pull requests.",
    access: "write",
    input: Schema.Struct({
      repo,
      name: Schema.String.annotate({ description: "The label's current name" }),
      newName: Schema.optionalKey(Schema.String),
      color: Schema.optionalKey(Schema.String).annotate({
        description: "A hex colour without #",
      }),
      description: Schema.optionalKey(Schema.String),
    }),
    resource: (input, repo) => `${repo} ${input.name}`,
    run: (input, call) => Label.edit({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "label_clone",
    description:
      "Copy every label from a source repository. Existing labels are skipped, or overwritten with force; labels only in the target are left alone.",
    access: "write",
    input: Schema.Struct({
      repo,
      source: Schema.String.annotate({
        description: "The repository to copy labels from, as OWNER/REPO",
      }),
      force: Schema.optionalKey(Schema.Boolean),
    }),
    resource: (input, repo) => `${repo} from ${input.source}`,
    run: (input, call) => Label.clone({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "release_delete",
    description: "Delete a release, and its tag too with cleanupTag.",
    access: "write",
    input: Schema.Struct({
      repo,
      tag: Schema.String,
      cleanupTag: Schema.optionalKey(Schema.Boolean),
    }),
    resource: (input, repo) => `${repo} ${input.tag}`,
    run: (input, call) => Release.remove({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "release_download",
    description:
      "Download a release's assets matching glob patterns into a directory, relative to the session directory.",
    access: "write",
    timeout: "10 minutes",
    input: Schema.Struct({
      repo,
      tag: Schema.String,
      patterns: Schema.Array(Schema.String).annotate({
        description: "Asset name globs, such as *.tar.gz",
      }),
      directory: Schema.String,
    }),
    run: (input, call) =>
      CliRelease.download({ ...input, repo: call.repo }, { cwd: call.cwd }),
  }),
  ghTool({
    name: "run_cancel",
    description: "Cancel an Actions run that's queued or in progress.",
    access: "write",
    input: Schema.Struct({ repo, runId: Schema.Int }),
    run: (input, call) =>
      Workflow.cancel({ repo: call.repo, runId: input.runId }),
  }),
  ghTool({
    name: "repo_create",
    description:
      "Create a repository on GitHub, optionally from a template or with a README, .gitignore and licence, and return its URL. It isn't cloned; use repo_clone.",
    access: "write",
    repo: "none",
    input: Schema.Struct({
      name: Schema.String.annotate({
        description: "NAME for your account, or OWNER/NAME for an organisation",
      }),
      visibility: Schema.Literals(["public", "private", "internal"]),
      description: Schema.optionalKey(Schema.String),
      homepage: Schema.optionalKey(Schema.String),
      readme: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Start it with a README",
      }),
      gitignore: Schema.optionalKey(Schema.String).annotate({
        description: "A .gitignore template, such as Node",
      }),
      license: Schema.optionalKey(Schema.String).annotate({
        description: "A licence key, such as mit",
      }),
      template: Schema.optionalKey(Schema.String).annotate({
        description: "An OWNER/REPO template to start from",
      }),
      disableIssues: Schema.optionalKey(Schema.Boolean),
      disableWiki: Schema.optionalKey(Schema.Boolean),
    }),
    resource: (input) => `${input.name} ${input.visibility}`,
    run: ({ readme, ...input }) =>
      Repository.create({
        ...input,
        ...(readme && { addReadme: true }),
      }),
  }),
  ghTool({
    name: "repo_edit",
    description:
      "Change a repository's settings: rename it, its description, homepage, visibility, default branch, features (issues, discussions, wiki, projects), merge options, archived and template state, and topics. Returns the repository.",
    access: "write",
    input: Schema.Struct({
      repo,
      name: Schema.optionalKey(Schema.String).annotate({
        description: "A new name, renaming the repository",
      }),
      description: Schema.optionalKey(Schema.String),
      homepage: Schema.optionalKey(Schema.String),
      visibility: Schema.optionalKey(
        Schema.Literals(["public", "private", "internal"]),
      ),
      defaultBranch: Schema.optionalKey(Schema.String),
      hasIssues: Schema.optionalKey(Schema.Boolean),
      hasDiscussions: Schema.optionalKey(Schema.Boolean),
      hasWiki: Schema.optionalKey(Schema.Boolean),
      hasProjects: Schema.optionalKey(Schema.Boolean),
      allowSquashMerge: Schema.optionalKey(Schema.Boolean),
      allowMergeCommit: Schema.optionalKey(Schema.Boolean),
      allowRebaseMerge: Schema.optionalKey(Schema.Boolean),
      allowAutoMerge: Schema.optionalKey(Schema.Boolean),
      allowUpdateBranch: Schema.optionalKey(Schema.Boolean),
      deleteBranchOnMerge: Schema.optionalKey(Schema.Boolean),
      archived: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Archive it, making it read-only, or unarchive it",
      }),
      isTemplate: Schema.optionalKey(Schema.Boolean),
      topics: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Replace every topic with these",
      }),
    }),
    resource: (input, repo) =>
      [
        repo,
        ...(input.visibility === undefined ? [] : [input.visibility]),
        ...(input.archived ? ["archive"] : []),
      ].join(" "),
    run: ({ topics, ...input }, call) =>
      Effect.gen(function* () {
        const patch = Object.fromEntries(
          Object.entries({
            name: input.name,
            description: input.description,
            homepage: input.homepage,
            visibility: input.visibility,
            default_branch: input.defaultBranch,
            has_issues: input.hasIssues,
            has_discussions: input.hasDiscussions,
            has_wiki: input.hasWiki,
            has_projects: input.hasProjects,
            allow_squash_merge: input.allowSquashMerge,
            allow_merge_commit: input.allowMergeCommit,
            allow_rebase_merge: input.allowRebaseMerge,
            allow_auto_merge: input.allowAutoMerge,
            allow_update_branch: input.allowUpdateBranch,
            delete_branch_on_merge: input.deleteBranchOnMerge,
            archived: input.archived,
            is_template: input.isTemplate,
          }).flatMap(([key, value]) =>
            value === undefined ? [] : [[key, value] as const],
          ),
        );

        const changes = Object.keys(patch).length > 0;

        if (!changes && topics === undefined)
          return yield* new Tool.Error({ message: "Nothing to change" });

        if (topics !== undefined)
          yield* Api.empty(
            repoRequest(call.repo, "/topics", {
              method: "PUT",
              body: { names: topics },
            }),
          );

        const response = yield* Api.json(
          repoRequest(
            call.repo,
            "",
            changes ? { method: "PATCH", body: patch } : { method: "GET" },
          ),
          RepositoryResponse,
        );

        return repositorySummary(response);
      }),
  }),
  ghTool({
    name: "repo_delete",
    description:
      "Delete a repository for good. repo is required here, so it never falls back to the session directory's. Needs the delete_repo scope (gh auth refresh -s delete_repo).",
    access: "write",
    input: Schema.Struct({
      repo: Schema.String.annotate({
        description: "OWNER/REPO, or HOST/OWNER/REPO",
      }),
    }),
    run: (_, call) =>
      Api.empty(repoRequest(call.repo, "", { method: "DELETE" })).pipe(
        Effect.mapError((error) =>
          Predicate.isTagged(error, "GitHubHttpError") &&
          error.message.includes("Must have admin rights")
            ? new Tool.Error({
                message: `Deleting ${call.repo} needs admin rights and the delete_repo scope. Add the scope with: gh auth refresh -h github.com -s delete_repo`,
                error,
              })
            : error,
        ),
      ),
  }),
  ghTool({
    name: "repo_fork",
    description:
      "Fork a repository to your account or an organisation and return the fork. It isn't cloned; use repo_clone.",
    access: "write",
    input: Schema.Struct({
      repo,
      organization: Schema.optionalKey(Schema.String).annotate({
        description: "Fork into this organisation",
      }),
      name: Schema.optionalKey(Schema.String).annotate({
        description: "A name for the fork",
      }),
      defaultBranchOnly: Schema.optionalKey(Schema.Boolean),
    }),
    also: (input, call) =>
      Effect.succeed(
        input.organization === undefined
          ? []
          : [
              `${input.organization}/${input.name ?? call.repo.split("/").at(-1)}`,
            ],
      ),
    run: (input, call) =>
      Api.json(
        repoRequest(call.repo, "/forks", {
          method: "POST",
          body: Object.fromEntries(
            Object.entries({
              organization: input.organization,
              name: input.name,
              default_branch_only: input.defaultBranchOnly,
            }).flatMap(([key, value]) =>
              value === undefined ? [] : [[key, value] as const],
            ),
          ),
        }),
        RepositoryResponse,
      ).pipe(Effect.map(repositorySummary)),
  }),
  ghTool({
    name: "repo_sync",
    description:
      "Bring a fork's branch up to date with its upstream repository on GitHub.",
    access: "write",
    input: Schema.Struct({
      repo: Schema.optionalKey(Schema.String).annotate({
        description:
          "The fork's OWNER/REPO. Defaults to the session directory's repository",
      }),
      branch: Schema.String,
    }),
    resource: (input, repo) => `${repo} ${input.branch}`,
    run: (input, call) =>
      Api.json(
        repoRequest(call.repo, "/merge-upstream", {
          method: "POST",
          body: { branch: input.branch },
        }),
        Schema.Struct({
          message: Schema.String,
          merge_type: Schema.optionalKey(Schema.String),
        }),
      ),
  }),
  ghTool({
    name: "repo_clone",
    description:
      "Clone a repository into a directory, relative to the session directory.",
    access: "write",
    repo: "none",
    timeout: "10 minutes",
    input: Schema.Struct({
      repository: Schema.String.annotate({
        description: "OWNER/REPO or a clone URL",
      }),
      directory: Schema.String,
      depth: Schema.optionalKey(Schema.Int).annotate({
        description: "A shallow clone with this many commits",
      }),
    }),
    resource: (input) => input.repository,
    run: (input, call) =>
      CliRepository.clone(
        {
          repository: input.repository,
          directory: input.directory,
          gitArgs:
            input.depth === undefined ? undefined : [`--depth=${input.depth}`],
        },
        { cwd: call.cwd, env: { GIT_TERMINAL_PROMPT: "0" } },
      ).pipe(Effect.map(() => ({ directory: input.directory }))),
  }),
  ghTool({
    name: "upload_attachment",
    description:
      "Upload one file as a GitHub attachment and return its URL and Markdown. Prefer a write's attachments; the asset 404s until a post uses it.",
    access: "write",
    repo: "local",
    input: Schema.Struct({
      repo: Schema.optionalKey(Schema.String).annotate({
        description:
          "The OWNER/REPO the post is in. Defaults to the session directory's",
      }),
      path: Schema.String,
      alt: Schema.optionalKey(Schema.String),
      uploadRepository,
    }),
    // The upload lands in uploadRepository, or your fork of a public repository you can't push to
    target: (input, call) =>
      input.uploadRepository !== undefined
        ? Effect.succeed(input.uploadRepository)
        : (call.named !== undefined
            ? Effect.succeed(call.named)
            : currentRepository(call.cwd)
          ).pipe(Effect.flatMap(uploadTarget)),
    run: (input, call) =>
      Effect.gen(function* () {
        const url = yield* Attachment.upload({
          repository: call.repo,
          path: resolve(call.cwd, input.path),
        });

        return {
          url,
          repository: call.repo,
          markdown: Attachment.markdownLink(input.path, input.alt ?? "", url),
        };
      }),
  }),
  ghTool({
    name: "api",
    description:
      "Call the GitHub REST API, for what the typed tools don't cover. GET and HEAD run without asking; other methods ask. {owner} and {repo} in the endpoint are filled from the session directory's repository. Returns the JSON response, or text when it isn't JSON. Use graphql for GraphQL.",
    access: "read",
    repo: "none",
    timeout: "5 minutes",
    input: Schema.Struct({
      endpoint: Schema.optionalKey(Schema.String).annotate({
        description: "A path such as repos/{owner}/{repo}/pulls, or a full URL",
      }),
      path: Schema.optionalKey(Schema.String).annotate({
        description: "Alias for endpoint; pass one of the two",
      }),
      method: Schema.optionalKey(
        Schema.Literals([
          ...HttpMethod.literals,
          // Uppercased before anything reads it
          "get",
          "head",
          "post",
          "put",
          "patch",
          "delete",
        ]),
      ).annotate({
        description: "GET by default",
      }),
      query: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
        ),
      ),
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      body: Schema.optionalKey(Schema.Json).annotate({
        description: "The JSON request body",
      }),
      paginate: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Fetch every page of a GET, returned as an array of pages",
      }),
    }),
    classify: ({ path, ...input }, cwd) => {
      const method = httpMethod(input.method);

      return Effect.gen(function* () {
        const given = yield* oneOf("endpoint", input.endpoint, "path", path);

        const access: ToolAccess =
          method === "GET" || method === "HEAD" ? "read" : "write";

        const override = Object.keys(input.headers ?? {}).find((header) =>
          /^x-(?:http-)?method(?:-override)?$/i.test(header.trim()),
        );

        // The permission names the method, so a header can't ask for another one
        if (override !== undefined)
          return yield* new Tool.Error({
            message: `Set method instead of the ${override} header`,
          });

        const filled = yield* fillEndpoint(given, cwd);

        const endpoint =
          access === "write" ? yield* writeEndpoint(filled, cwd) : filled;

        const pattern = yield* endpointPattern(endpoint);

        if (/^(?:[^/]+\/)?(?:api\/)?graphql$/.test(pattern))
          return yield* new Tool.Error({
            message: "Use the graphql tool for GraphQL",
          });

        // The placeholders are filled once, so the request goes where the permission said
        return {
          access,
          resource: `${method} ${pattern}`,
          input: { ...input, endpoint, method },
        };
      }).pipe(Effect.mapError(toGhError));
    },
    run: ({ paginate, body: requestBody, endpoint = "", ...input }) =>
      Effect.gen(function* () {
        const request = {
          ...input,
          endpoint,
          method: httpMethod(input.method),
        };

        if (paginate && requestBody === undefined && request.method === "GET")
          return yield* Api.pages(
            { ...request, method: "GET" },
            Schema.Unknown,
          );

        return yield* Api.text(
          requestBody === undefined
            ? request
            : { ...request, body: requestBody },
        ).pipe(
          Effect.map((output) =>
            Option.getOrElse(
              Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(
                output,
              ),
              () => output,
            ),
          ),
        );
      }),
  }),
  ghTool({
    name: "graphql",
    description:
      "Run a GitHub GraphQL document, for what the typed tools don't cover. Query-only documents run without asking; mutations ask. Returns the response's data.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      document: Schema.optionalKey(Schema.String).annotate({
        description: "The GraphQL query or mutation",
      }),
      query: Schema.optionalKey(Schema.String).annotate({
        description: "Alias for document; pass one of the two",
      }),
      variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    }),
    classify: ({ query, ...input }) =>
      Effect.gen(function* () {
        const document = yield* oneOf(
          "document",
          input.document,
          "query",
          query,
        );

        const operations = yield* Graphql.operations(document);

        if (operations.length === 0)
          return yield* new Tool.Error({
            message: "The document has no operation",
          });

        if (operations.some((operation) => operation.kind === "subscription"))
          return yield* new Tool.Error({
            message: "Subscriptions aren't supported",
          });

        const writes = operations.filter(
          (operation) => operation.kind === "mutation",
        );

        return {
          access: writes.length === 0 ? ("read" as const) : ("write" as const),
          resource:
            writes.length === 0
              ? `query ${operations.flatMap((operation) => operation.fields).join(",")}`
              : `mutation ${writes.flatMap((operation) => operation.fields).join(",")}`,
          input: { ...input, document },
        };
      }),
    run: ({ document = "", variables }) =>
      Graphql.query(document, variables, Schema.Unknown),
  }),
  ghTool({
    name: "project_list",
    description:
      "List an owner's projects, your own by default, 30 by default.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      owner: projectOwner,
      limit: Schema.optionalKey(Schema.Int),
      closed: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Include closed projects",
      }),
    }),
    run: (input) => Project.list(input),
  }),
  ghTool({
    name: "project_view",
    description:
      "View a project: its title, description, readme, visibility and item and field counts.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ number: number("project"), owner: projectOwner }),
    run: (input) => Project.view(input),
  }),
  ghTool({
    name: "project_field_list",
    description:
      "List a project's fields, with the options of single select fields.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      number: number("project"),
      owner: projectOwner,
      limit: Schema.optionalKey(Schema.Int),
    }),
    run: (input) => Project.fieldList(input),
  }),
  ghTool({
    name: "project_item_list",
    description:
      "List a project's items, 30 by default, optionally filtered with a Projects query.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      number: number("project"),
      owner: projectOwner,
      limit: Schema.optionalKey(Schema.Int),
      query: Schema.optionalKey(Schema.String).annotate({
        description: "A Projects filter, such as assignee:octocat -status:Done",
      }),
    }),
    run: (input) => Project.itemList(input),
  }),
  ghTool({
    name: "codespace_list",
    description:
      "List your codespaces with their state, repository, machine and git status.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      limit: Schema.optionalKey(Schema.Int),
      org: Schema.optionalKey(Schema.String).annotate({
        description: "List an organisation's codespaces (admins only)",
      }),
      user: Schema.optionalKey(Schema.String).annotate({
        description: "With org, the user whose codespaces to list",
      }),
    }),
    run: (input, call) => Codespace.list(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "codespace_view",
    description: "View a codespace by name, from codespace_list.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ codespace: Schema.String }),
    run: (input, call) => Codespace.view(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "gist_list",
    description: "List your gists, 10 by default.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      limit: Schema.optionalKey(Schema.Int),
      filter: Schema.optionalKey(Schema.String).annotate({
        description:
          "A regular expression the description or a file name must match",
      }),
      visibility: Schema.optionalKey(Schema.Literals(["public", "secret"])),
    }),
    run: (input) => Gist.list(input),
  }),
  ghTool({
    name: "gist_view",
    description: "Read a gist's raw contents, or one file's.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      gist: Schema.String.annotate({ description: "The gist's ID or URL" }),
      filename: Schema.optionalKey(Schema.String),
    }),
    run: (input) => Gist.view(input),
  }),
  ghTool({
    name: "ssh_key_list",
    description: "List the SSH keys on your account.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () => SshKey.list(),
  }),
  ghTool({
    name: "gpg_key_list",
    description: "List the GPG keys on your account.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () => GpgKey.list(),
  }),
  ghTool({
    name: "repo_deploy_key_list",
    description: "List a repository's deploy keys.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo }),
    run: (input, call) => DeployKey.list({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "ruleset_list",
    description:
      "List a repository's or organisation's rulesets, as gh prints them.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      org: Schema.optionalKey(Schema.String).annotate({
        description:
          "List an organisation's rulesets instead, which needs the admin:org scope",
      }),
      limit: Schema.optionalKey(Schema.Int),
      parents: rulesetParents,
    }),
    run: (input) => Ruleset.list(input),
  }),
  ghTool({
    name: "ruleset_view",
    description: "View a ruleset by ID, from ruleset_list, as gh prints it.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      id: Schema.Int,
      org: Schema.optionalKey(Schema.String).annotate({
        description: "The organisation, for an organisation-level ruleset",
      }),
      parents: rulesetParents,
    }),
    run: (input) => Ruleset.view(input),
  }),
  ghTool({
    name: "ruleset_check",
    description:
      "The rules that apply to a branch, which need not exist, as gh prints them.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      branch: Schema.optionalKey(Schema.String).annotate({
        description:
          "The branch; the session directory's current branch without it",
      }),
      default: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Check the default branch instead",
      }),
    }),
    run: (input, call) => Ruleset.check({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "repo_autolink_list",
    description:
      "List a repository's autolink references. Only administrators can read them.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo }),
    run: (input, call) => Autolink.list({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "repo_autolink_view",
    description: "View an autolink reference by ID, from repo_autolink_list.",
    access: "read",
    repo: "local",
    input: Schema.Struct({ repo, id: Schema.Int }),
    run: (input, call) => Autolink.view({ ...input, repo: call.repo }),
  }),
  ghTool({
    name: "agent_task_list",
    description: "List your recent Copilot agent tasks, newest first.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }),
    run: (input, call) => AgentTask.list(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "agent_task_view",
    description:
      "View a Copilot agent task by session ID, pull request number, URL or branch.",
    access: "read",
    repo: "local",
    input: Schema.Struct({
      repo,
      task: Schema.Union([Schema.Int, Schema.String]),
    }),
    run: (input, call) => AgentTask.view(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "skill_list",
    description: "List the agent skills gh has installed.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      agent: Schema.optionalKey(Schema.String).annotate({
        description: "The target agent, such as github-copilot or claude-code",
      }),
      scope: Schema.optionalKey(Schema.Literals(["project", "user"])),
      dir: Schema.optionalKey(Schema.String).annotate({
        description: "Scan this directory instead",
      }),
    }),
    run: (input, call) => Skill.list(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "skill_search",
    description: "Search GitHub repositories for agent skills.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      query: Schema.String,
      owner: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int).annotate({
        description: "Results per page, 15 by default",
      }),
      page: Schema.optionalKey(Schema.Int),
    }),
    run: (input, call) => Skill.search(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "skill_preview",
    description:
      "Read a skill's SKILL.md from a repository without installing it.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      repository: Schema.String.annotate({
        description: "The OWNER/REPO the skill is in",
      }),
      skill: Schema.String,
      allowHiddenDirs: Schema.optionalKey(Schema.Boolean),
    }),
    run: (input, call) => Skill.preview(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "config_get",
    description:
      "Read one of gh's configuration keys, optionally for one host.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      key: Schema.String,
      host: Schema.optionalKey(Schema.String),
    }),
    run: (input, call) => Config.get(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "config_list",
    description:
      "List gh's configuration keys and values, optionally for one host.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ host: Schema.optionalKey(Schema.String) }),
    run: (input, call) => Config.list(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "alias_list",
    description: "List gh's aliases, as a YAML map of alias to expansion.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: (_input, call) => Alias.list({ cwd: call.cwd }),
  }),
  ghTool({
    name: "org_list",
    description: "List the logins of your organisations, 30 by default.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }),
    run: (input) => Org.list(input),
  }),
  ghTool({
    name: "status",
    description:
      "Your GitHub status as gh's text report: assigned issues and pull requests, review requests, mentions and repository activity.",
    access: "read",
    repo: "none",
    input: Schema.Struct({
      exclude: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
        description: "Repositories to leave out, as OWNER/REPO",
      }),
      org: Schema.optionalKey(Schema.String).annotate({
        description: "Only this organisation's activity",
      }),
    }),
    run: (input, call) => Status.get(input, { cwd: call.cwd }),
  }),
  ghTool({
    name: "repo_gitignore_list",
    description: "List the .gitignore templates GitHub offers.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () => Template.gitignoreList(),
  }),
  ghTool({
    name: "repo_gitignore_view",
    description:
      "Read a .gitignore template by its case-sensitive name, such as Go.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ name: Schema.String }),
    run: (input) => Template.gitignoreView(input),
  }),
  ghTool({
    name: "repo_license_list",
    description: "List the common licences GitHub offers.",
    access: "read",
    repo: "none",
    input: Schema.Struct({}),
    run: () => Template.licenseList(),
  }),
  ghTool({
    name: "repo_license_view",
    description:
      "Read a licence's text by its key or SPDX ID, such as mit or AGPL-3.0.",
    access: "read",
    repo: "none",
    input: Schema.Struct({ license: Schema.String }),
    run: (input) => Template.licenseView(input),
  }),
  ...stackTools,
];
