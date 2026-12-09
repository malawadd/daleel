import type { Adapter } from '@sveltejs/kit';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const staticOutput: Adapter = {
	name: 'daleel-static',
	adapt(builder) {
		builder.rimraf('build');
		builder.writeClient('build');
		builder.writePrerendered('build');
	}
};

export default defineConfig({ envPrefix: ['VITE_', 'PUBLIC_'], plugins: [sveltekit({ adapter: staticOutput })] });
