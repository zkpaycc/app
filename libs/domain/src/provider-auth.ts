export type AuthHeaders = Readonly<Record<string, string>>;

/** Environment variables that hold a provider key, for example `SOLANA_GRPC_AUTH` or `BASE_RPC_AUTH_2`. */
export const PROVIDER_AUTH_VARIABLE = /^[A-Z][A-Z0-9_]*_G?RPC_AUTH(?:_\d+)?$/;

const HEADER_LINE = /^\s*([\w.-]+):[ \t]*([\x21-\x7e][\x20-\x7e]*?)\s*$/;

export function parseProviderAuth(
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, AuthHeaders>> {
  const out: Record<string, AuthHeaders> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!PROVIDER_AUTH_VARIABLE.test(name) || value === undefined || value.trim() === '') continue;
    const [, header, key] = HEADER_LINE.exec(value) ?? [];
    if (header === undefined || key === undefined) {
      throw new Error(`Config error: ${name} must be "<header>: <key>"`);
    }
    out[name] = { [header]: key };
  }
  return out;
}
