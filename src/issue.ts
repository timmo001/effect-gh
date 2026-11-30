import { Effect, Schema, Struct } from "effect";
import * as Api from "./api.js";
import { attachOne } from "./attachment.js";
import { GitHubDecodeError, GitHubInvalidOptionsError } from "./errors.js";
import { flattenConnections, graphqlSelection, issueFields } from "./fields.js";
import * as Graphql from "./graphql.js";
import {
  collectPages,
  connection,
  decodeOptions,
  GraphqlActor,
  Milestone,
  onHost,
  positiveInteger,
  repoRequest,
  repository,
  resolveReference,
  splitRepository,
  type ResolvedReference,
} from "./internal.js";

export const IssueSummary = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED"]),
  updatedAt: Schema.String,
});

export interface IssueSummary extends Schema.Schema.Type<typeof IssueSummary> {}

export const Issue = Schema.Struct({
  ...IssueSummary.fields,
  body: Schema.String,
});

export interface Issue extends Schema.Schema.Type<typeof Issue> {}

export interface ViewOptions {
  /** [HOST/]OWNER/REPO. Optional only when the issue is given as a URL. */
  readonly repo?: string;
}

export interface ListOptions {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** Defaults to open. */
  readonly state?: "open" | "closed" | "all";
  /** Maximum issues to fetch, 30 by default; not an unbounded list. */
  readonly limit?: number;
  /** Only issues with all of these labels. */
  readonly labels?: ReadonlyArray<string>;
  readonly assignee?: string;
  /** GitHub issue search syntax, added to the filters. */
  readonly search?: string;
  /** Only issues of this issue type, by name. */
  readonly type?: string;
}

const RestIssue = Schema.Struct({
  id: Schema.Int,
  node_id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  updated_at: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const issueRef = (target: ResolvedReference, rest = "") =>
  `issues/${target.number}${rest === "" ? "" : `/${rest}`}`;

const resolve = (issue: number | string, repo: string | undefined) =>
  resolveReference(issue, repo);

/** View an issue by number or URL, including its body. */
export const view = Effect.fn("Issue.view")(function* (
  issue: number | string,
  options: ViewOptions = {},
) {
  const target = yield* resolve(issue, options.repo);

  const found = yield* Api.json(
    repoRequest(target.repo, issueRef(target), { method: "GET" }),
    RestIssue,
  );

  return {
    number: found.number,
    title: found.title,
    url: found.html_url,
    state: found.state === "open" ? "OPEN" : "CLOSED",
    updatedAt: found.updated_at,
    body: found.body ?? "",
  } satisfies Issue;
});

const Login = Schema.Struct({ login: Schema.String });

/** A parent, sub-issue or blocking issue, which may be in another repository. */
export const LinkedIssue = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  state: Schema.String,
});

export interface LinkedIssue extends Schema.Schema.Type<typeof LinkedIssue> {}

const linkedIssues = Schema.Struct({
  nodes: Schema.Array(LinkedIssue),
  totalCount: Schema.Int,
});

/** Every `gh issue --json` field the typed reads can select. */
export const Fields = Schema.Struct({
  ...Issue.fields,
  id: Schema.String,
  createdAt: Schema.String,
  closed: Schema.Boolean,
  closedAt: Schema.NullOr(Schema.String),
  stateReason: Schema.NullOr(Schema.String),
  author: GraphqlActor,
  assignees: Schema.Array(Login),
  milestone: Schema.NullOr(Milestone),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  comments: Schema.Array(
    Schema.Struct({
      author: Login,
      body: Schema.String,
      createdAt: Schema.String,
    }),
  ),
  issueType: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.String,
      color: Schema.String,
    }),
  ),
  parent: Schema.NullOr(LinkedIssue),
  subIssues: linkedIssues,
  subIssuesSummary: Schema.Struct({
    total: Schema.Int,
    completed: Schema.Int,
    percentCompleted: Schema.Finite,
  }),
  blockedBy: linkedIssues,
  blocking: linkedIssues,
});

export interface Fields extends Schema.Schema.Type<typeof Fields> {}

export type Field = keyof typeof Fields.fields;

/** The selected fields of an issue. */
export type Selected<F extends ReadonlyArray<Field>> = Pick<Fields, F[number]>;

const selection = <const F extends ReadonlyArray<Field>>(fields: F) =>
  Fields.mapFields(Struct.pick(fields));

const decodeNodes = <S extends Schema.Constraint>(
  schema: S,
  value: Schema.Json | undefined,
) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError((cause) => new GitHubDecodeError({ cause })),
  );

/** View one issue, decoding exactly the selected fields. */
export const get = Effect.fn("Issue.get")(function* <
  const F extends ReadonlyArray<Field>,
>(issue: number | string, input: ViewOptions & { readonly fields: F }) {
  const target = yield* resolve(issue, input.repo);

  const data = yield* Graphql.query(
    `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){${graphqlSelection(issueFields, input.fields)}}}}`,
    { owner: target.owner, name: target.name, number: target.number },
    Schema.Struct({
      repository: Schema.Struct({ issue: Schema.Json }),
    }),
    onHost(target.hostname),
  );

  return yield* decodeNodes(
    selection(input.fields),
    flattenConnections(issueFields, input.fields, data.repository.issue),
  );
});

const stateFilter = {
  open: ["OPEN"],
  closed: ["CLOSED"],
  all: null,
} as const;

const quoted = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** List issues, decoding exactly the selected fields. Newest first, 30 by default. */
export const query = Effect.fn("Issue.query")(function* <
  const F extends ReadonlyArray<Field>,
>(input: ListOptions & { readonly fields: F }) {
  const options = yield* decodeOptions(
    Schema.Struct({
      repo: repository,
      limit: Schema.optionalKey(positiveInteger),
    }),
    {
      repo: input.repo,
      ...(input.limit !== undefined && { limit: input.limit }),
    },
  );

  const { owner, name, hostname } = splitRepository(options.repo);
  const host = onHost(hostname);
  const limit = options.limit ?? 30;
  const first = Math.min(limit, 100);
  const state = input.state ?? "open";
  const selected = graphqlSelection(issueFields, input.fields);
  const useSearch = input.search !== undefined || input.type !== undefined;

  const login =
    input.assignee === "@me" && !useSearch
      ? (yield* Graphql.query(
          "query{viewer{login}}",
          {},
          Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }),
          host,
        )).viewer.login
      : input.assignee;

  const search = [
    `repo:${owner}/${name}`,
    "is:issue",
    "sort:created-desc",
    ...(state === "all" ? [] : [`is:${state}`]),
    ...(input.labels ?? []).map((label) => `label:${quoted(label)}`),
    ...(input.assignee === undefined ? [] : [`assignee:${input.assignee}`]),
    ...(input.type === undefined ? [] : [`type:${quoted(input.type)}`]),
    ...(input.search === undefined ? [] : [input.search]),
  ].join(" ");

  const nodes = yield* collectPages(
    (after) =>
      useSearch
        ? Graphql.query(
            `query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){nodes{... on Issue{${selected}}} pageInfo{hasNextPage endCursor}}}`,
            { q: search, first, after },
            Schema.Struct({ search: connection(Schema.Json) }),
            host,
          ).pipe(Effect.map((data) => data.search))
        : Graphql.query(
            `query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[IssueState!],$labels:[String!],$assignee:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:$states,labels:$labels,filterBy:{assignee:$assignee},orderBy:{field:CREATED_AT,direction:DESC}){nodes{${selected}} pageInfo{hasNextPage endCursor}}}}`,
            {
              owner,
              name,
              first,
              after,
              states: stateFilter[state],
              labels:
                input.labels === undefined || input.labels.length === 0
                  ? null
                  : [...input.labels],
              assignee: login ?? null,
            },
            Schema.Struct({
              repository: Schema.Struct({ issues: connection(Schema.Json) }),
            }),
            host,
          ).pipe(Effect.map((data) => data.repository.issues)),
    limit,
  );

  return yield* decodeNodes(
    Schema.Array(selection(input.fields)),
    nodes.map((node) => flattenConnections(issueFields, input.fields, node)),
  );
});

const summaryFields = [
  "number",
  "title",
  "url",
  "state",
  "updatedAt",
] as const satisfies ReadonlyArray<Field>;

/** Fetch a bounded list, open and newest first unless overridden. */
export const list = Effect.fn("Issue.list")(function* (input: ListOptions) {
  return yield* query({ ...input, fields: summaryFields });
});

/** An issue number or URL. */
type IssueReference = number | string;

/**
 * Image or video files to upload, as `<file>` or `<file>#<alt text>`. Each
 * one is uploaded and swapped in for its local path in the text, or added to
 * the end of it.
 */
export interface AttachmentInput {
  readonly attachments?: ReadonlyArray<string>;
}

const identify = Effect.fn("Issue.identify")(function* (
  target: Pick<ResolvedReference, "repo" | "number">,
) {
  return yield* Api.json(
    repoRequest(target.repo, `issues/${target.number}`, { method: "GET" }),
    Schema.Struct({ id: Schema.Int, node_id: Schema.String }),
  );
});

const addSubIssue = (
  parent: ResolvedReference,
  childId: number,
  replaceParent = false,
) =>
  Api.empty(
    repoRequest(parent.repo, issueRef(parent, "sub_issues"), {
      method: "POST",
      body: {
        sub_issue_id: childId,
        ...(replaceParent && { replace_parent: true }),
      },
    }),
  );

const removeSubIssue = (parent: ResolvedReference, childId: number) =>
  Api.empty(
    repoRequest(parent.repo, issueRef(parent, "sub_issue"), {
      method: "DELETE",
      body: { sub_issue_id: childId },
    }),
  );

const addBlockedBy = (target: ResolvedReference, blockerId: number) =>
  Api.empty(
    repoRequest(target.repo, issueRef(target, "dependencies/blocked_by"), {
      method: "POST",
      body: { issue_id: blockerId },
    }),
  );

const removeBlockedBy = (target: ResolvedReference, blockerId: number) =>
  Api.empty(
    repoRequest(
      target.repo,
      issueRef(target, `dependencies/blocked_by/${blockerId}`),
      { method: "DELETE" },
    ),
  );

const resolveAll = (
  references: ReadonlyArray<IssueReference> | undefined,
  repo: string,
) => Effect.forEach(references ?? [], (reference) => resolve(reference, repo));

const idsOf = (targets: ReadonlyArray<ResolvedReference>) =>
  Effect.forEach(targets, (target) =>
    identify(target).pipe(Effect.map((found) => ({ target, id: found.id }))),
  );

/** Input for {@link create}. */
export interface CreateInput extends AttachmentInput {
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: ReadonlyArray<string>;
  /** Issue type by name, such as `Bug`. */
  readonly type?: string;
  /** Make the new issue a sub-issue of this one. */
  readonly parent?: IssueReference;
  readonly blockedBy?: ReadonlyArray<IssueReference>;
  readonly blocking?: ReadonlyArray<IssueReference>;
}

/** Open an issue and return its URL. */
export const create = Effect.fn("Issue.create")(function* (input: CreateInput) {
  const parent =
    input.parent === undefined
      ? undefined
      : yield* resolve(input.parent, input.repo);

  const blockedBy = yield* resolveAll(input.blockedBy, input.repo);
  const blocking = yield* resolveAll(input.blocking, input.repo);
  const body = yield* attachOne(input.body, input.attachments, input);

  const created = yield* Api.json(
    repoRequest(input.repo, "issues", {
      method: "POST",
      body: {
        title: input.title,
        body,
        ...(input.labels !== undefined && { labels: [...input.labels] }),
        ...(input.type !== undefined && { type: input.type }),
      },
    }),
    RestIssue,
  );

  if (parent !== undefined) yield* addSubIssue(parent, created.id);

  if (blockedBy.length > 0) {
    const self = yield* resolve(created.number, input.repo);

    for (const blocker of yield* idsOf(blockedBy))
      yield* addBlockedBy(self, blocker.id);
  }

  for (const blocked of blocking) yield* addBlockedBy(blocked, created.id);

  return { url: created.html_url };
});

/** Input for {@link edit}. */
export interface EditInput extends AttachmentInput {
  readonly repo: string;
  readonly title?: string;
  readonly body?: string;
  readonly addLabels?: ReadonlyArray<string>;
  readonly removeLabels?: ReadonlyArray<string>;
  /** Issue type by name, such as `Bug`. */
  readonly type?: string;
  readonly removeType?: boolean;
  readonly parent?: IssueReference;
  readonly removeParent?: boolean;
  readonly addSubIssues?: ReadonlyArray<IssueReference>;
  readonly removeSubIssues?: ReadonlyArray<IssueReference>;
  readonly addBlockedBy?: ReadonlyArray<IssueReference>;
  readonly removeBlockedBy?: ReadonlyArray<IssueReference>;
  readonly addBlocking?: ReadonlyArray<IssueReference>;
  readonly removeBlocking?: ReadonlyArray<IssueReference>;
}

const ParentIssue = Schema.Struct({
  id: Schema.Int,
  number: Schema.Int,
  repository_url: Schema.String,
});

/** Change an issue's title, body, labels, type or relationships. */
export const edit = Effect.fn("Issue.edit")(function* (
  issue: number | string,
  input: EditInput,
) {
  const target = yield* resolve(issue, input.repo);

  const body =
    input.body === undefined
      ? undefined
      : yield* attachOne(input.body, input.attachments, target);

  const type = input.removeType ? null : input.type;

  if (input.title !== undefined || body !== undefined || type !== undefined)
    yield* Api.empty(
      repoRequest(target.repo, issueRef(target), {
        method: "PATCH",
        body: {
          ...(input.title !== undefined && { title: input.title }),
          ...(body !== undefined && { body }),
          ...(type !== undefined && { type }),
        },
      }),
    );

  if (input.addLabels !== undefined && input.addLabels.length > 0)
    yield* Api.empty(
      repoRequest(target.repo, issueRef(target, "labels"), {
        method: "POST",
        body: { labels: [...input.addLabels] },
      }),
    );

  for (const label of input.removeLabels ?? [])
    yield* Api.empty(
      repoRequest(
        target.repo,
        issueRef(target, `labels/${encodeURIComponent(label)}`),
        { method: "DELETE" },
      ),
    );

  const relationships =
    [
      input.parent,
      input.addSubIssues,
      input.removeSubIssues,
      input.addBlockedBy,
      input.removeBlockedBy,
      input.addBlocking,
      input.removeBlocking,
    ].some((value) => value !== undefined) || input.removeParent === true;

  if (!relationships) return;

  const self = (yield* identify(target)).id;

  if (input.parent !== undefined)
    yield* addSubIssue(yield* resolve(input.parent, input.repo), self, true);

  if (input.removeParent) {
    const current = yield* Api.json(
      repoRequest(target.repo, issueRef(target, "parent"), { method: "GET" }),
      ParentIssue,
    );

    const { hostname } = splitRepository(target.repo);
    const [owner = "", name = ""] = current.repository_url.split("/").slice(-2);

    yield* removeSubIssue(
      {
        owner,
        name,
        number: current.number,
        repo:
          hostname === undefined
            ? `${owner}/${name}`
            : `${hostname}/${owner}/${name}`,
        ...(hostname !== undefined && { hostname }),
      },
      self,
    );
  }

  for (const child of yield* idsOf(
    yield* resolveAll(input.addSubIssues, input.repo),
  ))
    yield* addSubIssue(target, child.id);

  for (const child of yield* idsOf(
    yield* resolveAll(input.removeSubIssues, input.repo),
  ))
    yield* removeSubIssue(target, child.id);

  for (const blocker of yield* idsOf(
    yield* resolveAll(input.addBlockedBy, input.repo),
  ))
    yield* addBlockedBy(target, blocker.id);

  for (const blocker of yield* idsOf(
    yield* resolveAll(input.removeBlockedBy, input.repo),
  ))
    yield* removeBlockedBy(target, blocker.id);

  for (const blocked of yield* resolveAll(input.addBlocking, input.repo))
    yield* addBlockedBy(blocked, self);

  for (const blocked of yield* resolveAll(input.removeBlocking, input.repo))
    yield* removeBlockedBy(blocked, self);
});

const postComment = (target: ResolvedReference, body: string) =>
  Api.empty(
    repoRequest(target.repo, issueRef(target, "comments"), {
      method: "POST",
      body: { body },
    }),
  );

/** Add a comment to an issue. */
export const comment = Effect.fn("Issue.comment")(function* (
  issue: number | string,
  input: AttachmentInput & { readonly repo: string; readonly body: string },
) {
  const target = yield* resolve(issue, input.repo);
  const body = yield* attachOne(input.body, input.attachments, target);

  yield* postComment(target, body);
});

/** Input for {@link close}. */
export interface CloseInput {
  readonly repo: string;
  /** Leave a closing comment. */
  readonly comment?: string;
  readonly reason?: "completed" | "not planned" | "duplicate";
  /** Close as a duplicate of this issue, by number or URL. */
  readonly duplicateOf?: IssueReference;
}

/** Close an issue, optionally with a comment, a reason or the issue it duplicates. */
export const close = Effect.fn("Issue.close")(function* (
  issue: number | string,
  input: CloseInput,
) {
  const target = yield* resolve(issue, input.repo);

  const duplicate =
    input.duplicateOf === undefined
      ? undefined
      : yield* identify(yield* resolve(input.duplicateOf, input.repo));

  if (input.comment !== undefined) yield* postComment(target, input.comment);

  const reason =
    duplicate === undefined
      ? input.reason === "not planned"
        ? "not_planned"
        : input.reason
      : "duplicate";

  yield* Api.empty(
    repoRequest(target.repo, issueRef(target), {
      method: "PATCH",
      body: {
        state: "closed",
        ...(reason !== undefined && { state_reason: reason }),
        ...(duplicate !== undefined && { duplicate_issue_id: duplicate.id }),
      },
    }),
  );
});

/** Reopen an issue, optionally with a comment. */
export const reopen = Effect.fn("Issue.reopen")(function* (
  issue: number | string,
  input: { readonly repo: string; readonly comment?: string },
) {
  const target = yield* resolve(issue, input.repo);

  if (input.comment !== undefined) yield* postComment(target, input.comment);

  yield* Api.empty(
    repoRequest(target.repo, issueRef(target), {
      method: "PATCH",
      body: { state: "open" },
    }),
  );
});

const mutate = Effect.fn("Issue.mutate")(function* (
  mutation: string,
  target: ResolvedReference,
  variables: Graphql.Variables = {},
) {
  const { node_id } = yield* identify(target);

  return yield* Graphql.query(
    mutation,
    { id: node_id, ...variables },
    Schema.UndefinedOr(Schema.Json),
    onHost(target.hostname),
  );
});

/** Delete an issue without prompting. This cannot be undone. */
export const remove = Effect.fn("Issue.remove")(function* (
  issue: number | string,
  input: { readonly repo: string },
) {
  yield* mutate(
    "mutation($id:ID!){deleteIssue(input:{issueId:$id}){clientMutationId}}",
    yield* resolve(issue, input.repo),
  );
});

/** Why a conversation is locked. */
export type LockReason = "off_topic" | "resolved" | "spam" | "too_heated";

const lockReasons = {
  off_topic: "off-topic",
  resolved: "resolved",
  spam: "spam",
  too_heated: "too heated",
} as const satisfies Record<LockReason, string>;

/** Lock an issue's conversation, optionally with a reason. */
export const lock = Effect.fn("Issue.lock")(function* (
  issue: number | string,
  input: { readonly repo: string; readonly reason?: LockReason },
) {
  const target = yield* resolve(issue, input.repo);

  yield* Api.empty(
    repoRequest(target.repo, issueRef(target, "lock"), {
      method: "PUT",
      ...(input.reason !== undefined && {
        body: { lock_reason: lockReasons[input.reason] },
      }),
    }),
  );
});

/** Unlock an issue's conversation. */
export const unlock = Effect.fn("Issue.unlock")(function* (
  issue: number | string,
  input: { readonly repo: string },
) {
  const target = yield* resolve(issue, input.repo);

  yield* Api.empty(
    repoRequest(target.repo, issueRef(target, "lock"), { method: "DELETE" }),
  );
});

/** Pin an issue to its repository. */
export const pin = Effect.fn("Issue.pin")(function* (
  issue: number | string,
  input: { readonly repo: string },
) {
  yield* mutate(
    "mutation($id:ID!){pinIssue(input:{issueId:$id}){clientMutationId}}",
    yield* resolve(issue, input.repo),
  );
});

/** Unpin an issue from its repository. */
export const unpin = Effect.fn("Issue.unpin")(function* (
  issue: number | string,
  input: { readonly repo: string },
) {
  yield* mutate(
    "mutation($id:ID!){unpinIssue(input:{issueId:$id}){clientMutationId}}",
    yield* resolve(issue, input.repo),
  );
});

/** Transfer an issue to another repository, and return the new issue's URL. */
export const transfer = Effect.fn("Issue.transfer")(function* (
  issue: number | string,
  input: {
    readonly repo: string;
    /** `[HOST/]OWNER/REPO` or its URL. */
    readonly destination: string;
  },
) {
  const target = yield* resolve(issue, input.repo);

  const destination = yield* decodeOptions(
    repository,
    input.destination
      .replace(/^https?:\/\/(?:github\.com\/)?/, "")
      .replace(/\/+$/, ""),
  );

  const { node_id } = yield* Api.json(
    repoRequest(destination, "", { method: "GET" }),
    Schema.Struct({ node_id: Schema.String }),
  );

  const data = yield* mutate(
    "mutation($id:ID!,$repo:ID!){transferIssue(input:{issueId:$id,repositoryId:$repo}){issue{url}}}",
    target,
    { repo: node_id },
  );

  const result = yield* decodeNodes(
    Schema.Struct({
      transferIssue: Schema.Struct({
        issue: Schema.Struct({ url: Schema.String }),
      }),
    }),
    data,
  );

  return { url: result.transferIssue.issue.url };
});

/** A branch linked to an issue. */
export interface LinkedBranch {
  readonly name: string;
  readonly url: string;
}

/** List the branches linked to an issue. Empty when there are none. */
export const linkedBranches = Effect.fn("Issue.linkedBranches")(function* (
  issue: number | string,
  options: ViewOptions = {},
) {
  const target = yield* resolve(issue, options.repo);

  const data = yield* Graphql.query(
    "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){linkedBranches(first:100){nodes{ref{name repository{url}}}}}}}",
    { owner: target.owner, name: target.name, number: target.number },
    Schema.Struct({
      repository: Schema.Struct({
        issue: Schema.Struct({
          linkedBranches: Schema.Struct({
            nodes: Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  ref: Schema.NullOr(
                    Schema.Struct({
                      name: Schema.String,
                      repository: Schema.Struct({ url: Schema.String }),
                    }),
                  ),
                }),
              ),
            ),
          }),
        }),
      }),
    }),
    onHost(target.hostname),
  );

  return data.repository.issue.linkedBranches.nodes.flatMap(
    (node): ReadonlyArray<LinkedBranch> =>
      node?.ref == null
        ? []
        : [
            {
              name: node.ref.name,
              url: `${node.ref.repository.url}/tree/${node.ref.name}`,
            },
          ],
  );
});

/** Input for {@link develop}. */
export interface DevelopInput {
  readonly repo?: string;
  /** Remote branch to create the new branch from; the repository's default otherwise. */
  readonly base?: string;
  /** Name of the new branch; the issue number and a slug of its title otherwise. */
  readonly name?: string;
  /** Repository to create the branch in, when not the issue's. */
  readonly branchRepo?: string;
}

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");

const Tip = Schema.optionalKey(
  Schema.NullOr(
    Schema.Struct({
      target: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
    }),
  ),
);

/** Create a branch linked to an issue, and return its URL. */
export const develop = Effect.fn("Issue.develop")(function* (
  issue: number | string,
  input: DevelopInput = {},
) {
  const target = yield* resolve(issue, input.repo);
  const branchRepo = input.branchRepo ?? target.repo;
  const branch = splitRepository(branchRepo);

  const data = yield* Graphql.query(
    `query($owner:String!,$name:String!,$number:Int!,$branchOwner:String!,$branchName:String!${input.base === undefined ? "" : ",$ref:String!"}){repository(owner:$owner,name:$name){issue(number:$number){id title}} branch:repository(owner:$branchOwner,name:$branchName){id url ${input.base === undefined ? "defaultBranchRef{target{oid}}" : "ref(qualifiedName:$ref){target{oid}}"}}}`,
    {
      owner: target.owner,
      name: target.name,
      number: target.number,
      branchOwner: branch.owner,
      branchName: branch.name,
      ...(input.base !== undefined && { ref: `refs/heads/${input.base}` }),
    },
    Schema.Struct({
      repository: Schema.Struct({
        issue: Schema.Struct({ id: Schema.String, title: Schema.String }),
      }),
      branch: Schema.Struct({
        id: Schema.String,
        url: Schema.String,
        ref: Tip,
        defaultBranchRef: Tip,
      }),
    }),
    onHost(target.hostname),
  );

  const oid = (data.branch.ref ?? data.branch.defaultBranchRef)?.target?.oid;

  if (oid === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(`No base branch found in ${branchRepo}`),
    });

  const name =
    input.name ?? `${target.number}-${slug(data.repository.issue.title)}`;

  yield* Graphql.query(
    "mutation($issue:ID!,$oid:GitObjectID!,$name:String!,$repo:ID!){createLinkedBranch(input:{issueId:$issue,oid:$oid,name:$name,repositoryId:$repo}){clientMutationId}}",
    {
      issue: data.repository.issue.id,
      oid,
      name,
      repo: data.branch.id,
    },
    Schema.Unknown,
    onHost(target.hostname),
  );

  return { url: `${data.branch.url}/tree/${name}` };
});

/** An issue in {@link status}. */
export const StatusIssue = Schema.Struct({
  ...IssueSummary.fields,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
});

export interface StatusIssue extends Schema.Schema.Type<typeof StatusIssue> {}

/** The issues relevant to the current user in a repository. */
export const Status = Schema.Struct({
  createdBy: Schema.Array(StatusIssue),
  assigned: Schema.Array(StatusIssue),
  mentioned: Schema.Array(StatusIssue),
});

export interface Status extends Schema.Schema.Type<typeof Status> {}

const statusFields = [
  ...summaryFields,
  "labels",
] as const satisfies ReadonlyArray<Field>;

/** Open issues the current user created, is assigned or is mentioned in. */
export const status = Effect.fn("Issue.status")(function* (options: {
  readonly repo: string;
}) {
  const { repo } = yield* decodeOptions(
    Schema.Struct({ repo: repository }),
    options,
  );

  const { owner, name, hostname } = splitRepository(repo);
  const selected = graphqlSelection(issueFields, statusFields);

  const group = (alias: string, qualifier: string) =>
    `${alias}:search(query:"repo:${owner}/${name} is:issue is:open ${qualifier}:@me sort:updated-desc",type:ISSUE,first:100){nodes{... on Issue{${selected}}}}`;

  const Nodes = Schema.Struct({ nodes: Schema.Array(Schema.Json) });

  const data = yield* Graphql.query(
    `query{${group("createdBy", "author")} ${group("assigned", "assignee")} ${group("mentioned", "mentions")}}`,
    {},
    Schema.Struct({ createdBy: Nodes, assigned: Nodes, mentioned: Nodes }),
    onHost(hostname),
  );

  const flatten = (nodes: ReadonlyArray<Schema.Json>) =>
    nodes.map((node) => flattenConnections(issueFields, statusFields, node));

  return yield* decodeNodes(Status, {
    createdBy: flatten(data.createdBy.nodes),
    assigned: flatten(data.assigned.nodes),
    mentioned: flatten(data.mentioned.nodes),
  });
});
