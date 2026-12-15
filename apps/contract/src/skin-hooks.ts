import { translate } from "@bilibili-notify/internal/i18n";
import {
	PACKAGE_DICTS,
	type PackageTranslator,
	packageText,
} from "@bilibili-notify/internal/texts";

/**
 * Each key is a public, append-only dashboard selector. Keep names, help and
 * the model's description together. A getter reads the active locale only
 * when the editor displays its help. Enumerating keys must not read any text.
 */
function createSkinHookNotes(text: PackageTranslator) {
	return {
		get page() {
			return text("contract.skin.1");
		},
		get glass() {
			return text("contract.skin.2");
		},
		get "glass-strong"() {
			return text("contract.skin.3");
		},
		get btn() {
			return text("contract.skin.4");
		},
		get "btn-primary"() {
			return text("contract.skin.5");
		},
		get "btn-danger"() {
			return text("contract.skin.6");
		},
		get input() {
			return text("contract.skin.7");
		},
		get header() {
			return text("contract.skin.8");
		},
		get nav() {
			return text("contract.skin.9");
		},
		get avatar() {
			return text("contract.skin.10");
		},
		get modal() {
			return text("contract.skin.11");
		},
		get badge() {
			return text("contract.skin.12");
		},
		get "nav-item"() {
			return text("contract.skin.13");
		},
		get "nav-item-active"() {
			return text("contract.skin.14");
		},
		get tab() {
			return text("contract.skin.15");
		},
		get "tab-active"() {
			return text("contract.skin.16");
		},
		get option() {
			return text("contract.skin.17");
		},
		get "option-active"() {
			return text("contract.skin.18");
		},
		get note() {
			return text("contract.skin.19");
		},
		get "note-danger"() {
			return text("contract.skin.20");
		},
		get "note-warn"() {
			return text("contract.skin.21");
		},
		get "note-empty"() {
			return text("contract.skin.22");
		},
		get "add-slot"() {
			return text("contract.skin.23");
		},
		get switch() {
			return text("contract.skin.24");
		},
		get "switch-on"() {
			return text("contract.skin.25");
		},
		get "switch-dot"() {
			return text("contract.skin.26");
		},
		get chip() {
			return text("contract.skin.27");
		},
		get "chip-active"() {
			return text("contract.skin.28");
		},
		get "header-title"() {
			return text("contract.skin.headerTitle");
		},
		get "nav-indicator"() {
			return text("contract.skin.navIndicator");
		},
		get "subscription-card"() {
			return text("contract.skin.subscriptionCard");
		},
		get "subscription-cover"() {
			return text("contract.skin.subscriptionCover");
		},
		get "subscription-title"() {
			return text("contract.skin.subscriptionTitle");
		},
		get "modal-title"() {
			return text("contract.skin.modalTitle");
		},
		get "confirm-actions"() {
			return text("contract.skin.confirmActions");
		},
		get "stat-card"() {
			return text("contract.skin.statCard");
		},
		get "stat-label"() {
			return text("contract.skin.statLabel");
		},
		get "stat-value"() {
			return text("contract.skin.statValue");
		},
		get "stat-unit"() {
			return text("contract.skin.statUnit");
		},
		get "btn-secondary"() {
			return text("contract.skin.btnSecondary");
		},
		get "panel-title"() {
			return text("contract.skin.panelTitle");
		},
		get "field-label"() {
			return text("contract.skin.fieldLabel");
		},
		get library() {
			return text("contract.skin.library");
		},
		get hero() {
			return text("contract.skin.hero");
		},
		get "hero-title"() {
			return text("contract.skin.heroTitle");
		},
		get "resource-item"() {
			return text("contract.skin.resourceItem");
		},
		get "resource-image"() {
			return text("contract.skin.resourceImage");
		},
		get "resource-font"() {
			return text("contract.skin.resourceFont");
		},
		get "resource-skin"() {
			return text("contract.skin.resourceSkin");
		},
		get "resource-title"() {
			return text("contract.skin.resourceTitle");
		},
		get "resource-description"() {
			return text("contract.skin.resourceDescription");
		},
		get "resource-actions"() {
			return text("contract.skin.resourceActions");
		},
		get "btn-accent"() {
			return text("contract.skin.btnAccent");
		},
		get "btn-ghost"() {
			return text("contract.skin.btnGhost");
		},
		get "btn-icon"() {
			return text("contract.skin.btnIcon");
		},
		get picker() {
			return text("contract.skin.picker");
		},
		get "picker-item"() {
			return text("contract.skin.pickerItem");
		},
		get "picker-active"() {
			return text("contract.skin.pickerActive");
		},
		get select() {
			return text("contract.skin.select");
		},
		get "select-open"() {
			return text("contract.skin.selectOpen");
		},
		get textarea() {
			return text("contract.skin.textarea");
		},
		get checkbox() {
			return text("contract.skin.checkbox");
		},
		get "checkbox-checked"() {
			return text("contract.skin.checkboxChecked");
		},
		get slider() {
			return text("contract.skin.slider");
		},
		get field() {
			return text("contract.skin.field");
		},
		get "field-code"() {
			return text("contract.skin.fieldCode");
		},
		get "field-description"() {
			return text("contract.skin.fieldDescription");
		},
		get "field-control"() {
			return text("contract.skin.fieldControl");
		},
		get "modal-header"() {
			return text("contract.skin.modalHeader");
		},
		get "modal-body"() {
			return text("contract.skin.modalBody");
		},
		get "modal-footer"() {
			return text("contract.skin.modalFooter");
		},
		get "modal-close"() {
			return text("contract.skin.modalClose");
		},
		get dropdown() {
			return text("contract.skin.dropdown");
		},
		get popover() {
			return text("contract.skin.popover");
		},
		get drawer() {
			return text("contract.skin.drawer");
		},
		get toast() {
			return text("contract.skin.toast");
		},
		get list() {
			return text("contract.skin.list");
		},
		get "list-header"() {
			return text("contract.skin.listHeader");
		},
		get "list-row"() {
			return text("contract.skin.listRow");
		},
		get "list-row-active"() {
			return text("contract.skin.listRowActive");
		},
		get "list-detail"() {
			return text("contract.skin.listDetail");
		},
		get "subscription-selected"() {
			return text("contract.skin.subscriptionSelected");
		},
		get "subscription-paused"() {
			return text("contract.skin.subscriptionPaused");
		},
		get "subscription-disabled"() {
			return text("contract.skin.subscriptionDisabled");
		},
	};
}

export const SKIN_CSS_HOOK_NOTES = /* @__PURE__ */ createSkinHookNotes(packageText);
export type SkinCssHook = keyof typeof SKIN_CSS_HOOK_NOTES;

// Model instructions stay in plain Chinese regardless of the UI language or voice.
const modelText: PackageTranslator = (key, values) =>
	translate(PACKAGE_DICTS["zh-CN"].plain, "zh-CN", key, values);
export const SKIN_CSS_MODEL_HOOK_NOTES = /* @__PURE__ */ createSkinHookNotes(modelText);

function selectorFor(hook: SkinCssHook): string {
	if (hook === "page") return "body";
	const selector = `[data-bn~="${hook}"]`;
	// Keep pseudo-classes attached to both the legacy glass class and the
	// attribute. A comma-separated selector would only style the latter.
	if (hook === "glass" || hook === "glass-strong") return `:is(.bn-${hook},${selector})`;
	return selector;
}

export const SKIN_CSS_HOOKS = Object.keys(SKIN_CSS_HOOK_NOTES) as readonly SkinCssHook[];
/** Keep the semantic selector in the package. Translate only when applying a skin. */
export const SKIN_CSS_HOOK_MAP = Object.fromEntries(
	SKIN_CSS_HOOKS.map((hook) => [hook, selectorFor(hook)]),
) as Readonly<Record<SkinCssHook, string>>;
