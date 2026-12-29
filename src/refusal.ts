/**
 * Errors an owner action raises when it will not do what was asked, so the
 * web server answers them as refusals, not failures: `Refusal` when the state
 * forbids it now (409), `InvalidRequest` when what was asked cannot be done at
 * all (400). The CLI prints their message like any other error.
 */
export class Refusal extends Error {}

/**
 * The change was made, but what goes with it was not, so it is no refusal to
 * the web server (500, with this message) and the activity log gets its line.
 */
export class IncompleteChange extends Refusal {}

export class InvalidRequest extends Error {}
