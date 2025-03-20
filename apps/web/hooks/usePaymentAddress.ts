import { useState, useEffect } from 'react';
import { computeAddressOnChain } from '@zkpay/core';

export function usePaymentAddress(id: string) {
  const [address, setPaymentAddress] = useState<string | null>();
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    const fetchPaymentAddress = async () => {
      setLoading(true);

      try {
        const address = await computeAddressOnChain(id);
        setPaymentAddress(address);
      } catch (error) {
        console.error(`Unable to load address: `, error);
      } finally {
        setLoading(false);
      }
    };

    fetchPaymentAddress();
  }, [id]);

  return { address, loading };
}
