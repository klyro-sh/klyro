/**
 * The bot that a workflow's own token acts as, as each part of GitHub names it.
 * build.ts cannot import from here and keeps the first form as
 * `ACTIONS_AUTHOR`; test/main-failure.test.ts holds the two equal.
 */

/** As the `creator` a list of issues is filtered by, and in what `gh` prints of an issue. */
export const WORKFLOW_CREATOR = "app/github-actions";

/** In a REST answer, as the author of an issue. */
export const WORKFLOW_LOGIN = "github-actions[bot]";

/** In a GraphQL answer, as the author of a comment, beside the type `Bot`: every workflow of the repo has it. */
export const WORKFLOW_BOT = "github-actions";
