import { describe, expect, it } from "vitest";
import { type RemoteState, remoteStatusLines } from "../src/remote/admin.js";

const ON = "Full portal: on. Every owner action and the web terminal are served over Tailscale; `klyro config set remote.full false` turns it off.";
const OFF = "Full portal: off. `klyro config set remote.full true` opens every owner action and the web terminal over Tailscale.";

const routed: RemoteState = {
  enabled: true,
  login: "o@x",
  httpsPort: 8443,
  origin: "https://mac.tail1234.ts.net:8443",
  backend: "http://127.0.0.1:6780",
  route: { ok: true, detail: "The route is in place." },
  full: true,
};

describe("remoteStatusLines", () => {
  it("ends with the full portal line while remote access is on with a route", () => {
    expect(remoteStatusLines(routed, []).at(-1)).toBe(ON);
    expect(remoteStatusLines({ ...routed, full: false }, []).at(-1)).toBe(OFF);
  });

  it("gives two lines while remote access is on without a route", () => {
    const { origin: _o, backend: _b, route: _r, ...unrouted } = routed;
    const lines = remoteStatusLines({ ...unrouted, full: false }, []);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(OFF);
    expect(remoteStatusLines(unrouted, [])).toHaveLength(2);
    expect(remoteStatusLines(unrouted, [])[1]).toBe(ON);
  });

  it("says only that remote access is off while it is off, whatever remote.full says", () => {
    expect(remoteStatusLines({ ...routed, enabled: false }, [])).toEqual(["Remote access is off. `klyro remote setup` turns it on."]);
  });
});
