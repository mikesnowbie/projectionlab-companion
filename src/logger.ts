import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import { logDir } from "./paths.js";

const rotateTransport = new DailyRotateFile({
  dirname: logDir(),
  filename: "projectionlab-companion-%DATE%.log",
  datePattern: "YYYY-MM-DD",
  maxFiles: "7d",
  zippedArchive: false,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.json()
  ),
});

export const logger = winston.createLogger({
  silent: process.env.PROJECTIONLAB_COMPANION_QUIET === "1",
  level: process.env.LOG_LEVEL ?? "info",
  transports: [
    rotateTransport,
    new winston.transports.Console({
      stderrLevels: ["error", "warn", "info", "http", "verbose", "debug", "silly"],
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      ),
    }),
  ],
});
