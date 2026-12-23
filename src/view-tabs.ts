import { EventRef, getIcon, Menu, setIcon } from 'obsidian';
import {
	cycleName,
	DEFAULT_TAB_SETTINGS,
	moveItem,
	parseTabSettings,
	serializeTabSettings,
	TAB_COLORS,
	TAB_SETTINGS_KEY,
	TAB_SIZES,
	TabSettings,
} from './core/tabs';
import {
	BasesController,
	BasesViewConfig,
	findTabsAnchor,
	getCurrentViewName,
	getViewConfigs,
	getViewIcon,
	getViewNames,
	readViewConfig,
	saveViewOrder,
	selectView,
	writeViewConfig,
} from './internals/bases';
import { text } from './i18n';
import type { TabPosition } from './settings';

/** Drag data type. With text/plain, dropping a tab on a note would insert its name as text. */
const DRAG_TYPE = 'application/x-view-tabs-for-bases';

/** Marks a toolbar that holds tabs, so the CSS can adjust it without :has (slow to invalidate). */
const HOST_CLASS = 'view-tabs-for-bases-host';

/** How the strip looks and where it goes, from the plugin settings. */
export interface TabStripOptions {
	showIcons: boolean;
	/** Next to the result count, or on a row of its own below the toolbar. */
	position: Exclude<TabPosition, 'hidden'>;
	/** Below the toolbar only: wrap onto more lines instead of scrolling sideways. */
	wrap: boolean;
}

interface TabItem {
	name: string;
	config: BasesViewConfig | null;
	settings: TabSettings;
}

/**
 * Every view in order with its tab settings, hidden ones included (settings.show tells them
 * apart), plus the view configs they came from. The tab strip and the next/previous commands
 * both read this, so they always agree. If the view configs can't be read, `configs` is null
 * and every view is listed by name only, with default settings.
 */
function getTabItems(controller: BasesController): { items: TabItem[]; configs: BasesViewConfig[] | null } {
	const configs = getViewConfigs(controller);
	if (!configs) {
		const items = getViewNames(controller).map((name) => ({ name, config: null, settings: DEFAULT_TAB_SETTINGS }));
		return { items, configs };
	}
	const items = configs.map((config) => ({
		name: config.name,
		config,
		settings: parseTabSettings(readViewConfig(config, TAB_SETTINGS_KEY)),
	}));
	return { items, configs };
}

/** Switch to the next (1) or previous (-1) tab, wrapping around. Hidden tabs are skipped. */
export function cycleView(controller: BasesController, step: 1 | -1): void {
	const { items } = getTabItems(controller);
	const visible = new Set(items.filter((item) => item.settings.show).map((item) => item.name));
	const next = cycleName(
		items.map((item) => item.name),
		visible,
		getCurrentViewName(controller),
		step,
	);
	if (next !== null) selectView(controller, next);
}

/** The tab strip of one open base. */
export class ViewTabs {
	private readonly containerEl: HTMLElement;
	private readonly viewChangedRef: EventRef;
	private readonly resizeObserver: ResizeObserver;
	private toolbarEl: HTMLElement | null = null;
	private draggingName: string | null = null;

	constructor(
		readonly controller: BasesController,
		private readonly options: TabStripOptions,
	) {
		this.containerEl = createDiv({ cls: 'view-tabs-for-bases' });
		// Wrapping only applies below the toolbar; the CSS checks mod-below too
		this.containerEl.toggleClass('mod-wrap', options.wrap);
		this.viewChangedRef = controller.events.on('view-changed', () => this.render());

		// Scroll sideways when the tabs don't fit; turn vertical wheel movement into horizontal scrolling
		this.containerEl.addEventListener(
			'wheel',
			(evt) => {
				const el = this.containerEl;
				if (el.scrollWidth <= el.clientWidth || Math.abs(evt.deltaY) <= Math.abs(evt.deltaX)) return;
				evt.preventDefault();
				el.scrollLeft += evt.deltaY;
			},
			{ passive: false },
		);
		this.containerEl.addEventListener('scroll', () => this.updateOverflowHint());
		this.resizeObserver = new ResizeObserver(() => this.updateOverflowHint());
		this.resizeObserver.observe(this.containerEl);

		this.render();
	}

	render(): void {
		const anchor = findTabsAnchor(this.controller);
		if (!anchor) return;
		// Below the toolbar when asked and possible; otherwise next to the result count
		const below = this.options.position === 'below' && anchor.headerEl !== null;
		this.containerEl.toggleClass('mod-below', below);
		if (below && anchor.headerEl) {
			anchor.headerEl.after(this.containerEl);
			this.toolbarEl?.removeClass(HOST_CLASS);
			this.toolbarEl = null;
		} else {
			if (anchor.afterEl) anchor.afterEl.after(this.containerEl);
			else anchor.toolbarEl.prepend(this.containerEl);
			if (this.toolbarEl !== anchor.toolbarEl) {
				this.toolbarEl?.removeClass(HOST_CLASS);
				this.toolbarEl = anchor.toolbarEl;
			}
			this.toolbarEl.addClass(HOST_CLASS);
		}

		const scrollLeft = this.containerEl.scrollLeft;
		this.containerEl.empty();
		const current = getCurrentViewName(this.controller);
		const { items, configs } = getTabItems(this.controller);

		let activeEl: HTMLElement | null = null;
		for (const { name, config, settings } of items) {
			if (!settings.show) continue;
			const tabEl = this.containerEl.createEl('button', {
				cls: `view-tabs-for-bases-tab mod-${settings.size}`,
				attr: { type: 'button' },
			});
			// An icon chosen for this view shows even with the type icons turned off; an unknown id counts as none
			const customIcon = settings.icon && getIcon(settings.icon) ? settings.icon : null;
			const icon = customIcon ?? (this.options.showIcons && config ? getViewIcon(this.controller, config) : null);
			if (icon) setIcon(tabEl.createSpan({ cls: 'view-tabs-for-bases-tab-icon', attr: { 'aria-hidden': 'true' } }), icon);
			tabEl.createSpan({ cls: 'view-tabs-for-bases-tab-name', text: name });
			if (settings.color) tabEl.dataset.color = settings.color;
			if (name === current) {
				tabEl.addClass('is-active');
				activeEl = tabEl;
			}
			tabEl.addEventListener('click', () => selectView(this.controller, name));
			if (configs) this.makeDraggable(tabEl, name, configs);
			if (config) {
				tabEl.addEventListener('contextmenu', (evt) => {
					evt.preventDefault();
					this.showTabMenu(evt, config, settings);
				});
			}
		}

		// Keep the scroll position across redraws, and bring the current view's tab into sight if it's hidden
		this.containerEl.scrollLeft = scrollLeft;
		if (activeEl) this.revealTab(activeEl);
		this.updateOverflowHint();
	}

	/** Scroll only the tab strip so the tab is visible (unlike scrollIntoView, outer panes don't move). */
	private revealTab(tabEl: HTMLElement): void {
		const el = this.containerEl;
		const left = tabEl.offsetLeft;
		const right = left + tabEl.offsetWidth;
		if (left < el.scrollLeft) el.scrollLeft = left;
		else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
	}

	destroy(): void {
		this.controller.events.offref(this.viewChangedRef);
		this.resizeObserver.disconnect();
		this.containerEl.remove();
		this.toolbarEl?.removeClass(HOST_CLASS);
	}

	/** Fade the edge on each side that has hidden tabs. */
	private updateOverflowHint(): void {
		const el = this.containerEl;
		el.toggleClass('has-more-start', el.scrollLeft > 0);
		el.toggleClass('has-more-end', el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
	}

	/** Save the tab settings; when all are defaults the key is removed. */
	private saveSettings(config: BasesViewConfig, settings: TabSettings): void {
		if (writeViewConfig(config, TAB_SETTINGS_KEY, serializeTabSettings(settings))) this.render();
	}

	/** Context menu: color, size and remove from tabs. Writes the same values as "Tab settings" in Configure view. */
	private showTabMenu(evt: MouseEvent, config: BasesViewConfig, settings: TabSettings): void {
		const t = text();
		const menu = new Menu();

		menu.addItem((item) => item.setTitle(t.colorRow).setIsLabel(true).setSection('color'));
		for (const color of [null, ...TAB_COLORS]) {
			menu.addItem((item) =>
				item
					.setTitle(color ? t.colors[color] : t.colors.default)
					.setSection('color')
					.setChecked(settings.color === color)
					.onClick(() => this.saveSettings(config, { ...settings, color })),
			);
		}

		menu.addItem((item) => item.setTitle(t.sizeRow).setIsLabel(true).setSection('size'));
		for (const size of TAB_SIZES) {
			menu.addItem((item) =>
				item
					.setTitle(t.sizes[size])
					.setSection('size')
					.setChecked(settings.size === size)
					.onClick(() => this.saveSettings(config, { ...settings, size })),
			);
		}

		menu.addItem((item) =>
			item
				.setTitle(t.removeFromTabs)
				.setIcon('lucide-eye-off')
				.setSection('danger')
				.setWarning(true)
				.onClick(() => this.saveSettings(config, { ...settings, show: false })),
		);
		menu.showAtMouseEvent(evt);
	}

	private makeDraggable(tabEl: HTMLElement, name: string, configs: BasesViewConfig[]): void {
		tabEl.draggable = true;
		tabEl.addEventListener('dragstart', (evt) => {
			this.draggingName = name;
			evt.dataTransfer?.setData(DRAG_TYPE, name);
			if (evt.dataTransfer) evt.dataTransfer.effectAllowed = 'move';
			tabEl.addClass('is-dragging');
		});
		tabEl.addEventListener('dragend', () => {
			this.draggingName = null;
			tabEl.removeClass('is-dragging');
			this.containerEl.findAll('.is-drop-target').forEach((el) => el.removeClass('is-drop-target'));
		});
		tabEl.addEventListener('dragover', (evt) => {
			if (this.draggingName === null || this.draggingName === name) return;
			evt.preventDefault();
			if (evt.dataTransfer) evt.dataTransfer.dropEffect = 'move';
			tabEl.addClass('is-drop-target');
		});
		tabEl.addEventListener('dragleave', () => tabEl.removeClass('is-drop-target'));
		tabEl.addEventListener('drop', (evt) => {
			evt.preventDefault();
			tabEl.removeClass('is-drop-target');
			const from = configs.findIndex((c) => c.name === this.draggingName);
			const to = configs.findIndex((c) => c.name === name);
			this.draggingName = null;
			if (from < 0 || to < 0) return;
			// Reorder the views themselves, so the built-in view menu shows the same order
			if (saveViewOrder(this.controller, moveItem(configs, from, to))) this.render();
		});
	}
}
