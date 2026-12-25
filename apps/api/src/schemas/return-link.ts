const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The rule of the pay page, which shows a link back to a website and hides any other. */
export function isLinkToWebsite(text: string): boolean {
  const url = URL.parse(text);
  if (url?.protocol !== 'https:') return false;
  const host = url.hostname.replace(/\.+$/, '');
  const isAddress = IPV4.test(host) || host.startsWith('[');
  const isThisComputer = host === 'localhost' || host.endsWith('.localhost');
  return !isAddress && !isThisComputer && !hasLogin(text, url);
}

/** The `URL` of `https://@shop.example` no longer shows that there was an `@`. */
function hasLogin(text: string, { username, password }: URL): boolean {
  const [authority = ''] = text.slice('https://'.length).split(/[/?#]/);
  return username !== '' || password !== '' || authority.includes('@');
}
