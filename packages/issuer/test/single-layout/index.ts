/** The app of the single-layout test: what a Buildee project's src/index.ts exports. */
import { z } from 'zod';
import { AppBuilder, defineTools, tool } from '@buildee/framework';

const { app } = new AppBuilder().build({
	modules: [
		defineTools([
			tool({
				name: 'whoami',
				description: 'Who the gateway says is calling',
				input: z.object({}),
				handler: async (_input, ctx) => ({ id: ctx.user!.id, email: ctx.user!.email }),
			}),
		]),
	],
	features: { mcp: true },
});

export default { fetch: app.fetch };
