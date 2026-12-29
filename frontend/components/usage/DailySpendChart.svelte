<!--
  Daily spend — one series, so the title names it and there is no legend.
  Columns grow from one baseline (≤24px wide, 4px rounded tops, 2px gaps),
  hairline gridlines at clean ticks, and a tooltip per day. The same numbers
  are in the Breakdown table grouped by day.
-->

<script lang="ts">
	import { rem } from '$frontend/utils/rem';
	import { formatTokens } from '$frontend/utils/format';
	import { formatUsd } from '$frontend/stores/features/usage.svelte';
	import type { UsageSummary } from '$shared/types/usage';

	interface Props {
		daily: UsageSummary['daily'];
		/** Every day in the range, oldest first ("YYYY-MM-DD"), so empty days show as gaps. */
		days: string[];
	}

	const { daily, days }: Props = $props();

	const HEIGHT = $derived(rem(12.5));
	const AXIS_WIDTH = $derived(rem(3.5));
	const BOTTOM = $derived(rem(1.5));
	const TOP = 8;
	const MAX_BAR = 24;
	const GAP = 2;

	let width = $state(0);
	let hovered = $state<number | null>(null);

	const byDay = $derived(new Map(daily.map(d => [d.day, d])));
	const points = $derived(days.map(day => byDay.get(day) ?? { day, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }));
	const maxCost = $derived(Math.max(0, ...points.map(p => p.costUsd)));

	/** Clean tick step: 1, 2 or 5 × 10^n, about four ticks. */
	const ticks = $derived.by(() => {
		if (maxCost <= 0) return [0];
		const raw = maxCost / 4;
		const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
		const step = [1, 2, 5, 10].map(m => m * magnitude).find(s => s >= raw) ?? magnitude * 10;
		const out: number[] = [];
		for (let v = 0; v <= maxCost + step * 0.001; v += step) out.push(v);
		if (out[out.length - 1]! < maxCost) out.push(out[out.length - 1]! + step);
		return out;
	});
	const top = $derived(ticks[ticks.length - 1] || 1);

	const plotWidth = $derived(Math.max(0, width - AXIS_WIDTH));
	const plotHeight = $derived(HEIGHT - TOP - BOTTOM);
	const slot = $derived(points.length ? plotWidth / points.length : 0);
	const barWidth = $derived(Math.max(1, Math.min(MAX_BAR, slot - GAP)));

	function y(value: number): number {
		return TOP + plotHeight - (value / top) * plotHeight;
	}

	/** Column path: square at the baseline, 4px rounded top. */
	function barPath(x: number, value: number): string {
		const h = Math.max(0, (value / top) * plotHeight);
		if (h <= 0) return '';
		const r = Math.min(4, h, barWidth / 2);
		const base = TOP + plotHeight;
		const t = base - h;
		return `M${x},${base} L${x},${t + r} Q${x},${t} ${x + r},${t} L${x + barWidth - r},${t} Q${x + barWidth},${t} ${x + barWidth},${t + r} L${x + barWidth},${base} Z`;
	}

	function tickLabel(value: number): string {
		if (value === 0) return '$0';
		if (value >= 1000) return `$${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}K`;
		return value < 1 ? `$${value.toFixed(2)}` : `$${Math.round(value)}`;
	}

	function dayLabel(day: string, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
		const [yy, mm, dd] = day.split('-').map(Number);
		return new Date(yy!, (mm ?? 1) - 1, dd ?? 1).toLocaleDateString(undefined, opts);
	}

	/** Label every nth day so labels never collide (~56px each). */
	const labelEvery = $derived(slot > 0 ? Math.max(1, Math.ceil(56 / slot)) : 1);
	const hoveredPoint = $derived(hovered !== null ? points[hovered] ?? null : null);
	const tooltipLeft = $derived(hovered !== null ? AXIS_WIDTH + slot * hovered + slot / 2 : 0);
</script>

<div class="relative w-full" bind:clientWidth={width}>
	{#if width > 0}
		<svg width={width} height={HEIGHT} role="img" aria-label="Spend per day" class="block overflow-visible">
			<!-- Gridlines + y ticks -->
			{#each ticks as tick (tick)}
				<line x1={AXIS_WIDTH} x2={width} y1={y(tick)} y2={y(tick)} class="stroke-slate-200 dark:stroke-slate-700/70" stroke-width="1" />
				<text x={AXIS_WIDTH - 6} y={y(tick)} dy="0.32em" text-anchor="end" class="fill-slate-400 dark:fill-slate-500 text-sm tabular-nums">{tickLabel(tick)}</text>
			{/each}

			<!-- Columns -->
			{#each points as point, i (point.day)}
				{@const x = AXIS_WIDTH + slot * i + (slot - barWidth) / 2}
				<path d={barPath(x, point.costUsd)} class="fill-violet-500 transition-opacity {hovered !== null && hovered !== i ? 'opacity-50' : ''}" />
				<!-- Hit target: the whole slot, taller than the mark -->
				<rect
					x={AXIS_WIDTH + slot * i}
					y={TOP}
					width={slot}
					height={plotHeight}
					fill="transparent"
					role="presentation"
					onmouseenter={() => (hovered = i)}
					onmouseleave={() => (hovered = null)}
				/>
				{#if i % labelEvery === 0}
					<text x={AXIS_WIDTH + slot * i + slot / 2} y={HEIGHT - 4} text-anchor="middle" class="fill-slate-400 dark:fill-slate-500 text-sm">{dayLabel(point.day)}</text>
				{/if}
			{/each}
		</svg>

		{#if hoveredPoint}
			<div
				class="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg px-3 py-2 text-xs whitespace-nowrap"
				style="left: {Math.min(Math.max(tooltipLeft, rem(6)), width - rem(6))}px; top: {Math.max(TOP, y(hoveredPoint.costUsd)) - 6}px"
			>
				<div class="font-semibold text-slate-900 dark:text-slate-100">{dayLabel(hoveredPoint.day, { weekday: 'short', month: 'short', day: 'numeric' })}</div>
				<div class="text-slate-700 dark:text-slate-300 tabular-nums">{formatUsd(hoveredPoint.costUsd, { precise: true })}</div>
				<div class="text-slate-500 tabular-nums">
					{formatTokens(hoveredPoint.inputTokens + hoveredPoint.cacheReadTokens + hoveredPoint.cacheWriteTokens)} in · {formatTokens(hoveredPoint.outputTokens)} out
				</div>
			</div>
		{/if}
	{/if}
</div>
