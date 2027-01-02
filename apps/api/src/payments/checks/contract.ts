import { API_ERROR_CODES } from '@app/domain';
import type { AnyFamilyAdapter, DecodedId, VerifiedAnchor } from '@zkpay/core';
import { isDeployed, isOpen, type Network, type SchemeDeployment } from '@zkpay/registry';
import { unavailable, unprocessable } from '../../common/refusals.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import type { Blame } from '../blame.js';

export interface PaymentContract {
  readonly network: Network;
  readonly deployment: SchemeDeployment;
}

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
  runtime: ApiRuntimeService,
): PaymentContract {
  const { registry, config } = runtime;
  const network = registry.client.getNetworkByRef(adapter.family, fields.networkRef);
  const closed = (message: string, details?: Readonly<Record<string, unknown>>) =>
    unprocessable(API_ERROR_CODES.networkNotActive, message, blame('network'), details);
  if (network === undefined) throw closed('zkpay does not know the network of this id.');
  if (config.issuanceClosedNetworks.includes(network.caip2)) {
    throw closed(
      `Network "${network.caip2}" is closed for new payments. Payments you already created keep working.`,
      { network: network.caip2, reason: 'issuance_closed' },
    );
  }

  const scheme = `${adapter.family}/${String(fields.scheme)}`;
  const deployment = registry.client.getSchemeDeployment(network.caip2, scheme);
  if (deployment === undefined || !isDeployed(deployment)) {
    throw closed(`Scheme "${scheme}" is not active on "${network.caip2}".`);
  }
  if (!isOpen(deployment)) {
    const successor = findSuccessor(deployment, registry.client.getSnapshot().schemeDeployments);
    throw schemeClosed(deployment, successor, blame);
  }
  if (runtime.getPool(network.caip2) === undefined) {
    throw closed(`This server has no nodes for "${network.caip2}".`);
  }
  return { network, deployment };
}

export async function verifyAnchor(
  decoded: DecodedId,
  adapter: AnyFamilyAdapter,
  { deployment }: PaymentContract,
  blame: Blame,
  runtime: ApiRuntimeService,
): Promise<VerifiedAnchor> {
  const { caip2: network, scheme, anchor: expected, rootId, packageId } = deployment;
  const mismatch = () =>
    unprocessable(
      API_ERROR_CODES.unsupportedAnchor,
      `Payment ID anchor does not match the active contract for "${scheme}" on "${network}". ${SDK_ADVICE}`,
      blame('network'),
      { scheme, network, expected_anchor: expected, ...SDK_UPDATE },
    );

  if (rootId === undefined && !Buffer.from(adapter.parseAddress(expected)).equals(decoded.fields.anchor)) {
    throw mismatch();
  }

  const check = await runtime.contracts.check(decoded, adapter, network);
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
  if (
    rootId !== undefined &&
    (check.anchor.constants['rootId'] !== rootId ||
      (packageId !== undefined && check.anchor.constants['packageId'] !== packageId))
  ) {
    throw mismatch();
  }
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
    .filter((other) => other.caip2 === caip2 && isOpen(other))
    .map((other) => other.scheme)
    .filter((name) => name.startsWith(`${family}/`))
    .toSorted((a, b) => versionOf(b) - versionOf(a))[0];
}
