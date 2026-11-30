import { expect, test } from "bun:test";
import * as Org from "../src/org.js";
import { scriptedHttp } from "./helpers.js";

test("org list returns logins up to the limit", async () => {
  const fake = scriptedHttp([
    { body: [{ login: "cli" }, { login: "node" }, { login: "other" }] },
  ]);

  expect(await fake.run(Org.list({ limit: 2 }))).toEqual(["cli", "node"]);
  expect(fake.requests[0]?.path).toBe("user/orgs?per_page=100");
});
