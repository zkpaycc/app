import { API_ERROR_CODES } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId, VerifiedAnchor } from '@zkpay/core';
import type { Network, SchemeDeployment } from '@zkpay/registry';
import { unavailable, unprocessable } from '../../common/refusals.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { Blame } from '../blame.js';

export interface PaymentContract {
  readonly network: Network;
  readonly deployment: SchemeDeployment;
}

const CLOSED_STATUSES: readonly string[] = ['issuance-closed', 'recovery-only'];
const SDK_ADVICE = 'Update @zkpay/sdk to the latest version.';
const SDK_UPDATE = { action: 'upgrade_sdk', package: '@zkpay/sdk' } as const;

export function findAdapter(
  { fields }: DecodedId,
  { registry }: ApiRuntimeService,
): AnyFamilyAdapter {
  const adapter = registry.adapterSet.getByCode(fields.family);
  if (adapter === undefined) {
    throw unprocessable(
      API_ERROR_CODES.unsupportedFamily,
      `zkpay does not support family ${String(fields.family)} of this id.`,
      'id',
    );
  }
  if (adapter.schemes.includes(fields.scheme)) return adapter;
  throw unprocessable(
    API_ERROR_CODES.unsupportedScheme,
    `zkpay does not support the scheme ${adapter.family}/${String(fields.scheme)} of this id.`,
    'id',
  );
}

export function findContract(
  { fields }: DecodedId,
  adapter: AnyFamilyAdapter,
  blame: Blame,
  { registry, config }: ApiRuntimeService,
): PaymentContract {
  const network = registry.client.getNetworkByRef(adapter.family, fields.networkRef);
  const closed = (message: string, details?: Readonly<Record<string, unknown>>) =>
    unprocessable(API_ERROR_CODES.networkNotActive, message, blame('network'), details);
  if (network === undefined) throw closed('zkpay does not know the network of this id.');
  if (!registry.isNetworkEnabled(network.caip2)) {
    throw closed(`Network "${network.caip2}" is not enabled on this server.`);
  }
  if (config.issuanceClosedNetworks.includes(network.caip2)) {
    throw closed(
      `Network "${network.caip2}" is closed for new payments. Payments you already created keep working.`,
      { network: network.caip2, reason: 'issuance_closed' },
    );
  }

  const scheme = `${adapter.family}/${String(fields.scheme)}`;
  const deployment = registry.client.getSchemeDeployment(network.caip2, scheme);
  if (deployment !== undefined && CLOSED_STATUSES.includes(deployment.status)) {
    const successor = findSuccessor(deployment, registry.client.getSnapshot().schemeDeployments);
    throw schemeClosed(deployment, successor, blame);
  }
  if (deployment?.status !== 'active') {
    throw closed(`Scheme "${scheme}" is not active on "${network.caip2}".`);
  }
  return { network, deployment };
}

/** What the chain confirmed once stays true, so it is asked only once. */
export async function verifyAnchor(
  decoded: DecodedId,
  adapter: AnyFamilyAdapter,
  { deployment }: PaymentContract,
  blame: Blame,
  runtime: ApiRuntimeService,
): Promise<VerifiedAnchor> {
  const { caip2: network, scheme, anchor: expected } = deployment;
  const { anchor } = decoded.fields;
  if (!Buffer.from(adapter.parseAddress(expected)).equals(anchor)) {
    throw unprocessable(
      API_ERROR_CODES.unsupportedAnchor,
      `Payment ID anchor does not match the active contract for "${scheme}" on "${network}". ${SDK_ADVICE}`,
      blame('network'),
      { scheme, network, expected_anchor: expected, ...SDK_UPDATE },
    );
  }

  const cacheKey = `${network}\0${scheme}\0${Buffer.from(anchor).toString('hex')}`;
  const proven = runtime.verifiedAnchorCache.get(cacheKey);
  if (proven !== undefined) return proven;

  const reader = runtime.getReader(network);
  const check = await adapter.checkAnchor(decoded, reader === undefined ? undefined : { reader });
  if (check.status === 'unchecked') {
    throw unavailable(new Error(`Could not read ${network}`, { cause: check.cause }));
  }
  if (check.status === 'unsupported') {
    throw unprocessable(
      API_ERROR_CODES.unsupportedAnchor,
      `The contract of this id could not be verified (${check.reason}).`,
      blame('network'),
      { reason: check.reason },
    );
  }
  runtime.verifiedAnchorCache.set(cacheKey, check.anchor);
  return check.anchor;
}

function schemeClosed(
  { scheme, caip2: network, status }: SchemeDeployment,
  successor: string | undefined,
  blame: Blame,
) {
  const closed = `Scheme "${scheme}" on "${network}" is closed for new payments`;
  const others = 'Payments you already created keep working.';
  const details = { scheme, network, status };
  return successor === undefined
    ? unprocessable(
        API_ERROR_CODES.schemeIssuanceClosed,
        `${closed}. ${others}`,
        blame('network'),
        details,
      )
    : unprocessable(
        API_ERROR_CODES.schemeIssuanceClosed,
        `${closed} (superseded by "${successor}"). ${SDK_ADVICE} ${others}`,
        blame('network'),
        { ...details, replacement_scheme: successor, ...SDK_UPDATE },
      );
}

function findSuccessor(
  { caip2, scheme }: SchemeDeployment,
  deployments: readonly SchemeDeployment[],
): string | undefined {
  const [family = ''] = scheme.split('/');
  const versionOf = (name: string): number => Number(name.slice(family.length + 1));
  return deployments
    .filter((other) => other.caip2 === caip2 && other.status === 'active')
    .map((other) => other.scheme)
    .filter((name) => name.startsWith(`${family}/`))
    .toSorted((a, b) => versionOf(b) - versionOf(a))[0];
}
