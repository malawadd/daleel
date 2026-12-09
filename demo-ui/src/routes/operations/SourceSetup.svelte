<script lang="ts">
	import { sampleIntakePayload, type OpsRoute } from '../../lib/operations.js';
	import IntakeContractFields from './IntakeContractFields.svelte';

	let { route, fixture, intakeOrigin }: { route: OpsRoute; fixture: boolean; intakeOrigin: string | null } = $props();
	type CopyItem = 'binding' | 'contract' | 'sample';
	let copied = $state<{ item: CopyItem; confirmed: boolean }>();
	const intakePath = '/v1/operations/intake';
	const bindingPath = `${intakePath}/binding`;
	const statusPath = `${intakePath}/status?jobId=<UUID>`;
	const connectors = {
		zendesk: { name: 'Zendesk', paths: ['/webhooks/zendesk/ticket-created', '/webhooks/zendesk/trigger/ticket-created'],
			settings: ['DALEEL_ZENDESK_ACCOUNT_ID', 'DALEEL_ZENDESK_SIGNING_SECRET'], note: 'Choose native or trigger delivery for the source.' },
		intercom: { name: 'Intercom', paths: ['/webhooks/intercom/ticket-created'],
			settings: ['DALEEL_INTERCOM_APP_ID', 'DALEEL_INTERCOM_TICKET_TYPE_ID', 'DALEEL_INTERCOM_CLIENT_SECRET'], note: 'Subscribe the app to ticket.created.' },
		dixa: { name: 'Dixa', paths: ['/webhooks/dixa/tag-added'],
			settings: ['DALEEL_DIXA_SUBSCRIPTION_ID', 'DALEEL_DIXA_ORGANIZATION_ID', 'DALEEL_DIXA_SIGNING_SECRET', 'DALEEL_DIXA_TAG'],
			note: 'Subscribe to Conversation tag added. Set DALEEL_DIXA_QUEUE_ID to restrict deliveries to one queue.' },
		jira: { name: 'Jira Service Management', paths: ['/webhooks/jira/issue-created'],
			settings: ['DALEEL_JIRA_PROJECT_ID', 'DALEEL_JIRA_SIGNING_SECRET'], note: 'Use a Jira Cloud admin webhook scoped to one service project.' },
		salesforce: { name: 'Salesforce Service Cloud', paths: ['/webhooks/salesforce/case-created'],
			settings: ['DALEEL_SALESFORCE_ORG_ID', 'DALEEL_SALESFORCE_RECORD_TYPE_ID', 'DALEEL_SALESFORCE_FLOW_TOKEN'],
			note: 'Authenticate the asynchronous Case Flow with a dedicated Named Credential over HTTPS.' },
		linear: { name: 'Linear', paths: ['/webhooks/linear/issue-created'],
			settings: ['DALEEL_LINEAR_ORGANIZATION_ID', 'DALEEL_LINEAR_WEBHOOK_ID', 'DALEEL_LINEAR_TEAM_ID', 'DALEEL_LINEAR_SIGNING_SECRET'],
			note: 'Create a signed Issue webhook for the buyer’s escalation team.' },
		'standard-webhooks': { name: 'Standard Webhooks', paths: ['/webhooks/standard-webhooks'],
			settings: ['DALEEL_STANDARD_WEBHOOKS_PROFILE', 'DALEEL_STANDARD_WEBHOOKS_SOURCE_ID', 'DALEEL_STANDARD_WEBHOOKS_SIGNING_SECRET'],
			note: 'Choose a signed producer, Hookdeck relay, or the scoped Dodo or Replicate profile.' }
	};
	let connectorId = $state<keyof typeof connectors>('zendesk');
	const connector = $derived(connectors[connectorId]);
	const shellOrigin = $derived(intakeOrigin ?? '$DALEEL_OPERATIONS_URL');
	const contractCommand = $derived(`printf 'Authorization: Bearer %s\\n' "$DALEEL_INTAKE_TOKEN" | curl --fail-with-body -H @- "${shellOrigin}${bindingPath}"`);
	const binding = $derived(JSON.stringify([{ routeId: route.id, token: '<ROUTE_BOUND_INTAKE_TOKEN>' }], null, 2));
	const sample = $derived.by(() => {
		const payload = sampleIntakePayload(route.intakeContract);
		const entity = 'conversationId' in payload ? 'conversation' : 'issueId' in payload ? 'issue' : 'resourceId' in payload ? 'resource' : 'ticket';
		return JSON.stringify({ requestId: `demo:${entity}:5158`, subject: `Synthetic ${entity} 5158`, payload }, null, 2);
	});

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
		<p class="ops-copy">In the platform administrator’s private <code>DALEEL_OPERATIONS_INTAKE_FILE</code>, add one entry per source with this route ID and a distinct URL-safe token of at least 32 characters. Apply the updated file with a restart or <a class="ops-link" href="https://github.com/malawadd/daleel/blob/main/docs/operations.md#rotate-an-intake-credential-without-restarting-operations">opt-in intake reload</a>. Set that token as <code>DALEEL_INTAKE_TOKEN</code> in the source’s server environment.</p>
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
		<p class="ops-copy">Run this check in a POSIX shell from the source environment. Verify the returned route ID is <code>{route.id}</code>, its lifecycle is <code>{route.lifecycle}</code>, and the contract digest matches the saved scope.</p>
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
		<p class="ops-copy">Use the same bearer with <code>GET {intakeOrigin ?? ''}{statusPath}</code> to check job status. If the acknowledgement is lost, query by the original <code>requestId</code> to recover the job ID.</p>
	</section>

	{#if route.lifecycle === 'active'}
		<details class="ops-intake-details ops-source-connectors">
			<summary>Webhook connectors</summary>
			<p class="ops-copy">Expose the connector through HTTPS. Preserve the raw request and authentication headers. Set <code>DALEEL_OPERATIONS_URL</code> to the private service’s literal loopback address.</p>
			<div class="ops-select">
				<label for="ops-source-provider">Source provider</label>
				<select id="ops-source-provider" bind:value={connectorId}>
					{#each Object.entries(connectors) as [value, { name }] (value)}
						<option {value}>{name}</option>
					{/each}
				</select>
			</div>
			<p class="ops-copy">{connector.note}</p>
			<pre class="ops-source-code"><code>{connector.paths.map((path) => `POST ${path}`).join('\n')}</code></pre>
			<p class="ops-copy">Set {#each connector.settings as setting, index (setting)}{index ? ', ' : ''}<code>{setting}</code>{/each}.</p>
			<a class="ops-link" href={`https://github.com/malawadd/daleel/blob/main/docs/${connectorId}.md`}>{connector.name} setup guide</a>
		</details>
	{/if}
</div>
