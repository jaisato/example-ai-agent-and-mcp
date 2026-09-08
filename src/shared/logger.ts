import { pino } from "pino";

// `||` rather than `??`: a `LOG_LEVEL=` line left blank in .env would otherwise
// hand pino an empty level name and crash on the first log call.
const level = process.env.LOG_LEVEL || "info";

export function createLogger(name: string) {
  return pino({
    name,
    level,
    transport:
      process.env.NODE_ENV === "production"
        ? undefined
        : {
            target: "pino-pretty",
            options: { colorize: true, translateTime: "HH:MM:ss.l" },
          },
  });
}

export type Logger = ReturnType<typeof createLogger>;
