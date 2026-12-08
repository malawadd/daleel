<script lang="ts">
	import '@fontsource-variable/manrope';
	import '@fontsource/ibm-plex-mono/400.css';
	import '../app.css';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

{@render children()}
