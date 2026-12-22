# Security Policy

## Reporting a Vulnerability

Report security vulnerabilities privately to **security@zkpay.cc** or through GitHub Private Vulnerability Reporting on this repository once public.

Do **not** open public GitHub issues for suspected security vulnerabilities.

### Scope & Phishing Reports

- **Security vulnerabilities** (smart contracts, payment ID codec, address derivation, SDK verification, API authorization, webhook signing, checkout address display): email **security@zkpay.cc**.
- **Phishing links, spoofed domains, or impersonation**: report to the abuse contact rather than the security inbox.

## Response & Disclosure Targets

- **Acknowledgement**: within 2 business days.
- **Initial triage assessment**: within 5 business days.
- **Remediation targets** (for production deployments):
  - Critical: 7 days
  - High: 30 days
  - Medium: 90 days
- **Coordinated disclosure**: we publish a security advisory once a fix is released, crediting reporters if desired. If a reported issue remains unfixed after 90 days, the reporter may disclose publicly.

See `https://zkpay.cc/.well-known/security.txt` (RFC 9116) for canonical disclosure contacts and expiration metadata.
