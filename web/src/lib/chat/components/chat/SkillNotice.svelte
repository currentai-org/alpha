<script lang="ts">
	import RiToolsLine from '~icons/ri/tools-line';
	import AnswerNote from './AnswerNote.svelte';
	import { base } from '$lib/chat/paths';
	import type { LoadedSkill } from '$lib/chat/types/Message';

	// This answer was written with one of the person's skills in front of the model. The note names it,
	// and the plugin that added it, so the person can see whose instructions shaped the answer.
	let { skill }: { skill: LoadedSkill } = $props();
</script>

<div data-testid="skill-note">
	<AnswerNote
		icon={RiToolsLine}
		title={skill.plugin ? `Used the /${skill.name} skill from the ${skill.plugin} plugin` : `Used your /${skill.name} skill`}
		tone="info"
	>
		<p>The skill’s instructions were given to the model with your message.</p>
		<p>
			<a class="underline decoration-line-3 underline-offset-2 hover:text-fg-1" href="{base}/settings/{skill.plugin ? 'plugins' : 'skills'}"
				>{skill.plugin ? 'See your plugins' : 'See your skills'}</a
			>
		</p>
	</AnswerNote>
</div>
