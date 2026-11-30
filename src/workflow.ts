import { Duration, Effect, Option, Schema, Stream } from "effect";
import * as Api from "./api.js";
import type { GitHubError } from "./errors.js";
import type { GitHub } from "./http.js";
import {
  decodeOptions,
  positiveInteger,
  repoPages,
  repoRequest,
  repository,
} from "./internal.js";

export const Run = Schema.Struct({
  databaseId: positiveInteger,
  attempt: positiveInteger,
  headBranch: Schema.NullOr(Schema.String),
  headSha: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  url: Schema.String,
  workflowName: Schema.NullOr(Schema.String),
  name: Schema.String,
  event: Schema.String,
});

export interface Run extends Schema.Schema.Type<typeof Run> {}

export const Job = Schema.Struct({
  databaseId: positiveInteger,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  url: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      number: Schema.Int,
    }),
  ),
});

export interface Job extends Schema.Schema.Type<typeof Job> {}

const RestRun = Schema.Struct({
  id: positiveInteger,
  run_attempt: Schema.optionalKey(positiveInteger),
  head_branch: Schema.NullOr(Schema.String),
  head_sha: Schema.String,
  status: Schema.NullOr(Schema.String),
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  name: Schema.NullOr(Schema.String),
  event: Schema.String,
});

const toRun = (run: typeof RestRun.Type): Run => ({
  databaseId: run.id,
  attempt: run.run_attempt ?? 1,
  headBranch: run.head_branch,
  headSha: run.head_sha,
  status: run.status ?? "",
  conclusion: run.conclusion,
  url: run.html_url,
  workflowName: run.name,
  name: run.name ?? "",
  event: run.event,
});

const RunsPage = Schema.Struct({ workflow_runs: Schema.Array(RestRun) });

const RestJob = Schema.Struct({
  id: positiveInteger,
  name: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.NullOr(Schema.String),
  steps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        status: Schema.String,
        conclusion: Schema.NullOr(Schema.String),
        number: Schema.Int,
      }),
    ),
  ),
});

const JobsPage = Schema.Struct({ jobs: Schema.Array(RestJob) });

const listOptions = Schema.Struct({
  repo: repository,
  limit: Schema.optionalKey(positiveInteger),
  branch: Schema.optionalKey(Schema.NonEmptyString),
  commit: Schema.optionalKey(Schema.NonEmptyString),
  /** Workflow file name or ID. */
  workflow: Schema.optionalKey(Schema.NonEmptyString),
  status: Schema.optionalKey(
    Schema.Literals([
      "queued",
      "completed",
      "in_progress",
      "requested",
      "waiting",
      "pending",
      "action_required",
      "cancelled",
      "failure",
      "neutral",
      "skipped",
      "stale",
      "startup_failure",
      "success",
      "timed_out",
    ]),
  ),
});

export interface ListOptions extends Schema.Schema.Type<typeof listOptions> {}

const viewOptions = Schema.Struct({
  repo: repository,
  runId: positiveInteger,
  attempt: Schema.optionalKey(positiveInteger),
});

export interface ViewOptions extends Schema.Schema.Type<typeof viewOptions> {}

const logsOptions = Schema.Struct({
  ...viewOptions.fields,
  failedOnly: Schema.optionalKey(Schema.Boolean),
  job: Schema.optionalKey(positiveInteger),
});

export interface LogsOptions extends Schema.Schema.Type<typeof logsOptions> {}

const watchOptions = Schema.Struct({
  repo: repository,
  runId: positiveInteger,
  interval: Schema.optionalKey(positiveInteger),
});

export interface WatchOptions extends Schema.Schema.Type<typeof watchOptions> {}

const cancelOptions = Schema.Struct({
  repo: repository,
  runId: positiveInteger,
  force: Schema.optionalKey(Schema.Boolean),
});

export interface CancelOptions extends Schema.Schema.Type<
  typeof cancelOptions
> {}

const listWorkflowsOptions = Schema.Struct({
  repo: repository,
  limit: Schema.optionalKey(positiveInteger),
  all: Schema.optionalKey(Schema.Boolean),
});

export interface ListWorkflowsOptions extends Schema.Schema.Type<
  typeof listWorkflowsOptions
> {}

const workflowSelector = Schema.Struct({
  repo: repository,
  /** File name or ID. */
  workflow: Schema.NonEmptyString,
});

export interface WorkflowSelector extends Schema.Schema.Type<
  typeof workflowSelector
> {}

const viewWorkflowOptions = Schema.Struct({
  ...workflowSelector.fields,
  ref: Schema.optionalKey(Schema.NonEmptyString),
  yaml: Schema.optionalKey(Schema.Boolean),
});

export interface ViewWorkflowOptions extends Schema.Schema.Type<
  typeof viewWorkflowOptions
> {}

const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** Fetch at most `limit` recent runs (default 20), without unbounded pagination. */
export const list = Effect.fn("Workflow.list")(function* (
  input: ListOptions,
): Effect.fn.Return<ReadonlyArray<Run>, GitHubError, GitHub> {
  const query = yield* decodeOptions(listOptions, input);
  const limit = query.limit ?? 20;

  const runs = yield* Api.pageStream(
    repoPages(
      query.repo,
      query.workflow === undefined
        ? "actions/runs"
        : `actions/workflows/${encodeURIComponent(query.workflow)}/runs`,
      {
        per_page: Math.min(limit, 100),
        ...(query.branch !== undefined && { branch: query.branch }),
        ...(query.commit !== undefined && { head_sha: query.commit }),
        ...(query.status !== undefined && { status: query.status }),
      },
    ),
    RunsPage,
  ).pipe(
    Stream.flatMap((page) => Stream.fromIterable(page.workflow_runs)),
    Stream.take(limit),
    Stream.runCollect,
  );

  return runs.map(toRun);
});

const runEndpoint = (query: ViewOptions) =>
  query.attempt === undefined
    ? `actions/runs/${query.runId}`
    : `actions/runs/${query.runId}/attempts/${query.attempt}`;

/** View the latest attempt unless an explicit attempt is supplied. */
export const view = Effect.fn("Workflow.view")(function* (
  input: ViewOptions,
): Effect.fn.Return<Run, GitHubError, GitHub> {
  const query = yield* decodeOptions(viewOptions, input);

  return toRun(
    yield* Api.json(
      repoRequest(query.repo, runEndpoint(query), { method: "GET" }),
      RestRun,
    ),
  );
});

/** Jobs and their steps for the latest attempt, or an explicit attempt. */
export const jobs = Effect.fn("Workflow.jobs")(function* (
  input: ViewOptions,
): Effect.fn.Return<ReadonlyArray<Job>, GitHubError, GitHub> {
  const query = yield* decodeOptions(viewOptions, input);

  const pages = yield* Api.pages(
    repoPages(
      query.repo,
      query.attempt === undefined
        ? `actions/runs/${query.runId}/jobs`
        : `actions/runs/${query.runId}/attempts/${query.attempt}/jobs`,
      { filter: "latest" },
    ),
    JobsPage,
  );

  return pages
    .flatMap((page) => page.jobs)
    .map((job) => ({
      databaseId: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      url: job.html_url ?? "",
      steps: job.steps ?? [],
    }));
});

const jobLog = (repo: string, id: number) =>
  Api.text(repoRequest(repo, `actions/jobs/${id}/logs`, { method: "GET" }));

/**
 * Job logs for a run's latest attempt, or an explicit attempt. Each line of a
 * run-wide read starts with its job's name and a tab. With `failedOnly`, only
 * the jobs that failed are read, whole rather than cut to the failed steps.
 */
export const logs = Effect.fn("Workflow.logs")(function* (
  input: LogsOptions,
): Effect.fn.Return<string, GitHubError, GitHub> {
  const query = yield* decodeOptions(logsOptions, input);

  if (query.job !== undefined) return yield* jobLog(query.repo, query.job);

  const selected = (yield* jobs(query)).filter(
    (job) =>
      !query.failedOnly ||
      job.conclusion === "failure" ||
      job.steps.some((step) => step.conclusion === "failure"),
  );

  const sections = yield* Effect.forEach(selected, (job) =>
    jobLog(query.repo, job.databaseId).pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter(
            (line, index, lines) => line !== "" || index < lines.length - 1,
          )
          .map((line) => `${job.name}\t${line}\n`)
          .join(""),
      ),
    ),
  );

  return sections.join("");
});

const dispatchOptions = Schema.Struct({
  repo: repository,
  workflow: Schema.NonEmptyString,
  ref: Schema.optionalKey(Schema.NonEmptyString),
  inputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export interface DispatchOptions extends Schema.Schema.Type<
  typeof dispatchOptions
> {}

const DefaultBranch = Schema.Struct({ default_branch: Schema.String });

/** Start a `workflow_dispatch` run of a workflow file name or ID, on the default branch without a `ref`. */
export const dispatch = Effect.fn("Workflow.dispatch")(function* (
  input: DispatchOptions,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const query = yield* decodeOptions(dispatchOptions, input);

  const ref =
    query.ref ??
    (yield* Api.json(
      repoRequest(query.repo, "", { method: "GET" }),
      DefaultBranch,
    )).default_branch;

  yield* Api.empty(
    repoRequest(
      query.repo,
      `actions/workflows/${encodeURIComponent(query.workflow)}/dispatches`,
      {
        method: "POST",
        body: {
          ref,
          ...(query.inputs !== undefined && { inputs: query.inputs }),
        },
      },
    ),
  );
});

const openOptions = Schema.Struct({ repo: repository, runId: positiveInteger });

export interface OpenOptions extends Schema.Schema.Type<typeof openOptions> {}

const rerunOptions = Schema.Struct({
  repo: repository,
  runId: positiveInteger,
  /** Rerun only failed jobs and their dependencies. */
  failedOnly: Schema.optionalKey(Schema.Boolean),
  /** Rerun one job, by its `databaseId`, and its dependencies. */
  job: Schema.optionalKey(positiveInteger),
});

export interface RerunOptions extends Schema.Schema.Type<typeof rerunOptions> {}

/** Rerun a whole run, only its failed jobs, or one job. */
export const rerun = Effect.fn("Workflow.rerun")(function* (
  input: RerunOptions,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const query = yield* decodeOptions(rerunOptions, input);

  const endpoint =
    query.job !== undefined
      ? `actions/jobs/${query.job}/rerun`
      : query.failedOnly
        ? `actions/runs/${query.runId}/rerun-failed-jobs`
        : `actions/runs/${query.runId}/rerun`;

  yield* Api.empty(repoRequest(query.repo, endpoint, { method: "POST" }));
});

/** Cancel a run, or force-cancel it with `force`. */
export const cancel = Effect.fn("Workflow.cancel")(function* (
  input: CancelOptions,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const query = yield* decodeOptions(cancelOptions, input);

  yield* Api.empty(
    repoRequest(
      query.repo,
      `actions/runs/${query.runId}/${query.force ? "force-cancel" : "cancel"}`,
      { method: "POST" },
    ),
  );
});

/** Delete a run. */
export const remove = Effect.fn("Workflow.remove")(function* (
  input: OpenOptions,
): Effect.fn.Return<void, GitHubError, GitHub> {
  const query = yield* decodeOptions(openOptions, input);

  yield* Api.empty(
    repoRequest(query.repo, `actions/runs/${query.runId}`, {
      method: "DELETE",
    }),
  );
});

/** A workflow as `gh workflow list` returned it. */
export const WorkflowItem = Schema.Struct({
  id: positiveInteger,
  name: Schema.String,
  path: Schema.String,
  state: Schema.String,
});

export interface WorkflowItem extends Schema.Schema.Type<typeof WorkflowItem> {}

const WorkflowsPage = Schema.Struct({
  workflows: Schema.Array(WorkflowItem),
});

/** List a repository's workflows, at most `limit` (default 50), with disabled ones when `all` is set. */
export const listWorkflows = Effect.fn("Workflow.listWorkflows")(function* (
  input: ListWorkflowsOptions,
): Effect.fn.Return<ReadonlyArray<WorkflowItem>, GitHubError, GitHub> {
  const query = yield* decodeOptions(listWorkflowsOptions, input);

  const workflows = yield* Api.pageStream(
    repoPages(query.repo, "actions/workflows"),
    WorkflowsPage,
  ).pipe(
    Stream.flatMap((page) => Stream.fromIterable(page.workflows)),
    Stream.filter((workflow) => query.all || workflow.state === "active"),
    Stream.take(query.limit ?? 50),
    Stream.runCollect,
  );

  return workflows;
});

/** The workflow summary text, or its YAML with `yaml`, optionally at a branch or tag `ref`. */
export const viewWorkflow = Effect.fn("Workflow.viewWorkflow")(function* (
  input: ViewWorkflowOptions,
): Effect.fn.Return<string, GitHubError, GitHub> {
  const query = yield* decodeOptions(viewWorkflowOptions, input);

  const workflow = yield* Api.json(
    repoRequest(
      query.repo,
      `actions/workflows/${encodeURIComponent(query.workflow)}`,
      { method: "GET" },
    ),
    WorkflowItem,
  );

  if (!query.yaml)
    return `${workflow.name} - ${workflow.path.split("/").at(-1) ?? workflow.path}\nID: ${workflow.id}\nState: ${workflow.state}\n`;

  return yield* Api.text({
    ...repoRequest(query.repo, `contents/${encodePath(workflow.path)}`, {
      method: "GET",
      ...(query.ref !== undefined && { query: { ref: query.ref } }),
    }),
    headers: { accept: "application/vnd.github.raw+json" },
  });
});

const setWorkflowState = (
  query: WorkflowSelector,
  action: "enable" | "disable",
) =>
  Api.empty(
    repoRequest(
      query.repo,
      `actions/workflows/${encodeURIComponent(query.workflow)}/${action}`,
      { method: "PUT" },
    ),
  );

/** Enable a workflow by file name or ID. */
export const enable = Effect.fn("Workflow.enable")(function* (
  input: WorkflowSelector,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* setWorkflowState(
    yield* decodeOptions(workflowSelector, input),
    "enable",
  );
});

/** Disable a workflow by file name or ID. */
export const disable = Effect.fn("Workflow.disable")(function* (
  input: WorkflowSelector,
): Effect.fn.Return<void, GitHubError, GitHub> {
  yield* setWorkflowState(
    yield* decodeOptions(workflowSelector, input),
    "disable",
  );
});

/**
 * Poll a run every `interval` seconds (default 3), emitting it after each
 * poll and ending once it has completed. The stream does not fail when the run
 * does: check the last run's `conclusion`.
 */
export const watch = (
  input: WatchOptions,
): Stream.Stream<Run, GitHubError, GitHub> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const query = yield* decodeOptions(watchOptions, input);
      const interval = Duration.seconds(query.interval ?? 3);

      return Stream.paginate(true, (first) =>
        Effect.gen(function* () {
          if (!first) yield* Effect.sleep(interval);
          const run = yield* view({ repo: query.repo, runId: query.runId });

          return [
            [run],
            run.status === "completed" ? Option.none() : Option.some(false),
          ] as const;
        }),
      );
    }),
  );
