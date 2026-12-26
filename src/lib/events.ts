import { EventEmitter } from 'events';

// In-memory messages from the API to open tracking connections (single server only).
export const bus = new EventEmitter();
bus.setMaxListeners(0);
export const notifyOrder = (orderId: string) => bus.emit(orderId);
