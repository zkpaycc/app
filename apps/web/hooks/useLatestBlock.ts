import { useState, useEffect } from 'react';
import { WebSocketProvider } from 'ethers';

export function useLatestBlock(webSocketUrl?: string) {
  const [currentBlock, setCurrentBlock] = useState<number | undefined>(
    undefined
  );

  useEffect(() => {
    if (!webSocketUrl) {
      return;
    }

    let provider: WebSocketProvider;

    try {
      provider = new WebSocketProvider(webSocketUrl);
      provider.on('block', (blockNumber) => {
        setCurrentBlock(blockNumber);
      });

      provider.on('error', (error) => {
        console.error('WebSocket Error:', error);
      });
    } catch (err) {
      console.error('Error subscribing to latest block:', err);
    }

    return () => {
      if (provider) {
        provider.off('block');
        provider.destroy();
      }
    };
  }, [webSocketUrl]);

  return { currentBlock };
}
