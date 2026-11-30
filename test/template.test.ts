import { expect, test } from "bun:test";
import * as Template from "../src/template.js";
import { scriptedHttp } from "./helpers.js";

test("template functions read names, sources and licences", async () => {
  const fake = scriptedHttp([
    { body: ["Go", "Node"] },
    { body: { name: "Go", source: "*.exe\n" } },
    { body: [{ key: "mit", name: "MIT License", spdx_id: "MIT" }] },
    { body: { key: "mit", body: "MIT License\n" } },
  ]);

  expect(await fake.run(Template.gitignoreList())).toEqual(["Go", "Node"]);
  expect(await fake.run(Template.gitignoreView({ name: "Go" }))).toBe(
    "*.exe\n",
  );
  expect(await fake.run(Template.licenseList())).toEqual([
    { key: "mit", name: "MIT License", spdxId: "MIT" },
  ]);
  expect(await fake.run(Template.licenseView({ license: "MIT" }))).toBe(
    "MIT License\n",
  );
  expect(fake.requests.map((request) => request.path)).toEqual([
    "gitignore/templates",
    "gitignore/templates/Go",
    "licenses?per_page=100",
    "licenses/mit",
  ]);
});
