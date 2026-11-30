import { expect, test } from "bun:test";
import * as Autolink from "../src/autolink.js";
import { scriptedHttp } from "./helpers.js";

const autolink = {
  id: 1,
  isAlphanumeric: true,
  keyPrefix: "TICKET-",
  urlTemplate: "https://example.com/TICKET?query=<num>",
};

const rest = {
  id: 1,
  is_alphanumeric: true,
  key_prefix: "TICKET-",
  url_template: "https://example.com/TICKET?query=<num>",
};

test("create, remove, list and view call the autolink endpoints", async () => {
  const fake = scriptedHttp([
    { status: 201, body: rest },
    { status: 204, body: "" },
    { body: [rest] },
    { body: rest },
  ]);

  await fake.run(
    Autolink.create({
      repo: "owner/repo",
      keyPrefix: "TICKET-",
      urlTemplate: autolink.urlTemplate,
      numeric: true,
    }),
  );
  await fake.run(Autolink.remove({ repo: "owner/repo", id: 1 }));
  expect(await fake.run(Autolink.list({ repo: "owner/repo" }))).toEqual([
    autolink,
  ]);
  expect(await fake.run(Autolink.view({ repo: "owner/repo", id: 1 }))).toEqual(
    autolink,
  );
  expect(
    fake.requests.map(({ method, path, body }) => ({ method, path, body })),
  ).toEqual([
    {
      method: "POST",
      path: "repos/owner/repo/autolinks",
      body: {
        key_prefix: "TICKET-",
        url_template: autolink.urlTemplate,
        is_alphanumeric: false,
      },
    },
    {
      method: "DELETE",
      path: "repos/owner/repo/autolinks/1",
      body: undefined,
    },
    {
      method: "GET",
      path: "repos/owner/repo/autolinks?per_page=100",
      body: undefined,
    },
    { method: "GET", path: "repos/owner/repo/autolinks/1", body: undefined },
  ]);
});
