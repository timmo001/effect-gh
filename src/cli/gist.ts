import { Effect } from "effect";
import { Gh, type GhOptions } from "./gh.js";

/** Clone a gist by ID or URL into `directory`, or a directory named for it. */
export const clone = Effect.fn("Gist.clone")(function* (
  input: { readonly gist: string; readonly directory?: string },
  options?: GhOptions,
) {
  const gh = yield* Gh;

  yield* gh.execute(
    [
      "gist",
      "clone",
      input.gist,
      ...(input.directory === undefined ? [] : [input.directory]),
    ],
    options,
  );
});
