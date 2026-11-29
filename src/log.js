// One JSON line per decision. Anything that looks like a token or a secret is replaced before it is written.

const PATTERNS = [/EAA[A-Za-z0-9]{16,}/g, /\bIG[A-Za-z0-9_-]{24,}/g, /((?:access_token|client_secret|code|fb_exchange_token)=)[^&\s"']+/g];

export function createLogger(write = (line) => process.stdout.write(line + "\n"), now = Date.now) {
  const secrets = new Set();
  const redact = (s) => {
    let out = String(s);
    for (const x of secrets) out = out.split(x).join("[redacted]");
    out = out.replace(PATTERNS[0], "[redacted]").replace(PATTERNS[1], "[redacted]").replace(PATTERNS[2], "$1[redacted]");
    return out;
  };
  const log = (event, fields = {}) => {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields }, (_k, v) => (typeof v === "string" ? redact(v) : v));
    write(line);
    if (log.onLine) log.onLine(event, fields);
  };
  // Set by the error reporter: sees every line after it was written.
  log.onLine = null;
  // Exact values to hide wherever they show up (app secret, verify token, access tokens).
  log.addSecret = (s) => {
    if (typeof s === "string" && s.length >= 6) secrets.add(s);
  };
  log.redact = redact;
  return log;
}
