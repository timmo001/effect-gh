import { Effect, Match, Option, Schema, Struct } from "effect";
import * as Api from "./api.js";
import * as Attachment from "./attachment.js";
import { GitHubDecodeError } from "./errors.js";
import {
  flattenConnections,
  graphqlSelection,
  pullRequestFields,
} from "./fields.js";
import * as Graphql from "./graphql.js";
import {
  collectPages,
  connection,
  GraphqlActor,
  Milestone,
  onHost,
  repoRequest,
  resolveReference,
  splitRepository,
  type ResolvedReference,
} from "./internal.js";

const Login = Schema.Struct({ login: Schema.String });

/** Every `gh pr --json` field the typed reads can select. */
export const Fields = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  closed: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  headRefName: Schema.String,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  body: Schema.String,
  author: GraphqlActor,
  mergeStateStatus: Schema.String,
  mergeable: Schema.String,
  reviewDecision: Schema.String,
  isCrossRepository: Schema.Boolean,
  maintainerCanModify: Schema.Boolean,
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
  comments: Schema.Array(
    Schema.Struct({
      author: Login,
      body: Schema.String,
      createdAt: Schema.String,
    }),
  ),
  reviews: Schema.Array(
    Schema.Struct({
      author: Login,
      state: Schema.String,
      body: Schema.String,
      submittedAt: Schema.String,
    }),
  ),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  assignees: Schema.Array(Login),
  milestone: Schema.NullOr(Milestone),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      additions: Schema.Int,
      deletions: Schema.Int,
      changeType: Schema.String,
    }),
  ),
  mergedAt: Schema.NullOr(Schema.String),
  mergedBy: Schema.NullOr(GraphqlActor),
  mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
  autoMergeRequest: Schema.NullOr(
    Schema.Struct({ mergeMethod: Schema.String }),
  ),
  commits: Schema.Array(
    Schema.Struct({ oid: Schema.String, messageHeadline: Schema.String }),
  ),
});

export interface Fields extends Schema.Schema.Type<typeof Fields> {}

export type Field = keyof typeof Fields.fields;

/** The selected fields of a pull request. */
export type Selected<F extends ReadonlyArray<Field>> = Pick<Fields, F[number]>;

const selection = <const F extends ReadonlyArray<Field>>(fields: F) =>
  Fields.mapFields(Struct.pick(fields));

export const Summary = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  headRefName: Schema.String,
  headRefOid: Schema.String,
});

export interface Summary extends Schema.Schema.Type<typeof Summary> {}

export const Check = Schema.Struct({
  name: Schema.String,
  state: Schema.String,
  bucket: Schema.Literals(["pass", "fail", "pending", "skipping", "cancel"]),
  link: Schema.NullOr(Schema.String),
  workflow: Schema.NullOr(Schema.String),
});

export interface Check extends Schema.Schema.Type<typeof Check> {}

export const ChecksResult = Schema.Struct({
  checks: Schema.Array(Check),
  status: Schema.Literals(["success", "failure", "pending"]),
  exitCode: Schema.Literals([0, 1, 8]),
});

export interface ChecksResult extends Schema.Schema.Type<typeof ChecksResult> {}

export interface Options {
  /** [HOST/]OWNER/REPO. */
  readonly repository: string;
}

export interface ListOptions extends Options {
  readonly state?: "open" | "closed" | "merged" | "all";
  readonly limit?: number;
  readonly base?: string;
  readonly head?: string;
}

export interface ChecksOptions extends Options {
  readonly required?: boolean;
}

const summaryFields = [
  "number",
  "title",
  "url",
  "state",
  "isDraft",
  "headRefName",
  "headRefOid",
] as const satisfies ReadonlyArray<Field>;

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

/** gh's JSON for a pull request: connections as arrays, no null review decision, commits unwrapped. */
const toGhJson = (
  fields: ReadonlyArray<Field>,
  node: Schema.Json,
): Schema.Json => {
  const flat = flattenConnections(pullRequestFields, fields, node);

  return Option.match(decodeJsonRecord(flat), {
    onNone: () => flat,
    onSome: (record) => {
      const commits = record["commits"];

      return {
        ...record,
        ...(record["reviewDecision"] === null && { reviewDecision: "" }),
        ...(Array.isArray(commits) && {
          commits: commits.map((entry) =>
            Option.match(decodeJsonRecord(entry), {
              onNone: () => entry,
              onSome: (commit) => commit["commit"] ?? null,
            }),
          ),
        }),
      };
    },
  });
};

const decodeNode = <const F extends ReadonlyArray<Field>>(
  fields: F,
  node: Schema.Json,
) =>
  Schema.decodeUnknownEffect(selection(fields))(toGhJson(fields, node)).pipe(
    Effect.mapError((cause) => new GitHubDecodeError({ cause })),
  );

const PullData = Schema.Struct({
  repository: Schema.Struct({ pullRequest: Schema.Json }),
});

const SearchData = Schema.Struct({
  search: connection(Schema.Json),
});

const searchDocument = (fields: ReadonlyArray<Field>) =>
  `query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){nodes{... on PullRequest{${graphqlSelection(pullRequestFields, fields)}}} pageInfo{hasNextPage endCursor}}}`;

const searchPulls = Effect.fn("PullRequest.search")(function* <
  const F extends ReadonlyArray<Field>,
>(repository: string, fields: F, terms: ReadonlyArray<string>, limit: number) {
  const { owner, name, hostname } = splitRepository(repository);
  const q = [`repo:${owner}/${name}`, "is:pr", ...terms].join(" ");
  const document = searchDocument(fields);

  const nodes = yield* collectPages(
    (after) =>
      Graphql.query(
        document,
        { q, first: Math.min(Math.max(limit, 1), 100), after },
        SearchData,
        onHost(hostname),
      ).pipe(Effect.map((data) => data.search)),
    limit,
  );

  return yield* Effect.forEach(nodes, (node) => decodeNode(fields, node));
});

/** List pull requests of a repository, 30 open ones by default, newest first. */
export const list = Effect.fn("PullRequest.list")(function* (
  options: ListOptions,
) {
  return yield* query({
    repository: options.repository,
    fields: summaryFields,
    ...(options.state !== undefined && { state: options.state }),
    ...(options.limit !== undefined && { limit: options.limit }),
    ...(options.base !== undefined && { base: options.base }),
    ...(options.head !== undefined && { head: options.head }),
  });
});

const RestPull = Schema.Struct({
  node_id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  draft: Schema.Boolean,
  merged: Schema.Boolean,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
});

const pullRequest = (ref: ResolvedReference) =>
  Api.json(
    repoRequest(ref.repo, `pulls/${ref.number}`, { method: "GET" }),
    RestPull,
  );

const numbered = (ref: ResolvedReference, rest: string) =>
  `${rest}/${ref.number}`;

const mutate = (
  ref: ResolvedReference,
  document: string,
  variables: Graphql.Variables,
) => Graphql.query(document, variables, Schema.Unknown, onHost(ref.hostname));

/** View one pull request as a summary. The selector is a number or a pull request URL. */
export const view = Effect.fn("PullRequest.view")(function* (
  selector: number | string,
  options: Options,
) {
  const ref = yield* resolveReference(selector, options.repository);
  const pull = yield* pullRequest(ref);

  return Summary.make({
    number: pull.number,
    title: pull.title,
    url: pull.html_url,
    state: pull.merged ? "MERGED" : pull.state === "open" ? "OPEN" : "CLOSED",
    isDraft: pull.draft,
    headRefName: pull.head.ref,
    headRefOid: pull.head.sha,
  });
});

const ChecksData = Schema.Struct({
  repository: Schema.Struct({
    pullRequest: Schema.Struct({
      commits: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            commit: Schema.Struct({
              statusCheckRollup: Schema.NullOr(
                Schema.Struct({
                  contexts: Schema.Struct({
                    nodes: Schema.Array(
                      Schema.Struct({
                        isRequired: Schema.Boolean,
                        name: Schema.optionalKey(Schema.String),
                        status: Schema.optionalKey(Schema.String),
                        conclusion: Schema.optionalKey(
                          Schema.NullOr(Schema.String),
                        ),
                        detailsUrl: Schema.optionalKey(
                          Schema.NullOr(Schema.String),
                        ),
                        checkSuite: Schema.optionalKey(
                          Schema.Struct({
                            workflowRun: Schema.NullOr(
                              Schema.Struct({
                                workflow: Schema.Struct({
                                  name: Schema.String,
                                }),
                              }),
                            ),
                          }),
                        ),
                        context: Schema.optionalKey(Schema.String),
                        state: Schema.optionalKey(Schema.String),
                        targetUrl: Schema.optionalKey(
                          Schema.NullOr(Schema.String),
                        ),
                      }),
                    ),
                  }),
                }),
              ),
            }),
          }),
        ),
      }),
    }),
  }),
});

const checksDocument = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{... on CheckRun{isRequired(pullRequestNumber:$number) name status conclusion detailsUrl checkSuite{workflowRun{workflow{name}}}} ... on StatusContext{isRequired(pullRequestNumber:$number) context state targetUrl}}}}}}}}}}`;

const bucketOf = (state: string): Check["bucket"] =>
  Match.value(state).pipe(
    Match.whenOr("SUCCESS", "NEUTRAL", () => "pass" as const),
    Match.when("SKIPPED", () => "skipping" as const),
    Match.when("CANCELLED", () => "cancel" as const),
    Match.whenOr(
      "FAILURE",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
      "ERROR",
      () => "fail" as const,
    ),
    Match.orElse(() => "pending" as const),
  );

/** The checks on a pull request's latest commit, with failed and pending ones as data. */
export const checks = Effect.fn("PullRequest.checks")(function* (
  selector: number | string,
  options: ChecksOptions,
) {
  const ref = yield* resolveReference(selector, options.repository);

  const data = yield* Graphql.query(
    checksDocument,
    { owner: ref.owner, name: ref.name, number: ref.number },
    ChecksData,
    onHost(ref.hostname),
  );

  const contexts =
    data.repository.pullRequest.commits.nodes[0]?.commit.statusCheckRollup
      ?.contexts.nodes ?? [];

  const found = contexts
    .filter((context) => options.required !== true || context.isRequired)
    .map((context): Check => {
      const state =
        context.context === undefined
          ? context.status === "COMPLETED"
            ? (context.conclusion ?? "")
            : (context.status ?? "")
          : (context.state ?? "");

      return {
        name: context.context ?? context.name ?? "",
        state,
        bucket: bucketOf(state),
        link: context.targetUrl ?? context.detailsUrl ?? null,
        workflow: context.checkSuite?.workflowRun?.workflow.name ?? null,
      };
    });

  const exitCode = Match.value(found).pipe(
    Match.when(
      (all) =>
        all.some(
          (check) => check.bucket === "fail" || check.bucket === "cancel",
        ),
      () => 1 as const,
    ),
    Match.when(
      (all) => all.some((check) => check.bucket === "pending"),
      () => 8 as const,
    ),
    Match.orElse(() => 0 as const),
  );

  return ChecksResult.make({
    checks: found,
    status: Match.value(exitCode).pipe(
      Match.when(1, () => "failure" as const),
      Match.when(8, () => "pending" as const),
      Match.orElse(() => "success" as const),
    ),
    exitCode,
  });
});

/** Input for {@link get}. */
export interface GetInput<F extends ReadonlyArray<Field>> {
  /** Number or URL. */
  readonly selector: number | string;
  /** [HOST/]OWNER/REPO. Optional when the selector is a URL. */
  readonly repository?: string;
  readonly fields: F;
}

/** View one pull request, decoding exactly the selected fields. */
export const get = Effect.fn("PullRequest.get")(function* <
  const F extends ReadonlyArray<Field>,
>(input: GetInput<F>) {
  const ref = yield* resolveReference(input.selector, input.repository);

  const data = yield* Graphql.query(
    `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${graphqlSelection(pullRequestFields, input.fields)}}}}`,
    { owner: ref.owner, name: ref.name, number: ref.number },
    PullData,
    onHost(ref.hostname),
  );

  return yield* decodeNode(input.fields, data.repository.pullRequest);
});

/** Input for {@link query}. */
export interface QueryInput<F extends ReadonlyArray<Field>> {
  /** [HOST/]OWNER/REPO. */
  readonly repository: string;
  readonly fields: F;
  readonly state?: "open" | "closed" | "merged" | "all";
  readonly limit?: number;
  readonly base?: string;
  readonly head?: string;
  /** GitHub search qualifiers and text, added to the repository scope. */
  readonly search?: string;
}

/** List pull requests, decoding exactly the selected fields. Defaults to 30 open pull requests, newest first. */
export const query = Effect.fn("PullRequest.query")(function* <
  const F extends ReadonlyArray<Field>,
>(input: QueryInput<F>) {
  const state = input.state ?? "open";

  const terms = [
    ...(state === "all" ? [] : [`is:${state}`]),
    ...(input.base === undefined ? [] : [`base:${input.base}`]),
    ...(input.head === undefined ? [] : [`head:${input.head}`]),
    ...(input.search === undefined ? [] : [input.search]),
    ...(input.search?.includes("sort:") ? [] : ["sort:created-desc"]),
  ];

  return yield* searchPulls(
    input.repository,
    input.fields,
    terms,
    input.limit ?? 30,
  );
});

/** Input for {@link create}. */
export interface CreateInput {
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly title: string;
  readonly body: string;
  readonly assignees?: ReadonlyArray<string>;
  readonly draft?: boolean;
  /** Image or video files to upload into the body, as `<file>` or `<file>#<alt text>`. */
  readonly attachments?: ReadonlyArray<string>;
}

/** Open a pull request and return its URL, with the head commit GitHub opened it at. */
export const create = Effect.fn("PullRequest.create")(function* (
  input: CreateInput,
) {
  const body = yield* Attachment.attachOne(input.body, input.attachments, {
    repo: input.repository,
  });

  const pull = yield* Api.json(
    repoRequest(input.repository, "pulls", {
      method: "POST",
      body: {
        title: input.title,
        head: input.head,
        base: input.base,
        body,
        draft: input.draft ?? false,
      },
    }),
    Schema.Struct({
      number: Schema.Int,
      html_url: Schema.String,
      head: Schema.optionalKey(Schema.Struct({ sha: Schema.String })),
    }),
  );

  if (input.assignees !== undefined && input.assignees.length > 0)
    yield* Api.empty(
      repoRequest(input.repository, `issues/${pull.number}/assignees`, {
        method: "POST",
        body: { assignees: [...input.assignees] },
      }),
    );

  return {
    url: pull.html_url,
    ...(pull.head !== undefined && { head: pull.head }),
  };
});

/** Input for {@link edit}. */
export interface EditInput {
  readonly repository: string;
  readonly title?: string;
  readonly body?: string;
  readonly addAssignees?: ReadonlyArray<string>;
  readonly addLabels?: ReadonlyArray<string>;
  readonly removeLabels?: ReadonlyArray<string>;
  /** Image or video files to upload, appended to the body unless it references them. */
  readonly attachments?: ReadonlyArray<string>;
}

/** Change a pull request's title, body, assignees or labels. */
export const edit = Effect.fn("PullRequest.edit")(function* (
  selector: number | string,
  input: EditInput,
) {
  const ref = yield* resolveReference(selector, input.repository);
  const attaching = (input.attachments?.length ?? 0) > 0;

  const text =
    input.body ??
    (attaching ? ((yield* pullRequest(ref)).body ?? "") : undefined);

  const body =
    text === undefined
      ? undefined
      : yield* Attachment.attachOne(text, input.attachments, {
          repo: ref.repo,
        });

  if (input.title !== undefined || body !== undefined)
    yield* Api.empty(
      repoRequest(ref.repo, numbered(ref, "pulls"), {
        method: "PATCH",
        body: {
          ...(input.title !== undefined && { title: input.title }),
          ...(body !== undefined && { body }),
        },
      }),
    );

  if (input.addAssignees !== undefined && input.addAssignees.length > 0)
    yield* Api.empty(
      repoRequest(ref.repo, `issues/${ref.number}/assignees`, {
        method: "POST",
        body: { assignees: [...input.addAssignees] },
      }),
    );

  if (input.addLabels !== undefined && input.addLabels.length > 0)
    yield* Api.empty(
      repoRequest(ref.repo, `issues/${ref.number}/labels`, {
        method: "POST",
        body: { labels: [...input.addLabels] },
      }),
    );

  for (const label of input.removeLabels ?? [])
    yield* Api.empty(
      repoRequest(
        ref.repo,
        `issues/${ref.number}/labels/${encodeURIComponent(label)}`,
        { method: "DELETE" },
      ),
    );
});

/** Input for {@link merge}. */
export interface MergeInput {
  readonly repository: string;
  readonly method: "merge" | "squash" | "rebase";
  /** Enable auto-merge instead of merging now. */
  readonly auto?: boolean;
}

/** Merge a pull request, or enable auto-merge with `auto`. */
export const merge = Effect.fn("PullRequest.merge")(function* (
  selector: number | string,
  input: MergeInput,
) {
  const ref = yield* resolveReference(selector, input.repository);

  if (input.auto === true) {
    const pull = yield* pullRequest(ref);

    yield* mutate(
      ref,
      "mutation($id:ID!,$method:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method}){clientMutationId}}",
      { id: pull.node_id, method: input.method.toUpperCase() },
    );

    return;
  }

  yield* Api.empty(
    repoRequest(ref.repo, `pulls/${ref.number}/merge`, {
      method: "PUT",
      body: { merge_method: input.method },
    }),
  );
});

/** Input for {@link close}. */
export interface CloseInput extends Options {
  /** Leave a closing comment. */
  readonly comment?: string;
  /** Delete the head branch on GitHub. */
  readonly deleteBranch?: boolean;
}

/** Close a pull request without merging it. */
export const close = Effect.fn("PullRequest.close")(function* (
  selector: number | string,
  input: CloseInput,
) {
  const ref = yield* resolveReference(selector, input.repository);

  const pull =
    input.deleteBranch === true ? yield* pullRequest(ref) : undefined;

  if (input.comment !== undefined)
    yield* Api.empty(
      repoRequest(ref.repo, `issues/${ref.number}/comments`, {
        method: "POST",
        body: { body: input.comment },
      }),
    );

  yield* Api.empty(
    repoRequest(ref.repo, numbered(ref, "pulls"), {
      method: "PATCH",
      body: { state: "closed" },
    }),
  );

  if (pull?.head.repo != null) {
    const prefix = ref.hostname === undefined ? "" : `${ref.hostname}/`;
    const branch = pull.head.ref.split("/").map(encodeURIComponent).join("/");

    yield* Api.empty(
      repoRequest(
        `${prefix}${pull.head.repo.full_name}`,
        `git/refs/heads/${branch}`,
        { method: "DELETE" },
      ),
    );
  }
});

/** Reopen a closed pull request, optionally with a comment. */
export const reopen = Effect.fn("PullRequest.reopen")(function* (
  selector: number | string,
  input: Options & { readonly comment?: string },
) {
  const ref = yield* resolveReference(selector, input.repository);

  yield* Api.empty(
    repoRequest(ref.repo, numbered(ref, "pulls"), {
      method: "PATCH",
      body: { state: "open" },
    }),
  );

  if (input.comment !== undefined)
    yield* Api.empty(
      repoRequest(ref.repo, `issues/${ref.number}/comments`, {
        method: "POST",
        body: { body: input.comment },
      }),
    );
});

/** Mark a draft pull request ready for review, or turn it back into a draft with `undo`. */
export const ready = Effect.fn("PullRequest.ready")(function* (
  selector: number | string,
  input: Options & { readonly undo?: boolean },
) {
  const ref = yield* resolveReference(selector, input.repository);
  const pull = yield* pullRequest(ref);

  yield* mutate(
    ref,
    input.undo === true
      ? "mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){clientMutationId}}"
      : "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){clientMutationId}}",
    { id: pull.node_id },
  );
});

/** Input for {@link comment}. */
export interface CommentInput {
  readonly repository: string;
  readonly body: string;
  /** Image or video files to upload into the body, as `<file>` or `<file>#<alt text>`. */
  readonly attachments?: ReadonlyArray<string>;
}

/** Add a comment to a pull request. */
export const comment = Effect.fn("PullRequest.comment")(function* (
  selector: number | string,
  input: CommentInput,
) {
  const ref = yield* resolveReference(selector, input.repository);

  const body = yield* Attachment.attachOne(input.body, input.attachments, {
    repo: ref.repo,
  });

  yield* Api.empty(
    repoRequest(ref.repo, `issues/${ref.number}/comments`, {
      method: "POST",
      body: { body },
    }),
  );
});

/** Turn off auto-merge for a pull request. */
export const disableAutoMerge = Effect.fn("PullRequest.disableAutoMerge")(
  function* (selector: number | string, input: Options) {
    const ref = yield* resolveReference(selector, input.repository);
    const pull = yield* pullRequest(ref);

    yield* mutate(
      ref,
      "mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}",
      { id: pull.node_id },
    );
  },
);

/** The pull request's unified diff, verbatim. */
export const diff = Effect.fn("PullRequest.diff")(function* (
  selector: number | string,
  options: Options,
) {
  const ref = yield* resolveReference(selector, options.repository);

  return yield* Api.text(
    repoRequest(ref.repo, numbered(ref, "pulls"), {
      method: "GET",
      headers: { accept: "application/vnd.github.diff" },
    }),
  );
});

/** Why a conversation is locked. */
export type LockReason = "off_topic" | "resolved" | "spam" | "too_heated";

const lockReasons: Readonly<Record<LockReason, string>> = {
  off_topic: "off-topic",
  resolved: "resolved",
  spam: "spam",
  too_heated: "too heated",
};

/** Lock a pull request's conversation, optionally with a reason. */
export const lock = Effect.fn("PullRequest.lock")(function* (
  selector: number | string,
  input: { readonly repository: string; readonly reason?: LockReason },
) {
  const ref = yield* resolveReference(selector, input.repository);

  yield* Api.empty(
    repoRequest(ref.repo, `issues/${ref.number}/lock`, {
      method: "PUT",
      ...(input.reason !== undefined && {
        body: { lock_reason: lockReasons[input.reason] },
      }),
    }),
  );
});

/** Unlock a pull request's conversation. */
export const unlock = Effect.fn("PullRequest.unlock")(function* (
  selector: number | string,
  input: { readonly repository: string },
) {
  const ref = yield* resolveReference(selector, input.repository);

  yield* Api.empty(
    repoRequest(ref.repo, `issues/${ref.number}/lock`, { method: "DELETE" }),
  );
});

/** Input for {@link revert}. */
export interface RevertInput {
  readonly repository: string;
  readonly title?: string;
  readonly body?: string;
  readonly draft?: boolean;
}

/** Open a pull request that reverts a merged one, and return its URL. */
export const revert = Effect.fn("PullRequest.revert")(function* (
  selector: number | string,
  input: RevertInput,
) {
  const ref = yield* resolveReference(selector, input.repository);
  const pull = yield* pullRequest(ref);

  const data = yield* Graphql.query(
    "mutation($id:ID!,$title:String,$body:String,$draft:Boolean){revertPullRequest(input:{pullRequestId:$id,title:$title,body:$body,draft:$draft}){revertPullRequest{url}}}",
    {
      id: pull.node_id,
      ...(input.title !== undefined && { title: input.title }),
      ...(input.body !== undefined && { body: input.body }),
      ...(input.draft !== undefined && { draft: input.draft }),
    },
    Schema.Struct({
      revertPullRequest: Schema.Struct({
        revertPullRequest: Schema.Struct({ url: Schema.String }),
      }),
    }),
    onHost(ref.hostname),
  );

  return { url: data.revertPullRequest.revertPullRequest.url };
});

/** Input for {@link review}. */
export interface ReviewInput {
  readonly repository: string;
  readonly event: "approve" | "request-changes" | "comment";
  /** GitHub requires a body for `request-changes` and `comment`. */
  readonly body?: string;
}

const reviewEvents = {
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
  comment: "COMMENT",
} as const satisfies Record<ReviewInput["event"], string>;

/** Add an approving, change-requesting or commenting review to a pull request. */
export const review = Effect.fn("PullRequest.review")(function* (
  selector: number | string,
  input: ReviewInput,
) {
  const ref = yield* resolveReference(selector, input.repository);

  yield* Api.empty(
    repoRequest(ref.repo, `pulls/${ref.number}/reviews`, {
      method: "POST",
      body: {
        event: reviewEvents[input.event],
        ...(input.body !== undefined && { body: input.body }),
      },
    }),
  );
});

/** The pull requests relevant to the current user in a repository. */
export const StatusResult = Schema.Struct({
  /** Never set: the API has no current branch. */
  currentBranch: Schema.optionalKey(Schema.NullOr(Summary)),
  createdBy: Schema.Array(Summary),
  needsReview: Schema.Array(Summary),
});

export interface StatusResult extends Schema.Schema.Type<typeof StatusResult> {}

/** Open pull requests the current user created or is asked to review in a repository. */
export const status = Effect.fn("PullRequest.status")(function* (
  input: Options,
) {
  const [createdBy, needsReview] = yield* Effect.all([
    searchPulls(
      input.repository,
      summaryFields,
      ["is:open", "author:@me", "sort:created-desc"],
      30,
    ),
    searchPulls(
      input.repository,
      summaryFields,
      ["is:open", "review-requested:@me", "sort:created-desc"],
      30,
    ),
  ]);

  return StatusResult.make({ createdBy, needsReview });
});

/** Update a pull request's branch from its base branch, by merge or rebase. */
export const updateBranch = Effect.fn("PullRequest.updateBranch")(function* (
  selector: number | string,
  input: {
    readonly repository: string;
    /** Defaults to a merge commit. */
    readonly method?: "merge" | "rebase";
  },
) {
  const ref = yield* resolveReference(selector, input.repository);
  const pull = yield* pullRequest(ref);

  yield* mutate(
    ref,
    "mutation($id:ID!,$method:PullRequestBranchUpdateMethod!){updatePullRequestBranch(input:{pullRequestId:$id,updateMethod:$method}){clientMutationId}}",
    {
      id: pull.node_id,
      method: input.method === "rebase" ? "REBASE" : "MERGE",
    },
  );
});
