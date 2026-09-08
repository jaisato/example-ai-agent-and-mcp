/**
 * Server-Sent Events, as a client reads them.
 *
 * Yields the `data` payload of each event in a `text/event-stream` body:
 * `data:` fields of one event are joined with newlines, comment lines
 * (`: keep-alive`) are skipped, and a blank line ends the event. Other fields
 * (`event`, `id`, `retry`) are ignored - A2A only uses `data`. A trailing event
 * without its blank line is flushed at the end of the body so a stream that is
 * cut short still yields what arrived.
 *
 * Lines end with CRLF, CR or LF, all three of which the format allows. Only
 * `\n` was looked for, so a server that terminates with bare carriage returns
 * produced no line at all: the whole stream accumulated in the buffer and came
 * out at the end as one malformed payload rather than as its events. The
 * bundled server emits LF, which is why nothing here noticed.
 *
 * Both accumulators are bounded, because neither empties on its own: a line
 * grows until a terminator arrives and an event grows until a blank line does,
 * and an agent that never sends either - broken, or hostile, and `--agent`
 * points wherever the caller says - keeps the connection alive by the very
 * bytes that fill the heap. The stream deadline does not save the process:
 * receiving is what resets it. So a line or an event past its cap ends the
 * stream with an error, which the client reports and exits on, rather than
 * with an out-of-memory kill.
 */
export async function* parseSseEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  let eventChars = 0;

  /** Consumes one line; returns the event it completed, if it completed one. */
  const take = (line: string): string | null => {
    if (line === "") {
      if (data.length === 0) return null;

      const event = data.join("\n");
      data = [];
      eventChars = 0;
      return event;
    }

    if (!line.startsWith(":")) {
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") {
        eventChars += value.length + 1;

        if (eventChars > MAX_EVENT_CHARS) {
          throw new SseLimitExceeded(
            `event exceeds ${MAX_EVENT_CHARS} characters with no blank line to end it`,
          );
        }

        data.push(value);
      }
    }

    return null;
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    for (let split = nextLine(buffer, false); split !== null; split = nextLine(buffer, false)) {
      buffer = split[1];
      const event = take(split[0]);
      if (event !== null) yield event;
    }

    // After the lines are out, not before: what the cap is about is a line
    // that never ends, and only the remainder is that line. Chunk boundaries
    // are the network's business, so one read can carry several complete lines
    // - two events of 600,000 characters arriving together were refused as one
    // overlong line of 1.2 million, a stream that is perfectly well formed and
    // well inside what this will hold.
    if (buffer.length > MAX_LINE_CHARS) {
      throw new SseLimitExceeded(`line exceeds ${MAX_LINE_CHARS} characters with no terminator`);
    }
  }

  buffer += decoder.decode();

  // Again with the stream ended, which is what settles a buffer left holding a
  // lone CR: mid-stream it may be the first half of a CRLF the next chunk
  // completes, and at the end it is a line terminator like any other.
  for (let split = nextLine(buffer, true); split !== null; split = nextLine(buffer, true)) {
    buffer = split[1];
    const event = take(split[0]);
    if (event !== null) yield event;
  }

  // Whatever is left has no terminator at all.
  if (buffer !== "") take(buffer);
  if (data.length > 0) yield data.join("\n");
}

/**
 * How long one line may get before its terminator arrives, in characters.
 *
 * An A2A event is a JSON envelope on a single `data:` line, so the line cap is
 * what actually bounds an event of one line; the other cap catches an event
 * spread over many. Generous - an artifact of a megabyte is a strange thing to
 * send and not a wrong one - and finite, which is the point.
 */
const MAX_LINE_CHARS = 1_000_000;

/** How much `data:` one event may carry before a blank line ends it. */
const MAX_EVENT_CHARS = 4_000_000;

/** A stream that would have to be buffered past what this client will hold. */
export class SseLimitExceeded extends Error {
  constructor(what: string) {
    super(`the agent's event stream is malformed: ${what}`);
    this.name = "SseLimitExceeded";
  }
}

const LINE_BREAK = /\r\n|[\r\n]/;

/**
 * The next line and what follows it, or null when the buffer holds no complete
 * line yet.
 *
 * A CR at the very end of a buffer that is still being filled is not a line
 * break yet: the next chunk may begin with the LF that makes it a CRLF, and
 * splitting there would invent a blank line - which in this format is the end
 * of an event, so the payload would be cut in two.
 */
function nextLine(buffer: string, streamEnded: boolean): [string, string] | null {
  const match = LINE_BREAK.exec(buffer);

  if (match === null) return null;
  if (!streamEnded && match[0] === "\r" && match.index === buffer.length - 1) return null;

  return [buffer.slice(0, match.index), buffer.slice(match.index + match[0].length)];
}
