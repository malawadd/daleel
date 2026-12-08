<script lang="ts">
	import { evidenceFilename } from '../../lib/operations.js';
	import Icon from './Icon.svelte';

	let { routeId, approvalEventId }: { routeId: string; approvalEventId?: number } = $props();
	let busy = $state(false);
	let error = $state('');
	const label = $derived(approvalEventId === undefined ? 'Download signed evidence' : `Export approval #${approvalEventId}`);

	async function downloadEvidence() {
		if (busy) return;
		error = '';
		busy = true;
		const query = new URLSearchParams({ routeId });
		if (approvalEventId !== undefined) query.set('approvalEventId', String(approvalEventId));
		const filename = evidenceFilename(routeId, approvalEventId);
		try {
			const response = await fetch(`/api/operations/evidence?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(9000) });
			if (!response.ok) {
				const body = await response.json().catch(() => null);
				throw new Error(typeof body?.error === 'string' ? body.error : 'Daleel could not export the handover evidence.');
			}
			const url = URL.createObjectURL(await response.blob());
			const download = document.createElement('a');
			download.href = url;
			download.download = filename;
			download.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (failure) {
			error = failure instanceof Error ? failure.message : 'Evidence export failed.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="ops-evidence-download">
	<button class="ops-button tiny" type="button" aria-disabled={busy} onclick={downloadEvidence}>
		<Icon name="download" size={14} /> {busy ? 'Preparing evidence…' : label}
	</button>
	{#if error}<p class="ops-evidence-error" role="alert">{error}</p>{/if}
</div>
