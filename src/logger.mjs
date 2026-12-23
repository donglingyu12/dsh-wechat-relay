import fs from 'node:fs';
import path from 'node:path';

/**
 * Small leveled logger that writes to stdout and to a file.
 * Message bodies and tokens are never logged by the relay; only metadata.
 */
export function createLogger({ logFile, verbose = false }) {
  if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return function log(level, message, extra) {
    if (level === 'debug' && !verbose) return;
    let suffix = '';
    if (extra !== undefined) {
      suffix = ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra));
    }
    const line = `${new Date().toISOString()} [${String(level).toUpperCase()}] ${message}${suffix}`;
    console.log(line);
    if (logFile) {
      try { fs.appendFileSync(logFile, line + '\n'); } catch {}
    }
  };
}
