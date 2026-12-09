<script lang="ts">
	import { onMount } from 'svelte';
	import * as publicEnv from '$app/env/public';
	import { createJudgeClient, type JudgeState, type JudgeTicket } from '../lib/judge';
	import '@fontsource-variable/manrope';
	import '@fontsource/ibm-plex-mono/400.css';
	import '@fontsource/ibm-plex-mono/500.css';
	import './console.css';

	const registry = 'https://testnet-agent-registry.concordium.com/';
	const source = 'https://github.com/malawadd/daleel';
	const cis8 = 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/cis-8.html';
	const explorer = 'https://ccdexplorer.io/testnet';
	const duration = 5 * 60;
	const env = publicEnv as Record<string, string | undefined>;
	const stagingToken = env.PUBLIC_DALEEL_STAGING_AGENT_ID || '2045';
	const examples = [
		{ subject: 'Rider stranded at pickup', body: 'Demo ticket. Contact the driver and arrange a new pickup point.' },
		{ subject: 'Duplicate trip receipt', body: 'Demo ticket. Review the rider’s request for a duplicate receipt.' }
	];
	const statusLabels: Record<JudgeTicket['status'], string> = {
		queued: 'Queued',
		dispatching: 'Sending',
		released: 'Released',
		ambiguous: 'Delivery uncertain',
		failed: 'Failed'
	};
	type AuthorityChange = { block: string; detail: string };

	let client: ReturnType<typeof createJudgeClient>;
	let sessionState = $state<JudgeState | null>(null);
	let now = $state(Date.now());
	let tokenId = $state(stagingToken);
	let wallet = $state('');
	let origin = $state('');
	let recipient = $state('');
	let publicKey = $state('');
	let mintHash = $state('');
	let mintedTokenId = $state('');
	let registrationHash = $state('');
	let transferHash = $state('');
	let attachmentHash = $state('');
	let subject = $state('');
	let body = $state('');
	let busy = $state('');
	let notice = $state('');
	let error = $state('');
	let receiptTicketId = $state('');
	let authorityChanges = $state<AuthorityChange[]>([]);

	const authority = $derived(sessionState?.authority);
	const queue = $derived(sessionState?.queue ?? []);
	const remaining = $derived(Math.min(duration, Math.max(0, Math.ceil(((sessionState?.watchUntil ?? 0) - now) / 1_000))));
	const watching = $derived(remaining > 0);
	const watchError = $derived(watching ? sessionState?.error : undefined);
	const approved = $derived(Boolean(
		watching && authority?.key && !watchError && sessionState?.status === 'ready' && sessionState.approvedCheckpoint !== undefined &&
		sessionState.approvedCheckpoint === sessionState.checkpoint
	));
	const defaultOrigin = $derived(sessionState?.defaultOrigin || env.PUBLIC_DALEEL_SUPPLIER_ORIGIN || '');
	const approvedOrigin = $derived(sessionState?.approvedOrigin || origin.trim() || defaultOrigin);
	const readyToApprove = $derived(Boolean(watching && authority?.key && !watchError && sessionState && (sessionState.status === 'ready' || sessionState.status === 'held')));
	const canSign = $derived(Boolean(wallet && sessionState?.tokenId && wallet === authority?.owner));
	const receiptTicket = $derived(queue.find((ticket) => ticket._id === receiptTicketId && ticket.receipt));
	const step = $derived(!watching ? 1 : approved ? 3 : 2);

	onMount(() => {
		client = createJudgeClient();
		const unsubscribe = client.subscribe((next) => {
			if (next?.tokenId && next.tokenId !== sessionState?.tokenId) {
				tokenId = next.tokenId;
				authorityChanges = [];
			}
			if (sessionState?.tokenId === next?.tokenId && sessionState?.authority && next?.authority) {
				const previous = sessionState.authority;
				const current = next.authority;
				const changes: AuthorityChange[] = [];
				if (previous.owner !== current.owner) changes.push({ block: current.blockHeight, detail: 'Token owner changed' });
				if (previous.key !== current.key) {
					const detail = !current.key ? 'Runtime key detached' : previous.key ? 'Runtime key changed' : 'Runtime key attached';
					changes.push({ block: current.blockHeight, detail });
				}
				if (changes.length) authorityChanges = [...changes, ...authorityChanges].slice(0, 4);
			}
			sessionState = next;
		});
		const clock = setInterval(() => (now = Date.now()), 1_000);
		return () => {
			unsubscribe();
			clearInterval(clock);
		};
	});

	async function run(label: string, action: () => Promise<void>) {
		if (busy) return;
		busy = label;
		notice = '';
		error = '';
		try {
			await action();
		} catch (caught) {
			error = caught instanceof Error ? caught.message : 'The request could not be completed.';
		} finally {
			busy = '';
		}
	}

	function startWatch(event: SubmitEvent) {
		event.preventDefault();
		void run('watch', async () => {
			if (!sessionState) await client.createSession();
			await client.startWatch(tokenId.trim());
			now = Date.now();
		});
	}

	function addTicket(event: SubmitEvent) {
		event.preventDefault();
		void run('queue', async () => {
			await client.enqueue(subject.trim(), body.trim());
			subject = '';
			body = '';
		});
	}

	function startFresh() {
		void run('fresh', () => createWorkspace(stagingToken));
	}

	async function createWorkspace(nextTokenId: string) {
		await client.createSession();
		tokenId = nextTokenId;
		origin = '';
		subject = '';
		body = '';
		publicKey = '';
		recipient = '';
		receiptTicketId = '';
		mintedTokenId = '';
		registrationHash = '';
		transferHash = '';
		attachmentHash = '';
		authorityChanges = [];
	}

	function addExamples() {
		void run('examples', async () => {
			for (const ticket of examples) {
				if (!queue.some(({ subject }) => subject === ticket.subject)) {
					await client.enqueue(ticket.subject, ticket.body);
				}
			}
		});
	}

	function connectWallet() {
		void run('wallet', async () => {
			const previousWallet = wallet;
			wallet = '';
			wallet = await client.connectWallet();
			if (wallet !== previousWallet) {
				publicKey = '';
				registrationHash = '';
			}
		});
	}

	function approve(event: SubmitEvent) {
		event.preventDefault();
		const checkpoint = sessionState?.checkpoint;
		if (checkpoint === undefined) return;
		void run('approve', () => client.approve(checkpoint, origin.trim()));
	}

	function dispatch(ticket: JudgeTicket) {
		const checkpoint = sessionState?.checkpoint;
		if (checkpoint === undefined) return;
		void run(ticket._id, async () => {
			await client.dispatch(ticket._id, checkpoint, approvedOrigin);
			receiptTicketId = ticket._id;
		});
	}

	function transfer(event: SubmitEvent) {
		event.preventDefault();
		const currentToken = sessionState?.tokenId;
		if (!currentToken || !canSign) return;
		void run('transfer', async () => {
			transferHash = await client.transfer(currentToken, recipient.trim());
			recipient = '';
		});
	}

	function mintAgent() {
		void run('mint', async () => {
			mintHash = await client.mintAgent();
			mintedTokenId = '';
		});
	}

	function resolveAgent() {
		void run('resolve', async () => {
			const resolved = await client.resolveAgent(mintHash);
			if (sessionState?.tokenId && sessionState.tokenId !== resolved) {
				await createWorkspace(resolved);
			} else {
				tokenId = resolved;
			}
			mintedTokenId = resolved;
		});
	}

	function registerHostedKey() {
		void run('register', async () => {
			const registered = await client.registerHostedKey();
			publicKey = registered.keyHex;
			registrationHash = registered.transactionHash;
		});
	}

	function attachKey(event: SubmitEvent) {
		event.preventDefault();
		const currentToken = sessionState?.tokenId;
		if (!currentToken || !canSign) return;
		void run('attach', async () => {
			attachmentHash = await client.attachKey(currentToken, publicKey.trim());
			publicKey = '';
		});
	}

	function formatTime(seconds: number) {
		return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
	}

	function formatReceipt(receipt: string) {
		try {
			const parts = receipt.split('.');
			const payload = parts.length === 3
				? new TextDecoder().decode(Uint8Array.from(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0)))
				: receipt;
			return JSON.stringify(JSON.parse(payload), null, 2);
		} catch {
			return receipt;
		}
	}

	async function copyReceipt(receipt: string) {
		await run('copy', async () => {
			await navigator.clipboard.writeText(receipt);
			notice = 'Signed receipt copied.';
		});
	}
</script>

<svelte:head>
	<title>Daleel · Live handover console</title>
	<meta name="description" content="Watch a Concordium Testnet agent change hands, approve the replacement authority, and release a ticket with a signed supplier receipt." />
</svelte:head>

<header class="masthead">
	<div class="shell masthead-inner">
		<a class="brand" href="./"><span class="brand-mark" aria-hidden="true"></span>Daleel</a>
		<div class="masthead-actions">
			<a class="subtle-link" href={`${source}/blob/main/docs/testnet.md`} target="_blank" rel="noreferrer">Demo guide ↗</a>
			<span class="network"><span class="dot" aria-hidden="true"></span>Concordium Testnet</span>
		</div>
	</div>
</header>

<section class="hero" aria-labelledby="intro-title">
	<div class="shell hero-inner">
		<div>
			<p class="eyebrow">Buyer operations</p>
			<h1 id="intro-title">Agent handover</h1>
			<p class="intro">When a supplier changes, Daleel holds the buyer’s tickets. Review the finalized Concordium owner and runtime key, then release one ticket and inspect its signed receipt.</p>
		</div>
		<ol class="workflow" aria-label="Handover steps">
			<li class:active={step === 1} aria-current={step === 1 ? 'step' : undefined}><small>01</small>Watch the agent</li>
			<li class:active={step === 2} aria-current={step === 2 ? 'step' : undefined}><small>02</small>Review authority</li>
			<li class:active={step === 3} aria-current={step === 3 ? 'step' : undefined}><small>03</small>Release a ticket</li>
		</ol>
	</div>
</section>

<main class="shell">
	{#if error || watchError}
		<div class="panel-note error feedback" role="alert">
			<strong>{error ? 'Action could not complete' : 'Testnet watch reported a problem'}</strong>
			<p class="description">{error || watchError}</p>
		</div>
	{/if}
	<div class="workspace">
		<div class="column">
			<section class="card authority-card" aria-labelledby="authority-title">
				<div class="card-head">
					<div><p class="eyebrow">Concordium registry</p><h2 id="authority-title">Finalized authority</h2></div>
					{#if authority}
						<span class:good={Boolean(authority.key)} class:warning={!authority.key} class="badge"><span class="dot" aria-hidden="true"></span>{authority.key ? 'Key attached' : 'Key detached'}</span>
					{:else}
						<span class="badge">{watching ? 'Waiting for read' : 'Awaiting agent'}</span>
					{/if}
				</div>
				<div class="card-body">
					{#if authority}
						<dl class="detail-list">
							<div class="detail-row"><dt>Agent token</dt><dd>#{sessionState?.tokenId}</dd></div>
							<div class="detail-row"><dt>Token owner</dt><dd>{authority.owner}</dd></div>
							<div class="detail-row"><dt>CIS-8 runtime key</dt><dd>{authority.key || 'No finalized key attached'}</dd></div>
							<div class="detail-row"><dt>Finalized block</dt><dd>{authority.blockHeight} · {authority.blockHash}</dd></div>
							<div class="detail-row"><dt>Custody epoch</dt><dd>{authority.custodyEpoch}</dd></div>
							<div class="detail-row"><dt>Binding revision</dt><dd>{authority.bindingRevision}</dd></div>
						</dl>
						<div class="compact-list">
							<a href={`${explorer}/block/${encodeURIComponent(authority.blockHeight)}`} target="_blank" rel="noreferrer">Finalized block ↗</a>
							{#if authority.transactionHash}<a href={`${explorer}/transaction/${encodeURIComponent(authority.transactionHash)}`} target="_blank" rel="noreferrer">Authority transaction ↗</a>{/if}
							<a href={`https://agent-registry-indexer.concordium.com/agents/${encodeURIComponent(sessionState?.tokenId ?? '')}/history?network=testnet`} target="_blank" rel="noreferrer">Agent history ↗</a>
						</div>
						{#if authorityChanges.length}
							<ul class="authority-changes" aria-label="Observed authority changes" aria-live="polite">
								{#each authorityChanges as change}
									<li><span>{change.detail}</span><span>Seen at block {change.block}</span></li>
								{/each}
							</ul>
						{/if}
					{:else}
						<div class="panel-note">
							<strong>{watching ? 'Reading finalized Testnet state' : 'Choose an agent to watch'}</strong>
								<p class="description">The owner, CIS-8 attachment, and finalized block will appear here after a successful registry read.</p>
						</div>
					{/if}
				</div>
			</section>

			<section class="card approval-card" aria-labelledby="approval-title">
				<div class="card-head">
					<div><p class="eyebrow">Buyer reviewer</p><h2 id="approval-title">Review handover</h2></div>
					<span class:good={approved} class:warning={sessionState?.status === 'held' && !approved} class="badge">{approved ? 'Approved' : sessionState?.status === 'held' ? 'Queue held' : 'Approval required'}</span>
				</div>
				<div class="card-body">
					{#if approved}
						<div class="panel-note"><strong>Checkpoint {sessionState?.checkpoint} approved</strong><p class="description">The dispatcher can select one ticket for release to {approvedOrigin ? approvedOrigin : 'the Daleel staging supplier'}.</p></div>
					{:else if readyToApprove}
						<p class="description">Review the owner, runtime key, and destination. If the authority changes again, Daleel requires a new approval.</p>
						<form class="form" onsubmit={approve}>
							<label>Supplier HTTPS origin <input type="url" bind:value={origin} placeholder={defaultOrigin || 'Daleel staging supplier'} /><span class="field-hint">Leave empty to use {defaultOrigin ? `the Daleel staging supplier at ${defaultOrigin}` : 'the Daleel staging supplier'}. Daleel verifies that the destination controls the attached key.</span></label>
							<div class="actions"><button class="btn primary" type="submit" disabled={Boolean(busy)}>{busy === 'approve' ? 'Approving…' : `Approve checkpoint ${sessionState?.checkpoint}`}</button></div>
						</form>
					{:else if sessionState?.tokenId && !watching}
						<div class="panel-note warning"><strong>Watch ended</strong><p class="description">Start another watch to verify the current authority before reviewing or releasing tickets.</p></div>
					{:else}
						<div class:warning={sessionState?.status === 'held'} class="panel-note"><strong>{sessionState?.status === 'held' ? 'Delivery on hold' : 'Awaiting a reviewable checkpoint'}</strong><p class="description">A verified owner and attached runtime key are required before the buyer can approve.</p></div>
					{/if}
				</div>
			</section>

			<section class="card queue-card" aria-labelledby="queue-title">
				<div class="card-head">
					<div><p class="eyebrow">Buyer dispatcher</p><h2 id="queue-title">Ticket queue</h2></div>
					<span class="badge">{queue.length} {queue.length === 1 ? 'ticket' : 'tickets'}</span>
				</div>
				<div class="card-body">
					{#if queue.length > 0}
						<ul class="ticket-list" aria-label="Queued and released tickets">
							{#each queue as ticket (ticket._id)}
								<li class="ticket">
									<div class="ticket-title">{ticket.subject}<small>{ticket._id}</small></div>
									<div class="ticket-action">
										<span class="badge" class:good={ticket.status === 'released'} class:warning={ticket.status === 'ambiguous' || ticket.status === 'queued' && !approved} class:error={ticket.status === 'failed'}>{ticket.status === 'queued' && !approved ? 'Held' : statusLabels[ticket.status]}</span>
										{#if ticket.status === 'queued' && approved}<button class="btn primary small" type="button" onclick={() => dispatch(ticket)} disabled={Boolean(busy)} aria-label={`Release ${ticket.subject}`}>{busy === ticket._id ? 'Releasing…' : 'Release'}</button>{/if}
										{#if ticket.receipt}<button class="btn small" type="button" onclick={() => (receiptTicketId = receiptTicketId === ticket._id ? '' : ticket._id)} aria-expanded={receiptTicketId === ticket._id}>{receiptTicketId === ticket._id ? 'Hide receipt' : 'View receipt'}</button>{/if}
									</div>
									{#if ticket.error}<div class="ticket-error">{ticket.error}</div>{/if}
								</li>
							{/each}
						</ul>
					{:else}
						<div class="panel-note receipt"><strong>No tickets queued</strong><p class="description">{sessionState?.tokenId ? 'Add two sample tickets to see how the dispatcher releases one at a time.' : 'Start a watch to open a queue for the agent.'}</p></div>
					{/if}
					{#if receiptTicket?.receipt}
						<div class="panel-note receipt" aria-label="Supplier-signed receipt">
							<div class="receipt-title"><strong>Supplier-signed receipt</strong><button class="btn small" type="button" onclick={() => copyReceipt(receiptTicket.receipt!)} disabled={Boolean(busy)}>Copy signed receipt</button></div>
							<p class="description receipt-verified">Daleel verified the supplier signature before recording delivery.</p>
							{#if notice}<p class="description receipt-verified" role="status">{notice}</p>{/if}
							{#if receiptTicket.receiptId}<p class="description mono">{receiptTicket.receiptId}</p>{/if}
							<pre>{formatReceipt(receiptTicket.receipt)}</pre>
						</div>
					{/if}
					{#if sessionState?.tokenId}
						<button class="btn" type="button" onclick={addExamples} disabled={Boolean(busy) || examples.every((example) => queue.some((ticket) => ticket.subject === example.subject))}>{busy === 'examples' ? 'Adding tickets…' : 'Add sample tickets'}</button>
						<details class="details">
							<summary>Add a custom demo ticket</summary>
							<form class="form details-body" onsubmit={addTicket}>
								<label>Subject<input bind:value={subject} maxlength={120} required /></label>
								<label>Demo ticket content<textarea bind:value={body} maxlength={1000} rows={2} required></textarea><span class="field-hint">Use sample data for this public Testnet demo.</span></label>
								<div class="actions"><button class="btn" type="submit" disabled={Boolean(busy) || !subject.trim() || !body.trim()}>{busy === 'queue' ? 'Adding ticket…' : 'Add to queue'}</button></div>
							</form>
						</details>
					{/if}
				</div>
			</section>
		</div>

		<aside class="column" aria-label="Watch controls and wallet">
			<section class="card watch-card" aria-labelledby="watch-title">
				<div class="card-head">
					<div><p class="eyebrow">Testnet monitor</p><h2 id="watch-title">Watch an agent</h2></div>
					{#if watching}<span class="badge good"><span class="dot" aria-hidden="true"></span>Watching</span>{/if}
				</div>
				<div class="card-body">
					{#if watching}
						<div class="panel-note watch-panel">
							<div class="receipt-title"><strong>Watching agent #{sessionState?.tokenId}</strong><span class="session-time">{formatTime(remaining)} remaining</span></div>
							<progress class="watch-progress" max={duration} value={remaining} aria-label="Time remaining on watch"></progress>
							<p class="description">Use your wallet or the Testnet registry in another tab. Finalized changes will appear here.</p>
						</div>
					{:else}
						<p class="description">Follow one agent’s finalized owner and key for five minutes while you perform a handover in Testnet.</p>
						<form class="form" onsubmit={startWatch}>
							<label>Agent token ID<input bind:value={tokenId} inputmode="numeric" pattern="[0-9]+" maxlength={20} placeholder={stagingToken} required disabled={Boolean(sessionState?.tokenId)} /></label>
							<button class="btn primary full" type="submit" disabled={Boolean(busy)}>{busy === 'watch' ? 'Starting watch…' : 'Watch for 5 minutes'}</button>
						</form>
						{#if sessionState?.watchUntil}<p class="description watch-ended">The previous watch ended. Start another watch to refresh the finalized authority.</p>{/if}
						{#if sessionState?.tokenId}
							<details class="details">
								<summary>Watch a different agent</summary>
								<div class="details-body">
									<p class="description">A new workspace replaces this queue in your browser. Copy any receipts you want to keep.</p>
									<button class="btn" type="button" onclick={startFresh} disabled={Boolean(busy)}>{busy === 'fresh' ? 'Creating workspace…' : 'Start new workspace'}</button>
								</div>
							</details>
						{/if}
					{/if}
				</div>
			</section>

			<section class="card wallet-card" aria-labelledby="wallet-title">
				<div class="card-head">
					<div><p class="eyebrow">Agent owner</p><h2 id="wallet-title">Testnet wallet</h2></div>
					<span class:good={Boolean(wallet)} class="badge">{wallet ? 'Connected' : 'Optional'}</span>
				</div>
				<div class="card-body">
					<p class="description">Connect your Concordium browser wallet to use your own Testnet account. Watching a public agent only requires its token ID.</p>
					{#if wallet}<p class="wallet-address" aria-label="Connected wallet address">{wallet}</p>{/if}
					<button class="btn" type="button" onclick={connectWallet} disabled={Boolean(busy)}>{busy === 'wallet' ? 'Connecting…' : wallet ? 'Reconnect wallet' : 'Connect browser wallet'}</button>
					{#if wallet}
						<details class="details">
							<summary>Set up a Testnet agent</summary>
							<div class="details-body wallet-forms">
								<div class="form">
									<p class="description">Use a funded Testnet wallet to mint an agent. Your wallet shows the transaction for you to sign.</p>
									<div class="actions"><button class="btn" type="button" onclick={mintAgent} disabled={Boolean(busy)}>{busy === 'mint' ? 'Waiting for wallet…' : 'Mint Testnet agent'}</button></div>
								</div>
								{#if mintHash}
									<div class="form">
										<a class="compact-list" href={`${explorer}/transaction/${encodeURIComponent(mintHash)}`} target="_blank" rel="noreferrer">Track submitted mint ↗</a>
										{#if mintedTokenId}
											<p class="description">Agent #{mintedTokenId} finalized. <a href="#watch-title">Go to the watch controls</a>.</p>
										{:else}
											<p class="description">Resolve the token ID after the mint finalizes.{sessionState?.tokenId ? ' Loading a different agent replaces the current queue in this browser.' : ''}</p>
											<div class="actions"><button class="btn" type="button" onclick={resolveAgent} disabled={Boolean(busy)}>{busy === 'resolve' ? 'Looking up mint…' : 'Resolve agent ID'}</button></div>
										{/if}
									</div>
								{/if}
							</div>
						</details>
					{/if}
					{#if wallet && sessionState?.tokenId}
						{#if authority && !canSign}<p class="description wallet-message">Switch to the current owner account in your wallet, then reconnect to sign for agent #{sessionState.tokenId}.</p>{/if}
						<details class="details">
							<summary>Wallet transactions for agent #{sessionState.tokenId}</summary>
							<div class="details-body wallet-forms">
								<div class="form">
									<p class="description">To use the Daleel staging supplier, register its key under your current Testnet account. Attach the key after registration finalizes.</p>
									<div class="actions"><button class="btn" type="button" onclick={registerHostedKey} disabled={!canSign || Boolean(busy)}>{busy === 'register' ? 'Waiting for wallet…' : 'Register hosted supplier key'}</button></div>
									{#if registrationHash}<a class="compact-list" href={`${explorer}/transaction/${encodeURIComponent(registrationHash)}`} target="_blank" rel="noreferrer">Track submitted registration ↗</a>{/if}
								</div>
								<form class="form" onsubmit={attachKey}>
									<label>Registered Ed25519 public key<input bind:value={publicKey} placeholder="64 hexadecimal characters" required minlength={64} maxlength={64} pattern={'[0-9a-fA-F]{64}'} disabled={!canSign} /><span class="field-hint">Use the hosted key after registration finalizes, or enter a key already registered to this owner that your own supplier controls.</span></label>
									<div class="actions"><button class="btn" type="submit" disabled={!canSign || Boolean(busy) || publicKey.trim().length !== 64}>{busy === 'attach' ? 'Waiting for wallet…' : 'Request attachment signature'}</button></div>
									{#if attachmentHash}<a class="compact-list" href={`${explorer}/transaction/${encodeURIComponent(attachmentHash)}`} target="_blank" rel="noreferrer">Track submitted attachment ↗</a>{/if}
								</form>
								<form class="form" onsubmit={transfer}>
									<label>New Testnet owner<input bind:value={recipient} placeholder="Recipient account address" required maxlength={70} disabled={!canSign} /><span class="field-hint">Approval in your wallet submits an on-chain transfer. Verify the recipient address before signing.</span></label>
									<div class="actions"><button class="btn" type="submit" disabled={!canSign || Boolean(busy) || !recipient.trim() || recipient.trim() === wallet}>{busy === 'transfer' ? 'Waiting for wallet…' : 'Request transfer signature'}</button></div>
									{#if transferHash}<a class="compact-list" href={`${explorer}/transaction/${encodeURIComponent(transferHash)}`} target="_blank" rel="noreferrer">Track submitted transfer ↗</a>{/if}
								</form>
							</div>
						</details>
					{/if}
					<details class="details">
						<summary>Transfer an agent and attach a key</summary>
						<div class="details-body">
							<ol class="help-list">
								<li>Start a watch, then add sample tickets to the buyer’s queue.</li>
								<li>Use the current owner account to transfer the agent to another Testnet account. Daleel observes the finalized owner change and holds delivery.</li>
								<li>Reconnect as the successor, register its supplier key, and wait for that registration to finalize. Attach the key to the agent. The queue stays held until Daleel observes the attachment and the buyer approves it.</li>
								<li>Review the successor checkpoint and release one ticket. Open its signed supplier receipt.</li>
							</ol>
							<div class="compact-list"><a href={registry} target="_blank" rel="noreferrer">Testnet agent registry ↗</a><a href={cis8} target="_blank" rel="noreferrer">CIS-8 documentation ↗</a></div>
						</div>
					</details>
				</div>
			</section>
		</aside>
	</div>
</main>

<footer class="shell footer">
	<span>Daleel · Buyer-controlled agent handovers</span>
	<div class="footer-links"><a class="subtle-link" href={source} target="_blank" rel="noreferrer">Source code ↗</a><a class="subtle-link" href={explorer} target="_blank" rel="noreferrer">Testnet explorer ↗</a></div>
</footer>
