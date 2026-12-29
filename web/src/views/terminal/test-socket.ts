/** A stand-in for the browser's WebSocket: a suite opens, answers and closes it. */
export class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  readonly sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: (event: { code: number }) => void;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: unknown) {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }
  close() {
    this.readyState = 3;
  }
  opened() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Output of the program. */
  screen() {
    this.onmessage?.({ data: new Uint8Array([65]).buffer });
  }
  text(data: string) {
    this.onmessage?.({ data });
  }
  closed(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

/** The sockets made so far; a suite empties it before each test. */
export const sockets: FakeSocket[] = [];
export const socket = (n = 0): FakeSocket => {
  const found = sockets[n];
  if (found === undefined) throw new Error(`no socket ${n}`);
  return found;
};
