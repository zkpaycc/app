export class SigningPolicyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`Signing policy refused (${code}): ${message}`);
    this.name = 'SigningPolicyError';
    this.code = code;
  }
}
