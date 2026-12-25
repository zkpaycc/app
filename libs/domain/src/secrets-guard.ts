import { createHash } from 'node:crypto';
import { unescape } from 'node:querystring';

/** Of the plain form of each. The values stay out of the code, because one of them was leaked. */
export const PUBLIC_SECRETS_SHA256 = {
  leakedPhrase: 'e488f226c1f5478749524bfdbbf034a1b1e0d0266d55a278bdcd265a4b122e3e',
  anvilPhrase: 'f79cd64f9cea237897b8133e4b905b361c6f166faa5a1c64c32280938f5b707e',
  anvilFirstKey: 'bc1a50966c9e6486bc4ebf880b51611a2a97fcb8e7a6976e9b81a9e3e8ca0e3c',
  composeJwtSecret: '9e87056c7842101ab5a8d7f9a4457f226552a492d89f86e6718371a55831dd0b',
  composeIpHashPepper: 'a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e',
  composeDatabasePassword: '254b3553e48853e355d5c6b78ad2c6106764f519e00674ed1bbae538f36d2dd4',
  firstPasswordOfAppRole: '68a2b2f8a6362a0d51308a43707cfb6ca40f3d696216f7f83d00733b4c4f16e3',
  firstPasswordOfMigrateRole: '026ae2b09ab2014da926973c142b5aadbd00565c5168808aa0c63015dc31c5d3',
} as const;

const KNOWN: ReadonlySet<string> = new Set(Object.values(PUBLIC_SECRETS_SHA256));

/** The error names the variable, never its value. */
export function assertNoPublicSecret(env: Readonly<Record<string, string | undefined>>): void {
  for (const [name, value = ''] of Object.entries(env)) {
    if (isPublic(value) || isPublic(passwordOf(value))) {
      throw new Error(`Config error: ${name} holds a secret that is public`);
    }
  }
}

function isPublic(secret: string): boolean {
  return KNOWN.has(createHash('sha256').update(toPlainForm(secret), 'utf8').digest('hex'));
}

/** Quotes, `0x`, capital letters and other white space do not make a public secret a new one. */
function toPlainForm(secret: string): string {
  return secret
    .trim()
    .replace(/^(["'])(.*)\1$/s, '$2')
    .replace(/^0x/i, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function passwordOf(url: string): string {
  return unescape(URL.parse(url)?.password ?? '');
}
