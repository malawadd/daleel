<script lang="ts">
	import type { OpsSuccessorCanary } from '../../lib/operations.js';
	import Icon from './Icon.svelte';

	let { canary, canRetry, canReconcile, busy, error, openJob }: {
		canary: OpsSuccessorCanary; canRetry: boolean; canReconcile: boolean; busy: boolean; error: string;
		openJob: (retry: boolean) => void;
	} = $props();

	const steps: Record<OpsSuccessorCanary['phase'], { title: string; detail: string }> = {
		awaiting_selection: { title: 'Canary required', detail: 'Choose one low-risk job for the first delivery. A verified supplier receipt unlocks wider release.' },
		dispatching: { title: 'Canary in progress', detail: 'Daleel is sending the selected job. Other jobs stay on hold.' },
		retry_pre_send: { title: 'Canary ready for retry', detail: 'The first attempt stopped before sending. Retry the same job once the supplier is ready.' },
		awaiting_receipt: { title: 'Signed canary receipt required', detail: 'Import the signed receipt for this job before sending more work.' },
		verified: { title: 'Canary verified', detail: 'The supplier signed the canary receipt. Select the jobs you want to release next.' },
		blocked: { title: 'Canary blocks release', detail: 'A verified receipt is unavailable for this approval. Keep release held and use your staffed fallback.' }
	};
	const step = $derived(steps[canary.phase]);
	const retry = $derived(canary.phase === 'retry_pre_send' && canRetry);
	const actionLabel = $derived(retry ? 'Select canary for retry' : canary.phase === 'awaiting_receipt' && canReconcile
		? 'Import canary receipt' : canary.phase === 'verified' ? 'View canary receipt' : 'View canary job');
</script>

<section class="ops-canary-card" class:is-verified={canary.phase === 'verified'} aria-labelledby="ops-canary-title">
	<div class="ops-alert-copy">
		<Icon name={canary.phase === 'verified' ? 'check' : 'review'} size={18} />
		<div role="status">
			<h3 id="ops-canary-title">{step.title}</h3>
			<p id="ops-canary-status">{step.detail}</p>
		</div>
	</div>
	{#if canary.jobId}<button class="ops-button tiny" type="button" aria-disabled={busy} onclick={() => { if (!busy) openJob(retry); }}>{busy ? 'Loading canary…' : actionLabel} <Icon name="chevron" size={13} /></button>{/if}
	{#if error}<p class="ops-canary-error" role="alert">{error}</p>{/if}
</section>
