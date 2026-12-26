export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogSink = (line: string) => void;

export const REDACTED_VALUE = '[REDACTED]';

const SEVERITY_MAP: Readonly<Record<LogLevel, string>> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
};

const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'xapikey',
  'xtoken',
  'apikey',
  'webhookurl',
  'webhookbody',
  'metadata',
  'privatekey',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'mnemonic',
  'seed',
  'bearer',
  'accesstoken',
  'refreshtoken',
  'jwttoken',
]);

const SENSITIVE_KEY_SUBSTRINGS = [
  'authorization',
  'cookie',
  'apikey',
  'webhookurl',
  'webhookbody',
  'privatekey',
  'secret',
  'password',
  'mnemonic',
] as const;

const MAX_REDACT_DEPTH = 10;

function normalizeLogKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveLogKey(key: string): boolean {
  const norm = normalizeLogKey(key);
  if (SENSITIVE_KEY_EXACT.has(norm)) return true;
  for (const sub of SENSITIVE_KEY_SUBSTRINGS) {
    if (norm.includes(sub)) return true;
  }
  return false;
}

export function redactLogString(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, `Bearer ${REDACTED_VALUE}`)
    .replace(/\bzk_(?:live|test)_[A-Za-z0-9_-]{8,}/g, REDACTED_VALUE)
    .replace(/\b((?:postgres|postgresql|redis|rediss):\/\/)([^/\s@]+)@/gi, `$1${REDACTED_VALUE}@`)
    .replace(
      /\b((?:private[_-]?key|api[_-]?key|secret|password|token)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      `$1${REDACTED_VALUE}`,
    );
}

function redactRecursive(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactLogString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString(10);
  if (depth >= MAX_REDACT_DEPTH) return '[MAX_DEPTH]';

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    return `bytes(${String(value.byteLength)})`;
  }
  if (value instanceof Error) return describeError(value, depth, seen);
  if (typeof value !== 'object') {
    return typeof value === 'symbol' ? value.toString() : '[UNSERIALIZABLE]';
  }

  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveLogKey(k)) {
      out[k] = REDACTED_VALUE;
    } else {
      out[k] = redactRecursive(v, depth + 1, seen);
    }
  }
  return out;
}

function describeError(
  error: Error,
  depth: number,
  seen: WeakSet<object>,
): Readonly<Record<string, unknown>> {
  const { name, message, cause } = error;
  return {
    name,
    message: redactLogString(message),
    ...('code' in error && typeof error.code === 'string' && { code: error.code }),
    ...(cause instanceof Error && { cause: redactRecursive(cause, depth + 1, seen) }),
  };
}

export function redactLogValue(value: unknown): unknown {
  return redactRecursive(value, 0, new WeakSet<object>());
}

export interface StructuredLoggerOptions {
  readonly service: string;
  readonly sink?: LogSink;
  readonly minLevel?: LogLevel;
  readonly nowFn?: () => Date;
  readonly bindings?: Readonly<Record<string, unknown>>;
}

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class StructuredLogger {
  private readonly service: string;
  private readonly sink: LogSink;
  private readonly minLevel: LogLevel;
  private readonly nowFn: () => Date;
  private readonly bindings: Readonly<Record<string, unknown>>;

  constructor(options: StructuredLoggerOptions) {
    this.service = options.service;
    this.sink =
      options.sink ??
      ((line: string) => {
        process.stdout.write(`${line}\n`);
      });
    this.minLevel = options.minLevel ?? 'info';
    this.nowFn = options.nowFn ?? (() => new Date());
    this.bindings = options.bindings ?? {};
  }

  child(bindings: Readonly<Record<string, unknown>>): StructuredLogger {
    return new StructuredLogger({
      service: this.service,
      sink: this.sink,
      minLevel: this.minLevel,
      nowFn: this.nowFn,
      bindings: { ...this.bindings, ...bindings },
    });
  }

  log(level: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return;
    const merged: Record<string, unknown> = {
      ...this.bindings,
      ...(fields ?? {}),
    };
    const redactedFields = redactLogValue(merged) as Record<string, unknown>;
    const entry: Record<string, unknown> = {
      timestamp: this.nowFn().toISOString(),
      severity: SEVERITY_MAP[level],
      level,
      service: this.service,
      message: redactLogString(message),
      ...redactedFields,
    };
    this.sink(JSON.stringify(entry));
  }

  debug(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.log('debug', message, fields);
  }

  info(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.log('info', message, fields);
  }

  warn(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.log('warn', message, fields);
  }

  error(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.log('error', message, fields);
  }
}

export function createLogger(
  service: string,
  options: Omit<StructuredLoggerOptions, 'service'> = {},
): StructuredLogger {
  return new StructuredLogger({ service, ...options });
}
