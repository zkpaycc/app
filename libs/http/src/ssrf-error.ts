export type SsrfErrorCode =
  | 'url_not_allowed'
  | 'dns_failed'
  | 'dns_timeout'
  | 'ip_not_allowed'
  | 'redirect_not_followed'
  | 'timeout'
  | 'aborted'
  | 'network_error';

export class SsrfHttpError extends Error {
  override readonly name = 'SsrfHttpError';

  constructor(
    readonly code: SsrfErrorCode,
    message: string,
  ) {
    super(message);
  }
}
