import { monotonicFactory } from 'ulid';

const nextUlid = monotonicFactory();

export function generateRequestId(): string {
  return `req_${nextUlid()}`;
}

export const EVENT_ID = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;

export function generateEventId(): string {
  return `evt_${nextUlid()}`;
}
