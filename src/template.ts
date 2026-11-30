import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";

/** The available `.gitignore` template names. */
export const gitignoreList = Effect.fn("Template.gitignoreList")(
  function* (): Effect.fn.Return<ReadonlyArray<string>, GitHubError, GitHub> {
    return yield* Api.json(
      { endpoint: "gitignore/templates", method: "GET" },
      Schema.Array(Schema.String),
    );
  },
);

/** A `.gitignore` template's contents; `name` is case-sensitive, such as `Go`. */
export const gitignoreView = Effect.fn("Template.gitignoreView")(
  function* (input: {
    readonly name: string;
  }): Effect.fn.Return<string, GitHubError, GitHub> {
    const template = yield* Api.json(
      {
        endpoint: `gitignore/templates/${encodeURIComponent(input.name)}`,
        method: "GET",
      },
      Schema.Struct({ source: Schema.String }),
    );

    return template.source;
  },
);

/** A licence in the common list. */
export const License = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  spdxId: Schema.NullOr(Schema.String),
});

export interface License extends Schema.Schema.Type<typeof License> {}

/** The common licences. */
export const licenseList = Effect.fn("Template.licenseList")(
  function* (): Effect.fn.Return<ReadonlyArray<License>, GitHubError, GitHub> {
    const licenses = yield* Api.json(
      { endpoint: "licenses", method: "GET", query: { per_page: 100 } },
      Schema.Array(
        Schema.Struct({
          key: Schema.String,
          name: Schema.String,
          spdx_id: Schema.NullOr(Schema.String),
        }),
      ),
    );

    return licenses.map((license) => ({
      key: license.key,
      name: license.name,
      spdxId: license.spdx_id,
    }));
  },
);

/** A licence's text, by licence key, such as `mit` or `agpl-3.0`. */
export const licenseView = Effect.fn("Template.licenseView")(function* (input: {
  readonly license: string;
}): Effect.fn.Return<string, GitHubError, GitHub> {
  const license = yield* Api.json(
    {
      endpoint: `licenses/${encodeURIComponent(input.license.toLowerCase())}`,
      method: "GET",
    },
    Schema.Struct({ body: Schema.String }),
  );

  return license.body;
});
