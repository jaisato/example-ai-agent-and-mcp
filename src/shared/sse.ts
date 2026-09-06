/**
 * Server-Sent Events, as a client reads them.
 *
 * Yields the `data` payload of each event in a `text/event-stream` body: lines
 * are split on `\n` (a trailing `\r` is dropped), `data:` fields of one event
 * are joined with newlines, comment lines (`: keep-alive`) are skipped, and a
 * blank line ends the event. Other fields (`event`, `id`, `retry`) are ignored -
 * A2A only uses `data`. A trailing event without its blank line is flushed at
 * the end of the body so a stream that is cut short still yields what arrived.
 */
export async function* parseSseEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (line === "") {
        if (data.length > 0) {
          yield data.join("\n");
          data = [];
        }
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
      }
      newline = buffer.indexOf("\n");
    }
  }

  buffer += decoder.decode();
  const last = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
  if (last.startsWith("data:")) {
    const value = last.slice("data:".length);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  if (data.length > 0) yield data.join("\n");
}
