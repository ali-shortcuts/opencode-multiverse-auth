/**
 * Dependency-free SSE and line decoders. Unknown chunk shapes are ignored,
 * never thrown (required for resilient lanes such as Duck.ai).
 */

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

export class SseParser {
  private buffer = "";

  /** Feed raw text; returns the complete events that became available. */
  push(text: string): SseEvent[] {
    this.buffer += text.replace(/\r\n?/g, "\n");
    const events: SseEvent[] = [];
    for (;;) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx < 0) break;
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const ev = parseEventBlock(block);
      if (ev) events.push(ev);
    }
    return events;
  }

  /** Flush any trailing event that was not terminated by a blank line. */
  flush(): SseEvent[] {
    const rest = this.buffer;
    this.buffer = "";
    if (!rest.trim()) return [];
    const ev = parseEventBlock(rest);
    return ev ? [ev] : [];
  }
}

function parseEventBlock(block: string): SseEvent | null {
  let data: string[] | null = null;
  let event: string | undefined;
  let id: string | undefined;
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue; // comment / keep-alive
    if (line.startsWith("data:")) {
      data ??= [];
      data.push(line.slice(5).replace(/^ /, ""));
    } else if (line.startsWith("event:")) {
      event = line.slice(6).replace(/^ /, "");
    } else if (line.startsWith("id:")) {
      id = line.slice(3).replace(/^ /, "");
    }
    // unknown fields (retry:, extensions) are ignored by design
  }
  if (data === null) return null;
  return { data: data.join("\n"), event, id };
}

export async function* sseEvents(
  source: AsyncIterable<Uint8Array>
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const parser = new SseParser();
  for await (const chunk of source) {
    const events = parser.push(decoder.decode(chunk, { stream: true }));
    for (const ev of events) yield ev;
  }
  const tail = parser.push(decoder.decode());
  for (const ev of tail) yield ev;
  for (const ev of parser.flush()) yield ev;
}

/** Newline-delimited stream (NDJSON / chunked text lines, e.g. Duck.ai). */
export async function* lineStream(source: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of source) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      yield buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) yield buffer;
}
