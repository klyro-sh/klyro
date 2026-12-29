/** What a signed action says when it did not go through: that nothing happened, or that the page cannot tell. */
export interface Failed {
  readonly nothing: string;
  readonly unclear: string;
}
