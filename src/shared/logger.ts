import { pino } from "pino";

const level = process.env.LOG_LEVEL ?? "info";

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
