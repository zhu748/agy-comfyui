import type { LogEntry } from "./types.js";

const MAX_LOG_ENTRIES = 300;

class PluginLogger {
  private entries: LogEntry[] = [];
  private debugEnabled = false;
  private stderrOutput = true;

  setDebug(enabled: boolean): void {
    this.debugEnabled = enabled;
  }

  setStderrOutput(enabled: boolean): void {
    this.stderrOutput = enabled;
  }

  private push(level: LogEntry["level"], scope: string, message: string, data?: unknown): void {
    if (level === "debug" && !this.debugEnabled) {
      return;
    }
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      scope,
      message,
      ...(data !== undefined ? { data } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_LOG_ENTRIES);
    }
    if (this.stderrOutput) {
      const suffix = data !== undefined ? ` ${safeStringify(data)}` : "";
      process.stderr.write(`[${entry.ts}] [${level.toUpperCase()}] [${scope}] ${message}${suffix}\n`);
    }
  }

  debug(scope: string, message: string, data?: unknown): void {
    this.push("debug", scope, message, data);
  }

  info(scope: string, message: string, data?: unknown): void {
    this.push("info", scope, message, data);
  }

  warn(scope: string, message: string, data?: unknown): void {
    this.push("warn", scope, message, data);
  }

  error(scope: string, message: string, data?: unknown): void {
    this.push("error", scope, message, data);
  }

  getEntries(limit = 100): LogEntry[] {
    if (limit <= 0) return [];
    return this.entries.slice(-limit);
  }

  clear(): void {
    this.entries = [];
  }
}

function safeStringify(value: unknown): string {
  try {
    if (value instanceof Error) {
      return JSON.stringify({ name: value.name, message: value.message });
    }
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export const logger = new PluginLogger();
