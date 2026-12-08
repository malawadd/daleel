<script lang="ts">
	import { defaultIntakeStringLimit, type OpsIntakeContract } from '../../lib/operations.js';

	let { contract, digest }: { contract: OpsIntakeContract; digest?: string } = $props();
</script>

<div class="ops-intake-scope">
	<table class="ops-intake-table" aria-label="Buyer intake fields">
		<thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Requirement</th><th scope="col">Limit</th></tr></thead>
		<tbody>
			{#each contract.fields as field (field.name)}
				<tr>
					<th scope="row"><code>{field.name}</code></th>
					<td>{field.type}</td>
					<td>{field.required ? 'Required' : 'Optional'}</td>
					<td>{field.type === 'string' ? `${field.maxBytes ?? defaultIntakeStringLimit} bytes` : '—'}</td>
				</tr>
			{/each}
		</tbody>
	</table>
	{#if digest}<p class="ops-intake-digest"><span>Contract digest</span><code>{digest}</code></p>{/if}
</div>
