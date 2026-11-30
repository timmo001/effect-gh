import { Effect, Schema, Stream } from "effect";
import * as Api from "./api.js";

export const CodeResult = Schema.Struct({
  path: Schema.String,
  url: Schema.String,
  repository: Schema.Struct({ nameWithOwner: Schema.String }),
});

export interface CodeResult extends Schema.Schema.Type<typeof CodeResult> {}

const defaultLimit = 30;

const Page = <S extends Schema.Top>(item: S) =>
  Schema.Struct({ items: Schema.Array(item) });

interface SearchRequest {
  readonly endpoint: string;
  readonly q: ReadonlyArray<string>;
  readonly limit?: number | undefined;
  readonly sort?: string | undefined;
  readonly order?: string | undefined;
}

/** Page through a search endpoint until `limit` items, 30 by default, are collected. */
const search = <S extends Schema.Top>(request: SearchRequest, item: S) => {
  const limit = request.limit ?? defaultLimit;

  return Api.pageStream(
    {
      endpoint: request.endpoint,
      method: "GET",
      query: {
        q: request.q.join(" "),
        per_page: Math.min(limit, 100),
        ...(request.sort !== undefined && { sort: request.sort }),
        ...(request.order !== undefined && { order: request.order }),
      },
    },
    Page(item),
  ).pipe(
    Stream.map((page) => page.items),
    Stream.flattenIterable,
    Stream.take(limit),
    Stream.runCollect,
  );
};

const qualifier = (name: string, value: string) =>
  /\s/.test(value) ? `${name}:"${value}"` : `${name}:${value}`;

const RestCode = Schema.Struct({
  path: Schema.String,
  html_url: Schema.String,
  repository: Schema.Struct({ full_name: Schema.String }),
});

/** Input for {@link code}. */
export interface CodeInput {
  readonly query: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly filename?: string;
  /** Defaults to 30; the search API caps results at 1000. */
  readonly limit?: number;
}

/** Search code with GitHub's code search. */
export const code = Effect.fn("Search.code")(function* (input: CodeInput) {
  const items = yield* search(
    {
      endpoint: "search/code",
      limit: input.limit,
      q: [
        input.query,
        ...(input.owner === undefined ? [] : [qualifier("user", input.owner)]),
        ...(input.repo === undefined ? [] : [qualifier("repo", input.repo)]),
        ...(input.filename === undefined
          ? []
          : [qualifier("filename", input.filename)]),
      ],
    },
    RestCode,
  );

  return items.map((item): CodeResult => ({
    path: item.path,
    url: item.html_url,
    repository: { nameWithOwner: item.repository.full_name },
  }));
});

/** Filters shared by {@link commits}, {@link issues}, {@link prs} and {@link repos}. */
export interface SearchInput {
  readonly query?: string;
  /** Repository owners to search within. */
  readonly owner?: ReadonlyArray<string>;
  readonly visibility?: ReadonlyArray<"public" | "private" | "internal">;
  /** Defaults to 30; the search API caps results at 1000. */
  readonly limit?: number;
  readonly order?: "asc" | "desc";
}

const common = (input: SearchInput) => [
  ...(input.query === undefined ? [] : [input.query]),
  ...(input.owner ?? []).map((owner) => qualifier("user", owner)),
  ...(input.visibility ?? []).map((value) => `is:${value}`),
];

const User = Schema.Struct({ login: Schema.String });

export const CommitResult = Schema.Struct({
  sha: Schema.String,
  url: Schema.String,
  commit: Schema.Struct({
    message: Schema.String,
    author: Schema.Struct({ name: Schema.String, date: Schema.String }),
  }),
  author: Schema.NullOr(User),
  repository: Schema.Struct({
    fullName: Schema.String,
    isPrivate: Schema.Boolean,
  }),
});

export interface CommitResult extends Schema.Schema.Type<typeof CommitResult> {}

const RestCommit = Schema.Struct({
  sha: Schema.String,
  html_url: Schema.String,
  commit: CommitResult.fields.commit,
  author: Schema.NullOr(User),
  repository: Schema.Struct({
    full_name: Schema.String,
    private: Schema.Boolean,
  }),
});

/** Input for {@link commits}. */
export interface CommitsInput extends SearchInput {
  readonly repo?: string;
  readonly author?: string;
  readonly committer?: string;
  readonly hash?: string;
  readonly merge?: boolean;
  readonly sort?: "author-date" | "committer-date";
}

/** Search commits. */
export const commits = Effect.fn("Search.commits")(function* (
  input: CommitsInput = {},
) {
  const items = yield* search(
    {
      endpoint: "search/commits",
      limit: input.limit,
      sort: input.sort,
      order: input.order,
      q: [
        ...common(input),
        ...(input.repo === undefined ? [] : [qualifier("repo", input.repo)]),
        ...(input.author === undefined
          ? []
          : [qualifier("author", input.author)]),
        ...(input.committer === undefined
          ? []
          : [qualifier("committer", input.committer)]),
        ...(input.hash === undefined ? [] : [qualifier("hash", input.hash)]),
        ...(input.merge === true ? ["merge:true"] : []),
      ],
    },
    RestCommit,
  );

  return items.map((item): CommitResult => ({
    sha: item.sha,
    url: item.html_url,
    commit: item.commit,
    author: item.author,
    repository: {
      fullName: item.repository.full_name,
      isPrivate: item.repository.private,
    },
  }));
});

export const IssueResult = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  url: Schema.String,
  body: Schema.String,
  isPullRequest: Schema.Boolean,
  commentsCount: Schema.Int,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.String,
  author: User,
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  repository: Schema.Struct({ nameWithOwner: Schema.String }),
});

export interface IssueResult extends Schema.Schema.Type<typeof IssueResult> {}

export const PullRequestResult = Schema.Struct({
  ...IssueResult.fields,
  isDraft: Schema.Boolean,
});

export interface PullRequestResult extends Schema.Schema.Type<
  typeof PullRequestResult
> {}

const RestIssue = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  html_url: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pull_request: Schema.optionalKey(Schema.Unknown),
  draft: Schema.optionalKey(Schema.Boolean),
  comments: Schema.Int,
  created_at: Schema.String,
  updated_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  user: Schema.NullOr(User),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  repository_url: Schema.String,
});

const noClosedAt = "0001-01-01T00:00:00Z";

const toIssue = (item: typeof RestIssue.Type): typeof IssueResult.Type => ({
  number: item.number,
  title: item.title,
  state: item.state,
  url: item.html_url,
  body: item.body ?? "",
  isPullRequest: item.pull_request !== undefined,
  commentsCount: item.comments,
  createdAt: item.created_at,
  updatedAt: item.updated_at,
  closedAt: item.closed_at ?? noClosedAt,
  author: item.user ?? { login: "ghost" },
  labels: item.labels.map((label) => ({ name: label.name })),
  repository: {
    nameWithOwner: item.repository_url.replace(/^.*\/repos\//, ""),
  },
});

/** Filters shared by {@link issues} and {@link prs}. */
export interface ThreadSearchInput extends SearchInput {
  readonly repo?: string;
  readonly author?: string;
  readonly assignee?: string;
  readonly label?: ReadonlyArray<string>;
  readonly language?: string;
  readonly state?: "open" | "closed";
  readonly archived?: boolean;
  readonly sort?:
    "comments" | "created" | "interactions" | "reactions" | "updated";
}

const threadQualifiers = (input: ThreadSearchInput) => [
  ...common(input),
  ...(input.repo === undefined ? [] : [qualifier("repo", input.repo)]),
  ...(input.author === undefined ? [] : [qualifier("author", input.author)]),
  ...(input.assignee === undefined
    ? []
    : [qualifier("assignee", input.assignee)]),
  ...(input.label ?? []).map((label) => qualifier("label", label)),
  ...(input.language === undefined
    ? []
    : [qualifier("language", input.language)]),
  ...(input.state === undefined ? [] : [`state:${input.state}`]),
  ...(input.archived === undefined ? [] : [`archived:${input.archived}`]),
];

/** Input for {@link issues}. */
export interface IssuesInput extends ThreadSearchInput {
  /** Include pull requests in the results. */
  readonly includePrs?: boolean;
}

/** Search issues. */
export const issues = Effect.fn("Search.issues")(function* (
  input: IssuesInput = {},
) {
  const items = yield* search(
    {
      endpoint: "search/issues",
      limit: input.limit,
      sort: input.sort,
      order: input.order,
      q: [
        ...threadQualifiers(input),
        ...(input.includePrs === true ? [] : ["is:issue"]),
      ],
    },
    RestIssue,
  );

  return items.map(toIssue);
});

/** Input for {@link prs}. */
export interface PrsInput extends ThreadSearchInput {
  readonly draft?: boolean;
  readonly merged?: boolean;
  readonly base?: string;
  readonly head?: string;
  readonly review?: "none" | "required" | "approved" | "changes_requested";
  readonly checks?: "pending" | "success" | "failure";
}

/** Search pull requests. */
export const prs = Effect.fn("Search.prs")(function* (input: PrsInput = {}) {
  const items = yield* search(
    {
      endpoint: "search/issues",
      limit: input.limit,
      sort: input.sort,
      order: input.order,
      q: [
        ...threadQualifiers(input),
        "is:pr",
        ...(input.draft === undefined ? [] : [`draft:${input.draft}`]),
        ...(input.merged === undefined
          ? []
          : [input.merged ? "is:merged" : "is:unmerged"]),
        ...(input.base === undefined ? [] : [qualifier("base", input.base)]),
        ...(input.head === undefined ? [] : [qualifier("head", input.head)]),
        ...(input.review === undefined ? [] : [`review:${input.review}`]),
        ...(input.checks === undefined ? [] : [`status:${input.checks}`]),
      ],
    },
    RestIssue,
  );

  return items.map((item): PullRequestResult => ({
    ...toIssue(item),
    isDraft: item.draft ?? false,
  }));
});

export const RepositoryResult = Schema.Struct({
  fullName: Schema.String,
  name: Schema.String,
  description: Schema.String,
  url: Schema.String,
  language: Schema.String,
  stargazersCount: Schema.Int,
  forksCount: Schema.Int,
  openIssuesCount: Schema.Int,
  isArchived: Schema.Boolean,
  isFork: Schema.Boolean,
  isPrivate: Schema.Boolean,
  visibility: Schema.String,
  defaultBranch: Schema.String,
  pushedAt: Schema.String,
  updatedAt: Schema.String,
  owner: User,
});

export interface RepositoryResult extends Schema.Schema.Type<
  typeof RepositoryResult
> {}

const RestRepository = Schema.Struct({
  full_name: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  language: Schema.NullOr(Schema.String),
  stargazers_count: Schema.Int,
  forks_count: Schema.Int,
  open_issues_count: Schema.Int,
  archived: Schema.Boolean,
  fork: Schema.Boolean,
  private: Schema.Boolean,
  visibility: Schema.String,
  default_branch: Schema.String,
  pushed_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  owner: User,
});

/** Input for {@link repos}. */
export interface ReposInput extends SearchInput {
  readonly language?: string;
  readonly topic?: ReadonlyArray<string>;
  readonly license?: ReadonlyArray<string>;
  readonly archived?: boolean;
  readonly includeForks?: "false" | "true" | "only";
  readonly sort?: "forks" | "help-wanted-issues" | "stars" | "updated";
}

/** Search repositories. */
export const repos = Effect.fn("Search.repos")(function* (
  input: ReposInput = {},
) {
  const items = yield* search(
    {
      endpoint: "search/repositories",
      limit: input.limit,
      sort: input.sort,
      order: input.order,
      q: [
        ...common(input),
        ...(input.language === undefined
          ? []
          : [qualifier("language", input.language)]),
        ...(input.topic ?? []).map((topic) => qualifier("topic", topic)),
        ...(input.license ?? []).map((license) =>
          qualifier("license", license),
        ),
        ...(input.archived === undefined ? [] : [`archived:${input.archived}`]),
        ...(input.includeForks === undefined || input.includeForks === "false"
          ? []
          : [`fork:${input.includeForks}`]),
      ],
    },
    RestRepository,
  );

  return items.map((item): RepositoryResult => ({
    fullName: item.full_name,
    name: item.name,
    description: item.description ?? "",
    url: item.html_url,
    language: item.language ?? "",
    stargazersCount: item.stargazers_count,
    forksCount: item.forks_count,
    openIssuesCount: item.open_issues_count,
    isArchived: item.archived,
    isFork: item.fork,
    isPrivate: item.private,
    visibility: item.visibility,
    defaultBranch: item.default_branch,
    pushedAt: item.pushed_at ?? "",
    updatedAt: item.updated_at,
    owner: item.owner,
  }));
});
