import { createI18n, type Locale } from "../i18n";
import { bindPackageText, type PackageTextKey, withPackageDicts } from "../texts";

// 每次绑定一个独立语言实例，调用方在 finally 中解除绑定。
export function bindTestTexts() {
	const texts = createI18n<PackageTextKey, Locale>({
		dicts: withPackageDicts({
			"zh-CN": { plain: {} },
			en: { plain: {} },
			ja: { plain: {} },
			"zh-TW": { plain: {} },
		}),
		fallback: "zh-CN",
		locale: "zh-CN",
		voice: "plain",
	});
	const binding = bindPackageText(texts.t, () => texts.state().locale);
	return { texts, binding };
}
