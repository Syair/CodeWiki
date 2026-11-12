import { describe, expect, it } from "vitest";
import { extractHosts } from "./hosts";

const hosts = async (source: string, lang: "typescript" | "python" = "typescript") =>
  (await extractHosts(source, lang)).map(({ host, line }) => `${host}:${line}`);

describe("extractHosts", () => {
  it("reads the host of a URL in a string or template literal, with its line", async () => {
    const source = [
      'const a = "https://api.github.com/repos";',
      "const b = `https://API.Mailchannels.net/tx/v1/${path}`;",
      "const c = 'wss://stream.example.io:443/x';",
    ].join("\n");
    expect(await hosts(source)).toEqual([
      "api.github.com:1",
      "api.mailchannels.net:2",
      "stream.example.io:3",
    ]);
  });

  it("ignores comments, and a Python docstring", async () => {
    expect(await hosts('// see https://docs.stripe.com/api\nconst x = 1;')).toEqual([]);
    const python = ['def f():', '    """See https://docs.stripe.com/api."""', '    return "https://api.stripe.com/v1"'].join("\n");
    expect(await hosts(python, "python")).toEqual(["api.stripe.com:3"]);
  });

  it("drops loopback, documentation names and namespaces", async () => {
    const source = [
      'const a = "http://localhost:3000";',
      'const b = "http://127.0.0.1/x";',
      'const c = "https://example.com/x";',
      'const d = "http://www.w3.org/2000/svg";',
      'const e = "https://app.internal/x";',
    ].join("\n");
    expect(await hosts(source)).toEqual([]);
  });

  it("drops a host that is only the fixed start of an interpolated one", async () => {
    expect(await hosts("const a = `https://s3.${region}.amazonaws.com/x`;")).toEqual([]);
  });

  it("takes a literal that is a host and nothing else, from three labels up", async () => {
    const source = ['const a = "smtp.sendgrid.net";', 'const b = "socket.io";', 'const c = "a.b.c";'].join("\n");
    expect(await hosts(source)).toEqual(["smtp.sendgrid.net:1"]);
  });
});
