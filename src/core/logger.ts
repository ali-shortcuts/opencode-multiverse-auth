/**
 * Structured logger with field redaction. Prompts, completions, tokens,
 * cookies and raw response bodies are never accepted into fields.
 */

const REDACT_KEY_RE =
  /prompt|message|content|completion|cookie|token|authorization|api[-_]?key|secret|password|body|response/i;

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function sanitizeFields(fields: LogFields | undefined): LogFields {
  const out: LogFields = {};
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    out[key] = REDACT_KEY_RE.test(key) ? "[redacted]" : value;
  }
  return out;
}

export type LogSink = (level: LogLevel, event: string, fields: LogFields) => void;

export interface Logger {
  child(defaults: LogFields): Logger;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export function createLogger(options?: {
  level?: LogLevel;
  sink?: LogSink;
  defaultFields?: LogFields;
}): Logger {
  const level = options?.level ?? "info";
  const defaultFields = options?.defaultFields ?? {};
  const sink: LogSink =
    options?.sink ??
    ((lvl, event, fields) => {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level: lvl,
        event,
        ...sanitizeFields(fields)
      });
      (lvl === "error" ? console.error : lvl === "warn" ? console.warn : console.log)(line);
    });

  const emit = (lvl: LogLevel, event: string, fields?: LogFields): void => {
    if (LEVEL_ORDER[lvl] < LEVEL_ORDER[level]) return;
    // redaction happens before any sink (default or custom) ever sees fields
    sink(lvl, event, sanitizeFields({ ...defaultFields, ...fields }));
  };

  return {
    child: (defaults) =>
      createLogger({ level, sink, defaultFields: { ...defaultFields, ...defaults } }),
    debug: (e, f) => emit("debug", e, f),
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f)
  };
}
