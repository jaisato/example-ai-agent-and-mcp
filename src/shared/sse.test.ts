import { describe, expect, it } from "vitest";
import { parseSseEvents, SseLimitExceeded } from "./sse.js";

async function* chunks(...pieces: string[]): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const piece of pieces) yield encoder.encode(piece);
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const event of parseSseEvents(body)) out.push(event);
  return out;
}

describe("parseSseEvents", () => {
  it("yields one payload per event, joining multi-line data and skipping comments", async () => {
    const events = await collect(
      chunks(
        'data: {"a":1}\n\n',
        ": keep-alive\n\n",
        "event: custom\ndata: line one\ndata: line two\n\n",
        "data:no-space\n\n",
      ),
    );
    expect(events).toEqual(['{"a":1}', "line one\nline two", "no-space"]);
  });

  it("reassembles events split across chunks and tolerates CRLF", async () => {
    const events = await collect(chunks("da", 'ta: {"a"', ":1}\r\n\r\ndata: 2\r\n", "\r\n"));
    expect(events).toEqual(['{"a":1}', "2"]);
  });

  /**
   * The format allows CR, LF and CRLF, and only LF was looked for - so against
   * a server that terminates with bare carriage returns nothing was ever a
   * line: the whole stream piled up in the buffer and came out at the end as
   * one malformed payload instead of its events. The bundled server emits LF,
   * which is why nothing here noticed.
   */
  it("reads a stream terminated with bare carriage returns", async () => {
    const events = await collect(chunks('data: {"a":1}\r\r', "data: 2\r\r"));
    expect(events).toEqual(['{"a":1}', "2"]);
  });

  /**
   * And a CR at the end of a chunk is not a line yet: the next chunk may begin
   * with the LF that makes it one CRLF, and splitting there would invent the
   * blank line that ends an event - cutting the payload in two.
   */
  it("does not split a CRLF that straddles two chunks", async () => {
    expect(await collect(chunks("data: one\r", "\ndata: two\r", "\n\r\n"))).toEqual(["one\ntwo"]);
  });

  it("flushes a final event that was cut off before its blank line", async () => {
    // A stream that ends mid-way (the connection dropped) still yields the
    // last complete data line, so a client can act on what did arrive.
    expect(await collect(chunks("data: first\n\ndata: last"))).toEqual(["first", "last"]);
  });

  it("does not decode a multi-byte character split across chunks twice", async () => {
    const encoded = new TextEncoder().encode("data: héllo\n\n");
    const cut = 8; // inside the two-byte "é"
    async function* split() {
      yield encoded.slice(0, cut);
      yield encoded.slice(cut);
    }
    expect(await collect(split())).toEqual(["héllo"]);
  });

  /**
   * Neither accumulator empties on its own: a line grows until a terminator
   * arrives and an event grows until a blank line does. An agent that sends
   * neither keeps the connection alive with the very bytes that fill the heap,
   * so the stream deadline never fires - receiving is what resets it - and the
   * process dies of memory instead of reporting a broken stream.
   */
  it("refuses a line that never ends", async () => {
    // Finite here only so a parser without the cap fails this test instead of
    // running until the box gives out: 1.5 M characters of one line.
    async function* endless() {
      for (let i = 0; i < 15; i++) yield new TextEncoder().encode("data: " + "x".repeat(100_000));
    }

    await expect(collect(endless())).rejects.toBeInstanceOf(SseLimitExceeded);
  });

  it("refuses an event that never ends", async () => {
    // Terminated lines, so the line cap is not what stops this: what is
    // missing is the blank line that would flush them.
    async function* endlessEvent() {
      for (let i = 0; i < 45; i++) {
        yield new TextEncoder().encode("data: " + "x".repeat(100_000) + "\n");
      }
    }

    await expect(collect(endlessEvent())).rejects.toBeInstanceOf(SseLimitExceeded);
  });

  it("lets a large but finite event through", async () => {
    const payload = "x".repeat(500_000);

    await expect(collect(chunks(`data: ${payload}\n\n`))).resolves.toEqual([payload]);
  });

  /**
   * The cap is about a line that never ends, and only what is left after the
   * complete ones have been taken is that line. Checked before they were
   * taken, it measured the read instead - and chunk boundaries are the
   * network's business, so two well-formed events arriving together were
   * refused as one line of 1.2 million characters, each of them well inside
   * what this will hold.
   */
  it("takes several complete lines from one chunk, whatever they come to together", async () => {
    const first = "a".repeat(600_000);
    const second = "b".repeat(600_000);

    await expect(collect(chunks(`data: ${first}\n\ndata: ${second}\n\n`))).resolves.toEqual([
      first,
      second,
    ]);
  });
});
