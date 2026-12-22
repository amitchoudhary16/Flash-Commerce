import { gateway } from './app.js';
import { readPort } from '../config.js';
gateway(process.env).listen(readPort(process.env.GATEWAY_PORT || '8080'), '127.0.0.1');
