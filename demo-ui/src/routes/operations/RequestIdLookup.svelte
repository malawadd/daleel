<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { isOperationsRequestId, isOpsJob, type OpsJob } from '../../lib/operations.js';

	let { routeId, openJob }: { routeId: string; openJob: (job: OpsJob, trigger: HTMLButtonElement) => boolean } = $props();
	let expanded = $state(false);
	let requestId = $state('');
	let pending = $state(false);
	let error = $state<{ message: string; invalid?: boolean }>();
	let trigger: HTMLButtonElement;
	let field: HTMLInputElement;
	let request: AbortController | undefined;

	onDestroy(() => request?.abort());

	function cancelRequest() {
		request?.abort();
		request = undefined;
		pending = false;
	}

	async function toggle() {
		if (expanded) cancelRequest();
		expanded = !expanded;
		error = undefined;
		await tick();
		if (expanded) field?.focus();
		else trigger?.focus();
	}

	function dismissOnEscape(event: KeyboardEvent) {
		if (event.key !== 'Escape' || !expanded) return;
		event.preventDefault();
		void toggle();
	}

	async function findJob(event: SubmitEvent) {
		event.preventDefault();
		if (pending) return;
		const exactId = requestId;
		if (!isOperationsRequestId(exactId)) {
			error = { message: 'Use 1–128 letters, numbers, periods, underscores, colons, or hyphens.', invalid: true };
			await tick();
			field?.focus();
			return;
		}
		const controller = new AbortController();
		request = controller;
		pending = true;
		error = undefined;
		try {
			const params = new URLSearchParams({ routeId, requestId: exactId });
			const response = await fetch(`/api/operations/job?${params}`, {
				cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
			});
			if (controller.signal.aborted) return;
			if (response.status === 404) {
				error = { message: 'No job has this exact request ID on the selected supplier route.', invalid: true };
				await tick();
				if (!controller.signal.aborted) field?.focus();
				return;
			}
			if (!response.ok) {
				error = { message: 'Daleel could not look up the request. Try again.' };
				return;
			}
			const job: unknown = await response.json();
			if (controller.signal.aborted) return;
			if (!isOpsJob(job) || job.routeId !== routeId || job.requestId !== exactId) {
				error = { message: 'Daleel returned an invalid job.' };
				return;
			}
			if (openJob(job, trigger)) expanded = false;
			else error = { message: 'Finish the current action, then look up the request again.' };
		} catch {
			if (!controller.signal.aborted) error = { message: 'Daleel could not look up the request. Try again.' };
		} finally {
			if (request === controller) {
				request = undefined;
				pending = false;
			}
		}
	}
</script>

<div class="ops-request-lookup" class:expanded>
	<button class="ops-button tiny" type="button" aria-expanded={expanded} aria-controls="ops-request-lookup" bind:this={trigger} onclick={toggle} onkeydown={dismissOnEscape}>Find request ID</button>
	<form id="ops-request-lookup" class="ops-request-form" hidden={!expanded} onsubmit={findJob}>
		<label class="ops-field" for="ops-request-id-lookup">Source request ID</label>
		<div class="ops-request-input">
			<div class="ops-field">
				<input id="ops-request-id-lookup" type="text" bind:this={field} bind:value={requestId} maxlength="128" autocomplete="off" autocapitalize="off" spellcheck={false}
					aria-invalid={error?.invalid ? 'true' : undefined} aria-describedby={error ? 'ops-request-lookup-hint ops-request-lookup-error' : 'ops-request-lookup-hint'}
					oninput={() => { cancelRequest(); error = undefined; }} onkeydown={dismissOnEscape} />
			</div>
			<button class="ops-button tiny" type="submit" aria-disabled={pending} onkeydown={dismissOnEscape}>{pending ? 'Finding…' : 'Find job'}</button>
		</div>
		<p id="ops-request-lookup-hint" class="ops-copy">Matches the exact ID on this route, including case.</p>
		{#if error}<p id="ops-request-lookup-error" class="ops-field-error" role="alert">{error.message}</p>{/if}
	</form>
</div>
