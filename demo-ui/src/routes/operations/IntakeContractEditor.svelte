<script lang="ts">
	import { defaultIntakeStringLimit, intakeFieldTypes, type OpsIntakeContract, type OpsIntakeField } from '../../lib/operations.js';
	import IntakeContractFields from './IntakeContractFields.svelte';
	import Icon from './Icon.svelte';

	type IntakeMode = 'open' | 'zendesk' | 'shared' | 'dixa' | 'custom';
	type DraftField = OpsIntakeField & { key: number };

	const zendesk: OpsIntakeContract = {
		version: 1,
		fields: [
			{ name: 'ticketId', type: 'string', required: true, maxBytes: 20 },
			{ name: 'eventType', type: 'string', required: true, maxBytes: 64 },
			{ name: 'eventId', type: 'string', required: false, maxBytes: 96 },
			{ name: 'eventTime', type: 'string', required: false, maxBytes: 40 },
			{ name: 'status', type: 'string', required: false, maxBytes: 8 },
			{ name: 'priority', type: 'string', required: false, maxBytes: 8 }
		]
	};
	const shared: OpsIntakeContract = {
		version: 1,
		fields: zendesk.fields.map((field) => field.name === 'ticketId' ? { ...field, maxBytes: 96 } : field)
	};
	const dixa: OpsIntakeContract = {
		version: 1,
		fields: [
			{ name: 'conversationId', type: 'string', required: true, maxBytes: 36 },
			{ name: 'eventType', type: 'string', required: true, maxBytes: 32 }
		]
	};
	const presets = { zendesk, shared, dixa };

	let { contract = $bindable(), disabled = false }: { contract: OpsIntakeContract | null; disabled?: boolean } = $props();
	let mode = $state<IntakeMode>('open');
	let fields = $state<DraftField[]>([]);
	let nextKey = 0;
	const preset = $derived(mode === 'open' || mode === 'custom' ? undefined : presets[mode]);

	function addField() {
		if (fields.length < 64) fields = [...fields, { key: nextKey++, name: '', type: 'string', required: true }];
	}

	function chooseMode(value: IntakeMode) {
		if (value === 'custom') {
			if (preset) fields = preset.fields.map((field) => ({ ...field, key: nextKey++ }));
			else if (!fields.length) addField();
		}
		mode = value;
	}

	$effect(() => {
		contract = mode === 'custom' ? {
			version: 1,
			fields: fields.map((field) => ({ name: field.name.trim(), type: field.type, required: field.required,
				...(field.type === 'string' && field.maxBytes !== undefined ? { maxBytes: field.maxBytes } : {}) }))
		} : preset ?? null;
	});
</script>

<fieldset class="ops-intake-builder" {disabled}>
	<legend>Buyer intake contract</legend>
	<div class="ops-select">
		<label for="ops-contract-mode">Accepted payloads</label>
		<select id="ops-contract-mode" value={mode} onchange={(event) => chooseMode(event.currentTarget.value as IntakeMode)}>
			<option value="open">Any JSON</option>
			<option value="shared">Shared Zendesk and Intercom metadata</option>
			<option value="zendesk">Zendesk ticket metadata</option>
			<option value="dixa">Dixa conversation tag metadata</option>
			<option value="custom">Custom fields</option>
		</select>
	</div>
	<p class="ops-copy">The buyer defines this scope separately from the supplier policy. Use a new route ID to change it after connecting.</p>
	{#if preset}
		<IntakeContractFields contract={preset} />
	{:else if mode === 'custom'}
		{#each fields as field, index (field.key)}
			<fieldset class="ops-intake-editor-row">
				<legend>Field {index + 1}</legend>
				<label class="ops-field">Name<input type="text" bind:value={field.name} maxlength="64" required spellcheck={false} placeholder="ticketId" /></label>
				<div class="ops-select"><label for={`ops-intake-field-type-${field.key}`}>Type</label><select id={`ops-intake-field-type-${field.key}`} bind:value={field.type}>
					{#each intakeFieldTypes as type}<option value={type}>{type}</option>{/each}
				</select></div>
				{#if field.type === 'string'}<label class="ops-field">UTF-8 byte limit<input type="number" bind:value={field.maxBytes} min="1" max="1024" step="1" placeholder={String(defaultIntakeStringLimit)} /></label>{/if}
				<div class="ops-inline ops-intake-editor-actions">
					<label class="ops-confirm"><input type="checkbox" bind:checked={field.required} /> Required</label>
					{#if fields.length > 1}<button class="ops-button tiny" type="button" aria-label={`Remove field ${index + 1}`} onclick={() => { fields = fields.filter((entry) => entry.key !== field.key); }}><Icon name="close" size={12} /> Remove</button>{/if}
				</div>
			</fieldset>
		{/each}
		<button class="ops-button tiny" type="button" disabled={fields.length >= 64} onclick={addField}><Icon name="plus" size={13} /> Add field</button>
	{/if}
</fieldset>
