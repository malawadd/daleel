<script lang="ts">
	import { asset } from '$app/paths';
	import type { PageProps } from './$types';
	import {
		explorerLink, isReplaySnapshot, shorten, stages,
		type Outcome, type ReplayAction, type ReplayMode, type ReplaySnapshot, type Stage
	} from '../../lib/replay.js';

	let { data }: PageProps = $props();
	let response = $state<ReplaySnapshot | undefined>();
	let busy = $state<ReplayAction | 'refresh' | null>(null);
	let error = $state('');
	let announcement = $state('');
	const snapshot = $derived(response ?? data.snapshot);
	const currentIndex = $derived(snapshot ? stages.indexOf(snapshot.stage) : -1);
	const currentCheckpoint = $derived(snapshot?.checkpoints.find((checkpoint) => checkpoint.stage === snapshot?.stage));
	const hasResults = $derived(snapshot?.customers.every((customer) => customer.result !== undefined) ?? false);

	const stageCopy: Record<Stage, { title: string; detail: string; next: string | null }> = {
		before: {
			title: 'Original operator',
			detail: 'Both customers enrolled the original operator. Send a synthetic support job from each customer to check approval and delivery.',
			next: 'Observe transfer'
		},
		transferred: {
			title: 'Ownership transferred',
			detail: 'The same agent now has a new owner. Send both jobs again to observe what happens while its runtime key is detached.',
			next: 'Observe key attachment'
		},
		rebound: {
			title: 'Successor key attached',
			detail: 'The successor has attached its runtime key. Send both jobs again to see each customer’s own policy take effect.',
			next: null
		}
	};
	const modeCopy: Record<ReplayMode, { label: string; detail: string; evidence: string }> = {
		fixture: { label: 'Local fixture', detail: 'Simulated chain checkpoints. Real gate and supplier delivery.', evidence: 'Fixture checkpoints' },
		'testnet-replay': { label: 'Testnet replay', detail: 'Recorded Concordium Testnet checkpoints. Real gate and supplier delivery.', evidence: 'Finalized Testnet evidence' },
		'testnet-live': { label: 'Live Testnet', detail: 'Concordium Testnet checkpoints read from the node. Synthetic job content.', evidence: 'Finalized Testnet evidence' }
	};
	const outcomeCopy: Record<Outcome, string> = {
		delivered: 'Delivered', held: 'Held', denied: 'Denied', uncertain: 'Needs reconciliation'
	};
	const reasonCopy: Record<string, string> = {
		OWNER_CHANGED: 'The owner changed after this customer’s approval.',
		REBIND_REQUIRED: 'The successor needs an attached, active runtime key.',
		CHAIN_STATE_UNAVAILABLE: 'The gate could not verify finalized chain state.',
		SUCCESSOR_NOT_APPROVED: 'This customer has no approval for the successor.',
		REVIEW_REQUIRED: 'This customer needs to review the new operator.',
		PROOF_INVALID: 'The supplier could not prove control of the approved key.',
		BINDING_CHANGED: 'The runtime key changed after this customer’s approval.',
		OUTCOME_UNKNOWN: 'The supplier must reconcile this delivery before a retry.'
	};

	function reasonText(reason: string): string {
		if (Object.hasOwn(reasonCopy, reason)) return reasonCopy[reason];
		return /^[A-Z][A-Z0-9_]+$/.test(reason)
			? `${reason[0]}${reason.slice(1).toLowerCase().replaceAll('_', ' ')}.`
			: reason;
	}

	async function act(action: ReplayAction | 'refresh') {
		if (busy) return;
		busy = action;
		error = '';
		try {
			const isRefresh = action === 'refresh';
			const result = await fetch('/api/replay', {
				method: isRefresh ? 'GET' : 'POST',
				headers: isRefresh ? undefined : { 'content-type': 'application/json' },
				body: isRefresh ? undefined : JSON.stringify({ action }),
				cache: 'no-store'
			});
			const payload: unknown = await result.json();
			if (!result.ok || !isReplaySnapshot(payload)) {
				const message = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
					? payload.error
					: 'The console could not read the replay state.';
				throw new Error(message);
			}
			response = payload;
			announcement = action === 'dispatch'
				? payload.customers.map((customer) => `${customer.name} ${customer.result?.status ?? 'waiting'}`).join('. ')
				: `${stageCopy[payload.stage].title} checkpoint selected.`;
		} catch (failure) {
			error = failure instanceof Error ? failure.message : 'The console lost its connection.';
		} finally {
			busy = null;
		}
	}
</script>

<svelte:head>
	<title>Daleel — Agent handover</title>
	<meta name="description" content="Run a Daleel agent handover and inspect two independently enforced customer policies." />
	<meta name="theme-color" content="#f7f7f1" />
</svelte:head>

<a href="#main" class="skip-link">Skip to handover</a>
<header class="masthead">
	<div class="frame mast-content">
		<a class="wordmark" aria-label="Daleel home" href="/">
			<img class="brand-mark" src={asset('daleel-icon.svg')} alt="" />
			<span>Daleel</span>
		</a>
		<nav aria-label="Project">
			<a class="operations-link" href="/operations">Operations <span aria-hidden="true">→</span></a>
			<a href="https://github.com/malawadd/daleel#readme" target="_blank" rel="noreferrer">Integration guide <span aria-hidden="true">↗</span></a>
		</nav>
	</div>
</header>

<main class="frame workspace" id="main">
	<div class="intro">
		<div>
			<h1>Agent handover</h1>
			<p>See which jobs reach an agent after its operator changes.</p>
		</div>
		{#if snapshot}
			<button class="secondary-button reset" type="button" disabled={busy !== null} onclick={() => act('reset')}>
				<span class="reset-mark" aria-hidden="true">↺</span> {busy === 'reset' ? 'Resetting…' : 'Reset replay'}
			</button>
		{/if}
	</div>

	<p class="sr-only" aria-live="polite">{announcement}</p>
	{#if snapshot}
		<div class="workspace-grid" aria-busy={busy !== null}>
			<section class="card workbench" aria-labelledby="phase-heading">
				<div class="workbench-head">
					<div class="network"><span class:fixture={snapshot.mode === 'fixture'}></span>{modeCopy[snapshot.mode].label}</div>
					<span class="mode-detail">{modeCopy[snapshot.mode].detail}</span>
				</div>
				<ol class="stages" aria-label="Handover checkpoints">
					{#each stages as stage, index (stage)}
						<li class:past={index < currentIndex} class:current={currentIndex === index} aria-current={currentIndex === index ? 'step' : undefined}>
							<span class="step-indicator" aria-hidden="true">{index < currentIndex ? '✓' : index + 1}</span>
							<span>{stageCopy[stage].title}</span>
						</li>
					{/each}
				</ol>
				<div class="workbench-body">
					<div class="phase">
						<h2 id="phase-heading">{stageCopy[snapshot.stage].title}</h2>
						<p>{stageCopy[snapshot.stage].detail}</p>
					</div>
					<div class="customers" aria-label="Independent customer policies">
						{#each snapshot.customers as customer (customer.id)}
							<article class="customer" aria-labelledby={customer.id}>
								<div class="customer-header">
									<h3 id={customer.id}>{customer.name}</h3>
									{#if customer.result}
										<span class="outcome {customer.result.status}"><i aria-hidden="true"></i>{outcomeCopy[customer.result.status]}</span>
									{:else}
										<span class="outcome ready"><i aria-hidden="true"></i>Ready</span>
									{/if}
								</div>
								<p class="policy">{customer.policy}</p>
								{#if snapshot.jobsLoaded}
									{@const count = snapshot.jobsLoaded[customer.id]}
									<p class="job-counter"><code>{count}</code> payload {count === 1 ? 'read' : 'reads'}</p>
								{/if}
								{#if customer.result}
									<div class="customer-result">
											{#if customer.result.reason}<p>{reasonText(customer.result.reason)}</p>{/if}
											{#if customer.result.receiptId}
												<dl><dt>Receipt</dt><dd><code title={customer.result.receiptId}>{shorten(customer.result.receiptId, 10, 6)}</code></dd></dl>
											{:else if customer.result.evidenceId}
												<dl><dt>Decision</dt><dd><code title={customer.result.evidenceId}>{shorten(customer.result.evidenceId, 10, 6)}</code></dd></dl>
											{/if}
										</div>
									{/if}
							</article>
						{/each}
					</div>
					{#if error}
						<div class="notice" role="alert"><span>{error}</span><button class="text-button" type="button" disabled={busy !== null} onclick={() => act('refresh')}>Refresh state</button></div>
					{/if}
					<div class="actions">
						<button class="button" class:secondary-button={hasResults && snapshot.stage !== 'rebound'} type="button" disabled={busy !== null} onclick={() => act('dispatch')}>
							{busy === 'dispatch' ? 'Sending jobs…' : 'Send both jobs'} <span aria-hidden="true">↗</span>
						</button>
						{#if stageCopy[snapshot.stage].next}
							<button class="button" class:secondary-button={!hasResults} type="button" disabled={busy !== null} onclick={() => act('advance')}>
								{busy === 'advance' ? 'Reading checkpoint…' : stageCopy[snapshot.stage].next} <span aria-hidden="true">→</span>
							</button>
						{/if}
					</div>
				</div>
			</section>

			<aside class="side" aria-label="Handover evidence">
				<section class="card agent" aria-labelledby="current-agent">
					<h2 id="current-agent">Agent identity</h2>
					<dl class="identity">
						<div><dt>Agent token</dt><dd><code title={snapshot.tokenId}>{shorten(snapshot.tokenId, 11, 7)}</code></dd></div>
						<div><dt>Owner</dt><dd><code title={snapshot.owner}>{shorten(snapshot.owner)}</code></dd></div>
						<div><dt>Runtime key</dt><dd>{#if snapshot.keyHex}<code title={snapshot.keyHex}>{shorten(snapshot.keyHex)}</code>{:else}<span class="missing-key">Detached</span>{/if}</dd></div>
						{#if currentCheckpoint}
							<div><dt>Block height</dt><dd><code>{currentCheckpoint.blockHeight}</code></dd></div>
						{/if}
					</dl>
				</section>

				<section class="card evidence" aria-labelledby="chain-evidence">
					<h2 id="chain-evidence">{modeCopy[snapshot.mode].evidence}</h2>
					<ol>
						{#each stages as stage, index (stage)}
							{@const checkpoint = snapshot.checkpoints.find((entry) => entry.stage === stage)}
							{@const observed = index <= currentIndex && checkpoint !== undefined}
							{@const href = explorerLink(checkpoint?.transactionUrl)}
							<li class:observed>
								<span class="event-marker" aria-hidden="true"></span>
								<div>
									<span class="checkpoint-title">{observed ? checkpoint.title : stageCopy[stage].title}</span>
									{#if observed}
										{#if href}
											<a href={href} target="_blank" rel="noreferrer" aria-label={'Explorer transaction for ' + checkpoint.title}>Explorer transaction <span aria-hidden="true">↗</span></a>
										{:else}
											<code title={checkpoint.blockHash}>{shorten(checkpoint.blockHash)}</code>
										{/if}
									{:else}
										<span class="unobserved">Awaiting observation</span>
									{/if}
								</div>
							</li>
						{/each}
					</ol>
				</section>
			</aside>

			<section class="card delivery" aria-labelledby="supplier-receipts">
				<div class="delivery-heading">
					<h2 id="supplier-receipts">Supplier receipts</h2>
					<span class="receipt-count">{snapshot.supplierReceipts.length} accepted</span>
				</div>
				{#if snapshot.supplierReceipts.length > 0}
					<div class="receipt-scroll">
						<table>
							<thead><tr><th scope="col">Customer</th><th scope="col">Request</th><th scope="col">Supplier receipt</th></tr></thead>
							<tbody>
								{#each snapshot.supplierReceipts as receipt (receipt.receiptId)}
									<tr>
										<td>{snapshot.customers.find((customer) => customer.id === receipt.tenantId)?.name ?? receipt.tenantId}</td>
										<td><code title={receipt.requestId}>{shorten(receipt.requestId, 10, 6)}</code></td>
										<td><code title={receipt.receiptId}>{shorten(receipt.receiptId, 12, 6)}</code></td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{:else}
					<p class="empty-receipts">Receipts appear here after the supplier accepts a protected job.</p>
				{/if}
			</section>
		</div>
	{:else}
		<section class="card offline" aria-labelledby="offline-title">
			<h2 id="offline-title">Replay bridge offline</h2>
			<p>Start the local Daleel replay bridge, then reconnect the console.</p>
			{#if error}<p class="offline-error" role="alert">{error}</p>{/if}
			<button class="button" type="button" disabled={busy !== null} onclick={() => act('refresh')}>{busy === 'refresh' ? 'Connecting…' : 'Reconnect'} <span aria-hidden="true">↗</span></button>
		</section>
	{/if}
</main>

<style>
	.operations-link { margin-right: .9rem; }
	@media (max-width: 29rem) {
		nav { display: flex; align-items: end; flex-direction: column; gap: .1rem; }
		.operations-link { margin-right: 0; }
	}
</style>
