<script lang="ts">
	import { asset } from '$app/paths';
	import { tick } from 'svelte';
	import { verifyHandoverEvidenceWeb, type HandoverEvidenceDocument } from '../../../../src/evidence-web.js';
	import Icon from '../operations/Icon.svelte';
	import example from './example.json';

	type EvidenceEvent = HandoverEvidenceDocument['timeline']['events'][number];
	type SelectedEvidence = { file: File } | { envelope: unknown };
	type Verification = { report: HandoverEvidenceDocument; fingerprint: string; pinned: boolean };

	const maximumFileSize = 768 * 1024;
	const fingerprintPattern = /^sha256:[a-f0-9]{64}$/;
	const eventLabels: Record<EvidenceEvent['type'], string> = {
		route_paused: 'Route paused',
		route_resumed: 'Route resumed',
		release_started: 'Release started',
		job_held: 'Work held',
		job_delivered: 'Delivery recorded',
		job_uncertain: 'Delivery needs confirmation',
		job_resolved: 'Manual outcome recorded',
		job_closed: 'Closed without sending'
	};
	const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

	let input = $state<HTMLInputElement>();
	let fingerprintInput = $state<HTMLInputElement>();
	let selected = $state.raw<SelectedEvidence | null>(null);
	let result = $state.raw<Verification | null>(null);
	let fingerprint = $state('');
	let failure = $state('');
	let fingerprintInvalid = $state(false);
	let checking = $state(false);
	let requestId = 0;

	const deliveryCount = $derived(result?.report.timeline.events.filter((event) => event.supplierReceiptId).length ?? 0);

	function dateLabel(value: number): string {
		const time = new Date(value);
		return Number.isNaN(time.getTime()) ? 'Unavailable' : `${localTime.format(time)} UTC`;
	}

	function resetResult() {
		requestId += 1;
		result = null;
		failure = '';
		fingerprintInvalid = false;
		checking = false;
	}

	async function reportFingerprintError(message: string, id: number) {
		failure = message;
		fingerprintInvalid = true;
		await tick();
		if (id === requestId) fingerprintInput?.focus();
	}

	function chooseFile(file: File | undefined) {
		resetResult();
		selected = file ? { file } : null;
		if (file && (!file.size || file.size > maximumFileSize)) {
			selected = null;
			failure = 'Choose a signed JSON evidence file up to 768 KiB.';
			if (input) input.value = '';
		}
	}

	function friendlyFailure(cause: unknown): string {
		const message = cause instanceof Error ? cause.message : '';
		if (message.includes('fingerprint mismatch')) return 'The signing key does not match the expected fingerprint.';
		if (message.includes('Web Crypto') || message.includes('Ed25519 verification is unavailable')) {
			return 'Use a browser with Web Crypto and Ed25519 over HTTPS or localhost.';
		}
		return 'This file could not be verified. Check that it is an unmodified Daleel signed evidence export.';
	}

	async function verify(selection: SelectedEvidence, expected: string) {
		resetResult();
		const id = requestId;
		const pin = expected.trim().toLowerCase();
		if (pin && !fingerprintPattern.test(pin)) {
			await reportFingerprintError('Enter the full SHA-256 fingerprint, including the sha256: prefix.', id);
			return;
		}
		checking = true;
		try {
			const envelope: unknown = 'file' in selection
				? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await selection.file.arrayBuffer()))
				: selection.envelope;
			const report = await verifyHandoverEvidenceWeb(envelope, pin || undefined);
			if (id === requestId) {
				result = { report, fingerprint: (envelope as { fingerprint: string }).fingerprint, pinned: Boolean(pin) };
			}
		} catch (cause) {
			if (id === requestId) {
				const message = friendlyFailure(cause);
				if (cause instanceof Error && cause.message.includes('fingerprint mismatch')) await reportFingerprintError(message, id);
				else failure = message;
			}
		} finally {
			if (id === requestId) checking = false;
		}
	}

	function showExample() {
		if (input) input.value = '';
		fingerprint = '';
		const sample = { envelope: example };
		selected = sample;
		void verify(sample, '');
	}

	function clearEvidence() {
		if (input) input.value = '';
		fingerprint = '';
		selected = null;
		resetResult();
		input?.focus();
	}
</script>

<svelte:head>
	<title>Verify a handover · Daleel</title>
	<meta name="description" content="Review a signed Daleel handover and match its signing key to a fingerprint you trust." />
</svelte:head>

<a class="skip-link" href="#main-content">Skip to verifier</a>
<header class="masthead">
	<div class="frame mast-content">
		<a class="wordmark" href="/operations" data-sveltekit-reload>
			<img class="brand-mark" src={asset('daleel-icon.svg')} alt="" />Daleel
		</a>
		<nav aria-label="Workspace"><a href="/operations" data-sveltekit-reload>Operations <Icon name="arrow" size={16} /></a></nav>
	</div>
</header>

<main class="frame verify" id="main-content" tabindex="-1">
	<header class="hero">
		<div>
			<h1>Verify a handover</h1>
			<p>Open a signed Operations export to inspect the authority change, approval, and recorded delivery outcomes.</p>
		</div>
		<div class="local"><Icon name="shield" size={24} /><span>Files stay in this browser</span></div>
	</header>

	<div class="review-grid">
		<form class="panel inputs" onsubmit={(event) => { event.preventDefault(); if (selected) void verify(selected, fingerprint); }}>
			<h2>Evidence file</h2>
			<label for="evidence-file">Signed Daleel JSON export</label>
			<input id="evidence-file" type="file" accept="application/json,.json" bind:this={input}
				onchange={(event) => chooseFile(event.currentTarget.files?.[0])} />
			{#if selected && 'envelope' in selected}<p class="muted">Example handover loaded.</p>{/if}
			<label for="fingerprint">Expected signing fingerprint <span>optional</span></label>
			<input id="fingerprint" type="text" maxlength="71" placeholder="sha256:…" spellcheck="false"
				autocomplete="off" autocapitalize="off" aria-describedby={fingerprintInvalid ? 'fingerprint-hint verification-error' : 'fingerprint-hint'}
				aria-invalid={fingerprintInvalid ? 'true' : undefined} bind:this={fingerprintInput} bind:value={fingerprint} oninput={resetResult} />
			<p id="fingerprint-hint" class="muted">Get this value directly from the deployment owner to verify who signed the export.</p>
			<div class="form-actions">
				<button type="submit" class="button" disabled={!selected || checking}>
					<Icon name="shield" size={16} /> {checking ? 'Verifying…' : selected && 'envelope' in selected ? 'Verify example' : 'Verify file'}
				</button>
				<button type="button" class="secondary-button" onclick={showExample}>Try an example</button>
				{#if selected}<button type="button" class="text-button clear" onclick={clearEvidence}>Clear</button>{/if}
			</div>
			{#if failure}<p id="verification-error" class="failure" role="alert">{failure}</p>{/if}
		</form>

		<section class="panel signature" aria-labelledby="signature-heading">
			<div class="signature-heading">
				<div class="signature-icon" class:valid={result}><Icon name={result ? 'check' : 'shield'} size={20} /></div>
				<div>
					<h2 id="signature-heading">Signature check</h2>
					<p class="muted">Ed25519</p>
				</div>
			</div>
			<div aria-live="polite" aria-atomic="true" class="signature-state">
				{#if result}
					<p class="verification-state">{result.pinned ? 'Signature and signer verified' : 'Signature verified'}</p>
					<code class="fingerprint">{result.fingerprint}</code>
					<p class="muted">{result.pinned ? 'The signing key matches your expected fingerprint.' : 'This file uses its embedded signing key. Provide an independent fingerprint to authenticate the signer.'}</p>
				{:else if failure}
					<p class="verification-state">Verification failed</p>
				{:else}
					<p class="muted">Choose a file or try the sample export to see its signing fingerprint.</p>
				{/if}
			</div>
		</section>
	</div>

	{#if result}
		{@const report = result.report}
		<header class="report-heading">
			<div>
				<p class="environment">{report.mode === 'fixture' ? 'Practice data' : 'Concordium Testnet'}</p>
				<h2>{report.route.id}</h2>
			</div>
			<p class="muted">Exported {dateLabel(report.exportedAt)}</p>
		</header>
		<div class="facts" aria-label="Handover summary">
			<div><span>Agent token</span><strong>#{report.route.tokenId}</strong></div>
			<div><span>Approval checkpoint</span><strong>{report.approval.binding.checkpoint.height}</strong></div>
			<div><span>Recorded receipts</span><strong>{deliveryCount}</strong></div>
		</div>
		<div class="review-grid details-grid">
			<section class="panel details" aria-labelledby="authority-heading">
				<h2 id="authority-heading">Authority change</h2>
				<dl>
					{#if report.approval.previousBinding}
						<div><dt>Previous owner</dt><dd><code>{report.approval.previousBinding.owner}</code></dd></div>
					{/if}
					<div><dt>Approved owner</dt><dd><code>{report.approval.binding.owner}</code></dd></div>
					<div><dt>Approved signing key</dt><dd><code>{report.approval.binding.keyHex}</code></dd></div>
					<div><dt>{report.mode === 'fixture' ? 'Simulated block hash' : 'Finalized block hash'}</dt><dd><code>{report.approval.binding.checkpoint.hash}</code></dd></div>
					<div><dt>Supplier endpoint</dt><dd><code>{report.route.origin}</code></dd></div>
					<div><dt>Approved action</dt><dd><code>{report.route.action}</code></dd></div>
					<div><dt>Chain</dt><dd><code>{report.route.chainId}</code></dd></div>
					<div><dt>Approval expires</dt><dd>{dateLabel(report.approval.expiresAt)}</dd></div>
				</dl>
				<p class="muted">{report.mode === 'fixture' ? 'This report uses a simulated chain.' : 'The signature authenticates the exported report. Check Concordium for independent confirmation of the recorded block.'}</p>
			</section>
			<section class="panel details" aria-labelledby="timeline-heading">
				<h2 id="timeline-heading">Decision and delivery timeline</h2>
				{#if report.timeline.truncated}
					<p class="warning">This export contains a partial timeline.</p>
				{/if}
				<ol class="timeline">
					<li>
						<span class="event-icon"><Icon name="check" size={14} /></span>
						<div><strong>Successor approved</strong><p>{dateLabel(report.approval.approvedAt)}</p></div>
						<code>#{report.approval.eventId}</code>
					</li>
					{#each report.timeline.events as event (event.id)}
						<li>
							<span class="event-icon"><Icon name={event.supplierReceiptId ? 'check' : 'trail'} size={14} /></span>
							<div>
								<strong>{eventLabels[event.type]}</strong>
								<p>{dateLabel(event.at)}</p>
								{#if event.jobId}<p>Job <code>{event.jobId}</code></p>{/if}
								{#if event.supplierReceiptId}<p>Receipt <code>{event.supplierReceiptId}</code></p>{/if}
								{#if event.operatorResolution}<p>Operator marked {event.operatorResolution}</p>{/if}
							</div>
							<code>#{event.id}</code>
						</li>
					{/each}
				</ol>
			</section>
		</div>
	{/if}
</main>

<style>
	.verify { padding-block: clamp(1.4rem, 4vw, 3.8rem) 4rem; }
	.hero {
		display: flex; flex-wrap: wrap; justify-content: space-between; align-items: end; gap: 1.25rem 2rem;
		padding: clamp(1.3rem, 4.4vw, 3.25rem); border-radius: 1.12rem;
		background: #17382c; color: #fffef5; margin-bottom: 1rem;
	}
	.hero h1 { font-size: clamp(2.15rem, 5.5vw, 4.55rem); line-height: 1; font-weight: 825; letter-spacing: -.076em; }
	.hero p { max-width: 37rem; margin-top: .8rem; color: #e3ebdf; font-size: .98rem; line-height: 1.62; }
	.local { display: flex; align-items: center; gap: .55rem; color: #d6e7c7; font-size: .84rem; font-weight: 750; }
	.review-grid { display: grid; grid-template-columns: minmax(0, 1.42fr) minmax(0, 1fr); gap: 1rem; }
	.panel { min-width: 0; border: 1px solid var(--line); border-radius: .85rem; padding: clamp(1rem, 3vw, 1.55rem); background: var(--paper); }
	.panel h2 { font-size: 1.19rem; line-height: 1.25; letter-spacing: -.035em; font-weight: 820; }
	.inputs { display: flex; flex-direction: column; }
	label { display: block; font-size: .84rem; font-weight: 760; margin-block: 1.08rem .42rem; }
	label span { font-size: .73rem; margin-left: .3rem; color: var(--muted); font-weight: 600; }
	input { box-sizing: border-box; width: 100%; min-width: 0; color: var(--ink); font: inherit; font-size: .86rem; }
	input:focus-visible { outline: 3px solid #97650f; outline-offset: 3px; }
	input[type='file'] { padding: .38rem; min-height: 2.6rem; border: 1px solid var(--line); background: #f7f8f1; border-radius: .43rem; }
	input::file-selector-button {
		border: 1px solid #c2cec1; border-radius: .33rem; padding: .36rem .58rem; color: var(--ink);
		background: var(--paper); font: inherit; font-weight: 750; margin-right: .62rem; cursor: pointer;
	}
	input[type='text'] { border: 1px solid #c4ccc0; min-height: 2.65rem; padding: .55rem .65rem; border-radius: .43rem; font-family: var(--mono); }
	.muted { color: var(--muted); font-size: .82rem; line-height: 1.54; }
	.inputs .muted { margin-top: .36rem; }
	.form-actions { display: flex; flex-wrap: wrap; gap: .55rem; margin-top: 1.22rem; align-items: center; }
	.clear { margin-inline-start: .35rem; color: #315241; font-size: .82rem; line-height: 2; }
	button:disabled { cursor: default; }
	.failure, .warning { margin-top: .88rem; border-radius: .45rem; padding: .65rem .75rem; font-size: .82rem; color: #6f3129; background: #f9e9e2; }
	.warning { color: #694819; background: #fff1db; }
	.signature { background: #eef2e9; align-self: start; }
	.signature-heading { display: flex; align-items: center; gap: .76rem; }
	.signature-icon, .event-icon { display: grid; place-items: center; flex: 0 0 auto; border-radius: .46rem; background: #dfe8db; color: #315845; }
	.signature-icon { width: 2.65rem; height: 2.65rem; }
	.signature-icon.valid { background: #2d5943; color: #f0f8e9; }
	.signature-state { border-top: 1px solid #d3ded0; margin-top: .9rem; padding-top: .85rem; }
	.verification-state { font-size: .92rem; font-weight: 810; color: #234435; }
	.fingerprint { display: block; margin: .5rem 0; overflow-wrap: anywhere; color: #253e33; }
	.report-heading { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: .7rem 1rem; margin-block: 2.2rem .9rem; }
	.report-heading h2 { font-size: clamp(1.95rem, 4vw, 2.95rem); letter-spacing: -.06em; overflow-wrap: anywhere; line-height: 1.06; }
	.report-heading > div { min-width: 0; }
	.environment { color: #365c4a; font-size: .78rem; font-weight: 780; margin-bottom: .3rem; }
	.facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .12rem; margin-bottom: 1rem; background: #d8e1d6; border: 1px solid #d8e1d6; border-radius: .72rem; overflow: hidden; }
	.facts > div { display: grid; gap: .35rem; background: #f0f4ed; padding: clamp(.6rem, 2vw, 1rem); }
	.facts span { color: #415b4f; font-size: .74rem; font-weight: 720; }
	.facts strong { color: #244738; font: 400 clamp(.95rem, 2.5vw, 1.65rem)/1.18 var(--mono); overflow-wrap: anywhere; }
	.details-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1.37fr); align-items: start; }
	dl { margin-top: .65rem; }
	dl div { display: grid; grid-template-columns: minmax(7rem, 1fr) minmax(0, 1.8fr); gap: .4rem .7rem; border-bottom: 1px solid var(--line); padding-block: .57rem; }
	dt, dd { font-size: .77rem; line-height: 1.42; }
	dt { color: var(--muted); }
	dd, code { overflow-wrap: anywhere; }
	.details > .muted { margin-top: .82rem; }
	.timeline { list-style: none; padding: .22rem 0 0; }
	.timeline li { display: grid; grid-template-columns: 1.65rem minmax(0, 1fr) auto; gap: .5rem; padding: .7rem 0; border-bottom: 1px solid var(--line); }
	.timeline li:last-child { border-bottom: 0; padding-bottom: .14rem; }
	.timeline strong { font-size: .86rem; }
	.timeline p { color: var(--muted); font-size: .74rem; line-height: 1.55; }
	.timeline li > code { color: var(--muted); font-size: .69rem; }
	.event-icon { width: 1.45rem; height: 1.45rem; margin-top: .02rem; }
	@media (max-width: 47rem) { .review-grid { grid-template-columns: minmax(0, 1fr); } }
	@media (max-width: 24rem) { .frame { width: calc(100% - 1.25rem); } }
</style>
