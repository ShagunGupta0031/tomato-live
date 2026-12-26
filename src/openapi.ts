const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const obj = (properties: object) => ({ type: 'object', properties });
const point = obj({ lat: num, lng: num });

function op(summary: string, body?: object, secured = true, extra: object[] = []) {
  return {
    summary,
    ...(secured ? { security: [{ bearer: [] }] } : {}),
    parameters: extra,
    ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
    responses: { 200: { description: 'OK' }, default: { description: '{ error: { code, message } }' } },
  };
}
const path = (name: string) => ({ name, in: 'path', required: true, schema: str });
const head = (name: string) => ({ name, in: 'header', required: true, schema: str });

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/health': { get: op('Health check', undefined, false) },
    '/api/auth/register': { post: op('Register', obj({ email: str, password: str, role: str, lat: num, lng: num }), false) },
    '/api/auth/login': { post: op('Login', obj({ email: str, password: str }), false) },
    '/api/eval/actors': { post: op('Test hook (EVAL_MODE only)', obj({ riders: int, restaurants: int, customers: int, near: point, rider_capacity: int }), false) },
    '/api/orders': { post: op('Create order', obj({ restaurant_id: str, items: { type: 'array', items: obj({ name: str, qty: int, price: num }) }, drop: point }), true, [head('Idempotency-Key')]) },
    '/api/orders/{id}': { get: op('Get order', undefined, true, [path('id')]) },
    '/api/orders/{id}/status': { post: op('Change status', obj({ status: str }), true, [path('id')]) },
    '/api/orders/{id}/track': { get: op('Live tracking (SSE); ?token= also works', undefined, true, [path('id')]) },
    '/api/riders/{id}/location': { post: op('Location ping', point, true, [path('id')]) },
    '/api/riders/{id}/offers': { get: op('Open offers', undefined, true, [path('id')]) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('Accept offer', undefined, true, [path('id'), path('offerId')]) },
    '/api/payments/webhook': { post: op('Signed payment webhook', obj({ id: str, type: str, data: obj({ order_id: str, amount: num }) }), false, [head('X-Signature')]) },
    '/api/support/ask': { post: op('Ask about an order', obj({ question: str, order_id: str })) },
    '/api/admin/delays': { get: op('Delay reasons (admin)') },
  },
};
