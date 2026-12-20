import { BUILTIN_INTEGRATION_KEYS, BUILTIN_INTEGRATION_SETTINGS } from "../compose.js";
import type { LoadedExtensions } from "../extensions/loader.js";
import { bindTextSettings } from "../i18n/bind-settings.js";
import { i18n } from "../i18n/index.js";
import { localeReaderOf } from "../i18n/locale-reader.js";
import { settingsReaderOptionsOf } from "../integrations/settings-reader.js";
import { timezoneReaderOf } from "../integrations/timezone-reader.js";
import { createSecretCellsReader } from "../push/connection-settings.js";
import {
	connectionView,
	globalConfigView,
	integrationSettingsView,
} from "../routes/secret-view.js";
import type { AppRuntime } from "./bootstrap.js";
import { bindLogLevels } from "./log-levels.js";
import { bindSettingsRedaction } from "./settings-redaction.js";

/** 数据代就绪后才打开密钥和配置。先绑定语言、日志级别和脱敏规则，再允许集成启动。 */
export async function loadRuntimeSettings(
	runtime: AppRuntime,
	extensions: () => LoadedExtensions | undefined,
) {
	// Load the at-rest secrets key during startup, not on the first settings write.
	// Without this eager touch, zero-auth local runs only hit the key lazily when
	// SecretStore.save() is first needed (e.g. changing a setting that holds a secret), making
	// the normal "主密钥加载成功" log look like it was caused by that setting.
	await runtime.keyProvider.getKey();
	// 运行记录从这一刻算起:数据那一代已经就位,推送链路还没起(ADR-0022 决策 2 —— 建运行时那会儿不许碰盘)。
	runtime.uptimeRecorder.start();
	// Load on-disk runtime config (config/settings/core.json, config/subscriptions.json, config/targets.json).
	// Seeds defaults on first boot. Failure here is fatal — we don't want to start serving HTTP
	// against a corrupt or unreadable state dir.
	await runtime.configStore.load();
	// 日志等级表接到上下文上(当场推一次、之后 `level` / `levels` 变了再推):放在配置读完之后,
	// 之后造的日志器(登录系统、推送链路装配)起步就是设置里那一格。
	const logLevels = bindLogLevels({
		serviceCtx: runtime.serviceCtx,
		configStore: runtime.configStore,
	});
	runtime.serviceCtx.onDispose(() => logLevels.dispose(), "stop");
	// 语言与口吻两项设置接到字典 store 上(当场推一次、之后核心设置变了再推):同样早于登录系统与推送链路。
	const textSettings = bindTextSettings({
		set: (change) => i18n.set(change),
		configStore: runtime.configStore,
	});
	runtime.serviceCtx.onDispose(() => textSettings.dispose(), "stop");
	// 当前语言的读口(决策 1:出字那一刻读),入口只造这一份,内置集成与拓展装载器共用;
	// `onChange` 只在语言真变了时转,见 `localeReaderOf`。
	const localeReader = localeReaderOf({
		current: () => i18n.state().locale,
		subscribe: (fn) => i18n.subscribe(fn),
	});
	// 连接 settings 里哪些格是密钥:适配器 schema 上的标记 + 拓展声明的键。下发打码、备份脱敏、日志按值打码吃同一份。
	// 拓展的声明**现取** —— 拓展会被拨开关加载 / 卸载,而备份服务比装载早一步建起来;表里没有 = 问不出来
	// (一个都没跑起来时每条拓展连接的 settings 整片当密钥)。
	const connectionSecrets = createSecretCellsReader(runtime.adapterRegistry, (adapterKey) =>
		BUILTIN_INTEGRATION_KEYS.includes(adapterKey)
			? []
			: extensions()?.secretConfigCodes().get(adapterKey),
	);
	// 设置里标了机密的格登记进日志按值打码:紧跟配置读完;此刻适配器与拓展都还不在,连接与拓展设置整份从严,
	// 适配器登记、拓展装好之后(`sync()`)才变窄。
	const settingsRedaction = bindSettingsRedaction({
		redactor: runtime.valueRedactor,
		views: {
			globals: globalConfigView,
			connection: connectionView,
			integrationSettings: integrationSettingsView,
		},
		configStore: runtime.configStore,
		integrationSettings: BUILTIN_INTEGRATION_SETTINGS,
		connectionSecrets,
		adapters: runtime.adapterRegistry,
		// 清单读不到(装载器没好、版本不合)= 问不出来;清单在但没声明设置项 = 确实没有机密格。
		settingsFieldsOf: (id) => {
			const manifest = extensions()
				?.list()
				.find((entry) => entry.id === id)?.manifest;
			return manifest ? (manifest.settings?.fields ?? []) : undefined;
		},
	});
	runtime.serviceCtx.onDispose(() => settingsRedaction.dispose(), "stop");
	// Per-sub runtime data (cachedProfile, roomId, follow state). Independent file,
	// absent / malformed → empty (non-fatal: it's a regenerable display cache).
	await runtime.subscriptionStateStore.load();

	// 各内置集成读自己设置的读法:造一次,递给造集成上下文的两处(B 站、内置适配器);键由各集成自己挑。
	const settingsOf = settingsReaderOptionsOf(runtime.configStore);
	const timezoneReader = timezoneReaderOf(runtime.configStore);

	return { localeReader, connectionSecrets, settingsRedaction, settingsOf, timezoneReader };
}
