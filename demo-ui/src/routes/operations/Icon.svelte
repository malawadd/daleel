<script lang="ts">
	type IconName = 'overview' | 'queue' | 'routes' | 'log' | 'arrow' | 'plus' | 'refresh' | 'search' | 'check' | 'hold' | 'review' | 'external' | 'close' | 'chevron' | 'shield' | 'clock' | 'menu' | 'trail' | 'download';
	let { name, size = 18 }: { name: IconName; size?: number } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
	{#if name === 'overview'}<rect x="3.5" y="3.5" width="7" height="7" rx="1.15"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.15"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.15"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.15"/>
	{:else if name === 'queue'}<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M8 14h5m-5 3h8"/>
	{:else if name === 'routes'}<rect x="3.5" y="3.5" width="5" height="5" rx="1"/><rect x="15.5" y="15.5" width="5" height="5" rx="1"/><path d="M8.5 6h7a2.5 2.5 0 0 1 2.5 2.5v7M6 8.5v7"/><circle cx="6" cy="18" r="2.5"/>
	{:else if name === 'log'}<path d="M7 3.5h7.5L19 8v12.5H5V3.5h2Zm7 0V8h4.5M8 12h8m-8 4h6"/>
	{:else if name === 'arrow'}<path d="M4.5 12h14m-5.5-5.5 5.5 5.5-5.5 5.5"/>
	{:else if name === 'plus'}<path d="M12 5v14M5 12h14"/>
	{:else if name === 'refresh'}<path d="M20.5 11.5a8.5 8.5 0 1 0-2 6.2M20.5 5.5v6h-6"/>
	{:else if name === 'search'}<circle cx="10.7" cy="10.7" r="5.7"/><path d="m15 15 4 4"/>
	{:else if name === 'check'}<path d="m5 12 4.2 4.2L19 6.5"/>
	{:else if name === 'hold'}<path d="M10 5.5h4m-4 13h4m-5.5-13h7m-7 13h7M10 6v3l2 3-2 3v3m4-12v3l-2 3 2 3v3"/>
	{:else if name === 'review'}<path d="M12 4 21 19H3L12 4Zm0 5v4m0 3h.01"/>
	{:else if name === 'external'}<path d="M13 5h6v6m0-6-8 8m7 1v5H5V6h5"/>
	{:else if name === 'close'}<path d="m6 6 12 12M18 6 6 18"/>
	{:else if name === 'chevron'}<path d="m9 6 6 6-6 6"/>
	{:else if name === 'shield'}<path d="M12 21s7-3 7-9V6l-7-3-7 3v6c0 6 7 9 7 9Z"/><path d="m9 12 2 2 4-4"/>
	{:else if name === 'clock'}<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5l3 1.7"/>
	{:else if name === 'menu'}<path d="M5 6.5h14m-14 5.5h14m-14 5.5h14"/>
	{:else if name === 'trail'}<circle cx="12" cy="5" r="2"/><circle cx="12" cy="19" r="2"/><path d="M12 7v10m5-5h4m-18 0h4"/>
	{:else if name === 'download'}<path d="M12 4v11m-4-4 4 4 4-4M5 16v4h14v-4"/>{/if}
</svg>
