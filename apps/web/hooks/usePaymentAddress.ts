import { useState, useEffect, useMemo } from 'react';
import { ethers } from 'ethers';
import { ChainConfig, Contract } from '@zkpay/core';

const CONTRACT_ABI = [
  'function computeForwarderAddress(address destination, uint256 salt) external view returns (address)',
];

export function usePaymentAddress(
  config: ChainConfig | null,
  contract: Contract | null
) {
  const [address, setPaymentAddress] = useState<string | null>();
  const [loading, setLoading] = useState<boolean>(true);

  const provider = useMemo(
    () =>
      config
        ? new ethers.JsonRpcProvider(config.httpRPC, config.chainId, {
            staticNetwork: true,
          })
        : null,
    [config]
  );

  useEffect(() => {
    if (!config || !contract) {
      return;
    }

    const fetchForwarderAddress = async () => {
      setLoading(true);
      try {
        const appContract = new ethers.Contract(
          config.contract,
          CONTRACT_ABI,
          provider
        );

        const forwarderAddress = await appContract.computeForwarderAddress(
          contract.target,
          contract.salt
        );

        setPaymentAddress(forwarderAddress);
      } catch (error) {
        console.error(`Unable to load address: `, error);
      } finally {
        setLoading(false);
      }
    };
    fetchForwarderAddress();
  }, [config, contract, provider]);

  return { address, loading };
}
