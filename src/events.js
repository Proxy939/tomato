import { EventEmitter } from 'node:events';

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(10_000);

export function emitOrderEvent(orderId, event) {
  orderEvents.emit(`order:${orderId}`, { ...event, order_id: orderId, at: new Date().toISOString() });
}
