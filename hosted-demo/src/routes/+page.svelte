<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { asset } from '$app/paths';
	import Icon from './Icon.svelte';
	import { createJudgeClient, type Authority, type JudgeState, type JudgeTicket } from '../lib/judge';
	import { WalletTransactionUnconfirmedError } from '../lib/wallet-transaction';
	import '@fontsource-variable/manrope';
	import '@fontsource/ibm-plex-mono/400.css';
	import '@fontsource/ibm-plex-mono/500.css';
	import './console.css';

	const registry = 'https://testnet-agent-registry.concordium.com/';
	const source = 'https://github.com/malawadd/daleel';
	const cis8 = 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/cis-8.html';
	const faucetGuide = 'https://docs.concordium.com/en/mainnet/tutorials/plt/request-ccd.html';
	const explorer = 'https://ccdexplorer.io/testnet';
	const duration = 5 * 60;
	const walletTransactionsKey = 'daleel-testnet-wallet-transactions-v1';
	const stagingToken = import.meta.env.PUBLIC_DALEEL_STAGING_AGENT_ID || (import.meta.env.DEV ? '2045' : '2063');
	const routeName = 'Rider support triage';
	const jobTime = new Intl.DateTimeFormat('en-GB', {
		day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'
	});
	const examples = [
		{ subject: 'Case 1042 - Ride will not end', body: 'Sample rider request. The trip is still running after the rider tapped End Ride.' },
		{ subject: 'Case 1043 - Ride follow-up', body: 'Sample rider request. The rider asks support to review the trip and confirm the fare.' }
	];
	const views = [
		{ id: 'queue', label: 'Delivery queue', icon: 'queue' },
		{ id: 'routes', label: 'Supplier routes', icon: 'routes' },
		{ id: 'activity', label: 'Activity', icon: 'log' }
	] as const;
	const filters = [
		{ id: 'all', label: 'All' },
		{ id: 'queued', label: 'Queued' },
		{ id: 'held', label: 'Held' },
		{ id: 'dispatching', label: 'Dispatching' },
		{ id: 'released', label: 'Delivered' },
		{ id: 'ambiguous', label: 'Uncertain' },
		{ id: 'failed', label: 'Failed' }
	] as const;
	type View = (typeof views)[number]['id'];
	type Filter = (typeof filters)[number]['id'];
	type Modal = 'enqueue' | 'review' | 'release' | 'job';
	const statusLabels: Record<JudgeTicket['status'], string> = {
		queued: 'Queued',
		dispatching: 'Dispatching',
		released: 'Delivered',
		ambiguous: 'Delivery uncertain',
		failed: 'Failed'
	};
	type AuthorityChange = { block: string; detail: string };
	const walletActions = ['mint', 'register', 'attach', 'transfer'] as const;
	type WalletAction = (typeof walletActions)[number];
	type WalletTransaction = {
		attempt?: number;
		status?: 'pending' | 'submitted' | 'failed' | 'unknown';
		hash?: string;
		agentId?: string;
		requestAccount?: string;
		error?: string;
		retryEnabled?: boolean;
	};

	let client: ReturnType<typeof createJudgeClient>;
	let sessionState = $state<JudgeState | null>(null);
	let now = $state(Date.now());
	let tokenId = $state(stagingToken);
	let wallet = $state('');
	let origin = $state('');
	let recipient = $state('');
	let publicKey = $state('');
	let walletTransactions = $state<Record<WalletAction, WalletTransaction>>({ mint: {}, register: {}, attach: {}, transfer: {} });
	let walletAttempt = 0;
	let mintDetailsOpen = $state(false);
	let transactionsOpen = $state(false);
	let resolvedMint = $state<{ hash: string; tokenId: string }>();
	let resolveError = $state('');
	let subject = $state('');
	let body = $state('');
	let busy = $state('');
	let notice = $state('');
	let error = $state('');
	let walletError = $state('');
	let walletNotice = $state('');
	let connectingWallet = $state(false);
	let requestingCcd = $state(false);
	let faucetTransactions = $state<Record<string, string>>({});
	let faucetFailure = $state<{ address: string; message: string }>();
	let providerAvailable = $state<boolean>();
	let view = $state<View>('queue');
	let filter = $state<Filter>('all');
	let search = $state('');
	let selectedId = $state('');
	let previousApproved = $state<Authority>();
	let dialogKind = $state<Modal>();
	let dialog: HTMLDialogElement;
	let watchControl = $state<HTMLInputElement>();
	let heading: HTMLHeadingElement;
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
	const defaultOrigin = $derived(sessionState?.defaultOrigin || import.meta.env.PUBLIC_DALEEL_SUPPLIER_ORIGIN || '');
	const approvedOrigin = $derived(sessionState?.approvedOrigin || '');
	const readyToApprove = $derived(Boolean(watching && authority?.key && !watchError && sessionState && (sessionState.status === 'ready' || sessionState.status === 'held')));
	const canSign = $derived(Boolean(wallet && sessionState?.tokenId && wallet === authority?.owner));
	const signingWallet = $derived(Object.values(walletTransactions).some(({ status }) => status === 'pending'));
	const unconfirmedWalletAction = $derived(walletActions.find((action) => {
		const { status, retryEnabled } = walletTransactions[action];
		return status === 'unknown' && !retryEnabled;
	}));
	const walletActionDisabled = $derived(!wallet || connectingWallet || signingWallet || Boolean(unconfirmedWalletAction));
	const mintHash = $derived(walletTransactions.mint.hash);
	const mintedTokenId = $derived(resolvedMint?.hash === mintHash ? resolvedMint?.tokenId : undefined);
	const faucetHash = $derived(faucetTransactions[wallet]);
	const faucetError = $derived(faucetFailure?.address === wallet ? faucetFailure.message : '');
	const detailTicket = $derived(queue.find((ticket) => ticket._id === receiptTicketId));
	const selectedTicket = $derived(queue.find((ticket) => ticket._id === selectedId && ticket.status === 'queued'));
	const visibleView = $derived(views.find(({ id }) => id === view)!.label);
	const counts = $derived({
		all: queue.length,
		queued: approved ? queue.filter((ticket) => ticket.status === 'queued').length : 0,
		held: approved ? 0 : queue.filter((ticket) => ticket.status === 'queued').length,
		dispatching: queue.filter((ticket) => ticket.status === 'dispatching').length,
		released: queue.filter((ticket) => ticket.status === 'released').length,
		ambiguous: queue.filter((ticket) => ticket.status === 'ambiguous').length,
		failed: queue.filter((ticket) => ticket.status === 'failed').length
	});
	const visibleJobs = $derived(queue.filter((ticket) => (
		(filter === 'all' || filter === jobStatus(ticket)) &&
		(!search.trim() || `${ticket.subject} ${ticket._id}`.toLowerCase().includes(search.trim().toLowerCase()))
	)));
	const observedStatus = $derived(approved ? 'Verified' : sessionState?.tokenId ? 'Held' : 'Awaiting watch');
	const watchExpired = $derived(Boolean(sessionState?.watchUntil && !watching));

	onMount(() => {
		client = createJudgeClient();
		restoreWalletTransactions();
		updateProviderAvailable();
		const providerCheck = setTimeout(updateProviderAvailable, 2_000);
		window.addEventListener('focus', updateProviderAvailable);
		const unsubscribeWallet = client.subscribeWallet((account) => {
			if ((account ?? '') !== wallet) {
				wallet = account ?? '';
				publicKey = '';
			}
		});
		const unsubscribe = client.subscribe((next) => {
			if (next?.sessionId !== sessionState?.sessionId) {
				previousApproved = undefined;
				selectedId = '';
			}
			if (next?.tokenId && next.tokenId !== sessionState?.tokenId) {
				tokenId = next.tokenId;
				authorityChanges = [];
			}
			if (sessionState?.sessionId === next?.sessionId && sessionState?.tokenId === next?.tokenId && sessionState?.authority && next?.authority) {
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
			if (next && next.approvedCheckpoint === next.checkpoint && next.authority?.key) {
				previousApproved = next.authority;
			}
			sessionState = next;
		});
		const clock = setInterval(() => (now = Date.now()), 1_000);
		return () => {
			unsubscribe();
			unsubscribeWallet();
			clearTimeout(providerCheck);
			window.removeEventListener('focus', updateProviderAvailable);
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
			dialog.close();
			notice = 'Job added to the delivery queue.';
		});
	}

	function startFresh() {
		void run('fresh', async () => {
			await createWorkspace(stagingToken);
			await goToWatch();
		});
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
		resolvedMint = undefined;
		resolveError = '';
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

	function updateProviderAvailable() {
		providerAvailable = client.hasWalletProvider();
	}

	async function connectWallet() {
		if (connectingWallet || signingWallet) return;
		connectingWallet = true;
		walletError = '';
		walletNotice = '';
		try {
			const account = await client.connectWallet();
			if (account !== wallet) {
				wallet = account;
				publicKey = '';
			}
		} catch (caught) {
			walletError = caught instanceof Error ? caught.message : 'The wallet could not connect.';
		} finally {
			updateProviderAvailable();
			connectingWallet = false;
		}
	}

	async function copyLiveLink() {
		try {
			await navigator.clipboard.writeText(location.href.split('#')[0]);
			walletNotice = 'Live link copied.';
		} catch {
			walletNotice = location.href.split('#')[0];
		}
	}

	async function requestTestnetCcd() {
		if (!wallet || requestingCcd || faucetHash) return;
		const address = wallet;
		requestingCcd = true;
		faucetFailure = undefined;
		try {
			const request = await client.requestTestnetCcd();
			faucetTransactions[request.address] = request.transactionHash;
		} catch (caught) {
			const message = caught instanceof Error ? caught.message : 'The faucet request failed.';
			faucetFailure = { address, message };
		} finally {
			requestingCcd = false;
		}
	}

	function approve(event: SubmitEvent) {
		event.preventDefault();
		const checkpoint = sessionState?.checkpoint;
		if (checkpoint === undefined) return;
		void run('approve', async () => {
			await client.approve(checkpoint, origin.trim());
			dialog.close();
			notice = 'The buyer reviewer approved the finalized binding. Select one job to release.';
		});
	}

	function dispatch(ticket: JudgeTicket) {
		const checkpoint = sessionState?.checkpoint;
		if (checkpoint === undefined) return;
		void run(ticket._id, async () => {
			await client.dispatch(ticket._id, checkpoint, approvedOrigin);
			selectedId = '';
			receiptTicketId = ticket._id;
			dialogKind = 'job';
		});
	}

	function transfer(event: SubmitEvent) {
		event.preventDefault();
		const currentToken = sessionState?.tokenId;
		if (!currentToken || !canSign) return;
		const address = recipient;
		void requestWalletTransaction('transfer', async () => {
			const hash = await client.transfer(currentToken, address.trim());
			if (sessionState?.tokenId === currentToken && recipient === address) recipient = '';
			return hash;
		}, currentToken);
	}

	function mintAgent() {
		if (busy === 'resolve') return;
		resolveError = '';
		void requestWalletTransaction('mint', () => client.mintAgent());
	}

	function resolveAgent() {
		const hash = mintHash;
		if (!hash || walletTransactions.mint.status === 'pending' || busy) return;
		resolveError = '';
		void run('resolve', async () => {
			try {
				const resolved = await client.resolveAgent(hash);
				if (sessionState?.tokenId && sessionState.tokenId !== resolved) {
					await createWorkspace(resolved);
				} else {
					tokenId = resolved;
				}
				resolvedMint = { hash, tokenId: resolved };
			} catch (caught) {
				resolveError = caught instanceof Error ? caught.message : 'The agent ID could not be resolved.';
			}
		});
	}

	function registerHostedKey() {
		const currentToken = sessionState?.tokenId;
		if (!currentToken || !canSign) return;
		const owner = wallet;
		const previousKey = publicKey;
		function fillRegisteredKey(keyHex?: string) {
			if (keyHex && wallet === owner && sessionState?.tokenId === currentToken && publicKey === previousKey) {
				publicKey = keyHex;
			}
		}
		void requestWalletTransaction('register', async () => {
			const registered = await client.registerHostedKey();
			fillRegisteredKey(registered.keyHex);
			return registered.transactionHash;
		}, currentToken, ({ keyHex }) => fillRegisteredKey(keyHex));
	}

	function attachKey(event: SubmitEvent) {
		event.preventDefault();
		const currentToken = sessionState?.tokenId;
		if (!currentToken || !canSign) return;
		const key = publicKey;
		void requestWalletTransaction('attach', async () => {
			const hash = await client.attachKey(currentToken, key.trim());
			if (sessionState?.tokenId === currentToken && publicKey === key) publicKey = '';
			return hash;
		}, currentToken);
	}

	function restoreWalletTransactions() {
		try {
			const saved = JSON.parse(sessionStorage.getItem(walletTransactionsKey) ?? '{}') as Partial<Record<WalletAction, WalletTransaction>>;
			for (const action of walletActions) {
				const transaction = saved[action];
				if (!transaction) continue;
				if (transaction.status === 'pending' || transaction.status === 'unknown') {
					walletTransactions[action] = { ...transaction, status: 'unknown', retryEnabled: false, error: transaction.error || 'The page reloaded before the wallet confirmed submission.' };
					if (action === 'mint') mintDetailsOpen = true;
					else transactionsOpen = true;
				} else {
					walletTransactions[action] = transaction;
				}
			}
		} catch {
			// Wallet feedback is still available until the tab closes.
		}
	}

	function updateWalletTransaction(action: WalletAction, transaction: WalletTransaction) {
		walletTransactions[action] = transaction;
		try {
			sessionStorage.setItem(walletTransactionsKey, JSON.stringify(walletTransactions));
		} catch {
			// Keep feedback in memory if tab storage is unavailable.
		}
	}

	async function requestWalletTransaction(
		action: WalletAction,
		send: () => Promise<string>,
		agentId?: string,
		onLateSubmission?: (error: WalletTransactionUnconfirmedError) => void
	) {
		if (walletActionDisabled) return;
		const attempt = ++walletAttempt;
		updateWalletTransaction(action, { ...walletTransactions[action], attempt, status: 'pending', requestAccount: wallet, error: undefined });
		function showHash(hash: string) {
			if (walletTransactions[action].attempt !== attempt) return false;
			updateWalletTransaction(action, { attempt, status: 'submitted', hash, agentId });
			return true;
		}
		try {
			showHash(await send());
		} catch (caught) {
			const message = caught instanceof Error ? caught.message : 'The wallet request failed.';
			if (caught instanceof WalletTransactionUnconfirmedError) {
				updateWalletTransaction(action, { ...walletTransactions[action], status: 'unknown', error: message, retryEnabled: false });
				void caught.lateHash.then((hash) => {
					if (hash && showHash(hash)) onLateSubmission?.(caught);
				});
			} else {
				updateWalletTransaction(action, { ...walletTransactions[action], status: 'failed', error: message });
			}
		}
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

	function jobStatus(ticket: JudgeTicket) {
		return ticket.status === 'queued' && !approved ? 'held' : ticket.status;
	}

	function shortId(value: string) {
		return value.length > 24 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
	}

	async function openView(next: View, focus = true) {
		view = next;
		error = '';
		notice = '';
		await tick();
		if (focus) heading?.focus();
	}

	async function openDialog(kind: Modal, ticket?: JudgeTicket) {
		error = '';
		notice = '';
		if (ticket) receiptTicketId = ticket._id;
		dialogKind = kind;
		await tick();
		if (!dialog.open) dialog.showModal();
	}

	async function goToWallet() {
		if (view !== 'routes') await openView('routes', false);
		document.getElementById('wallet-title')?.focus();
	}

	async function goToFunding() {
		const address = wallet;
		if (view !== 'routes') await openView('routes', false);
		document.getElementById('funding-title')?.focus();
		if (wallet === address) await requestTestnetCcd();
	}

	async function goToWatch() {
		if (view !== 'queue') await openView('queue', false);
		if (watching) {
			document.getElementById('watch-title')?.focus();
		} else {
			watchControl?.focus();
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
	<title>Daleel — Customer operations</title>
	<meta name="description" content="Review supplier authority and release queued work with Daleel on Concordium Testnet." />
	<meta name="theme-color" content="#1b332b" />
	<link rel="icon" href={asset('daleel-icon.svg')} />
</svelte:head>

{#snippet walletTransactionFeedback(action: WalletAction, label: string)}
	{@const transaction = walletTransactions[action]}
	<div class="wallet-transaction-status" role="status">
		{#if transaction.status === 'pending'}
			<p class="description">Check the Concordium wallet extension for the approval prompt. Unlock the wallet if needed.</p>
		{:else if transaction.status === 'submitted'}
			<p class="description">Transaction submitted to Testnet. Check the explorer for finalization.</p>
		{/if}
	</div>
	{#if transaction.status === 'failed'}
		<p class="ops-alert is-error wallet-message" role="alert">{transaction.error}</p>
	{:else if transaction.status === 'unknown'}
		<div class="ops-alert is-hold wallet-message" role="alert">
			<p>{transaction.error}</p>
			{#if !transaction.retryEnabled}
				<p>Check Activity in your wallet{transaction.requestAccount ? ` for account ${shortId(transaction.requestAccount)}` : ''}. Continue once the request has finalized or you have confirmed it was canceled or never submitted.</p>
				<button class="ops-button tiny" type="button" onclick={() => updateWalletTransaction(action, { ...transaction, retryEnabled: true })}>Confirm request is resolved</button>
			{:else}
				<p>Wallet activity checked. You can make another request.</p>
			{/if}
		</div>
	{/if}
	{#if transaction.hash}
		<a class="compact-list" href={`${explorer}/transaction/${encodeURIComponent(transaction.hash)}`} target="_blank" rel="noreferrer">
			Track last submitted {label}{transaction.agentId && transaction.agentId !== sessionState?.tokenId ? ` for agent #${transaction.agentId}` : ''} ↗
		</a>
	{/if}
{/snippet}

{#snippet routeAuthority()}
	<section class="ops-panel ops-side-card" aria-labelledby="route-heading">
		<h2 id="route-heading">Route authority</h2>
		<dl>
			<div class="ops-kv"><dt>Authority</dt><dd><span class:ready={approved} class:held={Boolean(sessionState?.tokenId) && !approved} class="ops-chip"><i aria-hidden="true"></i>{observedStatus}</span></dd></div>
			<div class="ops-kv"><dt>Active endpoint</dt><dd>{#if sessionState?.approvedOrigin}<code>{sessionState.approvedOrigin}</code>{:else}Pending approval{/if}</dd></div>
			<div class="ops-kv"><dt>Agent token</dt><dd><code>{sessionState?.tokenId ?? '—'}</code></dd></div>
			{#if sessionState?.checkpoint}<div class="ops-kv"><dt>Checkpoint</dt><dd><code>#{sessionState.checkpoint}</code></dd></div>{/if}
		</dl>
		<div class="ops-inline">
			{#if view === 'queue'}<button class="ops-button tiny" type="button" onclick={() => openView('routes')}>Manage routes <Icon name="chevron" size={13} /></button>{/if}
			<button class="ops-button tiny" type="button" onclick={goToWatch}>Agent watch <Icon name="chevron" size={13} /></button>
		</div>
	</section>
{/snippet}

{#snippet binding()}
	<section class="ops-panel ops-side-card" aria-labelledby="binding-heading">
		<h2 id="binding-heading">Last observed binding</h2>
		{#if authority}
			<dl>
				<div class="ops-kv"><dt>Owner</dt><dd><code title={authority.owner}>{shortId(authority.owner)}</code></dd></div>
				<div class="ops-kv"><dt>Runtime key</dt><dd>{#if authority.key}<code title={authority.key}>{shortId(authority.key)}</code>{:else}Detached{/if}</dd></div>
				<div class="ops-kv"><dt>Finalized block</dt><dd><a class="ops-link" title={authority.blockHash} href={explorer + '/block/' + encodeURIComponent(authority.blockHeight)} target="_blank" rel="noreferrer">#{authority.blockHeight} <Icon name="external" size={12} /></a></dd></div>
			</dl>
			{#if view !== 'activity'}<div class="ops-inline"><button class="ops-button tiny" type="button" onclick={() => openView('activity')}>Handover evidence <Icon name="chevron" size={13} /></button></div>{/if}
		{:else}
			<p class="ops-copy">Start the watch to read the current owner and CIS-8 runtime key.</p>
		{/if}
	</section>
{/snippet}

<div class="ops">
	<a href="#ops-main" class="skip-link">Skip to operations</a>
	<aside class="ops-rail">
		<a class="ops-brand" href="./" aria-label="Daleel operations home">
			<img class="brand-mark" src={asset('daleel-icon.svg')} alt="" /><span>Daleel</span>
		</a>
		<nav aria-label="Operations">
			{#each views as item (item.id)}
				<button class="ops-nav-button" type="button" aria-current={view === item.id ? 'page' : undefined} onclick={() => openView(item.id)}>
					<Icon name={item.icon} size={16} /> {item.label}
				</button>
			{/each}
		</nav>
		<div class="ops-rail-foot">
			<a href={source + '/blob/main/docs/operations-successor-endpoint.md#testnet-rehearsal'} target="_blank" rel="noreferrer"><Icon name="trail" size={14} /> Testnet evidence</a>
			<a href={source + '#integrate'} target="_blank" rel="noreferrer"><Icon name="external" size={14} /> Integration guide</a>
		</div>
	</aside>

	<main class="ops-main" id="ops-main" tabindex="-1">
		<div class="ops-top">
			<div class="ops-breadcrumb">Operations <Icon name="chevron" size={11} /> <strong>{visibleView}</strong></div>
			<div class="ops-top-tools">
				<button class="ops-button tiny" type="button" onclick={goToWallet}>Testnet wallet</button>
				<button class="ops-button primary tiny" type="button" onclick={goToFunding}>{requestingCcd ? 'Requesting CCD…' : 'Get Testnet CCD'}</button>
			</div>
		</div>
		<p class="ops-judging">
			<strong class="ops-mode"><i aria-hidden="true"></i>Judging only · Concordium Testnet</strong>
			<span>Use sample or synthetic tickets only. Keep real customer data out of this console.</span>
		</p>

		<div class="ops-content">
			<header class="ops-heading">
				<div>
					<h1 bind:this={heading} tabindex="-1">{visibleView}</h1>
					{#if view === 'queue'}<p>Review work and release it to an authorized supplier.</p>
					{:else if view === 'routes'}<p>Manage the supplier endpoint and review control of its agent.</p>
					{:else}<p>Inspect the decisions and receipts recorded by Daleel.</p>{/if}
				</div>
				{#if view === 'queue'}
					<div class="ops-actions">
						<div class="ops-route-picker"><span>Supplier route</span><strong>{routeName}</strong></div>
						<button class="ops-button" type="button" onclick={goToWatch}><Icon name="refresh" size={15} /> Check authority</button>
						<button class="ops-button primary" type="button" disabled={Boolean(busy) || !sessionState?.tokenId} onclick={() => openDialog('enqueue')}><Icon name="plus" size={16} /> Queue job</button>
					</div>
				{/if}
			</header>
			{#if !dialogKind && error}
				<div class="ops-alert is-error" role="alert"><div class="ops-alert-copy"><Icon name="review" /><p>{error}</p></div></div>
			{/if}
			{#if !dialogKind && notice}
				<div class="ops-alert" role="status"><div class="ops-alert-copy"><Icon name="check" /><p>{notice}</p></div></div>
			{/if}

			{#if view === 'queue'}
				<section class="ops-alert watch-alert" aria-labelledby="watch-title">
					<div class="ops-alert-copy">
						<Icon name="routes" size={18} />
						<div>
							<h2 id="watch-title" tabindex="-1">{watching ? 'Watching agent #' + sessionState?.tokenId : 'Watch a Testnet agent'}</h2>
							<p>{watching ? 'Finalized owner and runtime-key changes appear here during the watch.' : 'Follow the finalized owner and runtime key for five minutes.'}</p>
							{#if watchExpired}<p>The previous watch ended. Start another to check the current authority.</p>{/if}
						</div>
					</div>
					{#if watching}
						<div class="watch-clock">
							<span class="session-time">{formatTime(remaining)} remaining</span>
							<progress class="watch-progress" max={duration} value={remaining} aria-label="Time remaining on watch"></progress>
						</div>
					{:else}
						<form class="watch-form" onsubmit={startWatch}>
							<label for="watch-token">Agent token ID</label>
							<input id="watch-token" bind:this={watchControl} bind:value={tokenId} inputmode="numeric" pattern="[0-9]+" maxlength={20} placeholder={stagingToken} required disabled={Boolean(sessionState?.tokenId)} />
							<button class="ops-button primary" type="submit" disabled={Boolean(busy)}>{busy === 'watch' ? 'Starting watch…' : 'Watch for 5 minutes'}</button>
						</form>
					{/if}
				</section>

				<div class="ops-alert" class:is-hold={!approved} class:is-error={Boolean(watchError)} role="status">
					<div class="ops-alert-copy">
						<Icon name={approved ? 'shield' : 'review'} size={18} />
						<div>
							<strong>{approved ? 'Dispatch is authorized' : sessionState?.tokenId ? 'Dispatch on hold' : 'Dispatch awaits an agent watch'}</strong>
							<p>{watchError || (approved
								? 'Release checks the owner and runtime key again before sending the selected job.'
								: watching && !authority ? 'Reading finalized authority from Concordium Testnet.'
								: watching && authority && !authority.key ? 'The agent has no finalized runtime key attached.'
								: readyToApprove ? 'The buyer reviewer must approve the finalized binding and supplier endpoint.'
								: watchExpired ? 'Restart the watch before reviewing or releasing work.'
								: 'Start a watch to read the binding before releasing work.')}</p>
						</div>
					</div>
					{#if readyToApprove && !approved}
						<button class="ops-button primary tiny" type="button" disabled={Boolean(busy)} onclick={() => openDialog('review')}>Review handover <Icon name="arrow" size={14} /></button>
					{:else if watching && authority && !authority.key}
						<button class="ops-button tiny" type="button" onclick={() => openView('routes')}>Manage routes <Icon name="chevron" size={13} /></button>
					{/if}
				</div>

				<div class="ops-stats" aria-label="Jobs on the current route">
					<div class="ops-stat"><dl><dt>{approved ? 'Awaiting release' : 'Queued'}</dt><dd>{counts.queued}</dd></dl><span><Icon name="queue" size={15} /></span></div>
					<div class="ops-stat"><dl><dt>Held by policy</dt><dd>{counts.held}</dd></dl><span class="stat-held"><Icon name="hold" size={15} /></span></div>
					<div class="ops-stat"><dl><dt>Delivered</dt><dd>{counts.released}</dd></dl><span><Icon name="check" size={15} /></span></div>
					<div class="ops-stat"><dl><dt>Needs reconciliation</dt><dd>{counts.ambiguous}</dd></dl><span class="stat-unsettled"><Icon name="review" size={15} /></span></div>
				</div>

				<div class="ops-grid">
					<section class="ops-panel" aria-labelledby="queued-title">
						<div class="ops-panel-head">
							<div><h2 id="queued-title">Jobs on {routeName}</h2><p>{sessionState?.tokenId ? 'Agent ' + sessionState.tokenId : 'Concordium Testnet'}</p></div>
							<button class="ops-button" class:primary={Boolean(selectedTicket) && approved} type="button" disabled={Boolean(busy) || !selectedTicket || !approved} onclick={() => openDialog('release')}>
								Release selected{selectedTicket ? ' (1)' : ''} <Icon name="arrow" size={14} />
							</button>
						</div>
						<div class="ops-filters">
							<div class="ops-filter-tabs" role="group" aria-label="Filter jobs by status">
								{#each filters as item (item.id)}
									{#if item.id !== 'failed' || counts.failed}
										<button type="button" aria-pressed={filter === item.id} onclick={() => (filter = item.id)}>{item.label}<span class="ops-filter-count">{counts[item.id]}</span></button>
									{/if}
								{/each}
							</div>
							<label class="ops-search"><Icon name="search" size={14} /><input type="search" aria-label="Search loaded jobs" placeholder="Search loaded jobs" bind:value={search} /></label>
						</div>
						{#if queue.length}
							<div class="ops-selection-bar">
								<p class="ops-count" aria-live="polite">{selectedTicket ? '1 of 1 selected on this route' : '0 of 1 selected on this route'}</p>
								{#if selectedTicket}<button class="ops-button tiny" type="button" onclick={() => (selectedId = '')}>Clear selection</button>{/if}
							</div>
						{/if}
						{#if visibleJobs.length}
							<div class="ops-scroll">
								<table class="ops-table" aria-label="Delivery queue">
									<thead><tr><th scope="col" aria-label="Selection"></th><th scope="col">Job</th><th scope="col">Status</th><th scope="col" class="ops-optional-col">Updated</th><th scope="col" class="ops-optional-col">Receipt</th></tr></thead>
									<tbody>
										{#each visibleJobs as ticket (ticket._id)}
											{@const status = jobStatus(ticket)}
											<tr data-selected={selectedId === ticket._id}>
												<td><input type="checkbox" aria-label={'Select ' + ticket.subject} checked={selectedId === ticket._id} disabled={!approved || status !== 'queued' || Boolean(busy)} onchange={(event) => (selectedId = event.currentTarget.checked ? ticket._id : '')} /></td>
												<td><button class="ops-job-title" type="button" onclick={() => openDialog('job', ticket)}>{ticket.subject}</button><span class="ops-job-sub">{shortId(ticket._id)}</span></td>
												<td><span class="ops-chip" class:held={status === 'held'} class:delivered={status === 'released'} class:dispatching={status === 'dispatching'} class:uncertain={status === 'ambiguous'} class:denied={status === 'failed'}><i aria-hidden="true"></i>{status === 'held' ? 'Held' : statusLabels[status]}</span></td>
												<td class="ops-optional-col"><time class="ops-time" datetime={new Date(ticket.updatedAt).toISOString()}>{jobTime.format(ticket.updatedAt)} UTC</time></td>
												<td class="ops-optional-col">
													{#if ticket.receiptId}<button class="ops-link link-button" type="button" onclick={() => openDialog('job', ticket)}><code title={ticket.receiptId}>{shortId(ticket.receiptId)}</code></button><span class="ops-receipt-source">Verified supplier signature</span>{:else}—{/if}
												</td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						{:else}
							<div class="ops-empty">
								<span><Icon name="queue" /></span><strong>{queue.length ? 'No matching jobs' : 'Queue is empty'}</strong>
								<p>{queue.length ? 'Try a different status or search term.' : sessionState?.tokenId ? 'Queue a job on this route, then choose when to release it.' : 'Watch a Testnet agent to open the delivery queue.'}</p>
							</div>
						{/if}
						<div class="ops-panel-foot">
							<span class="ops-count" aria-live="polite">{visibleJobs.length} of {queue.length} {queue.length === 1 ? 'job' : 'jobs'}</span>
							{#if sessionState?.tokenId}
								<button class="ops-button tiny" type="button" onclick={addExamples} disabled={Boolean(busy) || examples.every((example) => queue.some((ticket) => ticket.subject === example.subject))}>{busy === 'examples' ? 'Adding jobs…' : 'Add sample jobs'}</button>
							{/if}
						</div>
					</section>

					<aside class="ops-side" aria-label="Supplier authority">
						{@render routeAuthority()}
						{@render binding()}
					</aside>
				</div>
			{:else if view === 'routes'}
				<div class="ops-grid">
					<div class="ops-side">
						<section class="ops-panel">
							<div class="ops-panel-head"><div><h2>{routeName}</h2><p>Concordium Testnet supplier route</p></div></div>
							<div class="card-body">
								<p class="description">A buyer reviewer approves the supplier HTTPS endpoint against the current CIS-8 runtime key.</p>
								<div class="ops-inline">
									{#if readyToApprove && !approved}<button class="ops-button primary" type="button" disabled={Boolean(busy)} onclick={() => openDialog('review')}>Review handover <Icon name="arrow" size={14} /></button>{/if}
									<a class="ops-button" href={registry} target="_blank" rel="noreferrer">Testnet agent registry <Icon name="external" size={13} /></a>
									<a class="ops-button" href={cis8} target="_blank" rel="noreferrer">CIS-8 documentation <Icon name="external" size={13} /></a>
								</div>
								{#if sessionState?.tokenId}
									<details class="details">
										<summary>Watch a different agent</summary>
										<div class="details-body">
											<p class="description">A new workspace replaces this queue in your browser. Copy any receipts you want to keep.</p>
											<button class="ops-button" type="button" onclick={startFresh} disabled={Boolean(busy)}>{busy === 'fresh' ? 'Creating workspace…' : 'Start new workspace'}</button>
										</div>
									</details>
								{/if}
							</div>
						</section>
						<section class="ops-panel wallet-card" aria-labelledby="wallet-title">
							<div class="ops-panel-head">
								<div><h2 id="wallet-title" tabindex="-1">Testnet wallet</h2><p>Agent owner</p></div>
								<span class:ready={Boolean(wallet)} class="ops-chip">{wallet ? 'Connected' : 'Optional'}</span>
							</div>
							<div class="card-body">
								<p class="description">Connect your Concordium browser wallet to use your own Testnet account. Watching a public agent only requires its token ID.</p>
								{#if wallet}<p class="wallet-address" aria-label="Connected wallet address">{wallet}</p>{/if}
								<button class="ops-button" type="button" onclick={connectWallet} disabled={connectingWallet || signingWallet}>{connectingWallet ? 'Connecting…' : wallet ? 'Reconnect wallet' : 'Connect browser wallet'}</button>
								{#if connectingWallet}<p class="description wallet-message" role="status">Open the wallet popup to approve the connection.</p>{/if}
								{#if walletError}<p class="ops-alert is-error wallet-message" role="alert">{walletError}</p>{/if}
								{#if unconfirmedWalletAction && (unconfirmedWalletAction === 'mint' ? !mintDetailsOpen : !transactionsOpen)}
									<p class="description wallet-message">Review the unconfirmed request under {unconfirmedWalletAction === 'mint' ? 'Set up a Testnet agent' : 'Wallet transactions'} before signing another transaction.</p>
								{/if}
								{#if providerAvailable === false}
									<div class="wallet-help">
										<p class="description">Open this live console in Chrome or Edge with the Concordium Wallet for Web extension enabled.</p>
										<button class="ops-button tiny" type="button" onclick={copyLiveLink}>Copy live link</button>
										{#if walletNotice}<p class="description" role="status">{walletNotice}</p>{/if}
									</div>
								{/if}
								<section class="wallet-help wallet-funding" aria-labelledby="funding-title">
									<h3 id="funding-title" tabindex="-1">Testnet CCD funding</h3>
									{#if wallet}
										<button class="ops-button primary tiny" type="button" onclick={requestTestnetCcd} disabled={requestingCcd || Boolean(faucetHash)}>{requestingCcd ? 'Requesting CCD…' : 'Get Testnet CCD'}</button>
									{:else}
										<p class="description">Connect a Testnet account above to request CCD for wallet transactions.</p>
									{/if}
									<div class="wallet-funding-status" role="status">
										{#if requestingCcd}
											<p class="description">Sending the faucet request…</p>
										{:else if faucetHash}
											<p class="description">Faucet transaction submitted. Wait for confirmation, then check your wallet balance.</p>
											<p class="description">Transaction <code>{faucetHash}</code></p>
											<a class="ops-link" href={`${explorer}/transaction/${encodeURIComponent(faucetHash)}`} target="_blank" rel="noreferrer">Track faucet transaction <Icon name="external" size={12} /></a>
										{/if}
									</div>
									{#if faucetError}<p class="ops-alert is-error wallet-message" role="alert">{faucetError}</p>{/if}
									<p class="description">The faucet allows one drop per Testnet account with no prior incoming transactions. To repeat the demo, use another eligible Testnet account or transfer test CCD from a funded account.</p>
									<p class="description">You can also open <strong>Activity → Request CCD</strong> in the Concordium browser wallet. <a href={faucetGuide} target="_blank" rel="noreferrer">Wallet instructions</a></p>
								</section>
								{#if wallet || walletTransactions.mint.status || mintDetailsOpen}
									<details class="details" bind:open={mintDetailsOpen}>
										<summary>Set up a Testnet agent</summary>
										<div class="details-body wallet-forms">
											<div class="form">
												<p class="description">Use a funded Testnet wallet to mint an agent. Your wallet shows the transaction for you to sign.</p>
												<div class="actions"><button class="ops-button" type="button" onclick={mintAgent} disabled={walletActionDisabled || busy === 'resolve'}>{walletTransactions.mint.status === 'pending' ? 'Waiting for wallet…' : mintHash ? 'Mint another Testnet agent' : 'Mint Testnet agent'}</button></div>
												{@render walletTransactionFeedback('mint', 'mint')}
											</div>
											{#if mintHash}
												<div class="form">
													{#if mintedTokenId}
														<p class="description">Agent #{mintedTokenId} finalized. <button class="ops-link link-button" type="button" onclick={goToWatch}>Go to the watch controls</button>.</p>
													{:else}
														<p class="description">Resolve the token ID after the mint finalizes.{sessionState?.tokenId ? ' Loading a different agent replaces the current queue in this browser.' : ''}</p>
														<div class="actions"><button class="ops-button" type="button" onclick={resolveAgent} disabled={Boolean(busy) || walletTransactions.mint.status === 'pending'}>{busy === 'resolve' ? 'Looking up mint…' : 'Resolve agent ID'}</button></div>
														{#if resolveError}<p class="ops-alert is-error wallet-message" role="alert">{resolveError}</p>{/if}
													{/if}
												</div>
											{/if}
										</div>
									</details>
								{/if}
								{#if (wallet && sessionState?.tokenId) || walletTransactions.register.status || walletTransactions.attach.status || walletTransactions.transfer.status}
									{#if wallet && authority && !canSign}<p class="description wallet-message">Switch to the current owner account in your wallet, then reconnect to sign for agent #{sessionState?.tokenId}.</p>{/if}
									<details class="details" bind:open={transactionsOpen}>
										<summary>Wallet transactions{sessionState?.tokenId ? ` for agent #${sessionState.tokenId}` : ''}</summary>
										<div class="details-body wallet-forms">
											<div class="form">
												<p class="description">To use the Daleel staging supplier, register its key under your current Testnet account. Attach the key after registration finalizes.</p>
												<div class="actions"><button class="ops-button" type="button" onclick={registerHostedKey} disabled={!canSign || walletActionDisabled}>{walletTransactions.register.status === 'pending' ? 'Waiting for wallet…' : 'Register hosted supplier key'}</button></div>
												{@render walletTransactionFeedback('register', 'registration')}
											</div>
											<form class="form" onsubmit={attachKey}>
												<label>Registered Ed25519 public key<input bind:value={publicKey} placeholder="64 hexadecimal characters" required minlength={64} maxlength={64} pattern={'[0-9a-fA-F]{64}'} disabled={!canSign} /><span class="field-hint">Use the hosted key after registration finalizes, or enter a key already registered to this owner that your own supplier controls.</span></label>
												<div class="actions"><button class="ops-button" type="submit" disabled={!canSign || walletActionDisabled || publicKey.trim().length !== 64}>{walletTransactions.attach.status === 'pending' ? 'Waiting for wallet…' : 'Request attachment signature'}</button></div>
												{@render walletTransactionFeedback('attach', 'attachment')}
											</form>
											<form class="form" onsubmit={transfer}>
												<label>New Testnet owner<input bind:value={recipient} placeholder="Recipient account address" required maxlength={70} disabled={!canSign} /><span class="field-hint">Approval in your wallet submits an on-chain transfer. Verify the recipient address before signing.</span></label>
												<div class="actions"><button class="ops-button" type="submit" disabled={!canSign || walletActionDisabled || !recipient.trim() || recipient.trim() === wallet}>{walletTransactions.transfer.status === 'pending' ? 'Waiting for wallet…' : 'Request transfer signature'}</button></div>
												{@render walletTransactionFeedback('transfer', 'transfer')}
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
					</div>
					<aside class="ops-side" aria-label="Supplier authority">
						{@render routeAuthority()}
						{@render binding()}
					</aside>
				</div>
			{:else}
				<div class="ops-grid">
					<section class="ops-panel" aria-labelledby="audit-heading">
						<div class="ops-panel-head"><div><h2 id="audit-heading">Audit trail</h2><p>Observed authority changes and delivery receipts</p></div></div>
						{#if sessionState?.approvedCheckpoint || authorityChanges.length || queue.some((ticket) => ticket.receipt)}
							<ul class="audit-list">
								{#each queue.filter((ticket) => ticket.receipt).toReversed() as ticket (ticket._id)}
									<li><Icon name="check" size={16} /><div><strong>Supplier receipt verified</strong><p>{ticket.subject}</p></div><button class="ops-button tiny" type="button" onclick={() => openDialog('job', ticket)}>View receipt</button></li>
								{/each}
								{#if sessionState?.approvedCheckpoint}<li><Icon name="shield" size={16} /><div><strong>Buyer reviewer approved binding</strong><p>Checkpoint #{sessionState.approvedCheckpoint} · {sessionState.approvedOrigin}</p></div></li>{/if}
								{#each authorityChanges as change}
									<li><Icon name="trail" size={16} /><div><strong>{change.detail}</strong><p>Finalized block #{change.block}</p></div></li>
								{/each}
							</ul>
						{:else}
							<div class="ops-empty"><span><Icon name="log" /></span><strong>No recorded decisions yet</strong><p>Binding changes observed in this tab, approvals, and signed receipts appear here.</p></div>
						{/if}
					</section>
					<aside class="ops-side" aria-label="Handover evidence">
						{@render binding()}
						<section class="ops-panel ops-side-card">
							<h2>Handover evidence</h2>
							{#if authority}
								<dl>
									<div class="ops-kv"><dt>Finalized block hash</dt><dd><code>{authority.blockHash}</code></dd></div>
									<div class="ops-kv"><dt>Custody epoch</dt><dd><code>{authority.custodyEpoch}</code></dd></div>
									<div class="ops-kv"><dt>Binding revision</dt><dd><code>{authority.bindingRevision}</code></dd></div>
								</dl>
							{/if}
							<div class="ops-inline">
								{#if authority?.transactionHash}<a class="ops-link" href={explorer + '/transaction/' + encodeURIComponent(authority.transactionHash)} target="_blank" rel="noreferrer">Authority transaction <Icon name="external" size={13} /></a>{/if}
								{#if sessionState?.tokenId}<a class="ops-link" href={'https://agent-registry-indexer.concordium.com/agents/' + encodeURIComponent(sessionState.tokenId) + '/history?network=testnet'} target="_blank" rel="noreferrer">Agent history <Icon name="external" size={13} /></a>{/if}
								<a class="ops-link" href={source + '/blob/main/docs/operations-successor-endpoint.md#testnet-rehearsal'} target="_blank" rel="noreferrer">Published Testnet rehearsal <Icon name="external" size={13} /></a>
							</div>
						</section>
					</aside>
				</div>
			{/if}
		</div>
	</main>

	<dialog class="ops-dialog" bind:this={dialog} aria-labelledby="dialog-heading" onclose={() => (dialogKind = undefined)} oncancel={(event) => { if (busy) event.preventDefault(); }}>
		{#if dialogKind}
			<div class="ops-dialog-head">
				<div>
					<h2 id="dialog-heading">{dialogKind === 'review' ? 'Review handover' : dialogKind === 'release' ? 'Review selected release' : dialogKind === 'enqueue' ? 'Queue job' : 'Job details'}</h2>
					<p>{dialogKind === 'review' ? 'Buyer reviewer · ' + routeName : dialogKind === 'release' ? 'Buyer dispatcher · ' + routeName : routeName}</p>
				</div>
				<button class="ops-button icon-only" type="button" aria-label="Close dialog" onclick={() => dialog.close()} disabled={Boolean(busy)}><Icon name="close" size={17} /></button>
			</div>
			{#if error}<div class="ops-alert is-error dialog-error" role="alert">{error}</div>{/if}
			{#if dialogKind === 'review'}
				<form onsubmit={approve}>
					<div class="ops-dialog-body">
						<div class="ops-compare">
							<div><h3>Previously approved</h3><dl>
								<div class="ops-kv"><dt>Owner</dt><dd><code>{previousApproved?.owner ?? '—'}</code></dd></div>
								<div class="ops-kv"><dt>Runtime key</dt><dd><code>{previousApproved?.key ?? '—'}</code></dd></div>
							</dl></div>
							<div><h3>Observed on finalized chain</h3><dl>
								<div class="ops-kv"><dt>Owner</dt><dd><code>{authority?.owner ?? '—'}</code></dd></div>
								<div class="ops-kv"><dt>Runtime key</dt><dd><code>{authority?.key ?? 'Detached'}</code></dd></div>
							</dl></div>
						</div>
						<div class="ops-kv"><dt>Finalized checkpoint</dt><dd><code>#{sessionState?.checkpoint} · {authority?.blockHash}</code></dd></div>
						<label>Supplier HTTPS endpoint<input type="url" bind:value={origin} placeholder={defaultOrigin || 'Daleel staging supplier'} /><span class="field-hint">Leave empty to use the Daleel staging supplier. Daleel verifies that the destination controls the attached key before approval.</span></label>
						<p class="description">Approval authorizes the binding. The dispatcher chooses which job to release.</p>
					</div>
					<div class="ops-dialog-foot">
						<button class="ops-button" type="button" disabled={Boolean(busy)} onclick={() => dialog.close()}>Cancel</button>
						<button class="ops-button primary" type="submit" disabled={Boolean(busy) || !readyToApprove || approved}>{busy === 'approve' ? 'Approving…' : 'Approve binding'}</button>
					</div>
				</form>
			{:else if dialogKind === 'release'}
				<div class="ops-dialog-body">
					<dl>
						<div class="ops-kv"><dt>Selected job</dt><dd>{selectedTicket?.subject ?? 'Release in progress'}</dd></div>
						<div class="ops-kv"><dt>Supplier endpoint</dt><dd><code>{approvedOrigin}</code></dd></div>
						<div class="ops-kv"><dt>Approved checkpoint</dt><dd><code>#{sessionState?.approvedCheckpoint}</code></dd></div>
					</dl>
					<p class="description">Daleel checks authority again and encrypts this job for the approved runtime key. Other jobs stay in the buyer’s queue.</p>
				</div>
				<div class="ops-dialog-foot">
					<button class="ops-button" type="button" disabled={Boolean(busy)} onclick={() => dialog.close()}>Cancel</button>
					<button class="ops-button primary" type="button" disabled={Boolean(busy) || !selectedTicket || !approved} onclick={() => selectedTicket && dispatch(selectedTicket)}>{busy ? 'Releasing…' : 'Release job'} <Icon name="arrow" size={14} /></button>
				</div>
			{:else if dialogKind === 'enqueue'}
				<form onsubmit={addTicket}>
					<div class="ops-dialog-body">
						<label>Subject<input bind:value={subject} maxlength={120} required /></label>
						<label>Job content<textarea bind:value={body} maxlength={1000} rows={3} required></textarea><span class="field-hint">Use sample or synthetic data only. Keep real customer data out of this console.</span></label>
					</div>
					<div class="ops-dialog-foot">
						<button class="ops-button" type="button" disabled={Boolean(busy)} onclick={() => dialog.close()}>Cancel</button>
						<button class="ops-button primary" type="submit" disabled={Boolean(busy) || !subject.trim() || !body.trim()}>{busy === 'queue' ? 'Adding job…' : 'Add to queue'}</button>
					</div>
				</form>
			{:else if detailTicket}
				<div class="ops-dialog-body">
					<dl>
						<div class="ops-kv"><dt>Job</dt><dd><strong>{detailTicket.subject}</strong></dd></div>
						<div class="ops-kv"><dt>Request ID</dt><dd><code>{detailTicket._id}</code></dd></div>
						<div class="ops-kv"><dt>Status</dt><dd>{jobStatus(detailTicket) === 'held' ? 'Held' : statusLabels[detailTicket.status]}</dd></div>
						{#if detailTicket.receiptId}<div class="ops-kv"><dt>Receipt ID</dt><dd><code>{detailTicket.receiptId}</code></dd></div>{/if}
					</dl>
					{#if detailTicket.error}<p class="ops-alert is-error">{detailTicket.error}</p>{/if}
					{#if detailTicket.receipt}
						<div class="receipt" aria-label="Supplier-signed receipt">
							<h3>Supplier-signed receipt</h3>
							<p class="description">Daleel verified the supplier signature before recording delivery.</p>
							{#if notice}<p class="description" role="status">{notice}</p>{/if}
							<pre>{formatReceipt(detailTicket.receipt)}</pre>
						</div>
					{/if}
				</div>
				<div class="ops-dialog-foot">
					<button class="ops-button" type="button" onclick={() => dialog.close()}>Done</button>
					{#if detailTicket.receipt}<button class="ops-button primary" type="button" disabled={Boolean(busy)} onclick={() => copyReceipt(detailTicket.receipt!)}>Copy signed receipt</button>{/if}
				</div>
			{/if}
		{/if}
	</dialog>
</div>
