import type { OwnerAction } from './action.js';
import { createApiKey } from './api-keys.js';
import { retireDestination, setDestination, setUpOnboarding } from './destinations.js';
import { linkWallet, removeWallet } from './team.js';
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  updateWebhookEndpoint,
} from './webhook-endpoints.js';

export const OWNER_ACTIONS = {
  'api_key.create': createApiKey,
  'destination.retire': retireDestination,
  'destination.set': setDestination,
  'onboarding.setup': setUpOnboarding,
  'wallet.link': linkWallet,
  'wallet.remove': removeWallet,
  'webhook_endpoint.create': createWebhookEndpoint,
  'webhook_endpoint.delete': deleteWebhookEndpoint,
  'webhook_endpoint.update': updateWebhookEndpoint,
} satisfies Readonly<Record<string, OwnerAction>>;

export type OwnerActionName = keyof typeof OWNER_ACTIONS;
