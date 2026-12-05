// ログの記録。ログの設定の「記録するレベル」以上のものを DB と標準出力に書く。
import type { Db } from "./db.ts";
import { LOG_LEVELS } from "./transfer.ts";
import type { LogLevel } from "./types.ts";

export class Logger {
  private db: Db;
  private level: number;

  constructor(db: Db) {
    this.db = db;
    this.level = LOG_LEVELS.indexOf(db.getLogSettings().level);
  }

  // 記録するレベルを変える。ログの設定を変えたあとに呼ぶ。
  setLevel(level: LogLevel): void {
    this.level = LOG_LEVELS.indexOf(level);
  }

  debug(message: string): void {
    this.write("debug", message);
  }

  info(message: string): void {
    this.write("info", message);
  }

  warn(message: string): void {
    this.write("warn", message);
  }

  error(message: string): void {
    this.write("error", message);
  }

  private write(level: LogLevel, message: string): void {
    if (LOG_LEVELS.indexOf(level) < this.level) return;
    const at = Date.now();
    this.db.addLog(at, level, message);
    console.log(`${new Date(at).toISOString()} ${level} ${message}`);
  }
}

// 例外の内容を 1 行にする。
export function errorText(e: unknown): string {
  return (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/\s+/g, " ");
}
