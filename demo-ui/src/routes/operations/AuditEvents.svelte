<script lang="ts">
	import { auditTitle, shortened, timeText, type OpsAuditEvent } from '../../lib/operations.js';
	import EvidenceDownload from './EvidenceDownload.svelte';
	import Icon from './Icon.svelte';

	let { events, routeNames, exportApprovals = false }: {
		events: OpsAuditEvent[]; routeNames?: ReadonlyMap<string, string>; exportApprovals?: boolean;
	} = $props();
</script>

<ol class="ops-audit-list" role="list">
	{#each events as event (event.id)}
		<li>
			<span class="ops-audit-icon"><Icon name={event.approval ? 'shield' : event.jobId ? 'queue' : 'trail'} size={13} /></span>
			<div>
				<strong>{auditTitle(event.type)}</strong>
				<p>{routeNames ? `${routeNames.get(event.routeId) ?? event.routeId} · ` : ''}{event.actor}{#if routeNames && event.jobId}{' · Job '}<code title={event.jobId}>{shortened(event.jobId)}</code>{/if}</p>
				{#if event.note}<p>{event.note}</p>{/if}
				{#if event.approval}<p>Approved owner <code title={event.approval.owner}>{shortened(event.approval.owner)}</code></p>{/if}
				{#if event.supplierEndpoint}
					<p>{event.type === 'successor_approved' ? 'Previous endpoint' : 'Active endpoint'} <code>{event.supplierEndpoint.fromOrigin}</code></p>
					<p>{event.type === 'successor_approved' ? 'Approved endpoint' : event.type === 'successor_endpoint_canceled' ? 'Discarded proposal' : 'Proposed endpoint'} <code>{event.supplierEndpoint.toOrigin}</code></p>
				{/if}
				{#if event.intakeContractDigest}<p>Intake contract <code title={event.intakeContractDigest}>{shortened(event.intakeContractDigest, 15, 8)}</code></p>{/if}
				{#if event.evidenceId}<p>Decision <code title={event.evidenceId}>{shortened(event.evidenceId)}</code></p>{/if}
				{#if exportApprovals && event.type === 'successor_approved' && event.approval && event.id > 0}
					<EvidenceDownload routeId={event.routeId} approvalEventId={event.id} />
				{/if}
			</div>
			<time datetime={new Date(event.at).toISOString()}>{timeText(event.at)}</time>
		</li>
	{/each}
</ol>
