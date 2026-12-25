export interface Api {
  readonly url: string;
  readonly fetch: typeof fetch;
}

export type Json = Readonly<Record<string, unknown>>;

interface Call {
  /** Makes it a POST. */
  readonly body?: Json;
  readonly headers?: Readonly<Record<string, string>>;
}

export async function call<T>(api: Api, path: string, { body, headers }: Call = {}): Promise<T> {
  const answer = await api.fetch(`${api.url}${path}`, {
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  if (!answer.ok) throw new Error(`${path} answered ${String(answer.status)}: ${await answer.text()}`);
  return (await answer.json()) as T;
}
