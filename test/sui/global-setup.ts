import { SuiNetwork } from './sui-network.js';

export const SHARED_SUI_ENV = 'ZKPAY_SUI_LOCALNET';

export default async function setup(): Promise<() => Promise<void>> {
  const resources = new AsyncDisposableStack();
  const network = await SuiNetwork.start(resources);
  process.env[SHARED_SUI_ENV] = JSON.stringify(network.connectionInfo());
  return async () => {
    Reflect.deleteProperty(process.env, SHARED_SUI_ENV);
    await resources.disposeAsync();
  };
}
