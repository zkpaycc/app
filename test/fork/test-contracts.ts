import { parseAbi } from 'viem';
import type { AnvilChain } from './anvil-chain.js';
import { TEST_CONTRACTS } from './fixtures/bytecodes.js';

export const TEST_CONTRACTS_ABI = parseAbi([
  'function mint(address to, uint256 amount)',
  'function transferThenRevert(address token, address to, uint256 amount)',
  'function sendEthThenRevert(address to) payable',
  'function forward(address to) payable',
  'function handleOps((address sender, address target, uint256 value, bytes callData, bool revertAfter)[] ops) payable',
  'function executeBatch((address target, uint256 value, bytes data)[] calls) payable',
  'function multiSend(bytes transactions) payable',
  'function execDelegateCall(address target, bytes data) payable',
  'function upgrade(address newImpl)',
]);

export type DeployedTestContracts = Awaited<ReturnType<typeof deployTestContracts>>;

export async function deployTestContracts(chain: AnvilChain) {
  return {
    revertingToken: await chain.deploy(TEST_CONTRACTS.RevertingToken.creationCode),
    emitThenRevert: await chain.deploy(TEST_CONTRACTS.EmitThenRevertCaller.creationCode),
    ethForwarder: await chain.deploy(TEST_CONTRACTS.EthForwarder.creationCode),
    entryPoint4337: await chain.deploy(TEST_CONTRACTS.MiniEntryPoint4337.creationCode),
    batch7702Delegate: await chain.deploy(TEST_CONTRACTS.Batch7702Delegate.creationCode),
    multiSend: await chain.deploy(TEST_CONTRACTS.MiniMultiSend.creationCode),
    safe: await chain.deploy(TEST_CONTRACTS.MiniSafe.creationCode),
    acceptEthImpl: await chain.deploy(TEST_CONTRACTS.AcceptEthImpl.creationCode),
    rejectEthDest: await chain.deploy(TEST_CONTRACTS.RejectEthDestination.creationCode),
  };
}
