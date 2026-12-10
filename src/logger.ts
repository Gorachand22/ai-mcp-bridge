export type LogLevel = "debug" | "info" | "warn" | "error";

export class Logger {
  constructor(
    private readonly name: string,
    private readonly stderrOnly = true
  ) {}

  info(message: string): void {
    this.write("INFO", message);
  }

  warn(message: string): void {
    this.write("WARN", message);
  }

  error(message: string): void {
    this.write("ERROR", message);
  }

  show(_preserveFocus = true): void {
    // No-op in standalone mode
  }

  dispose(): void {
    // No-op in standalone mode
  }

  private write(level: string, message: string): void {
    const line = `[${new Date().toISOString()}] [${this.name}] [${level}] ${message}`;
    if (this.stderrOnly || level === "ERROR" || level === "WARN") {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}
