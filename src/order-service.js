import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { AppError, notFound } from './errors.js';
import { emitOrderEvent } from './events.js';

const transitions = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: []
};

export async function createOrder({ customerId, restaurantId, items, total, deliveryLat, deliveryLng, idempotencyKey }) {
  return withTransaction(async (client) => {
    const existing = await client.query(
      'SELECT response FROM idempotency_keys WHERE actor_id = $1 AND key = $2',
      [customerId, idempotencyKey]
    );
    if (existing.rows[0]) return { ...existing.rows[0].response, idempotent_replay: true };
    const restaurant = await client.query('SELECT id, lat, lng FROM restaurants WHERE id = $1', [restaurantId]);
    if (!restaurant.rows[0]) throw new AppError(400, 'INVALID_RESTAURANT', 'Restaurant does not exist');
    const id = crypto.randomUUID();
    const finalDeliveryLat = deliveryLat ?? restaurant.rows[0].lat;
    const finalDeliveryLng = deliveryLng ?? restaurant.rows[0].lng;
    const result = await client.query(`
      INSERT INTO orders(id, customer_id, restaurant_id, total, items, delivery_lat, delivery_lng)
      VALUES($1,$2,$3,$4,$5,$6,$7)
      RETURNING id, status, total, payment_status, created_at
    `, [id, customerId, restaurantId, total, JSON.stringify(items), finalDeliveryLat, finalDeliveryLng]);
    const response = serializeOrder(result.rows[0]);
    await client.query('INSERT INTO idempotency_keys(actor_id, key, response) VALUES($1,$2,$3)', [customerId, idempotencyKey, response]);
    emitOrderEvent(id, { type: 'order.created', status: 'PLACED' });
    return response;
  });
}

export function serializeOrder(row) {
  if (!row) return row;
  const etaMinutes = row.rider_lat != null && row.rider_lng != null && row.delivery_lat != null && row.delivery_lng != null
    ? estimateEtaMinutes(row.rider_lat, row.rider_lng, row.delivery_lat, row.delivery_lng)
    : null;
  return {
    ...row,
    total: Number(row.total),
    delivery_lat: row.delivery_lat === null ? undefined : row.delivery_lat,
    delivery_lng: row.delivery_lng === null ? undefined : row.delivery_lng,
    eta_minutes: etaMinutes
  };
}

export function estimateEtaMinutes(fromLat, fromLng, toLat, toLng) {
  const toRadians = (value) => value * Math.PI / 180;
  const lat = toRadians(toLat - fromLat);
  const lng = toRadians(toLng - fromLng);
  const a = Math.sin(lat / 2) ** 2 + Math.cos(toRadians(fromLat)) * Math.cos(toRadians(toLat)) * Math.sin(lng / 2) ** 2;
  const km = 6371 * 2 * Math.asin(Math.sqrt(a));
  return Math.max(1, Math.ceil(km / 0.35));
}

export async function getOrder(id) {
  const { rows } = await query(`
    SELECT o.id, o.status, o.payment_status, o.total, o.items, o.customer_id, o.restaurant_id,
           o.assigned_rider_id, o.delivery_lat, o.delivery_lng, o.created_at, o.updated_at,
           r.lat AS rider_lat, r.lng AS rider_lng, r.last_seen_at AS rider_last_seen_at
    FROM orders o LEFT JOIN riders r ON r.id = o.assigned_rider_id WHERE o.id = $1
  `, [id]);
  return rows[0] ? serializeOrder(rows[0]) : null;
}

export function canViewOrder(order, user) {
  return user.role === 'admin' || order.customer_id === user.id || order.restaurant_id === user.id || order.assigned_rider_id === user.id;
}

export async function transitionOrder({ orderId, actor, nextStatus }) {
  const result = await withTransaction(async (client) => {
    const locked = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = locked.rows[0];
    if (!order) throw notFound('Order');
    if (!transitions[order.status]?.includes(nextStatus)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move order from ${order.status} to ${nextStatus}`);
    }
    if (nextStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'Order can be accepted only after payment succeeds');
    }
    const allowed = actor.role === 'admin'
      || (actor.role === 'restaurant' && actor.id === order.restaurant_id && ['ACCEPTED', 'READY'].includes(nextStatus))
      || (actor.role === 'customer' && actor.id === order.customer_id && nextStatus === 'CANCELLED')
      || (actor.role === 'rider' && actor.id === order.assigned_rider_id && ['PICKED_UP', 'DELIVERED'].includes(nextStatus));
    if (!allowed) throw new AppError(403, 'FORBIDDEN', 'This actor cannot make that order transition');
    const updated = await client.query(
      'UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, status, payment_status, total, assigned_rider_id',
      [orderId, nextStatus]
    );
    if (nextStatus === 'READY') {
      await client.query(`
        INSERT INTO dispatch_jobs(order_id, status, next_run_at) VALUES($1, 'QUEUED', now())
        ON CONFLICT(order_id) DO UPDATE SET status = 'QUEUED', next_run_at = now(), updated_at = now()
      `, [orderId]);
    }
    if (nextStatus === 'DELIVERED') {
      await client.query('UPDATE assignments SET completed_at = now() WHERE order_id = $1', [orderId]);
    }
    return serializeOrder(updated.rows[0]);
  });
  emitOrderEvent(orderId, { type: 'order.status', status: result.status, order: result });
  return result;
}

export async function markPaymentSucceeded({ eventId, orderId, payload }) {
  const result = await withTransaction(async (client) => {
    const inserted = await client.query(
      'INSERT INTO payment_events(id, type, payload) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id',
      [eventId, payload.type || 'payment.succeeded', JSON.stringify(payload)]
    );
    if (!inserted.rows[0]) return { duplicate: true };
    const existingOrder = await client.query('SELECT total FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!existingOrder.rows[0]) throw notFound('Order');
    if (payload.data?.amount !== undefined && Math.abs(Number(payload.data.amount) - Number(existingOrder.rows[0].total)) > 0.01) {
      throw new AppError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match order total');
    }
    const updated = await client.query(
      `UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = now()
       WHERE id = $1 RETURNING id, status, payment_status, total`, [orderId]
    );
    if (!updated.rows[0]) throw notFound('Order');
    return { duplicate: false, order: serializeOrder(updated.rows[0]) };
  });
  if (!result.duplicate) emitOrderEvent(orderId, { type: 'payment.succeeded', status: result.order.status, payment_status: 'SUCCEEDED' });
  return result;
}
