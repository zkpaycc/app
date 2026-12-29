const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export interface ReturnLinkOptions {
  readonly allowLocalhost?: boolean | undefined;
}

export function isLinkToWebsite(text: string, options: ReturnLinkOptions = {}): boolean {
  const url = URL.parse(text);
  if (url === null) return false;
  const host = url.hostname.replace(/\.+$/, '');
  const rawHost = extractRawHost(text);
  const isDecimalOrHexIp = rawHost !== host && IPV4.test(host);
  const isLoopback = host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1';
  if (options.allowLocalhost === true && url.protocol === 'http:' && isLoopback && !isDecimalOrHexIp) {
    return !hasLogin(text, url);
  }
  if (url.protocol !== 'https:') return false;
  const isAddress = IPV4.test(host) || host.startsWith('[');
  return !isAddress && !isLoopback && !hasLogin(text, url);
}

function extractRawHost(text: string): string {
  const afterScheme = text.slice(text.indexOf('://') + 3);
  const [authority = ''] = afterScheme.split(/[/?#]/);
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  if (hostPort.startsWith('[')) return hostPort.slice(0, hostPort.indexOf(']') + 1);
  return (hostPort.split(':')[0] ?? '').toLowerCase().replace(/\.+$/, '');
}

function hasLogin(text: string, { username, password }: URL): boolean {
  const afterScheme = text.slice(text.indexOf('://') + 3);
  const [authority = ''] = afterScheme.split(/[/?#]/);
  return username !== '' || password !== '' || authority.includes('@');
}
