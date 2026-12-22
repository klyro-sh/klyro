/** A refused role setting or a role plugin that cannot be built; the CLI prints its message. */
export class RoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoleError";
  }
}
