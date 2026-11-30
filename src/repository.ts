import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import * as Graphql from "./graphql.js";
import type { GitHub } from "./http.js";
import {
  collectPages,
  connection,
  repoRequest,
  splitRepository,
} from "./internal.js";

export const Repository = Schema.Struct({
  nameWithOwner: Schema.String,
  url: Schema.String,
  defaultBranchRef: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  isPrivate: Schema.Boolean,
});

export interface Repository extends Schema.Schema.Type<typeof Repository> {}

const RestRepository = Schema.Struct({
  full_name: Schema.String,
  html_url: Schema.String,
  default_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  private: Schema.Boolean,
  forks_count: Schema.optionalKey(Schema.Int),
  parent: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  ),
});

const fetchRepository = (repo: string) =>
  Api.json(repoRequest(repo, "", { method: "GET" }), RestRepository);

const invalid = (message: string) =>
  new GitHubInvalidOptionsError({ cause: new Error(message) });

const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** View [HOST/]OWNER/REPO. */
export const view = Effect.fn("Repository.view")(function* (
  repo: string,
): Effect.fn.Return<Repository, GitHubError, GitHub> {
  const found = yield* fetchRepository(repo);

  return {
    nameWithOwner: found.full_name,
    url: found.html_url,
    defaultBranchRef:
      found.default_branch == null ? null : { name: found.default_branch },
    isPrivate: found.private,
  };
});

/** Input for {@link readFile} and {@link readDir}. */
export interface ReadInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  readonly path: string;
  /** Branch, tag or commit; the default branch without it. */
  readonly ref?: string;
}

const contentsRequest = (input: Omit<ReadInput, "path"> & { path?: string }) =>
  repoRequest(
    input.repo,
    input.path === undefined || input.path === ""
      ? "contents"
      : `contents/${encodePath(input.path)}`,
    {
      method: "GET",
      ...(input.ref !== undefined && { query: { ref: input.ref } }),
    },
  );

/** Read a text file without cloning. The contents API serves files up to 100 MB raw. */
export const readFile = Effect.fn("Repository.readFile")(function* (
  input: ReadInput,
): Effect.fn.Return<string, GitHubError, GitHub> {
  const request = contentsRequest(input);

  return yield* Api.text({
    ...request,
    headers: { accept: "application/vnd.github.raw+json" },
  });
});

/** One entry of a directory listing from {@link readDir}. */
export const DirectoryEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.Literals(["file", "dir", "symlink", "submodule", "unknown"]),
  size: Schema.Int,
  gitSHA: Schema.String,
  /** Octal Git file mode, such as `100644`. Derived from the type, so executables read as `100644`. */
  modeOctal: Schema.String,
});

export interface DirectoryEntry extends Schema.Schema.Type<
  typeof DirectoryEntry
> {}

const RestEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  type: Schema.String,
  size: Schema.Int,
  sha: Schema.String,
});

const entryTypes = {
  file: "100644",
  dir: "040000",
  symlink: "120000",
  submodule: "160000",
} as const;

const toEntry = (entry: typeof RestEntry.Type): DirectoryEntry => {
  const type =
    entry.type === "file" ||
    entry.type === "dir" ||
    entry.type === "symlink" ||
    entry.type === "submodule"
      ? entry.type
      : "unknown";

  return {
    name: entry.name,
    path: entry.path,
    type,
    size: entry.size,
    gitSHA: entry.sha,
    modeOctal: type === "unknown" ? "000000" : entryTypes[type],
  };
};

/** List a directory without cloning, or the root when `path` is omitted. */
export const readDir = Effect.fn("Repository.readDir")(function* (
  input: Omit<ReadInput, "path"> & { readonly path?: string },
): Effect.fn.Return<ReadonlyArray<DirectoryEntry>, GitHubError, GitHub> {
  const entries = yield* Api.json(
    contentsRequest(input),
    Schema.Array(RestEntry),
  );

  return entries.map(toEntry);
});

/** Input for {@link create}. */
export interface CreateInput {
  /** `[OWNER/]REPO`. */
  readonly name: string;
  readonly visibility: "public" | "private" | "internal";
  readonly description?: string;
  readonly homepage?: string;
  /** Add a README file to the new repository. */
  readonly addReadme?: boolean;
  /** `.gitignore` template name. */
  readonly gitignore?: string;
  /** Licence key or SPDX ID. */
  readonly license?: string;
  readonly disableIssues?: boolean;
  readonly disableWiki?: boolean;
  /** Create the repository from this template repository, `[HOST/]OWNER/REPO`. Only the description, visibility and `includeAllBranches` carry over. */
  readonly template?: string;
  /** Include all branches from the template repository. */
  readonly includeAllBranches?: boolean;
  /** The organisation team slug to grant access. Needs an organisation owner. */
  readonly team?: string;
}

const Owner = Schema.Struct({ type: Schema.String });
const Team = Schema.Struct({ id: Schema.Int });

/** Create a repository and return its URL. */
export const create = Effect.fn("Repository.create")(function* (
  input: CreateInput,
): Effect.fn.Return<{ readonly url: string }, GitHubError, GitHub> {
  const parts = input.name.split("/");
  const name = parts.at(-1) ?? "";
  const owner = parts.length > 1 ? parts[0] : undefined;

  if (input.template !== undefined) {
    const generated = yield* Api.json(
      repoRequest(input.template, "generate", {
        method: "POST",
        body: {
          name,
          ...(owner !== undefined && { owner }),
          ...(input.description !== undefined && {
            description: input.description,
          }),
          ...(input.includeAllBranches !== undefined && {
            include_all_branches: input.includeAllBranches,
          }),
          private: input.visibility !== "public",
        },
      }),
      Schema.Struct({ html_url: Schema.String }),
    );

    return { url: generated.html_url };
  }

  const organisation =
    owner !== undefined &&
    (yield* Api.json(
      { endpoint: `users/${encodeURIComponent(owner)}`, method: "GET" },
      Owner,
    )).type === "Organization";

  const teamId =
    organisation && input.team !== undefined
      ? (yield* Api.json(
          {
            endpoint: `orgs/${encodeURIComponent(owner)}/teams/${encodeURIComponent(input.team)}`,
            method: "GET",
          },
          Team,
        )).id
      : undefined;

  const created = yield* Api.json(
    {
      endpoint: organisation
        ? `orgs/${encodeURIComponent(owner)}/repos`
        : "user/repos",
      method: "POST",
      body: {
        name,
        private: input.visibility !== "public",
        ...(organisation &&
          input.visibility === "internal" && { visibility: "internal" }),
        ...(input.description !== undefined && {
          description: input.description,
        }),
        ...(input.homepage !== undefined && { homepage: input.homepage }),
        ...(input.addReadme && { auto_init: true }),
        ...(input.gitignore !== undefined && {
          gitignore_template: input.gitignore,
        }),
        ...(input.license !== undefined && { license_template: input.license }),
        ...(input.disableIssues && { has_issues: false }),
        ...(input.disableWiki && { has_wiki: false }),
        ...(teamId !== undefined && { team_id: teamId }),
      },
    },
    Schema.Struct({ html_url: Schema.String }),
  );

  return { url: created.html_url };
});

/**
 * Delete a repository. The token needs the `delete_repo` scope. Deleting a
 * private or internal repository that has forks fails unless
 * `acceptCascadingDeletionOfPrivateForks` is set, since it deletes them too.
 */
export const remove = Effect.fn("Repository.remove")(function* (input: {
  readonly repo: string;
  readonly acceptCascadingDeletionOfPrivateForks?: boolean;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  if (!input.acceptCascadingDeletionOfPrivateForks) {
    const found = yield* fetchRepository(input.repo);

    if (found.private && (found.forks_count ?? 0) > 0)
      return yield* invalid(
        `${found.full_name} is not public and has forks, which deleting it deletes too. Set acceptCascadingDeletionOfPrivateForks to continue.`,
      );
  }

  yield* Api.empty(repoRequest(input.repo, "", { method: "DELETE" }));
});

/** Input for {@link edit}. */
export interface EditInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly defaultBranch?: string;
  readonly visibility?: "public" | "private" | "internal";
  readonly addTopics?: ReadonlyArray<string>;
  readonly removeTopics?: ReadonlyArray<string>;
  readonly squashMergeCommitMessage?:
    "default" | "pr-title" | "pr-title-commits" | "pr-title-description";
  /** Each of these turns the setting on with `true` and off with `false`. */
  readonly allowForking?: boolean;
  readonly allowUpdateBranch?: boolean;
  readonly deleteBranchOnMerge?: boolean;
  readonly enableAdvancedSecurity?: boolean;
  readonly enableAutoMerge?: boolean;
  readonly enableDiscussions?: boolean;
  readonly enableIssues?: boolean;
  readonly enableMergeCommit?: boolean;
  readonly enableProjects?: boolean;
  readonly enableRebaseMerge?: boolean;
  readonly enableSecretScanning?: boolean;
  readonly enableSecretScanningPushProtection?: boolean;
  readonly enableSquashMerge?: boolean;
  readonly enableWiki?: boolean;
  /** Make the repository available as a template repository. */
  readonly template?: boolean;
}

const squashMessages = {
  default: ["COMMIT_OR_PR_TITLE", "COMMIT_MESSAGES"],
  "pr-title": ["PR_TITLE", "BLANK"],
  "pr-title-commits": ["PR_TITLE", "COMMIT_MESSAGES"],
  "pr-title-description": ["PR_TITLE", "PR_BODY"],
} as const;

const status = (enabled: boolean) => ({
  status: enabled ? "enabled" : "disabled",
});

const editBody = (input: EditInput) => {
  const squash =
    input.squashMergeCommitMessage === undefined
      ? undefined
      : squashMessages[input.squashMergeCommitMessage];

  const security = {
    ...(input.enableAdvancedSecurity !== undefined && {
      advanced_security: status(input.enableAdvancedSecurity),
    }),
    ...(input.enableSecretScanning !== undefined && {
      secret_scanning: status(input.enableSecretScanning),
    }),
    ...(input.enableSecretScanningPushProtection !== undefined && {
      secret_scanning_push_protection: status(
        input.enableSecretScanningPushProtection,
      ),
    }),
  };

  return {
    ...(input.description !== undefined && { description: input.description }),
    ...(input.homepage !== undefined && { homepage: input.homepage }),
    ...(input.defaultBranch !== undefined && {
      default_branch: input.defaultBranch,
    }),
    ...(input.visibility !== undefined && { visibility: input.visibility }),
    ...(squash !== undefined && {
      squash_merge_commit_title: squash[0],
      squash_merge_commit_message: squash[1],
    }),
    ...(input.allowForking !== undefined && {
      allow_forking: input.allowForking,
    }),
    ...(input.allowUpdateBranch !== undefined && {
      allow_update_branch: input.allowUpdateBranch,
    }),
    ...(input.deleteBranchOnMerge !== undefined && {
      delete_branch_on_merge: input.deleteBranchOnMerge,
    }),
    ...(input.enableAutoMerge !== undefined && {
      allow_auto_merge: input.enableAutoMerge,
    }),
    ...(input.enableDiscussions !== undefined && {
      has_discussions: input.enableDiscussions,
    }),
    ...(input.enableIssues !== undefined && { has_issues: input.enableIssues }),
    ...(input.enableMergeCommit !== undefined && {
      allow_merge_commit: input.enableMergeCommit,
    }),
    ...(input.enableProjects !== undefined && {
      has_projects: input.enableProjects,
    }),
    ...(input.enableRebaseMerge !== undefined && {
      allow_rebase_merge: input.enableRebaseMerge,
    }),
    ...(input.enableSquashMerge !== undefined && {
      allow_squash_merge: input.enableSquashMerge,
    }),
    ...(input.enableWiki !== undefined && { has_wiki: input.enableWiki }),
    ...(input.template !== undefined && { is_template: input.template }),
    ...(Object.keys(security).length > 0 && {
      security_and_analysis: security,
    }),
  };
};

const Topics = Schema.Struct({ names: Schema.Array(Schema.String) });

/** Change a repository's settings; only the settings given are touched. */
export const edit = Effect.fn("Repository.edit")(function* (
  input: EditInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const body = editBody(input);

  if (Object.keys(body).length > 0)
    yield* Api.empty(repoRequest(input.repo, "", { method: "PATCH", body }));

  if (input.addTopics === undefined && input.removeTopics === undefined) return;

  const current = yield* Api.json(
    repoRequest(input.repo, "topics", { method: "GET" }),
    Topics,
  );

  const removed = new Set(input.removeTopics ?? []);

  const names = [
    ...new Set([...current.names, ...(input.addTopics ?? [])]),
  ].filter((topic) => !removed.has(topic));

  yield* Api.empty(
    repoRequest(input.repo, "topics", { method: "PUT", body: { names } }),
  );
});

/** Input for {@link fork}. */
export interface ForkInput {
  /** [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** Create the fork in this organisation. */
  readonly org?: string;
  readonly forkName?: string;
  readonly defaultBranchOnly?: boolean;
}

/** Fork a repository. GitHub creates the fork in the background. */
export const fork = Effect.fn("Repository.fork")(function* (
  input: ForkInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, "forks", {
      method: "POST",
      body: {
        ...(input.org !== undefined && { organization: input.org }),
        ...(input.forkName !== undefined && { name: input.forkName }),
        ...(input.defaultBranchOnly && { default_branch_only: true }),
      },
    }),
  );
});

/** A repository as `gh repo list --json` returned it. */
export const ListItem = Schema.Struct({
  name: Schema.String,
  nameWithOwner: Schema.String,
  description: Schema.String,
  url: Schema.String,
  /** `PUBLIC`, `PRIVATE` or `INTERNAL`. */
  visibility: Schema.String,
  isPrivate: Schema.Boolean,
  isFork: Schema.Boolean,
  isArchived: Schema.Boolean,
  updatedAt: Schema.String,
});

export interface ListItem extends Schema.Schema.Type<typeof ListItem> {}

/** Input for {@link list}. */
export interface ListInput {
  /** A user or organisation; the authenticated user without it. */
  readonly owner?: string;
  /** At most this many repositories, 30 by default. */
  readonly limit?: number;
  readonly visibility?: "public" | "private" | "internal";
  /** Only forks (`true`) or only non-forks (`false`). */
  readonly fork?: boolean;
  /** Only archived (`true`) or only non-archived (`false`) repositories. */
  readonly archived?: boolean;
  readonly language?: string;
  readonly topics?: ReadonlyArray<string>;
}

const ListNode = Schema.Struct({
  name: Schema.String,
  nameWithOwner: Schema.String,
  description: Schema.NullOr(Schema.String),
  url: Schema.String,
  visibility: Schema.String,
  isPrivate: Schema.Boolean,
  isFork: Schema.Boolean,
  isArchived: Schema.Boolean,
  updatedAt: Schema.String,
  primaryLanguage: Schema.NullOr(Schema.Struct({ name: Schema.String })),
  repositoryTopics: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({ topic: Schema.Struct({ name: Schema.String }) }),
    ),
  }),
});

const ListOwner = Schema.NullOr(
  Schema.Struct({ repositories: connection(ListNode) }),
);

const ListData = Schema.Struct({
  repositoryOwner: Schema.optionalKey(ListOwner),
  viewer: Schema.optionalKey(ListOwner),
});

const listDocument = (owner: string | undefined) => `
query${owner === undefined ? "($after: String, $isFork: Boolean)" : "($login: String!, $after: String, $isFork: Boolean)"} {
  ${owner === undefined ? "viewer" : "repositoryOwner(login: $login)"} {
    repositories(first: 100, after: $after, isFork: $isFork, ownerAffiliations: OWNER, orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes {
        name
        nameWithOwner
        description
        url
        visibility
        isPrivate
        isFork
        isArchived
        updatedAt
        primaryLanguage { name }
        repositoryTopics(first: 100) { nodes { topic { name } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/** List the repositories a user or organisation owns, most recently pushed first. */
export const list = Effect.fn("Repository.list")(function* (
  input: ListInput = {},
): Effect.fn.Return<ReadonlyArray<ListItem>, GitHubError, GitHub> {
  const language = input.language?.toLowerCase();
  const document = listDocument(input.owner);

  const wanted = (node: typeof ListNode.Type) =>
    (input.visibility === undefined ||
      node.visibility.toLowerCase() === input.visibility) &&
    (input.archived === undefined || node.isArchived === input.archived) &&
    (language === undefined ||
      node.primaryLanguage?.name.toLowerCase() === language) &&
    (input.topics ?? []).every((topic) =>
      node.repositoryTopics.nodes.some((entry) => entry.topic.name === topic),
    );

  const nodes = yield* collectPages(
    (after) =>
      Graphql.query(
        document,
        {
          after,
          isFork: input.fork ?? null,
          ...(input.owner !== undefined && { login: input.owner }),
        },
        ListData,
      ).pipe(
        Effect.map((data) => {
          const owner = data.viewer ?? data.repositoryOwner;

          return owner == null
            ? {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }
            : {
                nodes: owner.repositories.nodes.filter(wanted),
                pageInfo: owner.repositories.pageInfo,
              };
        }),
      ),
    input.limit ?? 30,
  );

  return nodes.map(
    ({ primaryLanguage: _language, repositoryTopics: _topics, ...node }) => ({
      ...node,
      description: node.description ?? "",
    }),
  );
});

const setArchived = (repo: string, archived: boolean) =>
  Api.empty(repoRequest(repo, "", { method: "PATCH", body: { archived } }));

/** Archive a repository. */
export const archive = Effect.fn("Repository.archive")(function* (input: {
  readonly repo: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* setArchived(input.repo, true);
});

/** Unarchive a repository. */
export const unarchive = Effect.fn("Repository.unarchive")(function* (input: {
  readonly repo: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* setArchived(input.repo, false);
});

/** Rename a repository; `newName` has no owner. */
export const rename = Effect.fn("Repository.rename")(function* (input: {
  readonly repo: string;
  readonly newName: string;
}): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* Api.empty(
    repoRequest(input.repo, "", {
      method: "PATCH",
      body: { name: input.newName },
    }),
  );
});

/** Input for {@link sync}. */
export interface SyncInput {
  /** The destination, [HOST/]OWNER/REPO. */
  readonly repo: string;
  /** The source repository; the destination's parent without it. */
  readonly source?: string;
  /** The branch to sync; the default branch without it. */
  readonly branch?: string;
  /** Hard reset the destination branch instead of fast-forwarding. */
  readonly force?: boolean;
}

const Ref = Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) });

/** Sync a repository's branch from its parent or another repository. */
export const sync = Effect.fn("Repository.sync")(function* (
  input: SyncInput,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const destination = splitRepository(input.repo);

  const branch =
    input.branch ?? (yield* fetchRepository(input.repo)).default_branch;

  if (branch == null) return yield* invalid(`${input.repo} has no branches`);

  if (input.source === undefined && !input.force)
    return yield* Api.empty(
      repoRequest(input.repo, "merge-upstream", {
        method: "POST",
        body: { branch },
      }),
    );

  const source =
    input.source ?? (yield* fetchRepository(input.repo)).parent?.full_name;

  if (source === undefined)
    return yield* invalid(`${input.repo} has no parent to sync from`);

  const sourceRef = yield* Api.json(
    repoRequest(
      destination.hostname === undefined || source.split("/").length === 3
        ? source
        : `${destination.hostname}/${source}`,
      `git/ref/heads/${encodePath(branch)}`,
      { method: "GET" },
    ),
    Ref,
  );

  yield* Api.empty(
    repoRequest(input.repo, `git/refs/heads/${encodePath(branch)}`, {
      method: "PATCH",
      body: { sha: sourceRef.object.sha, force: input.force === true },
    }),
  );
});
