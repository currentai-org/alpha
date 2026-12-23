import './mcpApps/test.css';
import { cleanup, render } from 'vitest-browser-svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Harness from './ScrollRow.harness.svelte';

afterEach(cleanup);

async function show(props: { count: number; width?: number; onpress?: (n: number) => void }) {
	const screen = await render(Harness, props);
	const row = screen.getByTestId('row').element() as HTMLElement;
	const button = (i: number) => screen.getByRole('button', { name: `B${i}`, exact: true });
	/** The edges the row says have more beyond them, and the fade really drawn at each. */
	const edges = () => {
		const style = getComputedStyle(row);
		const px = (name: string) => parseFloat(style.getPropertyValue(name));
		return {
			more: [row.dataset.moreBefore === 'true', row.dataset.moreAfter === 'true'],
			faded: [px('--ds-fade-start') > 0, px('--ds-fade-end') > 0]
		};
	};
	return { screen, row, button, edges };
}
const same = (before: boolean, after: boolean) => ({ more: [before, after], faded: [before, after] });

describe('a row that scrolls sideways', () => {
	it('fades no edge when everything fits', async () => {
		const { edges, row } = await show({ count: 2 });
		await vi.waitFor(() => expect(row.scrollWidth).toBe(row.clientWidth));
		await vi.waitFor(() => expect(edges()).toEqual(same(false, false)));
	});

	it('fades only an edge with more beyond it: the end at first, both in the middle, the start at the end', async () => {
		const { edges, row } = await show({ count: 8 });
		await vi.waitFor(() => expect(edges()).toEqual(same(false, true)));
		row.scrollLeft = 250;
		await vi.waitFor(() => expect(edges()).toEqual(same(true, true)));
		row.scrollLeft = 9999;
		await vi.waitFor(() => expect(edges()).toEqual(same(true, false)));
	});

	it('keeps up when a control joins or the box narrows', async () => {
		const { screen, edges } = await show({ count: 2 });
		await vi.waitFor(() => expect(edges()).toEqual(same(false, false)));
		await screen.rerender({ count: 5 });
		await vi.waitFor(() => expect(edges()).toEqual(same(false, true)));
		await screen.rerender({ count: 2, width: 120 });
		await vi.waitFor(() => expect(edges()).toEqual(same(false, true)));
	});

	it('stays on one line', async () => {
		const { button } = await show({ count: 8 });
		const top = (i: number) => (button(i).element() as HTMLElement).getBoundingClientRect().top;
		expect(top(7)).toBe(top(0));
	});

	it('brings a control reached by keyboard into view, clear of the fade', async () => {
		const { row, button } = await show({ count: 8 });
		(button(0).element() as HTMLElement).focus();
		for (let i = 0; i < 4; i++) await userEvent.keyboard('{Tab}');
		await expect.element(button(4)).toHaveFocus();
		const box = row.getBoundingClientRect();
		const at = (button(4).element() as HTMLElement).getBoundingClientRect();
		expect(at.right).toBeLessThanOrEqual(box.right - 31);
		expect(at.left).toBeGreaterThanOrEqual(box.left);
	});

	it('lets a press through the fade', async () => {
		const onpress = vi.fn();
		const { row } = await show({ count: 8, onpress });
		const box = row.getBoundingClientRect();
		const under = document.elementFromPoint(box.right - 8, box.top + box.height / 2) as HTMLElement;
		expect(under.textContent).toBe('B2');
		await userEvent.click(row, { position: { x: box.width - 8, y: box.height / 2 } });
		expect(onpress).toHaveBeenCalledWith(2);
	});

	it('turns with a plain mouse wheel, and gives the wheel back at the end', async () => {
		const { row } = await show({ count: 5 });
		await vi.waitFor(() => expect(row.dataset.moreAfter).toBe('true'));
		const wheel = () => {
			const e = new WheelEvent('wheel', { deltaY: 400, bubbles: true, cancelable: true });
			row.dispatchEvent(e);
			return e.defaultPrevented;
		};
		expect(wheel()).toBe(true);
		await vi.waitFor(() => expect(row.dataset.moreAfter).toBeUndefined());
		expect(wheel()).toBe(false);
	});
});
