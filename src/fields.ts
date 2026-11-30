import { Option, Schema } from "effect";
import { actorSelection } from "./internal.js";

/**
 * How one gh `--json` field maps to GraphQL: the fragment to select, and
 * whether it is a connection whose `nodes` become the plain array gh returns.
 */
export interface FieldDefinition {
  readonly fragment: string;
  /** The field is selected as `name(first:100){nodes{...}}`; callers get the `nodes` array. */
  readonly flatten?: true;
}

export type FieldTable<K extends string> = {
  readonly [P in K]: FieldDefinition;
};

/** The GraphQL selection for gh field names, such as `author` to `author{login}`. */
export const graphqlSelection = <K extends string>(
  table: FieldTable<K>,
  fields: ReadonlyArray<K>,
) => fields.map((field) => table[field].fragment).join(" ");

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

/** Turn the selected connections of a GraphQL node into the arrays gh's JSON has. */
export const flattenConnections = <K extends string>(
  table: FieldTable<K>,
  fields: ReadonlyArray<K>,
  node: Schema.Json,
): Schema.Json =>
  Option.match(decodeJsonRecord(node), {
    onNone: () => node,
    onSome: (record) => ({
      ...record,
      ...Object.fromEntries(
        fields.flatMap((field) => {
          const value = Option.getOrUndefined(decodeJsonRecord(record[field]));

          return table[field].flatten === true && value !== undefined
            ? [[field, value["nodes"] ?? null]]
            : [];
        }),
      ),
    }),
  });

const linked = "id number title url state";
const author = `author${actorSelection}`;
const milestone = "milestone{number title description dueOn}";

/** gh's `issue` JSON fields as GraphQL `Issue` selections. */
export const issueFields = {
  id: { fragment: "id" },
  number: { fragment: "number" },
  title: { fragment: "title" },
  url: { fragment: "url" },
  state: { fragment: "state" },
  stateReason: { fragment: "stateReason" },
  closed: { fragment: "closed" },
  createdAt: { fragment: "createdAt" },
  updatedAt: { fragment: "updatedAt" },
  closedAt: { fragment: "closedAt" },
  body: { fragment: "body" },
  author: { fragment: author },
  assignees: { fragment: "assignees(first:100){nodes{login}}", flatten: true },
  milestone: { fragment: milestone },
  labels: { fragment: "labels(first:100){nodes{name}}", flatten: true },
  comments: {
    fragment: "comments(first:100){nodes{author{login} body createdAt}}",
    flatten: true,
  },
  issueType: { fragment: "issueType{id name description color}" },
  parent: { fragment: `parent{${linked}}` },
  subIssues: {
    fragment: `subIssues(first:100){nodes{${linked}} totalCount}`,
  },
  subIssuesSummary: {
    fragment: "subIssuesSummary{total completed percentCompleted}",
  },
  blockedBy: {
    fragment: `blockedBy(first:100){nodes{${linked}} totalCount}`,
  },
  blocking: {
    fragment: `blocking(first:100){nodes{${linked}} totalCount}`,
  },
} as const satisfies Record<string, FieldDefinition>;

/**
 * gh's `pr` JSON fields as GraphQL `PullRequest` selections. `commits` selects
 * the nested `commit` objects, which the pull request module unwraps.
 */
export const pullRequestFields = {
  id: { fragment: "id" },
  number: { fragment: "number" },
  title: { fragment: "title" },
  url: { fragment: "url" },
  state: { fragment: "state" },
  isDraft: { fragment: "isDraft" },
  closed: { fragment: "closed" },
  createdAt: { fragment: "createdAt" },
  updatedAt: { fragment: "updatedAt" },
  closedAt: { fragment: "closedAt" },
  headRefName: { fragment: "headRefName" },
  headRefOid: { fragment: "headRefOid" },
  baseRefName: { fragment: "baseRefName" },
  body: { fragment: "body" },
  author: { fragment: author },
  mergeStateStatus: { fragment: "mergeStateStatus" },
  mergeable: { fragment: "mergeable" },
  reviewDecision: { fragment: "reviewDecision" },
  isCrossRepository: { fragment: "isCrossRepository" },
  maintainerCanModify: { fragment: "maintainerCanModify" },
  additions: { fragment: "additions" },
  deletions: { fragment: "deletions" },
  changedFiles: { fragment: "changedFiles" },
  comments: {
    fragment: "comments(first:100){nodes{author{login} body createdAt}}",
    flatten: true,
  },
  reviews: {
    fragment: "reviews(first:100){nodes{author{login} state body submittedAt}}",
    flatten: true,
  },
  labels: { fragment: "labels(first:100){nodes{name}}", flatten: true },
  assignees: { fragment: "assignees(first:100){nodes{login}}", flatten: true },
  milestone: { fragment: milestone },
  files: {
    fragment: "files(first:100){nodes{path additions deletions changeType}}",
    flatten: true,
  },
  mergedAt: { fragment: "mergedAt" },
  mergedBy: { fragment: `mergedBy${actorSelection}` },
  mergeCommit: { fragment: "mergeCommit{oid}" },
  autoMergeRequest: { fragment: "autoMergeRequest{mergeMethod}" },
  commits: {
    fragment: "commits(first:100){nodes{commit{oid messageHeadline}}}",
    flatten: true,
  },
} as const satisfies Record<string, FieldDefinition>;
