import { Effect, Schema } from "effect";
import * as Graphql from "./graphql.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import { collectPages, type Page } from "./internal.js";

/** A project, as `gh project ... --format json` returned it. */
export const Project = Schema.Struct({
  number: Schema.Int,
  url: Schema.String,
  shortDescription: Schema.String,
  public: Schema.Boolean,
  closed: Schema.Boolean,
  title: Schema.String,
  id: Schema.String,
  readme: Schema.String,
  items: Schema.Struct({ totalCount: Schema.Int }),
  fields: Schema.Struct({ totalCount: Schema.Int }),
  owner: Schema.Struct({ type: Schema.String, login: Schema.String }),
});

export interface Project extends Schema.Schema.Type<typeof Project> {}

/** The result of {@link list}. */
export const Projects = Schema.Struct({
  projects: Schema.Array(Project),
  totalCount: Schema.Int,
});

export interface Projects extends Schema.Schema.Type<typeof Projects> {}

/** A project field, with its options for a single select field. */
export const Field = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The GraphQL type, such as `ProjectV2Field` or `ProjectV2SingleSelectField`. */
  type: Schema.String,
  options: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});

export interface Field extends Schema.Schema.Type<typeof Field> {}

/** The result of {@link fieldList}. */
export const Fields = Schema.Struct({
  fields: Schema.Array(Field),
  totalCount: Schema.Int,
});

export interface Fields extends Schema.Schema.Type<typeof Fields> {}

/** A project item as the item commands return it. Draft issues have no `url`. */
export const Item = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  body: Schema.String,
  /** `Issue`, `PullRequest` or `DraftIssue`. */
  type: Schema.String,
  url: Schema.optionalKey(Schema.String),
});

export interface Item extends Schema.Schema.Type<typeof Item> {}

/** The item {@link itemEdit} returns. A draft issue edit may omit the `id`. */
export const EditedItem = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  title: Schema.String,
  body: Schema.String,
  type: Schema.String,
  url: Schema.optionalKey(Schema.String),
});

export interface EditedItem extends Schema.Schema.Type<typeof EditedItem> {}

/** The content of an item in {@link itemList}. Its field values are not decoded. */
export const ItemContent = Schema.Struct({
  type: Schema.String,
  title: Schema.String,
  body: Schema.String,
  id: Schema.optionalKey(Schema.String),
  number: Schema.optionalKey(Schema.Int),
  repository: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
});

export interface ItemContent extends Schema.Schema.Type<typeof ItemContent> {}

/** An item as {@link itemList} returns it; a field value is not decoded. */
export const ListItem = Schema.Struct({
  id: Schema.String,
  content: Schema.NullOr(ItemContent),
});

export interface ListItem extends Schema.Schema.Type<typeof ListItem> {}

/** The result of {@link itemList}. */
export const ListItems = Schema.Struct({
  items: Schema.Array(ListItem),
  totalCount: Schema.Int,
});

export interface ListItems extends Schema.Schema.Type<typeof ListItems> {}

/** The project an operation selects. `owner` is a login, or `@me` for the current user. */
export interface Target {
  readonly number: number;
  readonly owner?: string;
}

const invalid = (message: string) =>
  new GitHubInvalidOptionsError({ cause: new Error(message) });

const ownerLogin = (owner: string | undefined) =>
  owner === "@me" ? undefined : owner;

const connectionPage = `pageInfo { hasNextPage endCursor }`;

const projectFragment = `id number url shortDescription public closed title readme
  items { totalCount } fields { totalCount }
  owner { __typename ... on User { login } ... on Organization { login } }`;

const RawProject = Schema.Struct({
  id: Schema.String,
  number: Schema.Int,
  url: Schema.String,
  shortDescription: Schema.NullOr(Schema.String),
  public: Schema.Boolean,
  closed: Schema.Boolean,
  title: Schema.String,
  readme: Schema.NullOr(Schema.String),
  items: Schema.Struct({ totalCount: Schema.Int }),
  fields: Schema.Struct({ totalCount: Schema.Int }),
  owner: Schema.Struct({
    __typename: Schema.String,
    login: Schema.optionalKey(Schema.String),
  }),
});

const toProject = (raw: typeof RawProject.Type): Project => ({
  number: raw.number,
  url: raw.url,
  shortDescription: raw.shortDescription ?? "",
  public: raw.public,
  closed: raw.closed,
  title: raw.title,
  id: raw.id,
  readme: raw.readme ?? "",
  items: raw.items,
  fields: raw.fields,
  owner: { type: raw.owner.__typename, login: raw.owner.login ?? "" },
});

const fieldFragment = `__typename
  ... on ProjectV2FieldCommon { id name }
  ... on ProjectV2SingleSelectField { options { id name } }`;

const RawField = Schema.Struct({
  __typename: Schema.String,
  id: Schema.String,
  name: Schema.String,
  options: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  ),
});

const toField = (raw: typeof RawField.Type): Field => ({
  id: raw.id,
  name: raw.name,
  type: raw.__typename,
  ...(raw.options !== undefined && { options: raw.options }),
});

const itemFragment = `id content {
  __typename
  ... on Issue { title body url }
  ... on PullRequest { title body url }
  ... on DraftIssue { title body }
}`;

const RawItem = Schema.Struct({
  id: Schema.String,
  content: Schema.NullOr(
    Schema.Struct({
      __typename: Schema.String,
      title: Schema.String,
      body: Schema.String,
      url: Schema.optionalKey(Schema.String),
    }),
  ),
});

const toItem = (raw: typeof RawItem.Type): Item => ({
  id: raw.id,
  title: raw.content?.title ?? "",
  body: raw.content?.body ?? "",
  type: raw.content?.__typename ?? "",
  ...(raw.content?.url !== undefined && { url: raw.content.url }),
});

const mutationDocument = (name: string, selection: string) =>
  `mutation($input: ${name.charAt(0).toUpperCase()}${name.slice(1)}Input!) {
  ${name}(input: $input) { ${selection} }
}`;

/** A project-returning mutation, whose payload names the project `projectV2`. */
const mutateProject = Effect.fn("Project.mutateProject")(function* (
  name: string,
  input: Graphql.Variables,
) {
  const data = yield* Graphql.query(
    mutationDocument(name, `projectV2 { ${projectFragment} }`),
    { input },
    Schema.Record(Schema.String, Schema.Struct({ projectV2: RawProject })),
  );

  const payload = data[name];

  if (payload === undefined) return yield* invalid(`No ${name} payload`);

  return toProject(payload.projectV2);
});

/** An item-returning mutation, whose payload names the item `key`. */
const mutateItem = Effect.fn("Project.mutateItem")(function* (
  name: string,
  key: "item" | "projectItem" | "projectV2Item",
  input: Graphql.Variables,
) {
  const data = yield* Graphql.query(
    mutationDocument(name, `${key} { ${itemFragment} }`),
    { input },
    Schema.Record(Schema.String, Schema.Record(Schema.String, RawItem)),
  );

  const item = data[name]?.[key];

  if (item === undefined) return yield* invalid(`No ${name} payload`);

  return toItem(item);
});

const queryDocument = (
  target: Target,
  declarations: string,
  selection: string,
) => {
  const viewer = ownerLogin(target.owner) === undefined;
  const field = `projectV2(number: $number) { ${selection} }`;

  return viewer
    ? `query($number: Int!${declarations}) { owner: viewer { ${field} } }`
    : `query($owner: String!, $number: Int!${declarations}) {
  owner: repositoryOwner(login: $owner) {
    ... on User { ${field} }
    ... on Organization { ${field} }
  }
}`;
};

const targetVariables = (target: Target): Graphql.Variables => {
  const owner = ownerLogin(target.owner);

  return owner === undefined
    ? { number: target.number }
    : { owner, number: target.number };
};

const inProject = Effect.fn("Project.inProject")(function* <
  S extends Schema.Top,
>(
  target: Target,
  selection: string,
  schema: S,
  extra: {
    readonly declarations?: string;
    readonly variables?: Graphql.Variables;
  } = {},
) {
  const data = yield* Graphql.query(
    queryDocument(target, extra.declarations ?? "", selection),
    { ...targetVariables(target), ...extra.variables },
    Schema.Struct({
      owner: Schema.NullOr(Schema.Struct({ projectV2: Schema.NullOr(schema) })),
    }),
  );

  const project = data.owner?.projectV2;

  if (project === undefined || project === null)
    return yield* invalid(`Project ${target.number} not found`);

  return project;
});

const projectOf = Effect.fn("Project.projectOf")(function* (target: Target) {
  return toProject(yield* inProject(target, projectFragment, RawProject));
});

const collectCounted = Effect.fnUntraced(function* <A, E, R>(
  page: (
    after: string | null,
  ) => Effect.Effect<Page<A> & { readonly totalCount: number }, E, R>,
  limit: number,
) {
  let totalCount = 0;

  const nodes = yield* collectPages(
    (after) =>
      page(after).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            totalCount = result.totalCount;
          }),
        ),
      ),
    limit,
  );

  return { nodes, totalCount };
});

const ownerIdOf = Effect.fn("Project.ownerId")(function* (
  owner: string | undefined,
) {
  const login = ownerLogin(owner);

  if (login === undefined)
    return (yield* Graphql.query(
      `query { viewer { id } }`,
      {},
      Schema.Struct({ viewer: Schema.Struct({ id: Schema.String }) }),
    )).viewer.id;

  const data = yield* Graphql.query(
    `query($owner: String!) { repositoryOwner(login: $owner) { id } }`,
    { owner: login },
    Schema.Struct({
      repositoryOwner: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  );

  if (data.repositoryOwner === null)
    return yield* invalid(`Owner ${login} not found`);

  return data.repositoryOwner.id;
});

/** View a project. */
export const view = Effect.fn("Project.view")(function* (input: Target) {
  return yield* projectOf(input);
});

/** Input for {@link list}. */
export interface ListInput {
  readonly owner?: string;
  /** At most this many projects, 30 by default. */
  readonly limit?: number;
  readonly closed?: boolean;
}

const projectsSelection = `projectsV2(first: $first, after: $after, query: $query) {
  totalCount nodes { ${projectFragment} } ${connectionPage}
}`;

const RawProjects = Schema.Struct({
  totalCount: Schema.Int,
  nodes: Schema.Array(RawProject),
  pageInfo: Schema.Struct({
    hasNextPage: Schema.Boolean,
    endCursor: Schema.NullOr(Schema.String),
  }),
});

/** List the projects of an owner, the current user's by default. */
export const list = Effect.fn("Project.list")(function* (
  input: ListInput = {},
) {
  const owner = ownerLogin(input.owner);
  const limit = input.limit ?? 30;
  const declarations = "$first: Int!, $after: String, $query: String";

  const document =
    owner === undefined
      ? `query(${declarations}) { owner: viewer { ${projectsSelection} } }`
      : `query($owner: String!, ${declarations}) {
  owner: repositoryOwner(login: $owner) {
    ... on User { ${projectsSelection} }
    ... on Organization { ${projectsSelection} }
  }
}`;

  const { nodes, totalCount } = yield* collectCounted(
    (after) =>
      Graphql.query(
        document,
        {
          ...(owner !== undefined && { owner }),
          first: Math.min(limit, 100),
          after,
          query: input.closed ? null : "is:open",
        },
        Schema.Struct({
          owner: Schema.NullOr(Schema.Struct({ projectsV2: RawProjects })),
        }),
      ).pipe(
        Effect.flatMap((data) =>
          data.owner === null
            ? Effect.fail(invalid(`Owner ${owner ?? "@me"} not found`))
            : Effect.succeed(data.owner.projectsV2),
        ),
      ),
    limit,
  );

  return { projects: nodes.map(toProject), totalCount };
});

/** Create a project. */
export const create = Effect.fn("Project.create")(function* (input: {
  readonly title: string;
  readonly owner?: string;
}) {
  return yield* mutateProject("createProjectV2", {
    ownerId: yield* ownerIdOf(input.owner),
    title: input.title,
  });
});

/** Input for {@link copy}. */
export interface CopyInput {
  readonly number: number;
  readonly title: string;
  readonly sourceOwner?: string;
  readonly targetOwner?: string;
  /** Include draft issues. */
  readonly drafts?: boolean;
}

/** Copy a project and return the new one. */
export const copy = Effect.fn("Project.copy")(function* (input: CopyInput) {
  const source = yield* projectOf({
    number: input.number,
    ...(input.sourceOwner !== undefined && { owner: input.sourceOwner }),
  });

  return yield* mutateProject("copyProjectV2", {
    projectId: source.id,
    ownerId: yield* ownerIdOf(input.targetOwner),
    title: input.title,
    includeDraftIssues: input.drafts === true,
  });
});

/** Input for {@link edit}. */
export interface EditInput extends Target {
  readonly title?: string;
  readonly description?: string;
  readonly readme?: string;
  readonly visibility?: "PUBLIC" | "PRIVATE";
}

/** Change a project. */
export const edit = Effect.fn("Project.edit")(function* (input: EditInput) {
  const project = yield* projectOf(input);

  return yield* mutateProject("updateProjectV2", {
    projectId: project.id,
    ...(input.title !== undefined && { title: input.title }),
    ...(input.description !== undefined && {
      shortDescription: input.description,
    }),
    ...(input.readme !== undefined && { readme: input.readme }),
    ...(input.visibility !== undefined && {
      public: input.visibility === "PUBLIC",
    }),
  });
});

/** Close a project, or reopen it with `undo`. */
export const close = Effect.fn("Project.close")(function* (
  input: Target & { readonly undo?: boolean },
) {
  const project = yield* projectOf(input);

  return yield* mutateProject("updateProjectV2", {
    projectId: project.id,
    closed: input.undo !== true,
  });
});

/** Delete a project and return it as it was. */
export const remove = Effect.fn("Project.remove")(function* (input: Target) {
  const project = yield* projectOf(input);

  return yield* mutateProject("deleteProjectV2", { projectId: project.id });
});

/** Mark an organisation's project as a template, or unmark it with `undo`. */
export const markTemplate = Effect.fn("Project.markTemplate")(function* (
  input: Target & { readonly undo?: boolean },
) {
  const project = yield* projectOf(input);

  return yield* mutateProject(
    input.undo === true
      ? "unmarkProjectV2AsTemplate"
      : "markProjectV2AsTemplate",
    { projectId: project.id },
  );
});

/** Input for {@link link} and {@link unlink}. */
export interface LinkInput extends Target {
  /** `owner/name`. Required unless `team` is set. */
  readonly repo?: string;
  /** A team slug in the organisation that owns the project. */
  readonly team?: string;
}

const linkOwner = Effect.fn("Project.linkOwner")(function* (input: LinkInput) {
  const project = yield* projectOf(input);

  if (input.team !== undefined) {
    const org = ownerLogin(input.owner);

    if (org === undefined)
      return yield* invalid("A team needs an organisation owner");

    const data = yield* Graphql.query(
      `query($org: String!, $slug: String!) { organization(login: $org) { team(slug: $slug) { id } } }`,
      { org, slug: input.team },
      Schema.Struct({
        organization: Schema.NullOr(
          Schema.Struct({
            team: Schema.NullOr(Schema.Struct({ id: Schema.String })),
          }),
        ),
      }),
    );

    const team = data.organization?.team;

    if (team === undefined || team === null)
      return yield* invalid(`Team ${input.team} not found`);

    return { projectId: project.id, kind: "Team" as const, id: team.id };
  }

  if (input.repo === undefined)
    return yield* invalid("Link or unlink needs a repo or a team");

  const [owner = "", name = ""] = input.repo.split("/").slice(-2);

  const data = yield* Graphql.query(
    `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }`,
    { owner, name },
    Schema.Struct({
      repository: Schema.NullOr(Schema.Struct({ id: Schema.String })),
    }),
  );

  if (data.repository === null)
    return yield* invalid(`Repository ${input.repo} not found`);

  return {
    projectId: project.id,
    kind: "Repository" as const,
    id: data.repository.id,
  };
});

const setLink = Effect.fn("Project.setLink")(function* (
  verb: "link" | "unlink",
  input: LinkInput,
) {
  const target = yield* linkOwner(input);

  const name =
    verb === "link"
      ? `linkProjectV2To${target.kind}`
      : `unlinkProjectV2From${target.kind}`;

  yield* Graphql.query(
    mutationDocument(name, `clientMutationId`),
    {
      input: {
        projectId: target.projectId,
        [`${target.kind.toLowerCase()}Id`]: target.id,
      },
    },
    Schema.Unknown,
  );
});

/** Link a project to a repository or a team. */
export const link = Effect.fn("Project.link")(function* (input: LinkInput) {
  yield* setLink("link", input);
});

/** Unlink a project from a repository or a team. */
export const unlink = Effect.fn("Project.unlink")(function* (input: LinkInput) {
  yield* setLink("unlink", input);
});

/** Input for {@link fieldCreate}. */
export interface FieldCreateInput extends Target {
  readonly name: string;
  readonly dataType: "TEXT" | "SINGLE_SELECT" | "DATE" | "NUMBER";
  /** The options of a `SINGLE_SELECT` field. */
  readonly singleSelectOptions?: ReadonlyArray<string>;
}

/** Create a field in a project. */
export const fieldCreate = Effect.fn("Project.fieldCreate")(function* (
  input: FieldCreateInput,
) {
  const project = yield* projectOf(input);

  const data = yield* Graphql.query(
    mutationDocument(
      "createProjectV2Field",
      `projectV2Field { ${fieldFragment} }`,
    ),
    {
      input: {
        projectId: project.id,
        name: input.name,
        dataType: input.dataType,
        ...(input.singleSelectOptions !== undefined && {
          singleSelectOptions: input.singleSelectOptions.map((option) => ({
            name: option,
            color: "GRAY",
            description: "",
          })),
        }),
      },
    },
    Schema.Struct({
      createProjectV2Field: Schema.Struct({ projectV2Field: RawField }),
    }),
  );

  return toField(data.createProjectV2Field.projectV2Field);
});

/** Delete a field by its ID and return it as it was. */
export const fieldDelete = Effect.fn("Project.fieldDelete")(function* (input: {
  readonly id: string;
}) {
  const data = yield* Graphql.query(
    mutationDocument(
      "deleteProjectV2Field",
      `projectV2Field { ${fieldFragment} }`,
    ),
    { input: { fieldId: input.id } },
    Schema.Struct({
      deleteProjectV2Field: Schema.Struct({ projectV2Field: RawField }),
    }),
  );

  return toField(data.deleteProjectV2Field.projectV2Field);
});

const fieldsSelection = `fields(first: $first, after: $after) {
  totalCount nodes { ${fieldFragment} } ${connectionPage}
}`;

/** List the fields of a project. */
export const fieldList = Effect.fn("Project.fieldList")(function* (
  input: Target & {
    /** At most this many fields, 30 by default. */
    readonly limit?: number;
  },
) {
  const limit = input.limit ?? 30;

  const { nodes, totalCount } = yield* collectCounted(
    (after) =>
      inProject(
        input,
        fieldsSelection,
        Schema.Struct({
          fields: Schema.Struct({
            totalCount: Schema.Int,
            nodes: Schema.Array(RawField),
            pageInfo: RawProjects.fields.pageInfo,
          }),
        }),
        {
          declarations: ", $first: Int!, $after: String",
          variables: { first: Math.min(limit, 100), after },
        },
      ).pipe(Effect.map((project) => project.fields)),
    limit,
  );

  return { fields: nodes.map(toField), totalCount };
});

const resolveContent = Effect.fn("Project.resolveContent")(function* (
  url: string,
) {
  const data = yield* Graphql.query(
    `query($url: URI!) { resource(url: $url) { ... on Issue { id } ... on PullRequest { id } } }`,
    { url },
    Schema.Struct({
      resource: Schema.NullOr(
        Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
      ),
    }),
  );

  const id = data.resource?.id;

  if (id === undefined)
    return yield* invalid(`Not an issue or pull request: ${url}`);

  return id;
});

/** Add an issue or pull request to a project by its URL. */
export const itemAdd = Effect.fn("Project.itemAdd")(function* (
  input: Target & { readonly url: string },
) {
  const project = yield* projectOf(input);

  return yield* mutateItem("addProjectV2ItemById", "item", {
    projectId: project.id,
    contentId: yield* resolveContent(input.url),
  });
});

/** Archive an item by its ID, or unarchive it with `undo`. */
export const itemArchive = Effect.fn("Project.itemArchive")(function* (
  input: Target & { readonly id: string; readonly undo?: boolean },
) {
  const project = yield* projectOf(input);

  return yield* mutateItem(
    input.undo === true ? "unarchiveProjectV2Item" : "archiveProjectV2Item",
    "item",
    { projectId: project.id, itemId: input.id },
  );
});

/** Create a draft issue item in a project. */
export const itemCreate = Effect.fn("Project.itemCreate")(function* (
  input: Target & { readonly title: string; readonly body?: string },
) {
  const project = yield* projectOf(input);

  return yield* mutateItem("addProjectV2DraftIssue", "projectItem", {
    projectId: project.id,
    title: input.title,
    ...(input.body !== undefined && { body: input.body }),
  });
});

/** Delete an item by its ID and return the ID GitHub reports. */
export const itemDelete = Effect.fn("Project.itemDelete")(function* (
  input: Target & { readonly id: string },
) {
  const project = yield* projectOf(input);

  const data = yield* Graphql.query(
    mutationDocument("deleteProjectV2Item", "deletedItemId"),
    { input: { projectId: project.id, itemId: input.id } },
    Schema.Struct({
      deleteProjectV2Item: Schema.Struct({ deletedItemId: Schema.String }),
    }),
  );

  return { id: data.deleteProjectV2Item.deletedItemId };
});

/**
 * Input for {@link itemEdit}. Select the item and field by `url` and `field`
 * with the project `number`, or by `id`, `fieldId` and `projectId`. Set at most
 * one value, or `clear` it. `title` and `body` edit a draft issue, selected by
 * its draft issue `id`.
 */
export interface ItemEditInput {
  /** The project number, for selecting by name. */
  readonly number?: number;
  readonly owner?: string;
  /** The item's issue or pull request URL. */
  readonly url?: string;
  /** The item's node ID. */
  readonly id?: string;
  readonly field?: string;
  readonly fieldId?: string;
  readonly projectId?: string;
  /** The option name of a single select field, or text for another field named by `field`. */
  readonly value?: string;
  readonly text?: string;
  readonly numberValue?: number;
  /** `YYYY-MM-DD`. */
  readonly date?: string;
  readonly singleSelectOptionId?: string;
  readonly iterationId?: string;
  /** Remove the field's value. */
  readonly clear?: boolean;
  readonly title?: string;
  readonly body?: string;
}

const itemOfUrl = Effect.fn("Project.itemOfUrl")(function* (
  url: string,
  projectId: string,
) {
  const items = yield* collectPages((after) =>
    Graphql.query(
      `query($url: URI!, $after: String) {
  resource(url: $url) {
    ... on Issue { projectItems(first: 100, after: $after) { nodes { id project { id } } ${connectionPage} } }
    ... on PullRequest { projectItems(first: 100, after: $after) { nodes { id project { id } } ${connectionPage} } }
  }
}`,
      { url, after },
      Schema.Struct({
        resource: Schema.NullOr(
          Schema.Struct({
            projectItems: Schema.Struct({
              nodes: Schema.Array(
                Schema.Struct({
                  id: Schema.String,
                  project: Schema.Struct({ id: Schema.String }),
                }),
              ),
              pageInfo: RawProjects.fields.pageInfo,
            }),
          }),
        ),
      }),
    ).pipe(
      Effect.flatMap((data) =>
        data.resource === null
          ? Effect.fail(invalid(`Not an issue or pull request: ${url}`))
          : Effect.succeed(data.resource.projectItems),
      ),
    ),
  );

  const item = items.find((candidate) => candidate.project.id === projectId);

  if (item === undefined) return yield* invalid(`${url} is not in the project`);

  return item.id;
});

const fieldByName = Effect.fn("Project.fieldByName")(function* (
  projectId: string,
  name: string,
) {
  const data = yield* Graphql.query(
    `query($projectId: ID!) { node(id: $projectId) { ... on ProjectV2 { fields(first: 100) { nodes { ${fieldFragment} } } } } }`,
    { projectId },
    Schema.Struct({
      node: Schema.NullOr(
        Schema.Struct({
          fields: Schema.Struct({
            nodes: Schema.Array(
              Schema.Struct({
                id: Schema.optionalKey(Schema.String),
                name: Schema.optionalKey(Schema.String),
                options: Schema.optionalKey(
                  Schema.Array(
                    Schema.Struct({ id: Schema.String, name: Schema.String }),
                  ),
                ),
              }),
            ),
          }),
        }),
      ),
    }),
  );

  const field = data.node?.fields.nodes.find((node) => node.name === name);

  if (field?.id === undefined) return yield* invalid(`Field ${name} not found`);

  return { id: field.id, options: field.options ?? [] };
});

const fieldValueOf = (
  input: ItemEditInput,
  options: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): Graphql.Variables | undefined => {
  if (input.singleSelectOptionId !== undefined)
    return { singleSelectOptionId: input.singleSelectOptionId };

  if (input.iterationId !== undefined)
    return { iterationId: input.iterationId };

  if (input.text !== undefined) return { text: input.text };

  if (input.numberValue !== undefined) return { number: input.numberValue };

  if (input.date !== undefined) return { date: input.date };

  if (input.value === undefined) return undefined;

  const option = options.find((candidate) => candidate.name === input.value);

  return option === undefined
    ? { text: input.value }
    : { singleSelectOptionId: option.id };
};

/** Edit a draft issue or set or clear an item's field value. */
export const itemEdit = Effect.fn("Project.itemEdit")(function* (
  input: ItemEditInput,
) {
  if (input.title !== undefined || input.body !== undefined) {
    if (input.id === undefined)
      return yield* invalid("Editing a draft issue needs its id");

    const data = yield* Graphql.query(
      mutationDocument(
        "updateProjectV2DraftIssue",
        "draftIssue { id title body }",
      ),
      {
        input: {
          draftIssueId: input.id,
          ...(input.title !== undefined && { title: input.title }),
          ...(input.body !== undefined && { body: input.body }),
        },
      },
      Schema.Struct({
        updateProjectV2DraftIssue: Schema.Struct({
          draftIssue: Schema.Struct({
            id: Schema.String,
            title: Schema.String,
            body: Schema.String,
          }),
        }),
      }),
    );

    const draft = data.updateProjectV2DraftIssue.draftIssue;

    return { ...draft, type: "DraftIssue" } satisfies EditedItem;
  }

  const projectId =
    input.projectId ??
    (input.number === undefined
      ? yield* invalid("Editing an item needs a projectId or a project number")
      : (yield* projectOf({
          number: input.number,
          ...(input.owner !== undefined && { owner: input.owner }),
        })).id);

  const itemId =
    input.id ??
    (input.url === undefined
      ? yield* invalid("Editing an item needs an id or a url")
      : yield* itemOfUrl(input.url, projectId));

  const named =
    input.fieldId === undefined && input.field !== undefined
      ? yield* fieldByName(projectId, input.field)
      : undefined;

  const fieldId = input.fieldId ?? named?.id;

  if (fieldId === undefined)
    return yield* invalid("Editing an item needs a fieldId or a field name");

  const base = { projectId, itemId, fieldId };

  if (input.clear === true)
    return yield* mutateItem(
      "clearProjectV2ItemFieldValue",
      "projectV2Item",
      base,
    );

  const value = fieldValueOf(input, named?.options ?? []);

  if (value === undefined)
    return yield* invalid("Editing an item needs a value or clear");

  return yield* mutateItem("updateProjectV2ItemFieldValue", "projectV2Item", {
    ...base,
    value,
  });
});

/** Input for {@link itemList}. */
export interface ItemListInput extends Target {
  /** At most this many items, 30 by default. */
  readonly limit?: number;
  /** A Projects filter, such as `assignee:octocat -status:Done`. */
  readonly query?: string;
}

const itemsSelection = `items(first: $first, after: $after, query: $query) {
  totalCount
  nodes {
    id
    content {
      __typename
      ... on Issue { id title body number url repository { nameWithOwner } }
      ... on PullRequest { id title body number url repository { nameWithOwner } }
      ... on DraftIssue { id title body }
    }
  }
  ${connectionPage}
}`;

const RawListItem = Schema.Struct({
  id: Schema.String,
  content: Schema.NullOr(
    Schema.Struct({
      __typename: Schema.String,
      id: Schema.String,
      title: Schema.String,
      body: Schema.String,
      number: Schema.optionalKey(Schema.Int),
      url: Schema.optionalKey(Schema.String),
      repository: Schema.optionalKey(
        Schema.Struct({ nameWithOwner: Schema.String }),
      ),
    }),
  ),
});

/** List the items of a project. */
export const itemList = Effect.fn("Project.itemList")(function* (
  input: ItemListInput,
) {
  const limit = input.limit ?? 30;

  const { nodes, totalCount } = yield* collectCounted(
    (after) =>
      inProject(
        input,
        itemsSelection,
        Schema.Struct({
          items: Schema.Struct({
            totalCount: Schema.Int,
            nodes: Schema.Array(RawListItem),
            pageInfo: RawProjects.fields.pageInfo,
          }),
        }),
        {
          declarations: ", $first: Int!, $after: String, $query: String",
          variables: {
            first: Math.min(limit, 100),
            after,
            query: input.query ?? null,
          },
        },
      ).pipe(Effect.map((project) => project.items)),
    limit,
  );

  return {
    items: nodes.map((node): ListItem => ({
      id: node.id,
      content:
        node.content === null
          ? null
          : {
              type: node.content.__typename,
              title: node.content.title,
              body: node.content.body,
              id: node.content.id,
              ...(node.content.number !== undefined && {
                number: node.content.number,
              }),
              ...(node.content.repository !== undefined && {
                repository: node.content.repository.nameWithOwner,
              }),
              ...(node.content.url !== undefined && { url: node.content.url }),
            },
    })),
    totalCount,
  };
});
