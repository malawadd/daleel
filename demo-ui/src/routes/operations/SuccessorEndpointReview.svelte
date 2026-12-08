<script lang="ts">
	import { activeOpsSupplierOrigin, successorEndpointStatus, timeText, type OpsRoute } from '../../lib/operations.js';
	import Icon from './Icon.svelte';

	let { route, now, stageAvailable, cancelAvailable, busy, stage, cancel }: {
		route: OpsRoute; now: number; stageAvailable: boolean; cancelAvailable: boolean; busy: boolean;
		stage: () => void; cancel: () => void;
	} = $props();
	const candidate = $derived(route.pendingSuccessorEndpoint);
	const status = $derived(successorEndpointStatus(route, now));
</script>

<section class="ops-endpoint-review" aria-label="Supplier endpoint">
	<h3>Supplier endpoint</h3>
	<dl>
		<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(route)}</code></dd></div>
		{#if candidate}
			<div class="ops-kv"><dt>Proposed endpoint</dt><dd><code>{candidate.origin}</code></dd></div>
			<div class="ops-kv"><dt>Review expires</dt><dd><time datetime={new Date(candidate.expiresAt).toISOString()}>{timeText(candidate.expiresAt)}</time></dd></div>
		{/if}
	</dl>
	{#if status === 'ready'}<p class="ops-copy">Approval verifies the proposed endpoint and its token, then activates it. Job payloads stay in the customer queue until release.</p>
	{:else if status === 'expired'}<p class="ops-endpoint-caution" role="status">The proposed endpoint expired. Ask an administrator to discard it and stage a fresh candidate before approving.</p>
	{:else if status === 'stale'}<p class="ops-endpoint-caution" role="status">The proposed endpoint belongs to a different binding. Ask an administrator to discard it and review the latest authority.</p>
	{:else}<p class="ops-copy">Approval keeps the active endpoint unless an administrator stages a successor endpoint during this ownership transfer.</p>{/if}
	{#if stageAvailable || (cancelAvailable && candidate)}
		<div class="ops-inline">
			{#if stageAvailable}<button class="ops-button tiny" type="button" disabled={busy} onclick={stage}><Icon name="routes" size={14} /> Stage successor endpoint</button>{/if}
			{#if cancelAvailable && candidate}<button class="ops-button tiny o-warning" type="button" disabled={busy} onclick={cancel}>Discard staged endpoint</button>{/if}
		</div>
	{/if}
</section>
