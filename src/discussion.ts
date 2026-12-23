import { Effect, Schema } from "effect";
import * as Attachment from "./attachment.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import * as Graphql from "./graphql.js";
import {
  Author,
  collectPages,
  connection,
  decodeOptions,
  onHost,
  positiveInteger,
  repository,
  resolveReference,
  splitRepository,
} from "./internal.js";

export const Summary = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  author: Author,
  category: Schema.Struct({ name: Schema.String }),
  closed: Schema.Boolean,
  /** Null in categories that don't take answers. */
  isAnswered: Schema.NullOr(Schema.Boolean),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export interface Summary extends Schema.Schema.Type<typeof Summary> {}

export const Discussion = Schema.Struct({
  ...Summary.fields,
  body: Schema.String,
});

export interface Discussion extends Schema.Schema.Type<typeof Discussion> {}

export const Reply = Schema.Struct({
  id: Schema.String,
  databaseId: Schema.NullOr(Schema.Int),
  author: Author,
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.String,
});

export interface Reply extends Schema.Schema.Type<typeof Reply> {}

export const Comment = Schema.Struct({
  ...Reply.fields,
  isAnswer: Schema.Boolean,
  /** The first 100 replies. */
  replies: Schema.Array(Reply),
});

export interface Comment extends Schema.Schema.Type<typeof Comment> {}

const summaryFields =
  "id number title url author { login } category { name } closed isAnswered createdAt updatedAt";

const replyFields = "id databaseId author { login } body createdAt url";

const viewOptions = Schema.Struct({
  repo: repository,
  number: positiveInteger,
});

export interface ViewOptions extends Schema.Schema.Type<typeof viewOptions> {}

const viewDocument = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) { ${summaryFields} body }
  }
}`;

const viewResponse = Schema.Struct({
  repository: Schema.Struct({ discussion: Discussion }),
});

/** View a discussion, including its body. */
export const view = Effect.fn("Discussion.view")(function* (
  input: ViewOptions,
) {
  const query = yield* decodeOptions(viewOptions, input);
  const { owner, name, hostname } = splitRepository(query.repo);

  return (yield* Graphql.query(
    viewDocument,
    { owner, name, number: query.number },
    viewResponse,
    onHost(hostname),
  )).repository.discussion;
});

const listOptions = Schema.Struct({
  repo: repository,
  /** Defaults to open. */
  state: Schema.optionalKey(Schema.Literals(["open", "closed", "all"])),
  /** Defaults to 30. */
  limit: Schema.optionalKey(positiveInteger),
});

export interface ListOptions extends Schema.Schema.Type<typeof listOptions> {}

const listDocument = `query($owner: String!, $name: String!, $states: [DiscussionState!], $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: $first, after: $after, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { ${summaryFields} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const listResponse = Schema.Struct({
  repository: Schema.Struct({ discussions: connection(Summary) }),
});

/** List discussions, most recently updated first. */
export const list = Effect.fn("Discussion.list")(function* (
  input: ListOptions,
) {
  const query = yield* decodeOptions(listOptions, input);
  const { owner, name, hostname } = splitRepository(query.repo);
  const limit = query.limit ?? 30;
  const state = query.state ?? "open";

  return yield* collectPages(
    (after) =>
      Graphql.query(
        listDocument,
        {
          owner,
          name,
          states: state === "all" ? null : [state.toUpperCase()],
          first: Math.min(limit, 100),
          after,
        },
        listResponse,
        onHost(hostname),
      ).pipe(Effect.map((data) => data.repository.discussions)),
    limit,
  );
});

const commentsDocument = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      comments(first: 100, after: $after) {
        nodes {
          ${replyFields} isAnswer
          replies(first: 100) { nodes { ${replyFields} } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const commentsResponse = Schema.Struct({
  repository: Schema.Struct({
    discussion: Schema.Struct({
      comments: connection(
        Schema.Struct({
          ...Comment.fields,
          replies: Schema.Struct({ nodes: Schema.Array(Reply) }),
        }),
      ),
    }),
  }),
});

/** Every top-level comment on a discussion, oldest first, with its replies. */
export const comments = Effect.fn("Discussion.comments")(function* (
  input: ViewOptions,
) {
  const query = yield* decodeOptions(viewOptions, input);
  const { owner, name, hostname } = splitRepository(query.repo);

  const nodes = yield* collectPages((after) =>
    Graphql.query(
      commentsDocument,
      { owner, name, number: query.number, after },
      commentsResponse,
      onHost(hostname),
    ).pipe(Effect.map((data) => data.repository.discussion.comments)),
  );

  return nodes.map((node): Comment => ({
    ...node,
    replies: node.replies.nodes,
  }));
});

const attachments = Schema.optionalKey(Schema.Array(Schema.NonEmptyString));

const commentOptions = Schema.Struct({
  ...viewOptions.fields,
  body: Schema.NonEmptyString,
  /** Files to upload, as `<file>` or `<file>#<alt text>`; see `Attachment.attach`. */
  attachments,
});

export interface CommentOptions extends Schema.Schema.Type<
  typeof commentOptions
> {}

const idDocument = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { discussion(number: $number) { id } }
}`;

const IdResponse = Schema.Struct({
  repository: Schema.Struct({
    discussion: Schema.Struct({ id: Schema.String }),
  }),
});

const addCommentDocument = `mutation($discussionId: ID!, $body: String!, $replyToId: ID) {
  addDiscussionComment(input: { discussionId: $discussionId, body: $body, replyToId: $replyToId }) {
    comment { id url }
  }
}`;

const addCommentResponse = Schema.Struct({
  addDiscussionComment: Schema.Struct({
    comment: Schema.Struct({ id: Schema.String, url: Schema.String }),
  }),
});

/** Add a top-level comment to a discussion and return its node ID and URL. */
export const comment = Effect.fn("Discussion.comment")(function* (
  input: CommentOptions,
) {
  const query = yield* decodeOptions(commentOptions, input);
  const { owner, name, hostname } = splitRepository(query.repo);
  const host = onHost(hostname);

  const { discussion } = (yield* Graphql.query(
    idDocument,
    { owner, name, number: query.number },
    IdResponse,
    host,
  )).repository;

  const body = yield* Attachment.attachOne(query.body, query.attachments, {
    repo: query.repo,
  });

  return (yield* Graphql.query(
    addCommentDocument,
    { discussionId: discussion.id, body, replyToId: null },
    addCommentResponse,
    host,
  )).addDiscussionComment.comment;
});

const replyOptions = Schema.Struct({
  /** Node ID of the top-level discussion comment to reply to. */
  commentId: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  /** The layer's Enterprise Server host; leave out for github.com. */
  hostname: Schema.optionalKey(Schema.NonEmptyString),
  /** The discussion's repository; needed to upload `attachments`. */
  repo: Schema.optionalKey(repository),
  /** Files to upload, as `<file>` or `<file>#<alt text>`; see `Attachment.attach`. */
  attachments,
});

export interface ReplyOptions extends Schema.Schema.Type<typeof replyOptions> {}

const commentDiscussionDocument = `query($id: ID!) {
  node(id: $id) { ... on DiscussionComment { discussion { id } } }
}`;

/** Reply to a top-level discussion comment and return the reply's node ID and URL. */
export const reply = Effect.fn("Discussion.reply")(function* (
  input: ReplyOptions,
) {
  const query = yield* decodeOptions(replyOptions, input);
  const host = onHost(query.hostname);

  if (
    query.attachments !== undefined &&
    query.attachments.length > 0 &&
    query.repo === undefined
  )
    return yield* new GitHubInvalidOptionsError({
      cause: new Error("Uploading attachments needs the discussion's repo"),
    });

  const { node } = yield* Graphql.query(
    commentDiscussionDocument,
    { id: query.commentId },
    Schema.Struct({
      node: Schema.Struct({
        discussion: Schema.Struct({ id: Schema.String }),
      }),
    }),
    host,
  );

  const body =
    query.repo === undefined
      ? query.body
      : yield* Attachment.attachOne(query.body, query.attachments, {
          repo: query.repo,
        });

  return (yield* Graphql.query(
    addCommentDocument,
    {
      discussionId: node.discussion.id,
      body,
      replyToId: query.commentId,
    },
    addCommentResponse,
    host,
  )).addDiscussionComment.comment;
});

const categoriesDocument = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    discussionCategories(first: 100) { nodes { id name slug } }
  }
}`;

const categoriesResponse = Schema.Struct({
  repository: Schema.Struct({
    id: Schema.String,
    discussionCategories: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          slug: Schema.String,
        }),
      ),
    }),
  }),
});

const categoryOf = Effect.fn("Discussion.categoryOf")(function* (
  repo: string,
  category: string,
) {
  const { owner, name, hostname } = splitRepository(repo);

  const { repository: found } = yield* Graphql.query(
    categoriesDocument,
    { owner, name },
    categoriesResponse,
    onHost(hostname),
  );

  const wanted = category.toLowerCase();

  const match = found.discussionCategories.nodes.find(
    (node) => node.slug === category || node.name.toLowerCase() === wanted,
  );

  if (match === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error(`Discussion category not found: ${category}`),
    });

  return { repositoryId: found.id, categoryId: match.id };
});

const labelIds = Effect.fn("Discussion.labelIds")(function* (
  repo: string,
  labels: ReadonlyArray<string>,
) {
  const { owner, name, hostname } = splitRepository(repo);

  return yield* Effect.forEach(labels, (label) =>
    Graphql.query(
      `query($owner: String!, $name: String!, $label: String!) {
  repository(owner: $owner, name: $name) { label(name: $label) { id } }
}`,
      { owner, name, label },
      Schema.Struct({
        repository: Schema.Struct({
          label: Schema.NullOr(Schema.Struct({ id: Schema.String })),
        }),
      }),
      onHost(hostname),
    ).pipe(
      Effect.flatMap((data) =>
        data.repository.label === null
          ? Effect.fail(
              new GitHubInvalidOptionsError({
                cause: new Error(`Label not found: ${label}`),
              }),
            )
          : Effect.succeed(data.repository.label.id),
      ),
    ),
  );
});

const labelDocument = (
  mutation: string,
) => `mutation($labelableId: ID!, $labelIds: [ID!]!) {
  ${mutation}(input: { labelableId: $labelableId, labelIds: $labelIds }) { clientMutationId }
}`;

const setLabels = Effect.fn("Discussion.setLabels")(function* (
  repo: string,
  discussionId: string,
  mutation: "addLabelsToLabelable" | "removeLabelsFromLabelable",
  labels: ReadonlyArray<string> | undefined,
) {
  if (labels === undefined || labels.length === 0) return;

  yield* Graphql.query(
    labelDocument(mutation),
    { labelableId: discussionId, labelIds: yield* labelIds(repo, labels) },
    Schema.Unknown,
    onHost(splitRepository(repo).hostname),
  );
});

/** Input for {@link create}. */
export interface CreateInput {
  /** `[HOST/]OWNER/REPO`. */
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  /** Category name or slug. */
  readonly category: string;
  readonly labels?: ReadonlyArray<string>;
  /** Files to upload, as `<file>` or `<file>#<alt text>`; see `Attachment.attach`. */
  readonly attachments?: ReadonlyArray<string>;
}

const createDocument = `mutation($input: CreateDiscussionInput!) {
  createDiscussion(input: $input) { discussion { id url } }
}`;

/** Create a discussion and return its URL. */
export const create = Effect.fn("Discussion.create")(function* (
  input: CreateInput,
) {
  const { repositoryId, categoryId } = yield* categoryOf(
    input.repo,
    input.category,
  );

  const body = yield* Attachment.attachOne(input.body, input.attachments, {
    repo: input.repo,
  });

  const { createDiscussion } = yield* Graphql.query(
    createDocument,
    { input: { repositoryId, categoryId, title: input.title, body } },
    Schema.Struct({
      createDiscussion: Schema.Struct({
        discussion: Schema.Struct({ id: Schema.String, url: Schema.String }),
      }),
    }),
    onHost(splitRepository(input.repo).hostname),
  );

  yield* setLabels(
    input.repo,
    createDiscussion.discussion.id,
    "addLabelsToLabelable",
    input.labels,
  );

  return { url: createDiscussion.discussion.url };
});

/** Input for {@link edit}; set at least one of the changes. */
export interface EditInput {
  /** `[HOST/]OWNER/REPO`. Needed when `discussion` is a number. */
  readonly repo?: string;
  /** Discussion number or URL. */
  readonly discussion: string | number;
  readonly title?: string;
  readonly body?: string;
  readonly category?: string;
  readonly addLabels?: ReadonlyArray<string>;
  readonly removeLabels?: ReadonlyArray<string>;
  /** Files to upload into `body`, as `<file>` or `<file>#<alt text>`; see `Attachment.attach`. */
  readonly attachments?: ReadonlyArray<string>;
}

const updateDocument = `mutation($input: UpdateDiscussionInput!) {
  updateDiscussion(input: $input) { discussion { id } }
}`;

/** Edit a discussion. */
export const edit = Effect.fn("Discussion.edit")(function* (input: EditInput) {
  const target = yield* resolveReference(input.discussion, input.repo);
  const host = onHost(target.hostname);

  const { discussion } = (yield* Graphql.query(
    idDocument,
    { owner: target.owner, name: target.name, number: target.number },
    IdResponse,
    host,
  )).repository;

  const categoryId =
    input.category === undefined
      ? undefined
      : (yield* categoryOf(target.repo, input.category)).categoryId;

  const body =
    input.body === undefined
      ? undefined
      : yield* Attachment.attachOne(input.body, input.attachments, {
          repo: target.repo,
        });

  if (
    input.title !== undefined ||
    body !== undefined ||
    categoryId !== undefined
  )
    yield* Graphql.query(
      updateDocument,
      {
        input: {
          discussionId: discussion.id,
          ...(input.title !== undefined && { title: input.title }),
          ...(body !== undefined && { body }),
          ...(categoryId !== undefined && { categoryId }),
        },
      },
      Schema.Unknown,
      host,
    );

  yield* setLabels(
    target.repo,
    discussion.id,
    "addLabelsToLabelable",
    input.addLabels,
  );

  yield* setLabels(
    target.repo,
    discussion.id,
    "removeLabelsFromLabelable",
    input.removeLabels,
  );
});
