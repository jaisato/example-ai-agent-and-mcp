import { describe, expect, it } from "vitest";
import { parseSseEvents } from "./sse.js";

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
});
