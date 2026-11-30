import { Effect, Schema } from "effect";
import * as Api from "./api.js";
import { GitHubInvalidOptionsError } from "./errors.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import { repoPages, repoRequest } from "./internal.js";

/** A ruleset in a list. */
export const Item = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  target: Schema.String,
  source: Schema.String,
  sourceType: Schema.String,
  enforcement: Schema.String,
});

export interface Item extends Schema.Schema.Type<typeof Item> {}

const RestItem = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  target: Schema.String,
  source: Schema.String,
  source_type: Schema.String,
  enforcement: Schema.String,
});

const toItem = (ruleset: typeof RestItem.Type): typeof Item.Type => ({
  id: ruleset.id,
  name: ruleset.name,
  target: ruleset.target,
  source: ruleset.source,
  sourceType: ruleset.source_type,
  enforcement: ruleset.enforcement,
});

/** Input for {@link list}. */
export interface ListInput {
  /** [HOST/]OWNER/REPO. Needed unless `org` is given. */
  readonly repo?: string;
  /** List an organisation's rulesets instead, which needs the `admin:org` scope. */
  readonly org?: string;
  /** At most this many rulesets, 30 by default. */
  readonly limit?: number;
  /** Include rulesets configured at higher levels; `true` by default. */
  readonly parents?: boolean;
}

const target = (input: { readonly repo?: string; readonly org?: string }) =>
  input.org !== undefined
    ? { endpoint: `orgs/${input.org}/rulesets` }
    : input.repo !== undefined
      ? repoPages(input.repo, "rulesets")
      : undefined;

const missingTarget = () =>
  Effect.fail(
    new GitHubInvalidOptionsError({
      cause: new Error("A ruleset needs a repository or an organisation"),
    }),
  );

/** List a repository's or organisation's rulesets. */
export const list = Effect.fn("Ruleset.list")(function* (
  input: ListInput,
): Effect.fn.Return<ReadonlyArray<Item>, GitHubError, GitHub> {
  const found = target(input);

  if (found === undefined) return yield* missingTarget();

  const pages = yield* Api.pages(
    {
      ...found,
      method: "GET",
      query: {
        per_page: 100,
        ...(input.parents !== undefined &&
          input.org === undefined && { includes_parents: input.parents }),
      },
    },
    Schema.Array(RestItem),
  );

  return pages
    .flat()
    .slice(0, input.limit ?? 30)
    .map(toItem);
});

/** A ruleset in full, with its rules and conditions as the API returns them. */
export const Ruleset = Schema.Struct({
  ...Item.fields,
  conditions: Schema.NullOr(Schema.Json),
  rules: Schema.Array(Schema.Json),
  bypassActors: Schema.Array(Schema.Json),
});

export interface Ruleset extends Schema.Schema.Type<typeof Ruleset> {}

const RestRuleset = Schema.Struct({
  ...RestItem.fields,
  conditions: Schema.optionalKey(Schema.NullOr(Schema.Json)),
  rules: Schema.optionalKey(Schema.Array(Schema.Json)),
  bypass_actors: Schema.optionalKey(Schema.Array(Schema.Json)),
});

/** Input for {@link view}. */
export interface ViewInput {
  readonly repo?: string;
  readonly id: number;
  /** The organisation, when the ruleset is organisation-level. */
  readonly org?: string;
  readonly parents?: boolean;
}

/** View a ruleset. */
export const view = Effect.fn("Ruleset.view")(function* (
  input: ViewInput,
): Effect.fn.Return<Ruleset, GitHubError, GitHub> {
  const found = target(input);

  if (found === undefined) return yield* missingTarget();

  const ruleset = yield* Api.json(
    {
      ...found,
      endpoint: `${found.endpoint}/${input.id}`,
      method: "GET",
      query: {
        ...(input.parents !== undefined &&
          input.org === undefined && { includes_parents: input.parents }),
      },
    },
    RestRuleset,
  );

  return {
    ...toItem(ruleset),
    conditions: ruleset.conditions ?? null,
    rules: ruleset.rules ?? [],
    bypassActors: ruleset.bypass_actors ?? [],
  };
});

/** Input for {@link check}. */
export interface CheckInput {
  readonly repo: string;
  /** The branch, which need not exist. Needed unless `default` is set. */
  readonly branch?: string;
  /** Check the default branch instead. */
  readonly default?: boolean;
}

/** A rule that applies to a branch. */
export const Rule = Schema.Struct({
  type: Schema.String,
  parameters: Schema.optionalKey(Schema.Json),
  rulesetId: Schema.optionalKey(Schema.Int),
  rulesetSource: Schema.optionalKey(Schema.String),
  rulesetSourceType: Schema.optionalKey(Schema.String),
});

export interface Rule extends Schema.Schema.Type<typeof Rule> {}

const RestRule = Schema.Struct({
  type: Schema.String,
  parameters: Schema.optionalKey(Schema.Json),
  ruleset_id: Schema.optionalKey(Schema.Int),
  ruleset_source: Schema.optionalKey(Schema.String),
  ruleset_source_type: Schema.optionalKey(Schema.String),
});

/** The rules that apply to a branch. */
export const check = Effect.fn("Ruleset.check")(function* (
  input: CheckInput,
): Effect.fn.Return<ReadonlyArray<Rule>, GitHubError, GitHub> {
  const branch =
    input.branch ??
    (input.default === true
      ? (yield* Api.json(
          repoRequest(input.repo, "", { method: "GET" }),
          Schema.Struct({ default_branch: Schema.String }),
        )).default_branch
      : undefined);

  if (branch === undefined)
    return yield* new GitHubInvalidOptionsError({
      cause: new Error("Name a branch or set default"),
    });

  const pages = yield* Api.pages(
    repoPages(input.repo, `rules/branches/${encodeURIComponent(branch)}`),
    Schema.Array(RestRule),
  );

  return pages.flat().map((rule) => ({
    type: rule.type,
    ...(rule.parameters !== undefined && { parameters: rule.parameters }),
    ...(rule.ruleset_id !== undefined && { rulesetId: rule.ruleset_id }),
    ...(rule.ruleset_source !== undefined && {
      rulesetSource: rule.ruleset_source,
    }),
    ...(rule.ruleset_source_type !== undefined && {
      rulesetSourceType: rule.ruleset_source_type,
    }),
  }));
});
