import { BlockList, isIP } from 'node:net';

type Subnets = Readonly<Record<string, readonly string[]>>;

const GLOBAL_IPV6 = '2000::/3';

const SPECIAL_IPV4: Subnets = {
  thisNetwork: ['0.0.0.0/8'],
  privateUse: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
  carrierGradeNat: ['100.64.0.0/10'],
  loopback: ['127.0.0.0/8'],
  linkLocalAndCloudMetadata: ['169.254.0.0/16'],
  protocolAssignments: ['192.0.0.0/24'],
  documentation: ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24'],
  relays6to4: ['192.88.99.0/24'],
  benchmarking: ['198.18.0.0/15'],
  multicast: ['224.0.0.0/4'],
  reservedAndBroadcast: ['240.0.0.0/4'],
};

const SPECIAL_WITHIN_GLOBAL_IPV6: Subnets = {
  protocolAssignmentsAndTeredo: ['2001::/23'],
  documentation: ['2001:db8::/32', '3fff::/20'],
  tunnels6to4: ['2002::/16'],
};

const specialIpv4 = listOf('ipv4', Object.values(SPECIAL_IPV4).flat());
const specialIpv6 = listOf('ipv6', Object.values(SPECIAL_WITHIN_GLOBAL_IPV6).flat());
const globalIpv6 = listOf('ipv6', [GLOBAL_IPV6]);
const ipv4InsideIpv6 = listOf('ipv6', ['::ffff:0:0/96']);

/** An allowlist: whatever is not known to be a public unicast address is refused. */
export function isPublicUnicast(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !specialIpv4.check(address, 'ipv4');
    case 6:
      return !address.includes('%') && isPublicIpv6(address);
    default:
      return false;
  }
}

function isPublicIpv6(address: string): boolean {
  return ipv4InsideIpv6.check(address, 'ipv6')
    ? !specialIpv4.check(address, 'ipv6')
    : globalIpv6.check(address, 'ipv6') && !specialIpv6.check(address, 'ipv6');
}

function listOf(family: 'ipv4' | 'ipv6', subnets: readonly string[]): BlockList {
  const list = new BlockList();
  for (const subnet of subnets) {
    const [network = '', prefix] = subnet.split('/');
    list.addSubnet(network, Number(prefix), family);
  }
  return list;
}
