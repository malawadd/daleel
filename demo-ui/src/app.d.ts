import type { IncomingMessage } from 'node:http';
import type { OperationsOperatorIdentity } from './lib/operations.js';

declare global {
	namespace App {
		interface Locals {
			operationsProxy?: { bearer: string; identity: OperationsOperatorIdentity };
		}
		interface Platform {
			req?: IncomingMessage;
		}
	}
}

export {};
