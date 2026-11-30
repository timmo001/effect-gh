import { expect, test } from "bun:test";
import type { Schema } from "effect";
import * as Project from "../src/project.js";
import { scriptedHttp } from "./helpers.js";

const raw = {
  id: "PVT_1",
  number: 3,
  url: "https://github.com/users/octocat/projects/3",
  shortDescription: null,
  public: false,
  closed: false,
  title: "Roadmap",
  readme: null,
  items: { totalCount: 2 },
  fields: { totalCount: 4 },
  owner: { __typename: "User", login: "octocat" },
};

const project = {
  number: 3,
  url: "https://github.com/users/octocat/projects/3",
  shortDescription: "",
  public: false,
  closed: false,
  title: "Roadmap",
  id: "PVT_1",
  readme: "",
  items: { totalCount: 2 },
  fields: { totalCount: 4 },
  owner: { type: "User", login: "octocat" },
};

const data = (value: Record<string, Schema.Json>) => ({
  body: { data: value },
});

const pageInfo = { hasNextPage: false, endCursor: null };

test("view and list map GraphQL projects to the gh shape", async () => {
  const fake = scriptedHttp([
    data({ owner: { projectV2: raw } }),
    data({
      owner: { projectsV2: { totalCount: 1, nodes: [raw], pageInfo } },
    }),
  ]);

  expect(await fake.run(Project.view({ number: 3, owner: "@me" }))).toEqual(
    project,
  );
  expect(
    await fake.run(Project.list({ owner: "octocat", limit: 5, closed: true })),
  ).toEqual({ projects: [project], totalCount: 1 });

  expect(fake.requests.map((request) => request.path)).toEqual([
    "graphql",
    "graphql",
  ]);
  expect(fake.requests[0]?.body.query).toContain("owner: viewer");
  expect(fake.requests[0]?.body.variables).toEqual({ number: 3 });
  expect(fake.requests[1]?.body.variables).toEqual({
    owner: "octocat",
    first: 5,
    after: null,
    query: null,
  });
});

test("edit, close and copy resolve the project then mutate it", async () => {
  const fake = scriptedHttp([
    data({ owner: { projectV2: raw } }),
    data({ updateProjectV2: { projectV2: raw } }),
    data({ owner: { projectV2: raw } }),
    data({ updateProjectV2: { projectV2: { ...raw, closed: true } } }),
    data({ owner: { projectV2: raw } }),
    data({ repositoryOwner: { id: "O_1" } }),
    data({ copyProjectV2: { projectV2: raw } }),
  ]);

  await fake.run(
    Project.edit({ number: 3, title: "Roadmap", visibility: "PRIVATE" }),
  );
  expect(
    (await fake.run(Project.close({ number: 3, owner: "octocat" }))).closed,
  ).toBe(true);
  await fake.run(
    Project.copy({
      number: 3,
      title: "Copy",
      targetOwner: "org",
      drafts: true,
    }),
  );

  expect(fake.requests[1]?.body.variables).toEqual({
    input: { projectId: "PVT_1", title: "Roadmap", public: false },
  });
  expect(fake.requests[3]?.body.variables).toEqual({
    input: { projectId: "PVT_1", closed: true },
  });
  expect(fake.requests[6]?.body.variables).toEqual({
    input: {
      projectId: "PVT_1",
      ownerId: "O_1",
      title: "Copy",
      includeDraftIssues: true,
    },
  });
});

test("fields map GraphQL type names and options", async () => {
  const select = {
    __typename: "ProjectV2SingleSelectField",
    id: "PVTSSF_1",
    name: "Status",
    options: [{ id: "a", name: "Todo" }],
  };

  const fake = scriptedHttp([
    data({ owner: { projectV2: raw } }),
    data({ createProjectV2Field: { projectV2Field: select } }),
    data({ deleteProjectV2Field: { projectV2Field: select } }),
    data({
      owner: {
        projectV2: {
          fields: {
            totalCount: 2,
            nodes: [
              select,
              { __typename: "ProjectV2Field", id: "f", name: "Title" },
            ],
            pageInfo,
          },
        },
      },
    }),
  ]);

  expect(
    await fake.run(
      Project.fieldCreate({
        number: 3,
        name: "Status",
        dataType: "SINGLE_SELECT",
        singleSelectOptions: ["Todo", "Done"],
      }),
    ),
  ).toEqual({
    id: "PVTSSF_1",
    name: "Status",
    type: "ProjectV2SingleSelectField",
    options: [{ id: "a", name: "Todo" }],
  });
  await fake.run(Project.fieldDelete({ id: "PVTSSF_1" }));
  expect(
    (await fake.run(Project.fieldList({ number: 3, limit: 10 }))).fields,
  ).toHaveLength(2);

  expect(fake.requests[1]?.body.variables).toEqual({
    input: {
      projectId: "PVT_1",
      name: "Status",
      dataType: "SINGLE_SELECT",
      singleSelectOptions: [
        { name: "Todo", color: "GRAY", description: "" },
        { name: "Done", color: "GRAY", description: "" },
      ],
    },
  });
  expect(fake.requests[2]?.body.variables).toEqual({
    input: { fieldId: "PVTSSF_1" },
  });
});

test("items map GraphQL content and send their mutations", async () => {
  const draft = {
    id: "PVTI_1",
    content: { __typename: "DraftIssue", title: "Task", body: "" },
  };

  const fake = scriptedHttp([
    data({ owner: { projectV2: raw } }),
    data({ deleteProjectV2Item: { deletedItemId: "PVTI_1" } }),
    data({ updateProjectV2ItemFieldValue: { projectV2Item: draft } }),
    data({
      owner: {
        projectV2: {
          items: {
            totalCount: 2,
            nodes: [
              {
                id: "PVTI_1",
                content: {
                  __typename: "Issue",
                  id: "I_1",
                  title: "Bug",
                  body: "",
                  number: 1,
                  url: "https://github.com/owner/repo/issues/1",
                  repository: { nameWithOwner: "owner/repo" },
                },
              },
              { id: "PVTI_2", content: null },
            ],
            pageInfo,
          },
        },
      },
    }),
  ]);

  expect(
    await fake.run(Project.itemDelete({ number: 3, id: "PVTI_1" })),
  ).toEqual({
    id: "PVTI_1",
  });
  expect(
    await fake.run(
      Project.itemEdit({
        id: "PVTI_1",
        fieldId: "F1",
        projectId: "PVT_1",
        numberValue: 2.5,
      }),
    ),
  ).toEqual({ id: "PVTI_1", title: "Task", body: "", type: "DraftIssue" });
  expect(
    await fake.run(Project.itemList({ number: 3, query: "-status:Done" })),
  ).toEqual({
    items: [
      {
        id: "PVTI_1",
        content: {
          type: "Issue",
          id: "I_1",
          title: "Bug",
          body: "",
          number: 1,
          repository: "owner/repo",
          url: "https://github.com/owner/repo/issues/1",
        },
      },
      { id: "PVTI_2", content: null },
    ],
    totalCount: 2,
  });

  expect(fake.requests[2]?.body.variables).toEqual({
    input: {
      projectId: "PVT_1",
      itemId: "PVTI_1",
      fieldId: "F1",
      value: { number: 2.5 },
    },
  });
  expect(fake.requests[3]?.body.variables).toMatchObject({
    query: "-status:Done",
  });
});
