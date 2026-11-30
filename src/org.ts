import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";

const RestOrg = Schema.Struct({ login: Schema.String });

/** The logins of your organizations, up to `limit` (30 by default). */
export const list = Effect.fn("Org.list")(function* (
  input: { readonly limit?: number } = {},
): Effect.fn.Return<ReadonlyArray<string>, GitHubError, GitHub> {
  const pages = yield* Api.pages(
    { endpoint: "user/orgs", method: "GET", query: { per_page: 100 } },
    Schema.Array(RestOrg),
  );

  return pages
    .flat()
    .map((org) => org.login)
    .slice(0, input.limit ?? 30);
});
