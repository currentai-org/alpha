// `style="color: …"` and `style:color={…}` bypass tokens and the lint rules above. Setting a CSS
// custom property is allowed (`style:--progress={pct}`) — that is how runtime values feed tokens.
import { docsUrl } from '../utils.js';

/**
 * A style attribute that sets only custom properties: `--name: value` declarations separated by `;`, with an
 * optional trailing `;`. Each repeat starts at a required `;`, which no value can contain, so there is one way
 * to split the text and the match takes linear time on any attribute.
 */
export const CUSTOM_PROPERTIES_ONLY =
	/^style="\s*--[\w-]+\s*:[^;]+(?:;\s*--[\w-]+\s*:[^;]+)*;?\s*"$/;

/** @type {import('eslint').Rule.RuleModule} */
export default {
	meta: {
		type: 'suggestion',
		docs: {
			description: 'Disallow inline styles other than custom-property assignments',
			url: docsUrl('no-inline-styles')
		},
		messages: {
			attribute:
				'Inline style attribute. Use token utilities; for a runtime value, set a custom property (style:--name={value}).',
			directive:
				'`style:{{name}}` sets a property directly. Use a utility, or set a custom property (style:--name) that a utility reads.'
		},
		schema: []
	},
	create(context) {
		return {
			SvelteAttribute(node) {
				if (node.key?.name !== 'style' || node.parent?.parent?.kind === 'component') return;
				const text = context.sourceCode.getText(node);
				const onlyCustom = CUSTOM_PROPERTIES_ONLY.test(text);
				if (!onlyCustom) context.report({ node, messageId: 'attribute' });
			},
			SvelteStyleDirective(node) {
				const name = node.key?.name?.name ?? node.key?.name;
				if (typeof name === 'string' && !name.startsWith('--'))
					context.report({ node, messageId: 'directive', data: { name } });
			}
		};
	}
};
