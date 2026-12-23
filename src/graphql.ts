import {
  Kind,
  parse,
  type FragmentDefinitionNode,
  type SelectionSetNode,
} from "graphql/language";
import { Effect, Schema } from "effect";
import type { GitHubError } from "./errors.js";
import { GitHub } from "./http.js";

/** One entry of a GraphQL response's `errors`. */
export { GraphQLErrorEntry as ErrorEntry } from "./errors.js";

/** The document is not valid GraphQL syntax. */
export class ParseError extends Schema.TaggedError<ParseError>()(
  "GraphqlParseError",
  { message: Schema.String },
) {}

export type Variables = { readonly [name: string]: Schema.Json };

/** The host a query is for, which must be the layer's own. */
export interface QueryOptions {
  readonly hostname?: string;
}

/**
 * Run a query or mutation and decode `data` with the schema. A response with
 * `errors` fails with GitHubGraphQLError. Never retries.
 */
export const query = Effect.fn("Graphql.query")(function* <
  S extends Schema.Constraint,
>(
  document: string,
  variables: Variables | undefined,
  schema: S,
  options: QueryOptions = {},
): Effect.fn.Return<S["Type"], GitHubError, GitHub | S["DecodingServices"]> {
  const github = yield* GitHub;

  return yield* github.graphql(document, variables ?? {}, schema, options);
});

export const OperationKind = Schema.Literals([
  "query",
  "mutation",
  "subscription",
]);

export type OperationKind = typeof OperationKind.Type;

export const Operation = Schema.Struct({
  kind: OperationKind,
  /** The operation's name, or null when it is anonymous. */
  name: Schema.NullOr(Schema.String),
  /** Top-level field names, not aliases, with fragments expanded. */
  fields: Schema.Array(Schema.String),
});

export interface Operation extends Schema.Schema.Type<typeof Operation> {}

const topLevelFields = (
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  visited: ReadonlySet<string>,
): Array<string> =>
  selectionSet.selections.flatMap((selection) => {
    switch (selection.kind) {
      case Kind.FIELD:
        return [selection.name.value];
      case Kind.INLINE_FRAGMENT:
        return topLevelFields(selection.selectionSet, fragments, visited);
      case Kind.FRAGMENT_SPREAD: {
        const name = selection.name.value;
        const fragment = fragments.get(name);

        return fragment === undefined || visited.has(name)
          ? []
          : topLevelFields(
              fragment.selectionSet,
              fragments,
              new Set([...visited, name]),
            );
      }
    }
  });

/**
 * Parse a document and list each operation's kind and top-level fields, so a
 * caller can tell reads from writes before running it. Fails with ParseError
 * on invalid syntax; it does not validate against GitHub's schema.
 */
export const operations = Effect.fn("Graphql.operations")(function* (
  document: string,
) {
  const parsed = yield* Effect.try({
    try: () => parse(document),
    catch: (cause) =>
      new ParseError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

  const fragments = new Map<string, FragmentDefinitionNode>();

  for (const definition of parsed.definitions)
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);

  const result: Array<Operation> = [];

  for (const definition of parsed.definitions)
    if (definition.kind === Kind.OPERATION_DEFINITION)
      result.push({
        kind: definition.operation,
        name: definition.name?.value ?? null,
        fields: [
          ...new Set(
            topLevelFields(definition.selectionSet, fragments, new Set()),
          ),
        ],
      });

  return result;
});
