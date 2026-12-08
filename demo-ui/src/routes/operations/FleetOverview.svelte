<script lang="ts">
	import {
		describeReason, elapsedWorkTime, routeLabels, routeState, timeText, workspaceHref,
		type OperationsFleetSummary, type OpsRoute, type QueueFilter
	} from '../../lib/operations.js';
	import Icon from './Icon.svelte';

	type FleetRoute = OperationsFleetSummary['routes'][number];
	let { routes, summary, busy, failure, openQueue }: {
		routes: OpsRoute[];
		summary?: OperationsFleetSummary;
		busy: boolean;
		failure: string;
		openQueue: (route: OpsRoute, filter: QueueFilter) => void;
	} = $props();

	function priority(route: OpsRoute, metrics?: FleetRoute): number {
		if (route.lifecycle === 'retired') return 3;
		if (metrics && metrics.counts.held + metrics.counts.uncertain > 0) return 0;
		return routeState(route) === 'ready' && route.lifecycle !== 'draining' ? 2 : 1;
	}

	const rows = $derived.by(() => {
		const byId = new Map(summary?.routes.map((item) => [item.routeId, item]));
		return routes.map((route) => ({ route, metrics: byId.get(route.id) })).sort((first, second) => {
			return priority(first.route, first.metrics) - priority(second.route, second.metrics) ||
				(first.metrics?.oldestOpenAt ?? Number.MAX_SAFE_INTEGER) - (second.metrics?.oldestOpenAt ?? Number.MAX_SAFE_INTEGER) ||
				first.route.name.localeCompare(second.route.name);
		});
	});
	const held = $derived(summary?.routes.reduce((count, item) => count + item.counts.held, 0));
	const uncertain = $derived(summary?.routes.reduce((count, item) => count + item.counts.uncertain, 0));
	const oldest = $derived(summary?.routes.reduce<number | null>((since, item) => {
		if (item.oldestOpenAt === null) return since;
		return since === null ? item.oldestOpenAt : Math.min(since, item.oldestOpenAt);
	}, null));

	function followQueue(event: MouseEvent, route: OpsRoute, filter: QueueFilter) {
		if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		event.preventDefault();
		openQueue(route, filter);
	}
</script>

<section class="ops-fleet-stats" aria-label="Supplier work totals">
	<div class="ops-stat"><dl><dt>Held jobs</dt><dd>{held ?? '—'}</dd></dl><span class="stat-held" aria-hidden="true"><Icon name="hold" size={16} /></span></div>
	<div class="ops-stat"><dl><dt>Needs reconciliation</dt><dd>{uncertain ?? '—'}</dd></dl><span class="stat-unsettled" aria-hidden="true"><Icon name="review" size={16} /></span></div>
	<div class="ops-stat ops-fleet-oldest"><dl><dt>Oldest open job</dt><dd>{summary ? oldest == null ? 'None' : elapsedWorkTime(oldest, summary.capturedAt) : '—'}</dd></dl><span aria-hidden="true"><Icon name="clock" size={16} /></span></div>
</section>

<section class="ops-panel ops-fleet-panel" aria-labelledby="fleet-heading" aria-busy={busy}>
	<div class="ops-panel-head">
		<div><h2 id="fleet-heading">Supplier routes</h2><p>{routes.length} {routes.length === 1 ? 'route' : 'routes'} · Routes needing attention first</p></div>
		{#if summary}<p class="ops-fleet-updated">Queue counts as of <time datetime={new Date(summary.capturedAt).toISOString()}>{timeText(summary.capturedAt)}</time></p>{/if}
	</div>
	{#if failure}<p class="ops-queue-error" role="alert">{failure}</p>{/if}
	{#if rows.length}
		<ul class="ops-fleet-list" role="list">
			{#each rows as { route, metrics } (route.id)}
				{@const state = routeState(route)}
				<li class="ops-fleet-row" class:attention={priority(route, metrics) === 0}>
					<div class="ops-fleet-supplier"><strong>{route.name}</strong><p>{route.policy.action} · Agent {route.policy.tokenId}</p></div>
					<div class="ops-fleet-authority">
						<div class="ops-inline">
							{#if route.lifecycle === 'draining'}<span class="ops-chip draining"><i aria-hidden="true"></i>Draining</span>{/if}
							<span class="ops-chip {state}"><i aria-hidden="true"></i>{routeLabels[state]}</span>
						</div>
						{#if state === 'held'}<p>{describeReason(route.queueHold?.reason ?? route.review?.reason)}</p>{/if}
					</div>
					<dl class="ops-fleet-metrics">
						<div><dt>Held</dt><dd>
							{#if metrics && metrics.counts.held > 0}
								<a class="ops-fleet-metric-link" href={workspaceHref({ view: 'queue', routeId: route.id, filter: 'held' })}
									aria-label={`${metrics.counts.held} held ${metrics.counts.held === 1 ? 'job' : 'jobs'} on ${route.name}`} onclick={(event) => followQueue(event, route, 'held')}>
									{metrics.counts.held} <Icon name="chevron" size={11} />
								</a>
							{:else}{metrics?.counts.held ?? '—'}{/if}
						</dd></div>
						<div><dt>Uncertain</dt><dd>
							{#if metrics && metrics.counts.uncertain > 0}
								<a class="ops-fleet-metric-link" href={workspaceHref({ view: 'queue', routeId: route.id, filter: 'uncertain' })}
									aria-label={`${metrics.counts.uncertain} uncertain ${metrics.counts.uncertain === 1 ? 'job' : 'jobs'} on ${route.name}`} onclick={(event) => followQueue(event, route, 'uncertain')}>
									{metrics.counts.uncertain} <Icon name="chevron" size={11} />
								</a>
							{:else}{metrics?.counts.uncertain ?? '—'}{/if}
						</dd></div>
						<div><dt>Oldest open</dt><dd>
							{#if summary && metrics?.oldestOpenAt != null}
								<time datetime={new Date(metrics.oldestOpenAt).toISOString()} title={timeText(metrics.oldestOpenAt)}>{elapsedWorkTime(metrics.oldestOpenAt, summary.capturedAt)}</time>
							{:else}{metrics ? 'None' : '—'}{/if}
						</dd></div>
					</dl>
					<a class="ops-button tiny ops-fleet-queue" aria-label={`${route.lifecycle === 'retired' ? 'Browse queue history for' : 'Open queue for'} ${route.name}`}
						href={workspaceHref({ view: 'queue', routeId: route.id, filter: 'all' })} onclick={(event) => followQueue(event, route, 'all')}>
						{route.lifecycle === 'retired' ? 'Queue history' : 'Open queue'} <Icon name="chevron" size={13} />
					</a>
				</li>
			{/each}
		</ul>
	{:else if !busy}<div class="ops-empty"><span><Icon name="routes" /></span><strong>No suppliers connected</strong></div>{/if}
</section>
