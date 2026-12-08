import type { OpsIntakeContract, OpsIntakeField } from '../operations/intake-contract.js';

const field = (name: string, maxBytes: number, required = true): OpsIntakeField => ({ name, type: 'string', required, maxBytes });
const contract = (...fields: OpsIntakeField[]): OpsIntakeContract => ({ version: 1, fields });
const optionalTicketFields = [field('eventId', 96, false), field('eventTime', 40, false), field('status', 8, false), field('priority', 8, false)];

export const connectorIntakePresets = {
	shared: { label: 'Shared Zendesk and Intercom metadata', contract: contract(field('ticketId', 96), field('eventType', 64), ...optionalTicketFields) },
	zendesk: { label: 'Zendesk ticket metadata', contract: contract(field('ticketId', 20), field('eventType', 64), ...optionalTicketFields) },
	dixa: { label: 'Dixa conversation tag metadata', contract: contract(field('conversationId', 36), field('eventType', 32)) },
	jira: { label: 'Jira Service Management issue metadata', contract: contract(field('ticketId', 20), field('eventType', 32)) },
	salesforce: { label: 'Salesforce Case metadata', contract: contract(field('ticketId', 18), field('eventType', 23)) },
	linear: { label: 'Linear issue metadata', contract: contract(field('issueId', 36), field('eventType', 13)) },
	standard: { label: 'Standard Webhooks resource metadata', contract: contract(field('sourceId', 64), field('eventType', 96), field('resourceId', 128)) },
};
