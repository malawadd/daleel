<script lang="ts">
	import type { PageProps } from './$types';
	import { goto } from '$app/navigation';
	import { asset } from '$app/paths';
	import { page } from '$app/state';
	import AuditEvents from './AuditEvents.svelte';
	import EvidenceDownload from './EvidenceDownload.svelte';
	import FleetOverview from './FleetOverview.svelte';
	import Icon from './Icon.svelte';
	import IntakeContractEditor from './IntakeContractEditor.svelte';
	import IntakeContractFields from './IntakeContractFields.svelte';
	import RequestIdLookup from './RequestIdLookup.svelte';
	import SourceSetup from './SourceSetup.svelte';
	import SuccessorCanaryCard from './SuccessorCanaryCard.svelte';
	import SuccessorEndpointReview from './SuccessorEndpointReview.svelte';
	import './operations.css';
	import { onMount, tick, untrack } from 'svelte';
	import { isOperationsWorkspaceRevision } from '../../../../src/operations/types.js';
	import {
		actionPermission, activeOpsSupplierOrigin, canaryAllowsJob, canaryReleaseProblem, canarySelectionLimit, defaultOperationsRoute, describeReason,
		intakePayloadIssue, isCompactSupplierReceipt, isOperationsFleetSummary, isOperationsLiveWorkspace, isOperationsOperatorIdentity,
		isOpsActionResult, isOpsAuditPage, isOpsIntakeContract, isOpsJob, isOpsQueuePage, isOpsSnapshot, jobLabels, MAX_SIGNED_SUPPLIER_RECEIPT_BYTES, operatorRoleLabels,
		observedOwnershipTransfer, parseSuccessorOrigin, readWorkspaceScope, routeLabels, routeState, sampleIntakePayload, shortened, successorEndpointStatus, timeText, twoPersonReleaseBlock, workspaceHref,
		type JobResolution, type OperationsFleetSummary, type OperationsOperatorIdentity, type OperationsView,
		type OpsAction, type OpsAuditPage, type OpsAuditQuery,
		type OpsIntakeContract, type OpsJob, type OpsQueuePage, type OpsRoute, type OpsSnapshot, type OpsSuccessorCanary, type QueueFilter, type RoutePolicy, type WorkspaceScope
	} from '../../lib/operations.js';

	type View = OperationsView;
	type Filter = QueueFilter;
	type QueueView = OpsQueuePage & { routeId: string; filter: Filter; expanded: boolean };
	type SelectedJob = Pick<OpsJob, 'id' | 'subject' | 'requestId'>;
	type ReleaseItem = SelectedJob & { outsideView: boolean };
	type ReconciliationMethod = 'signed' | 'manual';
	type LiveUpdateMode = 'watch' | 'poll';
	type DialogView =
		| { kind: 'connect' }
		| { kind: 'enqueue'; route: OpsRoute; practice?: boolean }
		| { kind: 'pause' | 'approve' | 'drain-route' | 'retire-route' | 'source-setup' | 'stage-successor-endpoint' | 'cancel-successor-endpoint'; route: OpsRoute }
		| { kind: 'release'; route: OpsRoute; jobs: ReleaseItem[] }
		| { kind: 'job' | 'close'; job: OpsJob };

	let { data }: PageProps = $props();
	let override = $state<OpsSnapshot | null>(null);
	let operatorOverride = $state<OperationsOperatorIdentity | null>();
	let operatorBusy = $state(false);
	let view = $state<View>(untrack(() => data.scope.view));
	let routeId = $state(untrack(() => data.scope.view === 'queue' ? data.scope.routeId : ''));
	let filter = $state<Filter>(untrack(() => data.scope.filter));
	let search = $state('');
	let selected = $state<SelectedJob[]>([]);
	let busy = $state<OpsAction['type'] | 'refresh' | null>(null);
	let error = $state('');
	let notice = $state('');
	let queueOverride = $state<QueueView>();
	let queueBusy = $state(false);
	let queueError = $state('');
	let latestCounts = $state<{ routeId: string; counts: OpsQueuePage['counts'] }>();
	let activityRouteId = $state(untrack(() => data.scope.view === 'activity' ? data.scope.routeId : ''));
	let activityPage = $state<OpsAuditPage & { scope: string }>();
	let activityBusy = $state(false);
	let activityError = $state('');
	let activityCount = $state<HTMLElement>();
	let fleetOverride = $state<OperationsFleetSummary>();
	let fleetBusy = $state(false);
	let fleetError = $state('');
	let jobHistory = $state<OpsAuditPage>();
	let jobHistoryBusy = $state(false);
	let jobHistoryError = $state('');
	let jobHistoryHeading = $state<HTMLElement>();
	let evidenceRouteId = $state('');
	let liveRefreshFailed = $state(false);
	let authorityCheckFailedRoutes = $state<string[]>([]);
	let canaryJobBusy = $state(false);
	let canaryJobError = $state('');
	let modal = $state<DialogView | null>(null);
	let dialog = $state<HTMLDialogElement>();
	let dialogHeading = $state<HTMLHeadingElement>();
	let queueHeading = $state<HTMLHeadingElement>();
	let workspaceHeading = $state<HTMLHeadingElement>();
	let practiceHeading = $state<HTMLHeadingElement>();
	let practiceNextButton = $state<HTMLButtonElement>();
	let selectionSummary = $state<HTMLElement>();
	let dialogTrigger: HTMLElement | null = null;
	let modalError = $state('');
	let formName = $state('');
	let formPolicy = $state('');
	let formSecret = $state('');
	let formEndpointOrigin = $state('');
	let formEndpointError = $state('');
	let endpointOriginField = $state<HTMLInputElement>();
	let formContract = $state<OpsIntakeContract | null>(null);
	let formRequestId = $state('');
	let formSubject = $state('');
	let formPayload = $state('');
	let formPayloadError = $state('');
	let jobPayloadField = $state<HTMLTextAreaElement>();
	let formNote = $state('');
	let formConfirm = $state(false);
	let formReconciliationMethod = $state<ReconciliationMethod>('signed');
	let formResolution = $state<JobResolution>('completed');
	let formReceipt = $state('');
	let signedReceipt = $state('');
	let receiptFileError = $state('');
	let receiptReading = $state(false);
	let closeReason = $state<HTMLTextAreaElement>();
	let reviewClock = $state(Date.now());

	const views: { id: View; label: string; icon: 'overview' | 'queue' | 'routes' | 'log' }[] = [
		{ id: 'overview', label: 'Overview', icon: 'overview' },
		{ id: 'queue', label: 'Delivery queue', icon: 'queue' },
		{ id: 'routes', label: 'Supplier routes', icon: 'routes' },
		{ id: 'activity', label: 'Activity', icon: 'log' }
	];
	const filters: { id: Filter; label: string }[] = [
		{ id: 'all', label: 'All' }, { id: 'queued', label: 'Queued' }, { id: 'held', label: 'Held' },
		{ id: 'dispatching', label: 'Dispatching' }, { id: 'delivered', label: 'Delivered' },
		{ id: 'uncertain', label: 'Uncertain' }, { id: 'closed', label: 'Closed' }
	];
	const stats = [
		{ id: 'queued', label: 'Awaiting release', icon: 'queue' },
		{ id: 'held', label: 'Held by policy', icon: 'hold' },
		{ id: 'delivered', label: 'Delivered', icon: 'check' },
		{ id: 'uncertain', label: 'Needs reconciliation', icon: 'review' }
	] as const;
	const batchLimit = 12;
	const fallbackRefreshMs = 4_000;
	const otherViewRefreshMs = 12_000;
	const watchRetryMs = 20_000;
	const workspaceRecheckMs = 24_000;
	const changeRefreshMinMs = 1_000;
	const dialogTitles: Record<DialogView['kind'], string> = {
		connect: 'Connect supplier', enqueue: 'Queue job', approve: 'Review handover', 'source-setup': 'Source setup',
		release: 'Release selected jobs', pause: 'Pause route', 'drain-route': 'Drain supplier route', 'retire-route': 'Retire supplier route',
		'stage-successor-endpoint': 'Stage successor endpoint', 'cancel-successor-endpoint': 'Discard staged endpoint',
		close: 'Close without sending', job: 'Job details'
	};
	let snapshotVersion = 0;
	let liveRequest: AbortController | undefined;
	let restartLiveUpdates: ((mode: LiveUpdateMode | null, refreshNow?: boolean) => void) | undefined;
	let queueDirty = false;
	let queueVersion = 0;
	let queueRequest: AbortController | undefined;
	let fleetDirty = false;
	let fleetVersion = 0;
	let fleetRequest: AbortController | undefined;
	let activityDirty = false;
	let activityRequest: AbortController | undefined;
	let jobHistoryRequest: AbortController | undefined;
	let canaryJobRequest: AbortController | undefined;
	let operatorVersion = 0;
	let operatorRequest: AbortController | undefined;
	let lastOperatorRead = 0;
	let receiptFileVersion = 0;
	const snapshot = $derived(override ?? data.snapshot);
	const liveUpdateMode = $derived<LiveUpdateMode | null>(snapshot?.mode !== 'testnet' || busy || modal ? null :
		(view === 'queue' || view === 'overview' ? 'watch' : 'poll'));
	const operator = $derived(operatorOverride === undefined ? data.operator : operatorOverride);
	const allowedActions = $derived(new Set(operator?.allowedActions ?? []));
	const canRelease = $derived(allowedActions.has('release'));
	const canReconcile = $derived(allowedActions.has('reconcile'));
	const canResolve = $derived(allowedActions.has('resolve'));
	const workspaceUrl = $derived(page.shallow?.url ?? page.url);
	const fleet = $derived(fleetOverride ?? data.initialFleet ?? undefined);
	const visibleViews = $derived(views.filter((entry) => entry.id !== 'overview' || view === 'overview' || (snapshot?.routes.length ?? 0) > 1));
	const route = $derived(snapshot?.routes.find((entry) => entry.id === routeId) ?? defaultOperationsRoute(snapshot?.routes ?? []));
	const routeNames = $derived(new Map(snapshot?.routes.map((entry) => [entry.id, entry.name])));
	const evidenceRoute = $derived(snapshot?.routes.find((entry) => entry.id === (activityRouteId || evidenceRouteId)) ?? route);
	const initialQueue = $derived<QueueView | undefined>(data.initialQueue && data.initialQueueRouteId
		? { ...data.initialQueue, routeId: data.initialQueueRouteId, filter: data.scope.filter, expanded: false } : undefined);
	const lastQueue = $derived(queueOverride ?? initialQueue);
	const queue = $derived(lastQueue && lastQueue.routeId === route?.id && lastQueue.filter === filter ? lastQueue : undefined);
	const routeJobs = $derived(queue?.jobs ?? []);
	const counts = $derived(latestCounts?.routeId === route?.id ? latestCounts?.counts :
		lastQueue?.routeId === route?.id ? lastQueue?.counts : undefined);
	const total = $derived(counts ? Object.values(counts).reduce((sum, count) => sum + count, 0) : null);
	const matchingTotal = $derived(filter === 'all' ? total : counts?.[filter] ?? null);
	const openJobs = $derived(counts ? counts.queued + counts.held + counts.dispatching + counts.uncertain : null);
	const routeRetired = $derived(route?.lifecycle === 'retired');
	const routeDraining = $derived(route?.lifecycle === 'draining');
	const queueHold = $derived(route?.queueHold);
	const authorityCheckFailed = $derived(Boolean(route && authorityCheckFailedRoutes.includes(route.id)));
	const activeReleaseHold = $derived(routeReleaseHold(route));
	const releaseBlock = $derived(twoPersonReleaseBlock(route, operator?.id));
	const releaseModalBlock = $derived(modal?.kind === 'release' ? twoPersonReleaseBlock(route, operator?.id) : null);
	const endpointReleaseHold = $derived(Boolean(route?.pendingSuccessorEndpoint && route.review?.status === 'held'));
	const successorCanary = $derived(route?.successorCanary);
	const selectionLimit = $derived(canarySelectionLimit(successorCanary, batchLimit));
	const canaryReleaseMode = $derived(selectionLimit === 1);
	const canaryProblem = $derived(canaryReleaseProblem(successorCanary, selected.map((job) => job.id)));
	const releaseModalCanary = $derived(modal?.kind === 'release' && canarySelectionLimit(modal.route.successorCanary, batchLimit) === 1);
	const releaseModalCanaryProblem = $derived(modal?.kind === 'release' && route?.id === modal.route.id
		? canaryManifestProblem(route.successorCanary, modal.route.successorCanary, modal.jobs) : null);
	const activeApprovalStatus = $derived(modal?.kind === 'approve' ? successorEndpointStatus(modal.route, reviewClock) : null);
	const approvalExpired = $derived(modal?.kind === 'approve' && !mayReview(modal.route));
	const visibleJobs = $derived(routeJobs.filter((job) => {
		const match = search.trim().toLowerCase();
		return !match || `${job.subject} ${job.requestId} ${job.resolution?.receiptId ??
			(job.result?.status === 'delivered' ? job.result.receiptId : '')}`.toLowerCase().includes(match);
	}));
	const visibleIds = $derived(new Set(visibleJobs.map((job) => job.id)));
	const selectedIds = $derived(new Set(selected.map((job) => job.id)));
	const outsideViewCount = $derived(selected.filter((job) => !visibleIds.has(job.id)).length);
	const showSelection = $derived(canRelease && !routeRetired && selectionLimit > 0);
	const visibleCandidates = $derived(showSelection ? visibleJobs.filter((job) => selectableJob(job) && !selectedIds.has(job.id)) : []);
	const bulkCandidates = $derived(canaryReleaseMode ? [] : visibleCandidates.slice(0, selectionLimit - selected.length));
	const summaryCount = $derived(search.trim() ? routeJobs.length : matchingTotal ?? routeJobs.length);
	const modalJob = $derived(modal?.kind === 'job' || modal?.kind === 'close' ? modal.job : undefined);
	const selectedModalJob = $derived.by(() => {
		if (!modalJob) return undefined;
		const current = routeJobs.find((job) => job.id === modalJob.id);
		return current && current.updatedAt > modalJob.updatedAt ? current : modalJob;
	});
	const modalIsCanary = $derived(Boolean(selectedModalJob && selectedModalJob.id === successorCanary?.jobId));
	const displayedActivity = $derived(activityPage?.scope === activityRouteId ? activityPage : undefined);
	const visibleView = $derived(views.find((item) => item.id === view)?.label ?? 'Delivery queue');
	const practiceStage = $derived(snapshot?.mode === 'fixture' && !routeRetired ? snapshot.fixtureStage : undefined);
	const practiceNext = $derived(practiceStage === 'original' ? 'Simulate transfer' : practiceStage === 'transferred' ? 'Attach successor key' : undefined);
	const practiceJobs = $derived((counts?.queued ?? 0) + (counts?.held ?? 0));
	const rowReceipt = (job: OpsJob) => job.resolution?.receiptId ?? (job.result?.status === 'delivered' ? job.result.receiptId : undefined);
	const showReconciliation = $derived(!routeRetired && modal?.kind === 'job' && selectedModalJob?.status === 'uncertain' && (canResolve || canReconcile));
	const signedReconciliation = $derived(showReconciliation && canReconcile && (formReconciliationMethod === 'signed' || !canResolve));
	const displayedReceiptError = $derived(receiptFileError || modalError);
	const showSubmit = $derived(modal && modal.kind !== 'source-setup' && (modal.kind === 'job' ? showReconciliation : permitsDialog(modal)));

	function permitsDialog(dialogView: DialogView): boolean {
		if (dialogView.kind === 'job' || dialogView.kind === 'source-setup') return true;
		if (dialogView.kind === 'close') return canResolve;
		if (dialogView.kind === 'pause') return allowedActions.has(dialogView.route.paused ? 'resume' : 'pause');
		return allowedActions.has(dialogView.kind);
	}

	function receiptSource(job: OpsJob): string {
		if (job.resolution?.receiptId) return 'Operator confirmation';
		return job.result?.status === 'delivered' && job.result.receiptSource === 'supplier_signature'
			? 'Verified supplier signature' : 'Supplier response';
	}

	function eligible(job: OpsJob): boolean { return job.status === 'queued' || job.status === 'held'; }
	function selectableJob(job: OpsJob): boolean {
		return eligible(job) && canaryAllowsJob(successorCanary, job.id);
	}
	function canaryManifestProblem(current: OpsSuccessorCanary | undefined, reviewed: OpsSuccessorCanary | undefined, jobs: readonly SelectedJob[]): string | null {
		if (current?.approvalEventId !== reviewed?.approvalEventId) return 'The approval changed. Close this dialog and review the selection again.';
		return canaryReleaseProblem(current, jobs.map((job) => job.id));
	}
	function chooseRoute(id: string) {
		if (id === route?.id) return;
		canaryJobRequest?.abort();
		canaryJobError = '';
		routeId = id;
		selected = [];
		search = '';
	}

	$effect(() => {
		const scope = readWorkspaceScope(workspaceUrl.searchParams);
		untrack(() => {
			view = scope.view;
			if (scope.view === 'queue') {
				const matchingRoute = snapshot?.routes.find((entry) => entry.id === scope.routeId) ?? defaultOperationsRoute(snapshot?.routes ?? []);
				if (matchingRoute) chooseRoute(matchingRoute.id);
				routeId = matchingRoute?.id === scope.routeId ? scope.routeId : '';
				filter = scope.filter;
			} else if (scope.view === 'activity' && activityRouteId !== scope.routeId) {
				activityRouteId = scope.routeId;
			}
		});
	});

	async function moveWorkspace(scope: WorkspaceScope, reset = false, replace = false) {
		const next = workspaceHref(scope);
		if (next === workspaceUrl.pathname + workspaceUrl.search) return;
		try {
			await goto(next, { shallow: true, reset, replace });
			if (reset) {
				await tick();
				workspaceHeading?.focus({ preventScroll: true });
			}
		} catch {
			error = 'Daleel could not open that workspace view.';
		}
	}

	function openView(next: View) {
		if (next === view) return;
		void moveWorkspace({ view: next, routeId: next === 'activity' ? activityRouteId : route?.id ?? routeId, filter }, true);
	}

	function chooseQueueRoute(id: string) {
		void moveWorkspace({ view: 'queue', routeId: id, filter });
	}

	function chooseFilter(next: Filter) {
		if (next !== filter) void moveWorkspace({ view: 'queue', routeId: route?.id ?? routeId, filter: next });
	}
	function identifyJob({ id, subject, requestId }: OpsJob): SelectedJob {
		return { id, subject, requestId };
	}
	function toggleJob(job: OpsJob, checked: boolean) {
		if (checked && selectableJob(job) && !selectedIds.has(job.id) && selected.length < selectionLimit) selected = [...selected, identifyJob(job)];
		else if (!checked) selected = selected.filter((entry) => entry.id !== job.id);
	}
	async function addVisibleJobs() {
		selected = [...selected, ...bulkCandidates.map(identifyJob)];
		await tick();
		if (!bulkCandidates.length) selectionSummary?.focus({ preventScroll: true });
	}
	async function clearSelection() {
		selected = [];
		await tick();
		(selectionSummary ?? queueHeading)?.focus({ preventScroll: true });
	}
	function reviewRelease(item: OpsRoute, trigger: HTMLElement) {
		if (twoPersonReleaseBlock(item, operator?.id) || routeReleaseHold(item) || (item.pendingSuccessorEndpoint && item.review?.status === 'held') || canaryProblem) return;
		void openModal({ kind: 'release', route: item, jobs: selected.map((job) => ({ ...job, outsideView: !visibleIds.has(job.id) })) }, trigger);
	}

	async function openCanaryJob(item: OpsRoute, retry: boolean) {
		const canary = item.successorCanary;
		const jobId = canary?.jobId;
		if (!canary || !jobId || busy || modal || canaryJobRequest) return;
		const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		const controller = new AbortController();
		canaryJobRequest = controller;
		canaryJobBusy = true;
		canaryJobError = '';
		const current = () => !controller.signal.aborted && view === 'queue' && route?.id === item.id &&
			successorCanary?.approvalEventId === canary.approvalEventId && successorCanary.phase === canary.phase && successorCanary.jobId === jobId;
		try {
			const knownStatus = canary.phase === 'retry_pre_send' ? 'held' : canary.phase === 'awaiting_receipt' ? 'uncertain' :
				canary.phase === 'verified' ? 'delivered' : canary.phase === 'dispatching' ? 'dispatching' : undefined;
			let job = routeJobs.find((entry) => entry.id === jobId && entry.status === knownStatus);
			if (!job) {
				const params = new URLSearchParams({ routeId: item.id, jobId });
				const response = await fetch(`/api/operations/job?${params}`, {
					cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
				});
				if (!response.ok) throw await responseError(response, 'Daleel could not load the canary job.');
				const result: unknown = await response.json();
				if (!isOpsJob(result) || result.id !== jobId || result.routeId !== item.id) throw new Error('Daleel returned an invalid canary job.');
				job = result;
			}
			if (!current() || busy || modal) return;
			if (retry && job.status === 'held' && canRelease && !releaseBlock && !activeReleaseHold && !endpointReleaseHold) {
				selected = [identifyJob(job)];
				await tick();
				selectionSummary?.focus({ preventScroll: true });
				return;
			}
			await openModal({ kind: 'job', job }, trigger);
		} catch (failure) {
			if (current()) canaryJobError = failure instanceof Error ? failure.message : 'Daleel could not load the canary job.';
		} finally {
			if (canaryJobRequest === controller) {
				canaryJobRequest = undefined;
				canaryJobBusy = false;
			}
		}
	}

	function reviewLifecycle(kind: 'drain-route' | 'retire-route', item: OpsRoute, trigger: HTMLElement) {
		void openModal({ kind, route: item }, trigger);
	}

	function openRouteQueue(item: OpsRoute, status: Filter = 'all') {
		search = '';
		void moveWorkspace({ view: 'queue', routeId: item.id, filter: status }, true);
	}

	function openJobFromLookup(job: OpsJob, trigger: HTMLButtonElement): boolean {
		if (view !== 'queue' || route?.id !== job.routeId || busy || modal) return false;
		void openModal({ kind: 'job', job }, trigger);
		return true;
	}

	async function advancePractice() {
		if (!await perform({ type: 'fixture-advance' })) return;
		await tick();
		if (document.activeElement === document.body) (practiceNextButton ?? practiceHeading)?.focus();
	}

	function routeChoice(item: OpsRoute): string {
		if (item.lifecycle === 'draining') return `${item.name} · Draining`;
		if (item.lifecycle === 'retired') return `${item.name} · Retired`;
		return item.name;
	}

	function resetReceiptFile() {
		receiptFileVersion++;
		signedReceipt = '';
		receiptFileError = '';
		receiptReading = false;
	}

	function chooseReconciliationMethod(method: ReconciliationMethod) {
		formReconciliationMethod = method;
		modalError = '';
		resetReceiptFile();
	}

	async function readReceiptFile(input: HTMLInputElement) {
		resetReceiptFile();
		modalError = '';
		const file = input.files?.[0];
		if (!file) return;
		if (!file.size || file.size > MAX_SIGNED_SUPPLIER_RECEIPT_BYTES) {
			receiptFileError = 'Choose a nonempty signed receipt file up to 8 KiB.';
			input.value = '';
			return;
		}
		const version = receiptFileVersion;
		receiptReading = true;
		try {
			const contents = await file.arrayBuffer();
			if (version !== receiptFileVersion) return;
			const text = new TextDecoder('utf-8', { fatal: true }).decode(contents).trim();
			if (!isCompactSupplierReceipt(text)) throw new Error('invalid receipt file');
			signedReceipt = text;
		} catch {
			if (version === receiptFileVersion) {
				receiptFileError = 'Choose the supplier’s compact signed receipt file (.jws or .txt).';
				input.value = '';
			}
		} finally {
			if (version === receiptFileVersion) receiptReading = false;
		}
	}

	function replaceSnapshot(value: OpsSnapshot) {
		const current = value.routes.find((item) => item.id === route?.id)?.successorCanary;
		if (current && selected.length) {
			const safe = selected.filter((job) => canaryAllowsJob(current, job.id));
			if (safe.length > canarySelectionLimit(current, batchLimit)) selected = [];
			else if (safe.length !== selected.length) selected = safe;
		}
		if (current?.approvalEventId !== successorCanary?.approvalEventId || current?.phase !== successorCanary?.phase) canaryJobError = '';
		override = value;
		liveRefreshFailed = false;
		authorityCheckFailedRoutes = [];
	}

	async function responseError(response: Response, fallback: string): Promise<Error> {
		const result: unknown = await response.json().catch(() => undefined);
		return new Error(result && typeof result === 'object' && 'error' in result && typeof result.error === 'string' ? result.error : fallback);
	}

	function updateQueue(page: OpsQueuePage, id: string, status: Filter, cursor?: string, quiet = false) {
		const previous = queue;
		latestCounts = { routeId: id, counts: page.counts };
		queueError = '';
		const noLongerEligible = new Set(page.jobs.filter((job) => !eligible(job)).map((job) => job.id));
		if (noLongerEligible.size) selected = selected.filter((job) => !noLongerEligible.has(job.id));
		if (quiet && previous?.expanded) {
			const refreshed = new Map(page.jobs.map((job) => [job.id, job]));
			queueOverride = { ...previous, jobs: previous.jobs.map((job) => refreshed.get(job.id) ?? job) };
			return;
		}
		const jobs = cursor && previous ? [...new Map([...previous.jobs, ...page.jobs].map((job) => [job.id, job])).values()] : page.jobs;
		queueOverride = { ...page, jobs, routeId: id, filter: status, expanded: Boolean(cursor) };
	}

	async function loadJobs(id: string, status: Filter, cursor?: string) {
		queueVersion++;
		queueDirty = false;
		queueRequest?.abort();
		const controller = new AbortController();
		queueRequest = controller;
		queueBusy = true;
		queueError = '';
		const params = new URLSearchParams({ routeId: id });
		if (status !== 'all') params.set('status', status);
		if (cursor) params.set('cursor', cursor);
		try {
			const response = await fetch(`/api/operations/queue?${params}`, {
				cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
			});
			if (!response.ok) throw await responseError(response, 'Daleel could not load the queue.');
			const page: unknown = await response.json();
			if (!isOpsQueuePage(page)) throw new Error('Daleel returned an invalid queue.');
			if (controller.signal.aborted || id !== route?.id || status !== filter) return;
			updateQueue(page, id, status, cursor);
		} catch (failure) {
			if (!controller.signal.aborted && id === route?.id && status === filter) {
				queueError = failure instanceof Error ? failure.message : 'The console could not load the queue.';
			}
		} finally {
			if (queueRequest === controller) {
				queueRequest = undefined;
				queueBusy = false;
			}
		}
	}

	$effect(() => {
		const id = route?.id;
		const status = filter;
		if (id && view === 'queue') untrack(() => {
			if (!queue || queueDirty) void loadJobs(id, status);
		});
	});

	async function loadFleet() {
		fleetVersion++;
		fleetRequest?.abort();
		const controller = new AbortController();
		fleetRequest = controller;
		fleetDirty = false;
		fleetBusy = true;
		fleetError = '';
		try {
			const response = await fetch('/api/operations/fleet', {
				cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
			});
			if (!response.ok) throw await responseError(response, 'Daleel could not load supplier counts.');
			const payload: unknown = await response.json();
			if (!isOperationsFleetSummary(payload)) throw new Error('Daleel returned invalid supplier counts.');
			if (controller.signal.aborted) return;
			fleetOverride = payload;
			fleetError = '';
		} catch (failure) {
			if (!controller.signal.aborted) fleetError = failure instanceof Error ? failure.message : 'Daleel could not load supplier counts.';
		} finally {
			if (fleetRequest === controller) {
				fleetRequest = undefined;
				fleetBusy = false;
			}
		}
	}

	$effect(() => {
		if (view === 'overview' && snapshot) untrack(() => {
			if (!fleetRequest && (!fleet || fleetDirty)) void loadFleet();
		});
	});

	async function fetchAudit({ routeId, jobId, limit, cursor }: OpsAuditQuery, controller: AbortController): Promise<OpsAuditPage> {
		const params = new URLSearchParams();
		if (routeId) params.set('routeId', routeId);
		if (jobId) params.set('jobId', jobId);
		if (limit) params.set('limit', String(limit));
		if (cursor) params.set('cursor', cursor);
		const response = await fetch(`/api/operations/audit?${params}`, {
			cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
		});
		if (!response.ok) throw await responseError(response, 'Daleel could not load the audit history.');
		const page: unknown = await response.json();
		if (!isOpsAuditPage(page)) throw new Error('Daleel returned an invalid audit page.');
		return page;
	}

	async function loadActivity(scope: string, cursor?: string) {
		activityRequest?.abort();
		const controller = new AbortController();
		activityRequest = controller;
		activityBusy = true;
		activityError = '';
		activityDirty = false;
		const before = displayedActivity;
		try {
			const page = await fetchAudit({ routeId: scope || undefined, cursor }, controller);
			if (controller.signal.aborted || scope !== activityRouteId) return;
			activityPage = { ...page, scope, events: cursor && before ? [...before.events, ...page.events] : page.events };
			if (cursor && !page.nextCursor) {
				await tick();
				if (view === 'activity' && document.activeElement === document.body) activityCount?.focus({ preventScroll: true });
			}
		} catch (failure) {
			if (!controller.signal.aborted) activityError = failure instanceof Error ? failure.message : 'Daleel could not load activity.';
		} finally {
			if (activityRequest === controller) {
				activityRequest = undefined;
				activityBusy = false;
			}
		}
	}

	$effect(() => {
		const scope = activityRouteId;
		if (view === 'activity') untrack(() => {
			if (!displayedActivity || activityDirty) void loadActivity(scope);
		});
		else activityRequest?.abort();
	});

	function chooseActivityScope(scope: string) {
		void moveWorkspace({ view: 'activity', routeId: scope, filter: 'all' });
	}

	function openRouteActivity(item: OpsRoute) {
		void moveWorkspace({ view: 'activity', routeId: item.id, filter: 'all' }, true);
	}

	async function loadJobHistory(job: OpsJob, cursor?: string) {
		if (jobHistoryBusy) return;
		const controller = new AbortController();
		jobHistoryRequest = controller;
		jobHistoryBusy = true;
		jobHistoryError = '';
		const before = jobHistory;
		try {
			const page = await fetchAudit({ routeId: job.routeId, jobId: job.id, limit: 8, cursor }, controller);
			if (controller.signal.aborted || modalJob?.id !== job.id || modal?.kind !== 'job') return;
			jobHistory = { ...page, events: cursor && before ? [...before.events, ...page.events] : page.events };
			if (cursor && !page.nextCursor) {
				await tick();
				if (modal?.kind === 'job' && document.activeElement === document.body) jobHistoryHeading?.focus({ preventScroll: true });
			}
		} catch (failure) {
			if (!controller.signal.aborted) jobHistoryError = failure instanceof Error ? failure.message : 'Daleel could not load this job’s history.';
		} finally {
			if (jobHistoryRequest === controller) {
				jobHistoryRequest = undefined;
				jobHistoryBusy = false;
			}
		}
	}

	async function refreshLiveSnapshot(signal: AbortSignal): Promise<boolean> {
		if (signal.aborted || snapshot?.mode !== 'testnet' || document.hidden || busy || modal || liveRequest) return false;
		const controller = new AbortController();
		liveRequest = controller;
		const expectedVersion = snapshotVersion;
		const expectedQueueVersion = queueVersion;
		const expectedFleetVersion = fleetVersion;
		const expectedOperatorVersion = operatorVersion;
		const requestedView = view;
		const requestedRoute = requestedView === 'queue' ? route?.id : undefined;
		const requestedFilter = filter;
		const params = new URLSearchParams({ view: requestedView });
		if (requestedRoute) {
			params.set('routeId', requestedRoute);
			if (requestedFilter !== 'all') params.set('status', requestedFilter);
		}
		const applies = () => !signal.aborted && !controller.signal.aborted && !document.hidden && snapshotVersion === expectedVersion && !busy && !modal;
		try {
			const response = await fetch(`/api/operations/live?${params}`, {
				cache: 'no-store', signal: AbortSignal.any([controller.signal, signal, AbortSignal.timeout(9000)])
			});
			if (!response.ok) throw new Error('Operations refresh failed.');
			const latest: unknown = await response.json();
			if (!isOperationsLiveWorkspace(latest)) throw new Error('Daleel returned an invalid workspace refresh.');
			if (!applies()) return false;
			let complete = true;
			replaceSnapshot(latest.snapshot);
			if (operatorVersion === expectedOperatorVersion && !operatorRequest) updateOperator(latest.operator);
			if (view !== 'queue') queueDirty = true;
			else if (requestedRoute && route?.id === requestedRoute && filter === requestedFilter && queueVersion === expectedQueueVersion && !queueRequest) {
				queueDirty = false;
				if (latest.queue) updateQueue(latest.queue, requestedRoute, requestedFilter, undefined, true);
				else complete = false;
			}
			if (view !== 'overview') fleetDirty = true;
			else if (requestedView === 'overview' && fleetVersion === expectedFleetVersion && !fleetRequest) {
				fleetDirty = false;
				if (latest.fleet) {
					fleetOverride = latest.fleet;
					fleetError = '';
				} else {
					fleetError = 'Daleel could not load supplier counts.';
					complete = false;
				}
			}
			return complete;
		} catch {
			if (applies()) liveRefreshFailed = true;
			return false;
		} finally {
			if (liveRequest === controller) liveRequest = undefined;
		}
	}

	function updateOperator(identity: OperationsOperatorIdentity | null) {
		lastOperatorRead = performance.now();
		if (identity?.id !== operator?.id || identity?.role !== operator?.role || !identity?.allowedActions.includes('release')) selected = [];
		operatorOverride = identity;
	}

	async function refreshOperator() {
		if (operatorRequest) return;
		operatorVersion++;
		const controller = new AbortController();
		operatorRequest = controller;
		operatorBusy = true;
		try {
			const response = await fetch('/api/operations/operator', {
				cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)])
			});
			if (!response.ok) throw new Error('Operator identity unavailable.');
			const identity: unknown = await response.json();
			if (!isOperationsOperatorIdentity(identity)) throw new Error('Operator identity unavailable.');
			if (!controller.signal.aborted) updateOperator(identity);
		} catch {
			if (!controller.signal.aborted) updateOperator(null);
		} finally {
			if (operatorRequest === controller) {
				operatorRequest = undefined;
				operatorBusy = false;
			}
		}
	}

	async function waitForRefresh(ms: number, signal: AbortSignal) {
		if (ms <= 0 || signal.aborted) return;
		await new Promise<void>((resolve) => {
			const finish = () => {
				window.clearTimeout(timer);
				signal.removeEventListener('abort', finish);
				resolve();
			};
			const timer = window.setTimeout(finish, ms);
			signal.addEventListener('abort', finish, { once: true });
		});
	}

	async function workspaceChange(after: string | undefined, signal: AbortSignal): Promise<string> {
		const query = after ? '?' + new URLSearchParams({ after }) : '';
		const read = () => fetch('/api/operations/changes' + query, {
			cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)])
		});
		// Keep one parked request per browser origin so other tabs retain connections for their actions.
		const response = after && navigator.locks
			? await navigator.locks.request('daleel-operations-watch', { ifAvailable: true }, (lock) => lock ? read() : null)
			: await read();
		if (!response) throw new Error('Another Operations tab is waiting for updates.');
		if (!response.ok) {
			if (!signal.aborted && (response.status === 401 || response.status === 403)) updateOperator(null);
			throw new Error('Operations change notifications are unavailable.');
		}
		const hint: unknown = await response.json();
		if (!hint || typeof hint !== 'object' || !('revision' in hint) || Object.keys(hint).length !== 1 ||
			!isOperationsWorkspaceRevision(hint.revision)) throw new Error('Daleel returned an invalid change notification.');
		return hint.revision;
	}

	async function followWorkspace(mode: LiveUpdateMode, signal: AbortSignal, refreshNow: boolean) {
		if (mode === 'poll' && refreshNow) await refreshLiveSnapshot(signal);
		let revision: string | undefined;
		let retryWatchAt = 0;
		let lastRefresh = -Infinity;
		while (!signal.aborted) {
			if (mode === 'poll' || performance.now() < retryWatchAt) {
				await waitForRefresh(mode === 'poll' ? otherViewRefreshMs : fallbackRefreshMs, signal);
				if (await refreshLiveSnapshot(signal)) lastRefresh = performance.now();
				continue;
			}
			try {
				let nextRevision = await workspaceChange(revision, signal);
				const sinceRefresh = performance.now() - lastRefresh;
				if (nextRevision === revision && sinceRefresh < workspaceRecheckMs) continue;
				if (sinceRefresh < changeRefreshMinMs) {
					await waitForRefresh(changeRefreshMinMs - sinceRefresh, signal);
					if (signal.aborted) return;
					// Read the newest hint before loading data so writes during the load still trigger a follow-up.
					nextRevision = await workspaceChange(undefined, signal);
				}
				if (await refreshLiveSnapshot(signal)) {
					revision = nextRevision;
					lastRefresh = performance.now();
				} else {
					retryWatchAt = performance.now() + watchRetryMs;
				}
			} catch {
				retryWatchAt = performance.now() + watchRetryMs;
			}
		}
	}

	$effect(() => {
		const mode = liveUpdateMode;
		untrack(() => restartLiveUpdates?.(mode));
	});

	onMount(() => {
		let updates: AbortController | undefined;
		const restart = (mode: LiveUpdateMode | null, refreshNow = false) => {
			updates?.abort();
			if (mode === null || document.hidden) return;
			updates = new AbortController();
			void followWorkspace(mode, updates.signal, refreshNow);
		};
		restartLiveUpdates = restart;
		restart(liveUpdateMode);
		lastOperatorRead = performance.now();
		const operatorTimer = window.setInterval(() => {
			if (liveUpdateMode && !document.hidden && performance.now() - lastOperatorRead >= 11_000) void refreshOperator();
		}, 2_000);
		const reviewTimer = window.setInterval(() => { if (!document.hidden) reviewClock = Date.now(); }, 4_000);
		const workspaceVisible = () => {
			if (document.hidden) {
				restart(null);
				return;
			}
			reviewClock = Date.now();
			if (snapshot?.mode === 'testnet') restart(liveUpdateMode, true);
			else if (snapshot) void refreshOperator();
		};
		document.addEventListener('visibilitychange', workspaceVisible);
		return () => {
			restartLiveUpdates = undefined;
			updates?.abort();
			window.clearInterval(operatorTimer);
			window.clearInterval(reviewTimer);
			document.removeEventListener('visibilitychange', workspaceVisible);
			liveRequest?.abort();
			queueRequest?.abort();
			fleetRequest?.abort();
			activityRequest?.abort();
			jobHistoryRequest?.abort();
			canaryJobRequest?.abort();
			operatorRequest?.abort();
		};
	});

	async function openModal(kind: DialogView, trigger?: HTMLElement) {
		if (busy || !permitsDialog(kind)) return;
		const alreadyOpen = dialog?.open;
		if (!alreadyOpen) dialogTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
		reviewClock = Date.now();
		modalError = '';
		formName = '';
		formPolicy = '';
		formSecret = '';
		formEndpointOrigin = '';
		formEndpointError = '';
		formContract = null;
		formRequestId = kind.kind === 'enqueue' ? `job-${globalThis.crypto.randomUUID().slice(0, 12)}` : '';
		formSubject = kind.kind === 'enqueue' && kind.practice ? `Synthetic job ${practiceJobs + 1}` : '';
		formPayload = kind.kind === 'enqueue' && kind.practice ? JSON.stringify(sampleIntakePayload(kind.route.intakeContract), null, 2) : '';
		formPayloadError = '';
		formNote = '';
		formReceipt = '';
		formResolution = 'completed';
		formReconciliationMethod = 'signed';
		resetReceiptFile();
		formConfirm = false;
		modal = kind;
		await tick();
		if (!alreadyOpen) dialog?.showModal();
		if (alreadyOpen || kind.kind === 'release' || kind.kind === 'drain-route' || kind.kind === 'retire-route' ||
			kind.kind === 'stage-successor-endpoint' || kind.kind === 'cancel-successor-endpoint') {
			dialogHeading?.focus({ preventScroll: true });
			dialog?.scrollTo({ top: 0 });
		}
	}

	async function clearModal() {
		const trigger = dialogTrigger;
		dialogTrigger = null;
		modal = null;
		formSecret = '';
		formEndpointOrigin = '';
		formEndpointError = '';
		formPolicy = '';
		formPayload = '';
		formPayloadError = '';
		formContract = null;
		resetReceiptFile();
		jobHistoryRequest?.abort();
		jobHistoryRequest = undefined;
		jobHistory = undefined;
		jobHistoryBusy = false;
		jobHistoryError = '';
		await tick();
		if (modal || dialog?.open) return;
		if (trigger?.isConnected && trigger !== document.body && !trigger.matches(':disabled') && trigger.getClientRects().length) {
			trigger.focus();
		} else (queueHeading ?? workspaceHeading)?.focus();
	}

	async function rejectJobBody(message: string) {
		formPayloadError = message;
		await tick();
		jobPayloadField?.focus();
	}

	async function confirmCloseJob(job: OpsJob) {
		if (!canResolve) return;
		formNote = '';
		formConfirm = false;
		modalError = '';
		modal = { kind: 'close', job };
		await tick();
		closeReason?.focus();
	}

	async function perform(action: OpsAction | 'refresh', fromModal = false): Promise<boolean> {
		if (busy) return false;
		if (action !== 'refresh' && !allowedActions.has(actionPermission(action))) {
			const message = 'Your current operator permissions do not allow this action.';
			if (fromModal) modalError = message;
			else error = message;
			return false;
		}
		if (action !== 'refresh' && action.type === 'release') {
			const destination = snapshot?.routes.find((item) => item.id === action.routeId);
			const blocked = twoPersonReleaseBlock(destination, operator?.id);
			const waitingForEndpoint = destination?.pendingSuccessorEndpoint && destination.review?.status === 'held';
			const reviewed = modal?.kind === 'release' ? modal.route.successorCanary : undefined;
			const canary = destination?.successorCanary;
			const canaryIssue = fromModal && canary?.approvalEventId !== reviewed?.approvalEventId
				? 'The approval changed. Close this dialog and review the selection again.' : canaryReleaseProblem(canary, action.jobIds);
			const message = blocked ? releaseBlockText(blocked) : waitingForEndpoint
				? 'Review and approve the successor endpoint before releasing jobs.' : routeReleaseHold(destination) ?? canaryIssue;
			if (message) {
				if (fromModal) modalError = message;
				else error = message;
				return false;
			}
		}
		const previousRoute = route?.id;
		snapshotVersion++;
		liveRequest?.abort();
		const refresh = action === 'refresh';
		busy = refresh ? 'refresh' : action.type;
		error = '';
		notice = '';
		modalError = '';
		try {
			const response = await fetch('/api/operations', {
				method: refresh ? 'GET' : 'POST',
				headers: refresh ? undefined : { 'content-type': 'application/json' },
				body: refresh ? undefined : JSON.stringify(action),
				cache: 'no-store'
			});
			const payload: unknown = await response.json();
			if (!response.ok) {
				if (fromModal && !refresh && action.type === 'enqueue' && response.status === 422) {
					await rejectJobBody('Daleel rejected this payload. Use the fields, types, and limits in the buyer’s intake contract.');
					return false;
				}
				if (!refresh && response.status === 403) {
					updateOperator(null);
					void refreshOperator();
				}
				const message = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
					? payload.error : 'Daleel could not complete that action.';
				throw new Error(message);
			}
			if (refresh && isOpsSnapshot(payload)) {
				replaceSnapshot(payload);
				await refreshOperator();
				if (view === 'overview') await loadFleet();
				else notice = 'Workspace refreshed.';
			} else if (!refresh && isOpsActionResult(payload)) {
				if ((action.type === 'drain-route' || action.type === 'retire-route') && action.routeId === previousRoute) {
					routeId = previousRoute;
					if (view === 'queue') void moveWorkspace({ view, routeId: previousRoute, filter }, false, true);
				}
				replaceSnapshot(payload.snapshot);
				activityDirty = true;
				fleetDirty = true;
				notice = payload.message;
				if (action.type === 'connect') chooseRoute(action.policy.routeId);
				if (action.type === 'release') {
					const canary = payload.snapshot.routes.find((item) => item.id === action.routeId)?.successorCanary;
					const retryJobId = canary?.phase === 'retry_pre_send' ? canary.jobId : undefined;
					selected = selected.filter((job) => !action.jobIds.includes(job.id) || job.id === retryJobId);
				}
				if (action.type === 'resolve') selected = selected.filter((job) => job.id !== action.jobId);
				if (action.type === 'retire-route' && action.routeId === previousRoute) selected = [];
			} else {
				throw new Error('Daleel returned an invalid response.');
			}
			if (route && route.id === previousRoute && view === 'queue') void loadJobs(route.id, filter);
			else queueDirty = true;
			return true;
		} catch (failure) {
			const message = failure instanceof Error ? failure.message : 'The console could not reach Daleel.';
			if (action !== 'refresh' && action.type === 'observe' && !authorityCheckFailedRoutes.includes(action.routeId)) {
				authorityCheckFailedRoutes = [...authorityCheckFailedRoutes, action.routeId];
			}
			if (fromModal) modalError = message;
			else error = message;
			return false;
		} finally {
			busy = null;
		}
	}

	function parseJson(value: string, name: string): unknown {
		try { return JSON.parse(value); }
		catch { throw new Error(`${name} must be valid JSON.`); }
	}

	function readPolicy(value: string): RoutePolicy {
		const input = parseJson(value, 'Route policy');
		const policy = input && typeof input === 'object' && 'policy' in input ? input.policy : input;
		if (!policy || typeof policy !== 'object' || !('routeId' in policy) || typeof policy.routeId !== 'string') {
			throw new Error('Paste the route policy from your supplier’s connection file.');
		}
		return policy as RoutePolicy;
	}

	async function submitModal(event: SubmitEvent) {
		event.preventDefault();
		if (!modal || busy || modal.kind === 'source-setup') return;
		let action: OpsAction;
		try {
			switch (modal.kind) {
				case 'connect':
					if (formContract && !isOpsIntakeContract(formContract)) throw new Error('Use 1 to 64 unique field names starting with a letter. String limits must be between 1 and 1024 bytes.');
					action = { type: 'connect', name: formName.trim(), policy: readPolicy(formPolicy), supplierToken: formSecret.trim(),
						...(formContract ? { intakeContract: formContract } : {}) };
					break;
				case 'enqueue': {
					formPayloadError = '';
					let payload: unknown;
					try { payload = parseJson(formPayload, 'Job body'); }
					catch { await rejectJobBody('Enter a valid JSON job body.'); return; }
					const issue = modal.route.intakeContract && intakePayloadIssue(modal.route.intakeContract, payload);
					if (issue) { await rejectJobBody(issue); return; }
					action = { type: 'enqueue', routeId: modal.route.id, requestId: formRequestId.trim(), subject: formSubject.trim(), payload };
					break;
				}
				case 'stage-successor-endpoint': {
					const reviewed = modal.route;
					const supplierToken = formSecret.trim();
					formSecret = '';
					const current = snapshot?.routes.find((item) => item.id === reviewed.id);
					if (!current?.review || current.review.id !== reviewed.review?.id || !mayStageEndpoint(current, Date.now())) {
						throw new Error('Check authority and open a fresh review before staging an endpoint.');
					}
					let origin: string;
					try {
						origin = parseSuccessorOrigin(formEndpointOrigin, snapshot?.mode === 'fixture');
						if (origin === activeOpsSupplierOrigin(current)) throw new Error('This supplier origin is already active.');
					} catch (failure) {
						formEndpointError = failure instanceof Error ? failure.message : 'Enter the successor supplier origin.';
						await tick();
						endpointOriginField?.focus();
						return;
					}
					action = { type: 'stage-successor-endpoint', routeId: current.id, reviewId: current.review.id,
						origin, supplierToken, note: formNote.trim() };
					break;
				}
				case 'cancel-successor-endpoint': {
					const reviewed = modal.route;
					const id = reviewed.pendingSuccessorEndpoint?.id;
					const current = snapshot?.routes.find((item) => item.id === reviewed.id);
					if (!id || current?.pendingSuccessorEndpoint?.id !== id) throw new Error('The staged endpoint changed. Refresh the route before discarding it.');
					action = { type: 'cancel-successor-endpoint', routeId: modal.route.id, successorEndpointId: id, note: formNote.trim() };
					break;
				}
				case 'approve': {
					const reviewed = modal.route;
					if (!reviewed.review?.id || !formConfirm) throw new Error('Confirm the supplier binding before approving.');
					const latest = snapshot?.routes.find((item) => item.id === reviewed.id);
					const candidateId = reviewed.pendingSuccessorEndpoint?.id;
					if (!latest || latest.review?.id !== reviewed.review.id || latest.pendingSuccessorEndpoint?.id !== candidateId || !mayReview(latest, Date.now())) {
						throw new Error('The review changed or expired. Check authority and open it again.');
					}
					if (candidateId && successorEndpointStatus(latest, Date.now()) !== 'ready') throw new Error('Ask an administrator to discard the expired or stale staged endpoint before approving.');
					action = { type: 'approve', routeId: reviewed.id, reviewId: reviewed.review.id, note: formNote.trim(),
						...(candidateId ? { successorEndpointId: candidateId } : {}) };
					break;
				}
				case 'pause':
					action = { type: 'pause', routeId: modal.route.id, paused: !modal.route.paused, note: formNote.trim() };
					break;
				case 'drain-route':
				case 'retire-route':
					if (!formNote.trim() || (modal.kind === 'retire-route' && !formConfirm)) {
						throw new Error('Enter a reason and confirm the lifecycle change.');
					}
					action = { type: modal.kind, routeId: modal.route.id, note: formNote.trim() };
					break;
				case 'release':
					action = { type: 'release', routeId: modal.route.id, jobIds: modal.jobs.map((job) => job.id) };
					break;
				case 'close':
					if (!selectedModalJob || !eligible(selectedModalJob) || !formConfirm || !formNote.trim()) {
						throw new Error('Enter a reason and confirm that this job should close without sending.');
					}
					action = { type: 'resolve', jobId: modal.job.id, resolution: 'closed', note: formNote.trim() };
					break;
				case 'job':
					if (routeRetired || selectedModalJob?.status !== 'uncertain') return;
					if (signedReconciliation) {
						if (receiptReading || !isCompactSupplierReceipt(signedReceipt)) throw new Error('Choose a signed supplier receipt file before verifying.');
						action = { type: 'reconcile', jobId: modal.job.id, signedReceipt };
						break;
					}
					if (!formConfirm) throw new Error('Confirm that you verified the delivery with the supplier.');
					action = { type: 'resolve', jobId: modal.job.id, resolution: formResolution, note: formNote.trim(),
						...(formResolution === 'completed' ? { receiptId: formReceipt.trim() } : {}) };
					break;
			}
		} catch (failure) {
			modalError = failure instanceof Error ? failure.message : 'Check the form before continuing.';
			return;
		}
		if (await perform(action, true)) {
			if (action.type === 'stage-successor-endpoint' || action.type === 'cancel-successor-endpoint') {
				const updated = snapshot?.routes.find((item) => item.id === action.routeId);
				if (updated && allowedActions.has('approve') && mayReview(updated, Date.now())) {
					await openModal({ kind: 'approve', route: updated });
					return;
				}
			}
			dialog?.close();
		}
	}

	function previousOperator(item: OpsRoute) {
		return item.policy.reviewedApproval ?? item.policy.enrollment;
	}

	function releaseBlockText(block: 'named-review' | 'different-operator') {
		return block === 'named-review'
			? 'This approval needs a named review. Check authority and approve the binding again before releasing any work.'
			: 'You approved this binding. A different named operator must release work under this approval.';
	}

	function mayReview(item: OpsRoute, now = reviewClock): boolean {
		const invalid = ['CHAIN_STATE_UNAVAILABLE', 'CHAIN_HISTORY_UNVERIFIED', 'CHAIN_HISTORY_CATCHING_UP', 'ROUTE_UNAVAILABLE', 'CHAIN_STATE_STALE', 'ENROLLMENT_UNVERIFIED'];
		return Boolean(item.lifecycle !== 'retired' && !liveRefreshFailed && !authorityCheckFailedRoutes.includes(item.id) && item.review?.keyHex && item.review.status === 'held' &&
			now - item.review.observedAt < 10 * 60 * 1000 && !invalid.includes(item.review.reason ?? ''));
	}

	function mayStageEndpoint(item: OpsRoute, now = reviewClock): boolean {
		return mayReview(item, now) && observedOwnershipTransfer(item) && !item.pendingSuccessorEndpoint;
	}

	function alertLine(item: OpsRoute): string {
		if (item.paused) return 'The route is paused. Jobs stay queued until an operator resumes it.';
		const hold = routeReleaseHold(item);
		if (hold) return hold;
		if (item.review?.status === 'ready') return 'Release checks the owner and runtime key again before sending any selected job.';
		return describeReason(item.review?.reason);
	}

	function routeReleaseHold(item: OpsRoute | undefined): string | null {
		if (!item) return null;
		if (item.queueHold) return describeReason(item.queueHold.reason);
		if (item.paused) return describeReason('LOCAL_RELEASE_PAUSED');
		return authorityCheckFailedRoutes.includes(item.id) ? 'The last authority check failed. Refresh the workspace to read the current release state.' : null;
	}
</script>

<svelte:head>
	<title>Daleel — Customer operations</title>
	<meta name="description" content="Connect supplier routes, queue work, review a handover, and release approved jobs with Daleel." />
	<meta name="theme-color" content="#1b332b" />
</svelte:head>

<div class="ops">
	<a href="#ops-main" class="skip-link">Skip to operations</a>
	<aside class="ops-rail">
		<a class="ops-brand" href="/operations" aria-label="Daleel operations home">
			<img class="brand-mark" src={asset('daleel-icon.svg')} alt="" /><span>Daleel</span>
		</a>
		<nav aria-label="Operations" class:overview-nav={visibleViews.length > 3}>
			{#each visibleViews as item (item.id)}
				<button class="ops-nav-button" type="button" aria-current={view === item.id ? 'page' : undefined} onclick={() => openView(item.id)}>
					<Icon name={item.icon} size={16} /> {item.label}
				</button>
			{/each}
		</nav>
		<div class="ops-rail-foot">
			{#if !data.proxyMode}<a href="https://github.com/malawadd/daleel/blob/main/docs/operations-successor-endpoint.md#testnet-rehearsal" target="_blank" rel="noreferrer"><Icon name="trail" size={14} /> Testnet evidence</a>{/if}
			<a href="https://github.com/malawadd/daleel#integrate" target="_blank" rel="noreferrer"><Icon name="external" size={14} /> Integration guide</a>
		</div>
	</aside>

	<main class="ops-main" id="ops-main" tabindex="-1">
		<div class="ops-top">
			<div class="ops-breadcrumb">Operations <Icon name="chevron" size={11} /> <strong>{visibleView}</strong></div>
			<div class="ops-top-tools">
				{#if operator && operator.id !== 'legacy'}
					<span class="ops-operator" title={operator.id}><strong>{operator.id}</strong><span>{operatorRoleLabels[operator.role]}</span></span>
				{/if}
				{#if snapshot}
					<span class="ops-mode" class:fixture={snapshot.mode === 'fixture'}><i aria-hidden="true"></i>{snapshot.mode === 'fixture' ? 'Local fixture' : 'Concordium Testnet'}</span>
				{:else}<span class="ops-mode offline"><i aria-hidden="true"></i>Service offline</span>{/if}
			</div>
		</div>

		<div class="ops-content" aria-busy={busy !== null}>
			<header class="ops-heading">
				<div>
					<h1 bind:this={workspaceHeading} tabindex="-1">{view === 'overview' ? 'Operations overview' : visibleView}</h1>
					{#if view === 'overview'}<p>Find supplier routes that need attention and open the affected jobs.</p>
					{:else if view === 'queue'}<p>Review work and release it to an authorized supplier.</p>
					{:else if view === 'routes'}<p>Connect suppliers and review control of each agent.</p>
					{:else}<p>Inspect the decisions and receipts recorded by Daleel.</p>{/if}
				</div>
				<div class="ops-actions">
					{#if snapshot && view === 'overview'}
						<button class="ops-button" type="button" disabled={busy !== null || fleetBusy} onclick={() => perform('refresh')}><Icon name="refresh" size={15} /> {busy || fleetBusy ? 'Refreshing…' : 'Refresh overview'}</button>
					{:else if snapshot && view === 'queue' && route}
						<div class="ops-route-picker"><label for="ops-route-select">Supplier route</label><select id="ops-route-select" value={route.id} onchange={(event) => chooseQueueRoute(event.currentTarget.value)}>
							{#each snapshot.routes as entry (entry.id)}<option value={entry.id}>{routeChoice(entry)}</option>{/each}
						</select></div>
						{#if allowedActions.has('observe')}<button class="ops-button" type="button" disabled={busy !== null || routeRetired} onclick={() => perform({ type: 'observe', routeId: route.id })}><Icon name="refresh" size={15} /> {busy === 'observe' ? 'Checking…' : 'Check authority'}</button>{/if}
						{#if allowedActions.has('enqueue')}<button class="ops-button" class:primary={!routeDraining && !routeRetired} type="button" disabled={busy !== null || routeDraining || routeRetired} onclick={() => openModal({ kind: 'enqueue', route })}><Icon name="plus" size={16} /> Queue job</button>{/if}
					{:else if snapshot && allowedActions.has('connect') && (view === 'routes' || (view === 'queue' && !route))}
						<button class="ops-button primary" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'connect' })}><Icon name="plus" size={16} /> Connect supplier</button>
					{/if}
				</div>
			</header>

			{#if error}<div class="ops-alert is-error" role="alert"><div class="ops-alert-copy"><Icon name="review" /><p>{error}</p></div></div>{/if}
			{#if liveRefreshFailed}<div class="ops-alert is-hold" role="status"><div class="ops-alert-copy"><Icon name="refresh" size={16} /><p>Live refresh stalled. Check authority before reviewing a handover.</p></div><button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => perform('refresh')}>Refresh workspace</button></div>{/if}
			{#if snapshot && !operator}
				<div class="ops-alert is-hold" role="status"><div class="ops-alert-copy"><Icon name="shield" size={16} /><p>{operatorBusy ? 'Checking operator permissions…' : 'Operator permissions are unavailable. The workspace is read-only.'}</p></div>
					<button class="ops-button tiny" type="button" disabled={operatorBusy} onclick={refreshOperator}>Check permissions</button>
				</div>
			{/if}
			{#if notice}<div class="ops-alert" role="status"><div class="ops-alert-copy"><Icon name="check" /><p>{notice}</p></div></div>{/if}

			{#if !snapshot}
				<section class="ops-panel ops-empty" aria-label="Service status">
					<span><Icon name="routes" /></span><strong>Operations service unavailable</strong>
					<p>{data.offlineMessage ?? 'Start the local Daleel operations service.'}</p>
					{#if !data.proxyMode}<p>For local practice, run <code>npm run operations:console</code> from the repository root and open the printed URL. <a class="ops-link" href="https://github.com/malawadd/daleel/blob/main/docs/operations.md#run-the-local-workflow" target="_blank" rel="noreferrer">Setup instructions</a></p>{/if}
					<button class="ops-button" type="button" disabled={busy !== null} onclick={() => perform('refresh')}><Icon name="refresh" size={14} /> {busy === 'refresh' ? 'Connecting…' : 'Try again'}</button>
				</section>
			{:else if view === 'overview'}
				<FleetOverview routes={snapshot.routes} summary={fleet} busy={fleetBusy} failure={fleetError} openQueue={openRouteQueue} />
			{:else if view === 'queue'}
				{#if route}
					{@const status = routeState(route)}
					{@const authorityUnavailable = !route.paused && (authorityCheckFailed || (queueHold && !route.review))}
					{@const practiceReviewReady = practiceStage === 'rebound' && allowedActions.has('approve') && mayReview(route)}
					{#if practiceStage}
						<section class="ops-alert ops-fixture" aria-labelledby="fixture-heading">
							<div class="ops-alert-copy">
								<Icon name="trail" size={20} />
								<div>
									<h2 id="fixture-heading" bind:this={practiceHeading} tabindex="-1">Practice a supplier handover</h2>
									<p>Simulated Concordium authority with real queue controls, proofs, and encrypted local delivery.</p>
									<p role="status">
										{#if practiceStage === 'original'}
											{practiceJobs >= 2 ? 'Simulate a transfer to hold the queued jobs at the buyer.' : routeDraining ? 'This route is draining. Practice with the jobs already in the queue.' : 'Queue two synthetic jobs, then simulate a transfer to hold both.'}
										{:else if practiceStage === 'transferred'}Ownership changed and the original key is detached. Attach the successor key to continue.
										{:else if route.policy.reviewedApproval && status === 'ready'}{canRelease ? 'Release one selected held job. Leave the other in the customer queue.' : 'A dispatcher can release one selected job under this approval.'}
										{:else}Review the successor’s owner and runtime key. Approval keeps the jobs in your queue.{/if}
									</p>
								</div>
							</div>
							<div class="ops-inline">
								{#if practiceStage === 'original' && practiceJobs < 2 && !routeDraining && allowedActions.has('enqueue')}
									<button class="ops-button tiny primary" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'enqueue', route, practice: true })}>Queue practice job <Icon name="plus" size={14} /></button>
								{/if}
								{#if practiceNext && allowedActions.has('fixture-advance')}
									<button class="ops-button tiny" class:primary={practiceStage === 'transferred' || practiceJobs >= 2 || routeDraining} type="button" bind:this={practiceNextButton} disabled={busy !== null} onclick={advancePractice}>{practiceNext} <Icon name="arrow" size={13} /></button>
								{:else if practiceReviewReady}
									<button class="ops-button tiny primary" type="button" bind:this={practiceNextButton} disabled={busy !== null} onclick={() => openModal({ kind: 'approve', route })}>Review handover <Icon name="arrow" size={13} /></button>
								{:else if route.policy.reviewedApproval && status === 'ready'}
									{#if canRelease}<a class="ops-button tiny primary" href="#queued-title">Go to jobs <Icon name="arrow" size={13} /></a>{/if}
									<button class="ops-button tiny" type="button" onclick={() => openRouteActivity(route)}>Handover evidence</button>
								{/if}
							</div>
						</section>
					{/if}
					{#if routeDraining || routeRetired}
						<section class="ops-alert" class:is-hold={routeDraining} class:is-retired={routeRetired} aria-labelledby="lifecycle-heading">
							<div class="ops-alert-copy">
								<Icon name={routeRetired ? 'log' : 'hold'} size={20} />
								<div>
									<h2 id="lifecycle-heading">{routeRetired ? 'Route retired' : 'Route draining'}</h2>
									{#if routeRetired}<p>Daleel removed the stored supplier token. The queue, receipts, and audit history remain available.</p>
									{:else}<p>New jobs are blocked. {openJobs === null ? 'Refresh jobs to check remaining work.' : openJobs === 0 ? 'All jobs are settled. The route can be retired.' : `${openJobs} open ${openJobs === 1 ? 'job remains' : 'jobs remain'}. Release, close, or reconcile this work before retiring.`}</p>{/if}
								</div>
							</div>
							<div class="ops-inline">
								{#if routeRetired}<button class="ops-button tiny" type="button" onclick={() => openRouteActivity(route)}>View route activity <Icon name="chevron" size={13} /></button>
								{:else}
									<button class="ops-button tiny" type="button" disabled={busy !== null || queueBusy} onclick={() => loadJobs(route.id, filter)}><Icon name="refresh" size={13} /> Refresh jobs</button>
									{#if allowedActions.has('retire-route')}<button class="ops-button o-warning" type="button" disabled={busy !== null || queueBusy || openJobs !== 0} onclick={(event) => reviewLifecycle('retire-route', route, event.currentTarget)}>Retire route</button>{/if}
								{/if}
							</div>
						</section>
					{/if}
					{#if !routeRetired}
					<div class="ops-alert" class:is-hold={authorityUnavailable || status !== 'ready' || releaseBlock === 'named-review'}>
						<div class="ops-alert-copy">
							<Icon name={!authorityUnavailable && status === 'ready' && releaseBlock !== 'named-review' ? 'shield' : 'review'} size={21} />
							<div><strong>{authorityUnavailable ? 'Authority unavailable' : releaseBlock === 'named-review' ? 'Named review required' : status === 'ready' ? (releaseBlock === 'different-operator' || (successorCanary && successorCanary.phase !== 'verified') ? 'Supplier binding is verified' : 'Dispatch is authorized') : status === 'paused' ? 'Dispatch paused' : 'Dispatch on hold'}</strong>
								{#if releaseBlock !== 'named-review' || (queueHold && queueHold.reason !== 'NAMED_HANDOVER_APPROVAL_REQUIRED') || authorityUnavailable}
									<p id="ops-route-hold-reason">{alertLine(route)}</p>
								{/if}
								{#if releaseBlock === 'named-review'}<p id="ops-two-person-hold">{releaseBlockText(releaseBlock)}</p>{/if}
								{#if queueHold && queueHold.remainingQueued > 0}<p role="status">{queueHold.remainingQueued.toLocaleString('en-US')} {queueHold.remainingQueued === 1 ? 'job still shows' : 'jobs still show'} as queued. Release is already blocked.</p>{/if}
								{#if status === 'held' && route.review?.reason === 'CHAIN_HISTORY_CATCHING_UP' && route.review.history}
									<p>Verified through block <strong class="ops-history-height">#{route.review.history.checkpoint.height}</strong> of <strong class="ops-history-height">#{route.review.history.target.height}</strong>.</p>
								{/if}
							</div>
						</div>
						{#if allowedActions.has('approve') && mayReview(route)}
							{#if !practiceReviewReady}<button class="ops-button o-warning" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'approve', route })}>Review handover <Icon name="arrow" size={14} /></button>{/if}
						{:else if allowedActions.has('stage-successor-endpoint') && mayStageEndpoint(route)}<button class="ops-button o-warning" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'stage-successor-endpoint', route })}>Stage successor endpoint</button>
						{:else if authorityCheckFailed && !liveRefreshFailed}<button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => perform('refresh')}>Refresh workspace</button>{/if}
					</div>
					{/if}

					<div class="ops-stats" aria-label="Jobs on the current route">
						{#each stats as stat (stat.id)}
							<div class="ops-stat">
								<dl><dt>{stat.id === 'queued' && activeReleaseHold ? 'Queued' : stat.label}</dt><dd>{counts?.[stat.id] ?? '—'}</dd></dl>
								<span aria-hidden="true" class:stat-held={stat.id === 'held'} class:stat-unsettled={stat.id === 'uncertain'}><Icon name={stat.icon} size={15} /></span>
							</div>
						{/each}
					</div>

					<div class="ops-grid">
						<section class="ops-panel" aria-labelledby="queued-title" aria-busy={queueBusy}>
							<div class="ops-panel-head">
								<div><h2 id="queued-title" bind:this={queueHeading} tabindex="-1">Jobs on {route.name}</h2><p>{route.policy.action} · Agent {route.policy.tokenId}</p></div>
								{#if canRelease}<button class="ops-button" class:primary={selected.length > 0 && !activeReleaseHold && !routeRetired && !releaseBlock && !endpointReleaseHold && !canaryProblem} type="button"
									disabled={busy !== null || queueBusy || selected.length === 0 || Boolean(activeReleaseHold) || routeRetired || Boolean(releaseBlock) || endpointReleaseHold || Boolean(canaryProblem)}
									aria-describedby={releaseBlock && !routeRetired ? 'ops-two-person-hold' : endpointReleaseHold && !routeRetired ? 'ops-endpoint-release-hold' : activeReleaseHold && !routeRetired ? 'ops-route-hold-reason' : successorCanary && successorCanary.phase !== 'verified' ? 'ops-canary-status' : undefined} onclick={(event) => reviewRelease(route, event.currentTarget)}>
									{canaryReleaseMode ? 'Review canary release' : `Release selected${selected.length > 0 ? ` (${selected.length})` : ''}`} <Icon name="arrow" size={14} />
								</button>{/if}
							</div>
							{#if releaseBlock === 'different-operator' && !routeRetired}
								<p id="ops-two-person-hold" class="ops-release-restriction" role="status">{releaseBlockText(releaseBlock)}</p>
							{/if}
							{#if endpointReleaseHold && !releaseBlock && !routeRetired}
								<p id="ops-endpoint-release-hold" class="ops-release-restriction" role="status">Jobs stay queued while the proposed supplier endpoint awaits handover approval.</p>
							{/if}
							{#if successorCanary}
								<SuccessorCanaryCard canary={successorCanary} canRetry={canRelease && !releaseBlock && !endpointReleaseHold && !activeReleaseHold}
									{canReconcile} busy={canaryJobBusy || busy !== null} error={canaryJobError} openJob={(retry) => openCanaryJob(route, retry)} />
							{/if}
							<div class="ops-filters">
								<div class="ops-filter-tabs" aria-label="Filter jobs by status">
									{#each filters as item (item.id)}
										{@const count = item.id === 'all' ? total : counts?.[item.id]}
										<button type="button" aria-pressed={filter === item.id} aria-label={count == null ? item.label : `${item.label}, ${count} ${count === 1 ? 'job' : 'jobs'}`} onclick={() => chooseFilter(item.id)}>{item.label}{#if count != null}<span class="ops-filter-count">{count}</span>{/if}</button>
									{/each}
								</div>
								<div class="ops-queue-searches">
									<label class="ops-search"><Icon name="search" size={14} /><input type="search" aria-label="Search loaded jobs" placeholder="Search loaded jobs" bind:value={search} /></label>
									{#key `${route.id}:${filter}`}<RequestIdLookup routeId={route.id} openJob={openJobFromLookup} />{/key}
								</div>
							</div>
							{#if showSelection && (visibleCandidates.length || selected.length)}
								<div class="ops-selection-bar" role="group" aria-label="Release selection">
									<p class="ops-count" bind:this={selectionSummary} tabindex="-1" aria-live="polite">
										{selected.length} of {selectionLimit} {canaryReleaseMode ? 'canary job selected' : 'selected on this route'}{outsideViewCount ? ` · ${outsideViewCount} outside this view` : ''}
									</p>
									<div class="ops-inline">
										{#if bulkCandidates.length}
											<button class="ops-button tiny" type="button" disabled={queueBusy || busy !== null} onclick={addVisibleJobs}>
												Select {bulkCandidates.length < visibleCandidates.length ? 'first ' : ''}{bulkCandidates.length} visible {bulkCandidates.length === 1 ? 'job' : 'jobs'}
											</button>
										{/if}
										{#if selected.length}<button class="ops-button tiny" type="button" disabled={busy !== null} onclick={clearSelection}>Clear selection</button>{/if}
									</div>
								</div>
							{/if}
							{#if visibleJobs.length}
								<div class="ops-scroll">
									<table class="ops-table" aria-label="Delivery queue">
											<thead><tr>
												{#if showSelection}<th scope="col" aria-label="Selection"></th>{/if}
											<th scope="col">Job</th><th scope="col">Status</th><th scope="col" class="ops-optional-col">Updated</th><th scope="col" class="ops-optional-col">Receipt</th>
										</tr></thead>
										<tbody>
											{#each visibleJobs as job (job.id)}
												{@const receipt = rowReceipt(job)}
												<tr data-selected={selectedIds.has(job.id)}>
													{#if showSelection}<td><input type="checkbox" aria-label={`Select ${job.subject}, request ID ${job.requestId}`} disabled={!selectableJob(job) || busy !== null || queueBusy || (selected.length >= selectionLimit && !selectedIds.has(job.id))} checked={selectedIds.has(job.id)} onchange={(event) => toggleJob(job, event.currentTarget.checked)} /></td>{/if}
													<td><button class="ops-job-title" type="button" onclick={() => openModal({ kind: 'job', job })}>{job.subject}</button><span class="ops-job-sub">{job.requestId}{#if job.id === successorCanary?.jobId} · Canary{/if}</span></td>
													<td><span class="ops-chip {job.status}"><i aria-hidden="true"></i>{jobLabels[job.status]}</span></td>
													<td class="ops-optional-col"><time class="ops-time" datetime={new Date(job.updatedAt).toISOString()}>{timeText(job.updatedAt)}</time></td>
													<td class="ops-optional-col">{#if receipt}<code title={receipt}>{shortened(receipt, 8, 4)}</code><span class="ops-receipt-source">{receiptSource(job)}</span>{:else}<span aria-label="No receipt">—</span>{/if}</td>
												</tr>
											{/each}
										</tbody>
									</table>
								</div>
							{:else if queueBusy}
								<div class="ops-empty" role="status"><span><Icon name="refresh" /></span><strong>Loading jobs…</strong></div>
							{:else if !queueError && queue}
								<div class="ops-empty"><span><Icon name="queue" /></span><strong>{total ? 'No matching jobs' : 'Queue is empty'}</strong>
								<p>{total ? queue.nextCursor && search.trim() ? 'Try another search term or load more jobs.' : 'Try a different status or search term.' : routeDraining || routeRetired || !allowedActions.has('enqueue') ? 'No jobs were recorded on this route.' : 'Add a job to this supplier route, then choose when to release it.'}</p>
									{#if search.trim() || filter !== 'all'}<button class="ops-button tiny" type="button" onclick={() => { search = ''; chooseFilter('all'); }}>Clear filters</button>{/if}
								</div>
							{/if}
							{#if queueError}<p class="ops-queue-error" role="alert">{queueError}</p>{/if}
							<div class="ops-panel-foot">
								<div class="ops-queue-summary" aria-live="polite">
									{#if queue}<span class="ops-count">{visibleJobs.length} of {summaryCount}{search.trim() ? ' loaded' : ''} {summaryCount === 1 ? 'job' : 'jobs'}</span>{/if}
								</div>
								{#if queueError}<button class="ops-button tiny" type="button" onclick={() => loadJobs(route.id, filter)}>Refresh jobs <Icon name="refresh" size={13} /></button>
								{:else if queue?.nextCursor}<button class="ops-button tiny" type="button" disabled={queueBusy || busy !== null} onclick={() => loadJobs(route.id, filter, queue?.nextCursor ?? undefined)}>{queueBusy ? 'Loading…' : 'Load more'} <Icon name="chevron" size={13} /></button>{/if}
							</div>
						</section>

						<aside class="ops-side" aria-label="Supplier authority">
							<section class="ops-panel ops-side-card" aria-labelledby="route-heading">
								<h2 id="route-heading">Route authority</h2>
								<dl>
									<div class="ops-kv"><dt>Authority</dt><dd><span class="ops-chip {authorityUnavailable ? 'unavailable' : status}"><i aria-hidden="true"></i>{authorityUnavailable ? 'Unavailable' : routeLabels[status]}</span></dd></div>
									<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(route)}</code></dd></div>
									<div class="ops-kv"><dt>Agent token</dt><dd><code>{route.policy.tokenId}</code></dd></div>
									<div class="ops-kv"><dt>Last checked</dt><dd>{timeText(route.review?.observedAt)}</dd></div>
									{#if route.twoPersonRelease && route.policy.reviewedApproval}
										<div class="ops-kv"><dt>Approving operator</dt><dd>{route.twoPersonRelease.approverId ?? 'Named review required'}</dd></div>
									{/if}
								</dl>
								{#if !routeRetired && route.twoPersonRelease?.approverId}<p class="ops-copy">A different named operator releases every job under this approval.</p>{/if}
								{#if route.pendingSuccessorEndpoint}
									<div class="ops-endpoint-side">
										<h3>Proposed endpoint</h3>
										<code>{route.pendingSuccessorEndpoint.origin}</code>
										<p class="ops-copy">{successorEndpointStatus(route, reviewClock) === 'expired' ? 'Candidate expired' : successorEndpointStatus(route, reviewClock) === 'stale' ? 'Candidate needs a fresh review' : 'Staged for handover approval'}</p>
										{#if !routeRetired && allowedActions.has('cancel-successor-endpoint')}<div class="ops-inline"><button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'cancel-successor-endpoint', route })}>Discard staged endpoint</button></div>{/if}
									</div>
								{/if}
								<div class="ops-inline">
									<button class="ops-button tiny" type="button" onclick={() => openModal({ kind: 'source-setup', route })}>Source setup</button>
									<button class="ops-button tiny" type="button" onclick={() => openView('routes')}>Manage routes <Icon name="chevron" size={13} /></button>
								</div>
							</section>
							<section class="ops-panel ops-side-card" aria-labelledby="binding-heading">
								<h2 id="binding-heading">Last observed binding</h2>
								{#if route.review}
									<dl>
										<div class="ops-kv"><dt>Owner</dt><dd><code title={route.review.owner}>{shortened(route.review.owner)}</code></dd></div>
										<div class="ops-kv"><dt>Runtime key</dt><dd>{#if route.review.keyHex}<code title={route.review.keyHex}>{shortened(route.review.keyHex)}</code>{:else}Detached{/if}</dd></div>
										<div class="ops-kv"><dt>Finalized block</dt><dd><code title={route.review.checkpoint.hash}>#{route.review.checkpoint.height}</code></dd></div>
									</dl>
								{:else}<p class="ops-copy">{authorityUnavailable ? 'No finalized supplier binding has been verified.' : 'Check authority to read the current owner and runtime key.'}</p>{/if}
								{#if route.policy.reviewedApproval && !(practiceStage === 'rebound' && status === 'ready')}<div class="ops-inline"><button class="ops-button tiny" type="button" onclick={() => openRouteActivity(route)}>Handover evidence <Icon name="chevron" size={13} /></button></div>{/if}
							</section>
						</aside>
					</div>
				{:else}
					<section class="ops-panel ops-empty" aria-label="No connected routes"><span><Icon name="routes" /></span><strong>{allowedActions.has('connect') ? 'Connect your first supplier' : 'No suppliers connected'}</strong>{#if allowedActions.has('connect')}<p>Add the supplier’s verified route policy and access token before queueing jobs.</p>{/if}</section>
				{/if}
			{:else if view === 'routes'}
				{#if snapshot.routes.length}
					<div class="ops-routes">
						{#each snapshot.routes as item (item.id)}
							{@const status = routeState(item)}
							<article class="ops-panel">
								<div class="ops-panel-head">
									<div class="ops-route-blurb"><span><Icon name="routes" size={15} /></span><div><h2>{item.name}</h2><p>{item.policy.action} · Agent {item.policy.tokenId}</p></div></div>
									<div class="ops-inline">
										{#if item.lifecycle === 'draining'}<span class="ops-chip draining"><i aria-hidden="true"></i>Draining</span>{/if}
										<span class="ops-chip {status}"><i aria-hidden="true"></i>{routeLabels[status]}</span>
									</div>
								</div>
								<dl class="ops-route-detail">
									<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(item)}</code></dd></div>
									{#if item.pendingSuccessorEndpoint}<div class="ops-kv"><dt>Proposed endpoint</dt><dd><code>{item.pendingSuccessorEndpoint.origin}</code></dd></div>{/if}
									<div class="ops-kv"><dt>Approved owner</dt><dd><code title={previousOperator(item).owner}>{shortened(previousOperator(item).owner)}</code></dd></div>
									<div class="ops-kv"><dt>Observed owner</dt><dd><code title={item.review?.owner}>{shortened(item.review?.owner)}</code></dd></div>
									{#if item.twoPersonRelease && item.policy.reviewedApproval}<div class="ops-kv"><dt>Approving operator</dt><dd>{item.twoPersonRelease.approverId ?? 'Named review required'}</dd></div>{/if}
									<div class="ops-kv"><dt>Last checked</dt><dd>{timeText(item.review?.observedAt)}</dd></div>
									<div class="ops-kv"><dt>Buyer intake</dt><dd>{item.intakeContract ? `${item.intakeContract.fields.length} declared ${item.intakeContract.fields.length === 1 ? 'field' : 'fields'}` : 'Any JSON'}</dd></div>
								</dl>
								<div class="ops-panel-foot">
									<div class="ops-inline">
										<button class="ops-button tiny" type="button" onclick={() => openRouteQueue(item)}>{item.lifecycle === 'retired' ? 'Browse queue history' : item.lifecycle === 'draining' ? 'Open work queue' : 'Open queue'} <Icon name="chevron" size={13} /></button>
										<button class="ops-button tiny" type="button" aria-label={`Source setup for ${item.name}`} onclick={() => openModal({ kind: 'source-setup', route: item })}>Source setup</button>
									</div>
									<div class="ops-inline">
										{#if item.lifecycle === 'retired'}
											<button class="ops-button tiny" type="button" onclick={() => openRouteActivity(item)}>View activity <Icon name="chevron" size={13} /></button>
										{:else}
										{#if allowedActions.has('observe')}<button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => perform({ type: 'observe', routeId: item.id })}>Check authority</button>{/if}
										{#if allowedActions.has('approve') && mayReview(item)}<button class="ops-button tiny o-warning" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'approve', route: item })}>Review handover</button>{/if}
										{#if allowedActions.has('cancel-successor-endpoint') && item.pendingSuccessorEndpoint}<button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'cancel-successor-endpoint', route: item })}>Discard staged endpoint</button>{/if}
										{#if allowedActions.has(item.paused ? 'resume' : 'pause')}<button class="ops-button tiny" type="button" disabled={busy !== null} onclick={() => openModal({ kind: 'pause', route: item })}>{item.paused ? 'Resume route' : 'Pause route'}</button>{/if}
										{#if item.lifecycle !== 'draining' && allowedActions.has('drain-route')}<button class="ops-button tiny o-warning" type="button" disabled={busy !== null} onclick={(event) => reviewLifecycle('drain-route', item, event.currentTarget)}>Drain route</button>{/if}
										{/if}
									</div>
								</div>
							</article>
						{/each}
					</div>
				{:else}<section class="ops-panel ops-empty"><span><Icon name="routes" /></span><strong>No suppliers connected</strong><p>Connect a supplier with an agreed route policy.</p></section>{/if}
			{:else}
				<div class="ops-activity">
				<section class="ops-panel" aria-labelledby="audit-heading" aria-busy={activityBusy}>
					<div class="ops-panel-head">
						<div><h2 id="audit-heading">Audit trail</h2><p>Newest events first</p></div>
						<button class="ops-button tiny" type="button" aria-disabled={activityBusy} onclick={() => { if (!activityBusy) void loadActivity(activityRouteId); }}><Icon name="refresh" size={13} /> Refresh activity</button>
					</div>
					<div class="ops-audit-controls">
						<div class="ops-route-picker"><label for="ops-activity-scope">Activity scope</label><select id="ops-activity-scope" value={activityRouteId} onchange={(event) => chooseActivityScope(event.currentTarget.value)}>
							<option value="">All suppliers</option>
							{#each snapshot.routes as entry (entry.id)}<option value={entry.id}>{entry.name}</option>{/each}
						</select></div>
						<p class="ops-count" bind:this={activityCount} tabindex="-1" role="status">
							{#if activityBusy}Loading activity…
							{:else if displayedActivity}{displayedActivity.events.length} {displayedActivity.events.length === 1 ? 'event' : 'events'} loaded{/if}
						</p>
					</div>
					{#if displayedActivity?.events.length}
						<AuditEvents events={displayedActivity.events} {routeNames} exportApprovals />
					{:else if displayedActivity && !activityBusy && !activityError}
						<div class="ops-empty"><span><Icon name="log" /></span><strong>No recorded activity{activityRouteId ? ' on this route' : ''}</strong></div>
					{/if}
					{#if activityError}<p class="ops-queue-error" role="alert">{activityError}</p>{/if}
					{#if displayedActivity?.events.length}
						<div class="ops-panel-foot">
							{#if displayedActivity.nextCursor}
								<button class="ops-button tiny" type="button" aria-disabled={activityBusy} onclick={() => { if (!activityBusy && displayedActivity?.nextCursor) void loadActivity(activityRouteId, displayedActivity.nextCursor); }}>
									{activityBusy ? 'Loading older events…' : 'Load older events'} <Icon name="chevron" size={13} />
								</button>
							{:else}<span class="ops-count">All recorded events loaded</span>{/if}
						</div>
					{/if}
					</section>
					<aside class="ops-side" aria-label="Evidence">
						{#if evidenceRoute}
							<section class="ops-panel ops-side-card" aria-labelledby="evidence-heading">
								<h2 id="evidence-heading">Handover evidence</h2>
								{#if activityRouteId}<p class="ops-copy">{evidenceRoute.name}</p>
								{:else}<div class="ops-select"><label for="ops-evidence-route">Evidence supplier</label><select id="ops-evidence-route" value={evidenceRoute.id} onchange={(event) => { evidenceRouteId = event.currentTarget.value; }}>
									{#each snapshot.routes as entry (entry.id)}<option value={entry.id}>{entry.name}</option>{/each}
								</select></div>{/if}
								{#if evidenceRoute.policy.reviewedApproval}
									<p class="ops-copy">Download the signed record of the latest approved handover for this route.</p>
									<div class="ops-inline">
										{#key evidenceRoute.id}<EvidenceDownload routeId={evidenceRoute.id} />{/key}
										<a class="ops-button tiny" href="/verify">Verify an export <Icon name="chevron" size={13} /></a>
									</div>
								{:else}<p class="ops-copy">Signed evidence becomes available after the first approved handover.</p>{/if}
							</section>
						{/if}
						{#if evidenceRoute}<section class="ops-panel ops-side-card"><h2>Delivery receipts</h2><p class="ops-copy">View receipts, decision IDs, and finalized blocks for {evidenceRoute.name}.</p><div class="ops-inline"><button class="ops-button tiny" type="button" onclick={() => openRouteQueue(evidenceRoute, 'delivered')}>Open delivered jobs <Icon name="chevron" size={13} /></button></div></section>{/if}
					</aside>
				</div>
			{/if}
		</div>
	</main>

	<dialog class="ops-dialog" bind:this={dialog} aria-labelledby="ops-dialog-heading" onclose={clearModal} oncancel={(event) => { if (busy) event.preventDefault(); }}>
		{#if modal}
			<form onsubmit={submitModal}>
				<header class="ops-dialog-head">
					<div>
					<h2 id="ops-dialog-heading" bind:this={dialogHeading} tabindex="-1">{modal.kind === 'pause' && modal.route.paused ? 'Resume route' : releaseModalCanary ? 'Review canary release' : dialogTitles[modal.kind]}</h2>
						{#if modal.kind === 'connect'}<p>Use the connection policy and token shared by the supplier.</p>
						{:else if modal.kind === 'enqueue'}<p>Queue a job for {modal.route.name}. The body is encrypted in local storage.</p>
						{:else if modal.kind === 'source-setup'}<p class="ops-source-route">{modal.route.name} · <code>{modal.route.id}</code></p>
						{:else if modal.kind === 'close'}<p>Daleel removes the stored job body and records the closure reason in the customer audit trail.</p>
						{:else if modal.kind === 'approve'}<p>Compare the approved and observed operator before changing this route.</p>
						{:else if modal.kind === 'stage-successor-endpoint'}<p>Job payloads stay in the customer queue until release. Approval verifies that the proposed endpoint controls the attached runtime key.</p>
						{:else if modal.kind === 'cancel-successor-endpoint'}<p>Discard the proposed endpoint for {modal.route.name} and record your reason.</p>
						{:else if modal.kind === 'release'}<p>{releaseModalCanary ? 'Daleel rechecks authority and sends only this job. More jobs require its verified signed receipt.' : 'Daleel rechecks authority before sending each selected job.'}</p>
						{:else if modal.kind === 'drain-route'}<p>{modal.route.name} will permanently stop accepting new jobs from the console and integrations. Existing jobs can still be released, closed, or reconciled.</p>
						{:else if modal.kind === 'retire-route'}<p>Daleel will remove the stored token for {modal.route.name}. Receipts, audit history, and any signed handover evidence remain available.</p>
						{:else if modal.kind === 'pause'}<p>{modal.route.name}. This action is recorded in the audit trail.</p>
						{:else if selectedModalJob}<p>{selectedModalJob.subject}</p>{/if}
					</div>
					<button class="ops-button icon-only" type="button" aria-label="Close dialog" disabled={busy !== null} onclick={() => dialog?.close()}><Icon name="close" size={16} /></button>
				</header>
				<div class="ops-dialog-body">
					{#if modal.kind === 'connect'}
						<label class="ops-field">Supplier name<input type="text" bind:value={formName} required maxlength="100" placeholder="Support triage" /></label>
						<label class="ops-field">Route policy JSON<textarea class="code-text" bind:value={formPolicy} required spellcheck={false} maxlength="28000" placeholder="Paste the supplier’s connection policy" ></textarea></label>
						<label class="ops-field">Supplier access token<input type="password" bind:value={formSecret} required minlength="16" maxlength="256" autocomplete="off" spellcheck={false} /><small>This token is stored encrypted and excluded from the console responses.</small></label>
						<IntakeContractEditor bind:contract={formContract} disabled={busy !== null} />
					{:else if modal.kind === 'enqueue'}
						<div class="ops-dialog-grid">
							<label class="ops-field">Job label<input type="text" bind:value={formSubject} required maxlength="160" placeholder="Support case #1042" /><small>Use a short case label without personal details.</small></label>
							<label class="ops-field">Request ID<input type="text" bind:value={formRequestId} required maxlength="128" pattern="[A-Za-z0-9._:\-]+" spellcheck={false} /><small>Reuse this ID when creating the same job again.</small></label>
						</div>
						{#if modal.route.intakeContract}
							<details class="ops-intake-details" open><summary>Accepted payload fields</summary><IntakeContractFields contract={modal.route.intakeContract} /></details>
						{/if}
						<div class="ops-field">
							<label for="ops-job-payload">Job body JSON</label>
							<textarea id="ops-job-payload" class="code-text" bind:this={jobPayloadField} bind:value={formPayload} required maxlength="65536" spellcheck={false}
								placeholder={modal.route.intakeContract ? '{}' : '{"caseId":"1042","message":"Customer requested a replacement"}'}
								aria-invalid={formPayloadError ? 'true' : undefined} aria-describedby={formPayloadError ? 'ops-payload-error' : undefined}
								oninput={() => { formPayloadError = ''; }} ></textarea>
							{#if formPayloadError}<p id="ops-payload-error" class="ops-field-error" role="alert">{formPayloadError}</p>{/if}
						</div>
					{:else if modal.kind === 'source-setup'}
						<SourceSetup route={modal.route} fixture={snapshot?.mode === 'fixture'} intakeOrigin={data.intakeOrigin} />
					{:else if modal.kind === 'stage-successor-endpoint' && modal.route.review}
						<div class="ops-item"><dl>
							<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(modal.route)}</code></dd></div>
							<div class="ops-kv"><dt>Finalized owner</dt><dd><code>{modal.route.review.owner}</code></dd></div>
							<div class="ops-kv"><dt>Attached runtime key</dt><dd><code>{modal.route.review.keyHex}</code></dd></div>
						</dl></div>
						<div class="ops-field">
							<label for="ops-successor-origin">Successor HTTPS origin</label>
							<input id="ops-successor-origin" type="url" bind:this={endpointOriginField} bind:value={formEndpointOrigin} required maxlength="2048" autocomplete="off" spellcheck={false}
								placeholder="https://supplier.example.com" aria-invalid={formEndpointError ? 'true' : undefined} oninput={() => { formEndpointError = ''; }}
								aria-describedby={formEndpointError ? 'ops-successor-origin-help ops-successor-origin-error' : 'ops-successor-origin-help'} />
							<small id="ops-successor-origin-help">Use an origin on this deployment’s supplier allowlist.{snapshot?.mode === 'fixture' ? ' This fixture also accepts loopback HTTP.' : ''}</small>
							{#if formEndpointError}<p id="ops-successor-origin-error" class="ops-field-error" role="alert">{formEndpointError}</p>{/if}
						</div>
						<div class="ops-field"><label for="ops-successor-token">Successor access token</label><input id="ops-successor-token" type="password" bind:value={formSecret} required minlength="16" maxlength="256" autocomplete="off" spellcheck={false} aria-describedby="ops-successor-token-help" /><small id="ops-successor-token-help">The console clears this field when you submit.</small></div>
						<label class="ops-field">Reason<textarea bind:value={formNote} required maxlength="280" placeholder="Why should this supplier endpoint change?" ></textarea></label>
						{#if !mayStageEndpoint(modal.route)}<p class="ops-endpoint-caution" role="status">Check authority and open a fresh review before staging.</p>{/if}
					{:else if modal.kind === 'cancel-successor-endpoint' && modal.route.pendingSuccessorEndpoint}
						<div class="ops-item"><dl>
							<div class="ops-kv"><dt>Proposed endpoint</dt><dd><code>{modal.route.pendingSuccessorEndpoint.origin}</code></dd></div>
							<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(modal.route)}</code></dd></div>
						</dl></div>
						<label class="ops-field">Reason<textarea bind:value={formNote} required maxlength="280" placeholder="Why should this staged endpoint be discarded?" ></textarea></label>
					{:else if modal.kind === 'approve' && modal.route.review}
						{@const review = modal.route.review}
						{@const old = previousOperator(modal.route)}
						<div class="ops-compare">
							<div><h3>Previously approved</h3><dl><div class="ops-kv"><dt>Owner</dt><dd><code>{old.owner}</code></dd></div><div class="ops-kv"><dt>Runtime key</dt><dd><code>{old.keyHex}</code></dd></div></dl></div>
							<div><h3>Observed on finalized chain</h3><dl><div class="ops-kv"><dt>Owner</dt><dd><code>{review.owner}</code></dd></div><div class="ops-kv"><dt>Runtime key</dt><dd><code>{review.keyHex ?? 'Detached'}</code></dd></div></dl></div>
						</div>
						<SuccessorEndpointReview route={modal.route} now={reviewClock}
							stageAvailable={allowedActions.has('stage-successor-endpoint') && mayStageEndpoint(modal.route)}
							cancelAvailable={allowedActions.has('cancel-successor-endpoint')} busy={busy !== null}
							stage={() => { if (modal?.kind === 'approve') void openModal({ kind: 'stage-successor-endpoint', route: modal.route }); }}
							cancel={() => { if (modal?.kind === 'approve') void openModal({ kind: 'cancel-successor-endpoint', route: modal.route }); }} />
						{#if approvalExpired && (activeApprovalStatus === null || activeApprovalStatus === 'ready')}<p class="ops-endpoint-caution" role="status">Check authority and open a fresh review before approving.</p>{/if}
						<div class="ops-item"><dl><div class="ops-kv"><dt>Allowed action</dt><dd><code>{modal.route.policy.action}</code></dd></div><div class="ops-kv"><dt>Finalized checkpoint</dt><dd><code title={review.checkpoint.hash}>#{review.checkpoint.height} · {shortened(review.checkpoint.hash)}</code></dd></div></dl></div>
						{#if modal.route.twoPersonRelease}
							<section class="ops-item ops-two-person-review" aria-labelledby="ops-two-person-review-title">
								<h3 id="ops-two-person-review-title">Two-person handover</h3>
								{#if modal.route.policy.reviewedApproval}<p class="ops-copy">Previous approving operator <strong>{modal.route.twoPersonRelease.approverId ?? 'No named approver'}</strong></p>{/if}
								<p class="ops-copy">{operator?.id ? `${operator.id} will be recorded as the approver. ` : ''}A different named operator must release held and new jobs under this approval.</p>
							</section>
						{/if}
						<section class="ops-review-intake" aria-labelledby="ops-review-intake-title">
							<h3 id="ops-review-intake-title">Buyer intake scope</h3>
							{#if modal.route.intakeContract}<IntakeContractFields contract={modal.route.intakeContract} digest={review.intakeContractDigest ?? modal.route.intakeContractDigest} />
							{:else}<p class="ops-copy">This route accepts any JSON payload.</p>{/if}
						</section>
						<label class="ops-field">Approval note<textarea bind:value={formNote} required maxlength="280" placeholder="Record how you verified the successor." ></textarea></label>
						<label class="ops-confirm"><input type="checkbox" bind:checked={formConfirm} required />
							{modal.route.pendingSuccessorEndpoint ? 'I verified this operator, runtime key, and proposed endpoint. Approve this exact supplier binding.' : 'I verified this operator and runtime key. Approve this binding for the specified action.'}
						</label>
					{:else if modal.kind === 'pause'}
						<label class="ops-field">Reason<textarea bind:value={formNote} required maxlength="280" placeholder={modal.route.paused ? 'Why should the queue resume?' : 'Why should this route pause?'} ></textarea></label>
					{:else if modal.kind === 'drain-route' || modal.kind === 'retire-route'}
						<label class="ops-field">{modal.kind === 'drain-route' ? 'Drain reason' : 'Retirement reason'}<textarea bind:value={formNote} required maxlength="280" placeholder={modal.kind === 'drain-route' ? 'Why should this supplier stop accepting work?' : 'Why should this supplier route retire?'} ></textarea></label>
						{#if modal.kind === 'retire-route'}<label class="ops-confirm"><input type="checkbox" bind:checked={formConfirm} required /> I confirm that this route should be retired.</label>{/if}
					{:else if modal.kind === 'release'}
						<div class="ops-item"><dl>
							<div class="ops-kv"><dt>Supplier</dt><dd>{modal.route.name}</dd></div>
							<div class="ops-kv"><dt>Active endpoint</dt><dd><code>{activeOpsSupplierOrigin(modal.route)}</code></dd></div>
							<div class="ops-kv"><dt>Selected jobs</dt><dd>{modal.jobs.length}</dd></div>
							{#if modal.route.twoPersonRelease?.approverId}<div class="ops-kv"><dt>Approving operator</dt><dd>{modal.route.twoPersonRelease.approverId}</dd></div>{/if}
						</dl></div>
						{#if releaseModalBlock}<p class="ops-release-restriction" role="alert">{releaseBlockText(releaseModalBlock)}</p>{/if}
						{#if activeReleaseHold}<p class="ops-release-restriction" role="alert">{activeReleaseHold}</p>{/if}
						{#if releaseModalCanaryProblem}<p class="ops-release-restriction" role="alert">{releaseModalCanaryProblem}</p>{/if}
						<ol class="ops-release-list" aria-label="Jobs in this release">
							{#each modal.jobs as job (job.id)}
								<li>
									<div><strong>{job.subject}</strong><span>Request ID <code>{job.requestId}</code></span></div>
									{#if job.outsideView}<span class="ops-release-outside">Outside this view</span>{/if}
								</li>
							{/each}
						</ol>
					{:else if modal.kind === 'close' && selectedModalJob}
						<div class="ops-item"><dl>
							<div class="ops-kv"><dt>Job</dt><dd>{selectedModalJob.subject}</dd></div>
							<div class="ops-kv"><dt>Request ID</dt><dd><code>{selectedModalJob.requestId}</code></dd></div>
						</dl></div>
						{#if modalIsCanary && successorCanary?.phase === 'retry_pre_send'}<p class="ops-endpoint-caution" role="status">Closing this canary keeps wider release blocked for this approval.</p>{/if}
						<label class="ops-field">Closure reason<textarea bind:this={closeReason} bind:value={formNote} required maxlength="280" placeholder="Why should this request be closed?" ></textarea></label>
						<label class="ops-confirm"><input type="checkbox" bind:checked={formConfirm} required /> I confirm this job should close without sending it to the supplier.</label>
					{:else if modal.kind === 'job' && selectedModalJob}
						{@const job = selectedModalJob}
						{@const receipt = rowReceipt(job)}
						<div class="ops-item"><dl>
							<div class="ops-kv"><dt>Request ID</dt><dd><code>{job.requestId}</code></dd></div>
							<div class="ops-kv"><dt>Status</dt><dd><span class="ops-chip {job.status}"><i aria-hidden="true"></i>{jobLabels[job.status]}</span></dd></div>
							<div class="ops-kv"><dt>Release attempts</dt><dd>{job.attempts}</dd></div>
							{#if job.result && 'reason' in job.result}<div class="ops-kv"><dt>Latest decision</dt><dd>{describeReason(job.result.reason)}</dd></div>{/if}
							{#if job.result?.checkpoint}<div class="ops-kv"><dt>Finalized block</dt><dd><code title={job.result.checkpoint.hash}>#{job.result.checkpoint.height} · {shortened(job.result.checkpoint.hash)}</code></dd></div>{/if}
							{#if job.result?.evidenceId}<div class="ops-kv"><dt>Decision ID</dt><dd><code>{job.result.evidenceId}</code></dd></div>{/if}
							{#if receipt}
								<div class="ops-kv"><dt>Receipt ID</dt><dd><code>{receipt}</code></dd></div>
								<div class="ops-kv"><dt>Receipt source</dt><dd>{receiptSource(job)}</dd></div>
							{/if}
							{#if job.resolution}<div class="ops-kv"><dt>Resolution note</dt><dd>{job.resolution.note}</dd></div>{/if}
						</dl></div>
						{#if showReconciliation}
							<fieldset class="ops-reconciliation" disabled={busy !== null}>
								<legend>Reconcile delivery</legend>
								{#if canResolve && canReconcile}<div class="ops-reconciliation-methods">
									<label class:active={signedReconciliation}><input type="radio" name="reconciliation-method" checked={signedReconciliation} onchange={() => chooseReconciliationMethod('signed')} /> Signed receipt</label>
									<label class:active={!signedReconciliation}><input type="radio" name="reconciliation-method" checked={!signedReconciliation} onchange={() => chooseReconciliationMethod('manual')} /> Manual outcome</label>
								</div>{/if}
								{#if signedReconciliation}
									<div class="ops-field">
										<label for="ops-receipt-file">Supplier receipt file</label>
										<input id="ops-receipt-file" type="file" accept=".jws,.txt,text/plain,application/jose" aria-invalid={displayedReceiptError ? 'true' : undefined}
											aria-describedby={displayedReceiptError ? 'ops-receipt-hint ops-receipt-error' : 'ops-receipt-hint'} onchange={(event) => readReceiptFile(event.currentTarget)} />
										<small id="ops-receipt-hint">{modalIsCanary && successorCanary?.phase === 'awaiting_receipt' ? 'Choose the signed .jws or .txt receipt for this canary, up to 8 KiB. Verification lets operators release more jobs separately.' : 'Choose a .jws or .txt file from the original supplier, up to 8 KiB. Daleel verifies it against the original send.'}</small>
									</div>
									{#if receiptReading || signedReceipt}<p class="ops-receipt-read" role="status">{receiptReading ? 'Reading receipt…' : 'Receipt ready to verify.'}</p>{/if}
									{#if displayedReceiptError}<p class="ops-receipt-error" id="ops-receipt-error" role="alert">{displayedReceiptError}</p>{/if}
								{:else}
									{#if modalIsCanary && successorCanary?.phase === 'awaiting_receipt'}<p class="ops-endpoint-caution" role="status">Recording a manual outcome keeps wider release blocked for this approval.</p>{/if}
									<div class="ops-select"><label for="ops-outcome">Verified outcome</label><select id="ops-outcome" bind:value={formResolution}><option value="completed">Supplier confirmed delivery</option><option value="closed">Close after investigation</option></select></div>
									{#if formResolution === 'completed'}<label class="ops-field">Supplier-provided receipt ID<input type="text" bind:value={formReceipt} required maxlength="128" spellcheck={false} /></label>{/if}
									<label class="ops-field">Resolution note<textarea bind:value={formNote} maxlength="280" required ></textarea></label>
									<label class="ops-confirm"><input type="checkbox" bind:checked={formConfirm} required /> I verified the outcome with the supplier.</label>
								{/if}
							</fieldset>
						{/if}
						<details class="ops-job-history" ontoggle={(event) => { if (event.currentTarget.open && !jobHistory && !jobHistoryError) void loadJobHistory(job); }}>
							<summary bind:this={jobHistoryHeading}>Job history</summary>
							<div aria-busy={jobHistoryBusy}>
								{#if jobHistoryBusy}<p class="ops-job-history-state" role="status">Loading job history…</p>{/if}
								{#if jobHistory?.events.length}
									<AuditEvents events={jobHistory.events} />
								{:else if jobHistory && !jobHistoryBusy}<p class="ops-job-history-state">No recorded events for this job.</p>{/if}
								{#if jobHistoryError}<p class="ops-queue-error" role="alert">{jobHistoryError}</p>{/if}
								{#if jobHistory?.nextCursor}
									<div class="ops-panel-foot"><button class="ops-button tiny" type="button" aria-disabled={jobHistoryBusy} onclick={() => { if (jobHistory?.nextCursor) void loadJobHistory(job, jobHistory.nextCursor); }}>Load older job events</button></div>
								{:else if jobHistoryError}<div class="ops-panel-foot"><button class="ops-button tiny" type="button" aria-disabled={jobHistoryBusy} onclick={() => loadJobHistory(job)}>Retry job history</button></div>{/if}
							</div>
						</details>
					{/if}
					{#if modalError && !signedReconciliation}<div class="ops-alert is-error" role="alert"><div class="ops-alert-copy"><Icon name="review" size={15} /><p>{modalError}</p></div></div>{/if}
				</div>
				<footer class="ops-dialog-foot">
					<button class="ops-button" type="button" disabled={busy !== null} onclick={() => dialog?.close()}>{modal.kind === 'source-setup' || modal.kind === 'job' && !showReconciliation ? 'Done' : 'Cancel'}</button>
					{#if modal.kind === 'job' && canResolve && !routeRetired && selectedModalJob && eligible(selectedModalJob)}
						<button class="ops-button o-warning" type="button" disabled={busy !== null} onclick={() => confirmCloseJob(selectedModalJob)}>Close without sending</button>
					{:else if showSubmit}
						<button class="ops-button" class:primary={modal.kind !== 'close' && modal.kind !== 'retire-route' && modal.kind !== 'cancel-successor-endpoint'} class:o-warning={modal.kind === 'close' || modal.kind === 'retire-route' || modal.kind === 'cancel-successor-endpoint'} type="submit"
							disabled={busy !== null || ((modal.kind === 'approve' || modal.kind === 'close' || modal.kind === 'retire-route' || (modal.kind === 'job' && !signedReconciliation)) && !formConfirm) ||
								((modal.kind === 'close' || modal.kind === 'drain-route' || modal.kind === 'retire-route') && !formNote.trim()) || (signedReconciliation && (!signedReceipt || receiptReading)) || Boolean(releaseModalBlock) || Boolean(releaseModalCanaryProblem) ||
								(modal.kind === 'approve' && (approvalExpired || activeApprovalStatus === 'expired' || activeApprovalStatus === 'stale')) ||
								(modal.kind === 'stage-successor-endpoint' && !mayStageEndpoint(modal.route)) || (modal.kind === 'release' && (endpointReleaseHold || Boolean(activeReleaseHold)))}>
						{busy === 'reconcile' ? 'Verifying receipt…' : busy === 'approve' ? 'Verifying supplier…' : busy ? 'Saving…' : modal.kind === 'connect' ? 'Connect route' : modal.kind === 'enqueue' ? 'Save to queue' : modal.kind === 'approve' ? 'Approve this binding' : modal.kind === 'release' ? (releaseModalCanary ? 'Release canary job' : `Release ${modal.jobs.length} ${modal.jobs.length === 1 ? 'job' : 'jobs'}`) : modal.kind === 'stage-successor-endpoint' ? 'Stage endpoint' : modal.kind === 'cancel-successor-endpoint' ? 'Discard endpoint' : modal.kind === 'drain-route' ? 'Start draining' : modal.kind === 'retire-route' ? 'Retire this route' : modal.kind === 'pause' ? (modal.route.paused ? 'Resume route' : 'Pause route') : modal.kind === 'close' ? 'Close job' : signedReconciliation ? 'Verify signed receipt' : 'Record resolution'}
						</button>
					{/if}
				</footer>
			</form>
		{/if}
	</dialog>
</div>
