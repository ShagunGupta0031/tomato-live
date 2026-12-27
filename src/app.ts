import path from 'path';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler, notFound } from './lib/errors';
import { healthRouter } from './routes/health';
import { usersRouter } from './modules/users';
import { ordersRouter } from './modules/orders';
import { ridersRouter } from './modules/riders';
import { trackingRouter } from './modules/tracking';
import { paymentsRouter } from './modules/payments';
import { supportRouter } from './modules/support';
import { openapi } from './openapi';

export const app = express();
app.set('trust proxy', 1); // the host puts a proxy in front of the app

// Keep the raw bytes: the webhook signature is calculated over them.
app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));
app.use(healthRouter, usersRouter, ordersRouter, ridersRouter, trackingRouter, paymentsRouter, supportRouter);

// These two must stay last.
app.use(notFound);
app.use(errorHandler);
