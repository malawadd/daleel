<script lang="ts">
	import { defaultIntakeStringLimit, type OpsIntakeContract, type OpsRoute } from '../../lib/operations.js';
	import IntakeContractFields from './IntakeContractFields.svelte';

	let { route, fixture, intakeOrigin }: { route: OpsRoute; fixture: boolean; intakeOrigin: string | null } = $props();
	type CopyItem = 'binding' | 'contract' | 'sample';
	let copied = $state<{ item: CopyItem; confirmed: boolean }>();
	const intakePath = '/v1/operations/intake';
	const contractPath = `${intakePath}/contract`;
	const statusPath = `${intakePath}/status?jobId=<UUID>`;
	const shellOrigin = $derived(intakeOrigin ?? '$DALEEL_OPERATIONS_URL');
	const contractCommand = $derived(`printf 'Authorization: Bearer %s\\n' "$DALEEL_INTAKE_TOKEN" | curl --fail-with-body -H @- "${shellOrigin}${contractPath}"`);
	const binding = $derived(JSON.stringify([{ routeId: route.id, token: '<ROUTE_BOUND_INTAKE_TOKEN>' }], null, 2));
	const sample = $derived.by(() => {
		const payload = samplePayload(route.intakeContract);
		const entity = payload.eventType === 'CONVERSATION_TAG_ADDED' ? 'conversation' : 'ticket';
		return JSON.stringify({ requestId: `demo:${entity}:5158`, subject: `Synthetic ${entity} 5158`, payload }, null, 2);
	});

	function samplePayload(contract?: OpsIntakeContract): Record<string, string | number | boolean> {
		if (!contract) return { ticketId: '5158', eventType: 'ticket.created' };
		const dixaScope = contract.fields.length === 2 && contract.fields.some((field) => field.name === 'conversationId');
		const samples: Record<string, string> = {
			ticketId: '5158', conversationId: '00000000-0000-4000-8000-000000000001',
			eventType: dixaScope ? 'CONVERSATION_TAG_ADDED' : 'ticket.created'
		};
		return Object.fromEntries(contract.fields.filter((field) => field.required).map((field) => {
			if (field.type === 'number') return [field.name, 1];
			if (field.type === 'boolean') return [field.name, false];
			const example = Object.hasOwn(samples, field.name) ? samples[field.name] : 'example';
			return [field.name, example.slice(0, field.maxBytes ?? defaultIntakeStringLimit)];
		}));
	}

	async function copy(item: CopyItem, value: string) {
		try {
			await navigator.clipboard.writeText(value);
			copied = { item, confirmed: true };
		} catch {
			copied = { item, confirmed: false };
		}
	}
</script>

{#snippet copyButton(item: CopyItem, value: string, label: string)}
	<div class="ops-source-copy">
		<button class="ops-button tiny" type="button" onclick={() => copy(item, value)}>{label}</button>
		{#if copied?.item === item}<span class="ops-copy" role="status">{copied.confirmed ? 'Copied' : 'Select and copy the text manually.'}</span>{/if}
	</div>
{/snippet}

<div class="ops-source-setup">
	{#if fixture}
		<p class="ops-source-note">Local fixture. Use synthetic requests to rehearse intake and release.</p>
	{/if}
	{#if route.lifecycle !== 'active'}
		<p class="ops-source-note">This route stopped accepting new jobs. An existing source credential can still read its contract and job status.</p>
	{:else if route.paused}
		<p class="ops-source-note">Intake continues while releases are paused.</p>
	{/if}

	<section aria-labelledby="ops-source-contract">
		<h3 id="ops-source-contract">Saved data scope</h3>
		{#if route.intakeContract}
			<IntakeContractFields contract={route.intakeContract} digest={route.intakeContractDigest} />
		{:else}
			<p class="ops-copy">This route accepts any JSON. To limit which metadata enters the queue, connect a route with declared fields.</p>
		{/if}
	</section>

	<section aria-labelledby="ops-source-bind">
		<h3 id="ops-source-bind">Assign the source credential</h3>
		<p class="ops-copy">In the platform administrator’s private <code>DALEEL_OPERATIONS_INTAKE_FILE</code>, add one entry per source with this route ID and a distinct URL-safe token of at least 32 characters. Restart Operations after saving. Set that token as <code>DALEEL_INTAKE_TOKEN</code> in the source’s server environment.</p>
		<pre class="ops-source-code"><code>{binding}</code></pre>
		{@render copyButton('binding', binding, 'Copy binding template')}
	</section>

	<section aria-labelledby="ops-source-check">
		<h3 id="ops-source-check">Check the source connection</h3>
		{#if intakeOrigin}
			<p class="ops-copy">The private Operations service for a source or adapter on this host is <code>{intakeOrigin}</code>.</p>
		{:else}
			<p class="ops-copy">Set <code>DALEEL_OPERATIONS_URL</code> in the source service to its configured private Operations origin. The address used to open this console serves the operator interface.</p>
		{/if}
		<p class="ops-copy">Run this check in a POSIX shell from the source environment. Compare the returned contract digest with the saved data scope.</p>
		<pre class="ops-source-code"><code>{contractCommand}</code></pre>
		{@render copyButton('contract', contractCommand, 'Copy POSIX shell command')}
	</section>

	<section aria-labelledby="ops-source-rehearse">
		<h3 id="ops-source-rehearse">{route.lifecycle === 'active' ? 'Queue one synthetic job' : 'Check an existing job'}</h3>
		{#if route.lifecycle === 'active'}
			<p class="ops-copy">Send this body as JSON to <code>POST {intakeOrigin ?? ''}{intakePath}</code> with the route’s bearer. Reuse the same request ID and body for retries. A separate release sends the job to the supplier.</p>
			<pre class="ops-source-code"><code>{sample}</code></pre>
			{@render copyButton('sample', sample, 'Copy sample JSON')}
		{/if}
		<p class="ops-copy">Save the job ID from the acknowledgement. Use the same bearer with <code>GET {intakeOrigin ?? ''}{statusPath}</code> to check its status.</p>
	</section>

	{#if route.lifecycle === 'active'}
		<details class="ops-intake-details ops-source-connectors">
			<summary>Signed helpdesk adapters</summary>
			<p class="ops-copy">Put the HTTPS webhook on the signed adapter and forward the raw request and signature headers. Configure the adapter’s <code>DALEEL_OPERATIONS_URL</code> with the private service’s literal loopback address, using <code>127.0.0.1</code> or <code>[::1]</code>.</p>
			<p class="ops-copy"><strong>Zendesk:</strong> configure <code>DALEEL_ZENDESK_ACCOUNT_ID</code> and <code>DALEEL_ZENDESK_SIGNING_SECRET</code>. Use <code>POST /webhooks/zendesk/ticket-created</code> in native mode or <code>POST /webhooks/zendesk/trigger/ticket-created</code> in trigger mode. Choose one per ticket source. <a class="ops-link" href="https://github.com/malawadd/daleel/blob/main/docs/zendesk.md">Zendesk setup</a></p>
			<p class="ops-copy"><strong>Intercom:</strong> configure <code>DALEEL_INTERCOM_APP_ID</code>, <code>DALEEL_INTERCOM_TICKET_TYPE_ID</code>, and <code>DALEEL_INTERCOM_CLIENT_SECRET</code>. Subscribe the app to <code>ticket.created</code> at <code>POST /webhooks/intercom/ticket-created</code>. <a class="ops-link" href="https://github.com/malawadd/daleel/blob/main/docs/intercom.md">Intercom setup</a></p>
			<p class="ops-copy"><strong>Dixa:</strong> subscribe only to <strong>Conversation tag added</strong> at <code>POST /webhooks/dixa/tag-added</code>. Set the subscription and organization UUIDs in <code>DALEEL_DIXA_SUBSCRIPTION_ID</code> and <code>DALEEL_DIXA_ORGANIZATION_ID</code>, the webhook’s hex secret in <code>DALEEL_DIXA_SIGNING_SECRET</code>, and one deliberate, case-sensitive tag in <code>DALEEL_DIXA_TAG</code>. To restrict intake to one queue, set <code>DALEEL_DIXA_QUEUE_ID</code> to its UUID. Deliveries without that queue are ignored. <a class="ops-link" href="https://github.com/malawadd/daleel/blob/main/docs/dixa.md">Dixa setup</a></p>
		</details>
	{/if}
</div>
