// 夹具 provider/模型目录（受控桌面的"可用模型"事实源）：模型选择视图与 Provider 设置视图同源派生。
// 形状依据（zai-org/ZCode a4b44451）：
//   - ModelSelectionView / ModelSelectionProviderView / ModelSelectionModelView：provider/src/facades.ts:186-212
//   - ProviderSettingsView / ProviderSettingsProviderView / ProviderSettingsModelCandidateView：provider/src/facades.ts:150-189
//   - ProviderConfigObject（api.type ∈ anthropic-messages|openai-chat-completions|openai-responses；
//     access = api-key | zhipu-coding-plan-api-key | zhipu-account{accountType,mode,entitled}）：
//     provider/src/config/provider-config.ts + provider-data-schema.ts
//   - RegistryModelConfigObject（enabled/properties/optionSpecs，optionSpecs.*.map 为表达式字符串）：
//     shared/src/model-config.ts；map 样例见 desktop/wdio.conf.ts:4890
// 真实桌面对照（2026-12-03 真实快照捕获）：ake_code 的 thoughtLevels 为 ["disabled","enabled"]。

const modelConfig = ({ levels, contextWindow }) => ({
  enabled: true,
  properties: {
    requiresMfjsToolSchema: false,
    contextWindow,
    inputFormat: { supportsText: true, supportsImage: true, supportsVideo: false, supportsAudio: false, supportsPdf: false },
    outputFormat: { supportsText: true },
    supportsToolCall: true,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: false,
  },
  optionSpecs: {
    reasoningLevel: { values: levels, map: '{"reasoning_effort": reasoningLevel}' },
    maxOutputTokens: { max: 32_000, map: '{"max_tokens": maxOutputTokens}' },
  },
});

/** 目录：providerId → { providerName, api, access, models: [{modelId, levels, contextWindow}] } */
export const FIXTURE_PROVIDER_CATALOG = [
  {
    providerId: 'provider-glm', providerName: 'GLM',
    api: { type: 'openai-chat-completions', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    access: { type: 'zhipu-account', accountType: 'bigmodel', mode: 'individual-coding-plan', entitled: true },
    models: [
      { modelId: 'glm-5.4', levels: ['off', 'low', 'medium', 'high', 'max'], contextWindow: 200_000 },
      { modelId: 'glm-5.3', levels: ['off', 'low', 'medium', 'high', 'max'], contextWindow: 200_000 },
    ],
  },
  {
    providerId: 'provider-ake', providerName: 'ake',
    api: { type: 'openai-chat-completions', baseUrl: 'https://ake.invalid/v1' },
    access: { type: 'api-key' },
    models: [
      // 与真实捕获一致：ake_code 两档思考
      { modelId: 'ake_code', levels: ['disabled', 'enabled'], contextWindow: 1_000_000 },
    ],
  },
];

export const DEFAULT_MODEL_SELECTION = Object.freeze({ providerId: 'provider-ake', modelId: 'ake_code', options: { reasoningLevel: 'enabled' } });

/** 按 providerId/modelId 查目录项；找不到返回 null。 */
export function findFixtureModel(providerId, modelId) {
  const provider = FIXTURE_PROVIDER_CATALOG.find(item => item.providerId === providerId);
  const model = provider?.models.find(item => item.modelId === modelId);
  return provider && model ? { provider, model } : null;
}

const providerConfigOf = provider => ({ api: { ...provider.api }, access: { ...provider.access } });

/**
 * 相对"请求的选择"求有效选择（EffectiveModelSelectionResult，shared/src/model-selection.ts）。
 * 页面以 draftConfig.modelSelection = view.effectiveSelection 决定能否提交（useDraftConfigControl.ts:419）。
 * 请求选择合法 → 原样归一；缺档位/档位不支持 → 回落该模型最高档；provider/model 不存在 → 回落默认模型。
 */
export function resolveFixtureEffectiveSelection(selection) {
  const found = selection ? findFixtureModel(selection.providerId, selection.modelId) : null;
  if (!found) return { ...DEFAULT_MODEL_SELECTION };
  const levels = found.model.levels;
  const requested = selection.options?.reasoningLevel;
  const reasoningLevel = requested && levels.includes(requested) ? requested : levels.at(-1);
  return { providerId: selection.providerId, modelId: selection.modelId, options: { reasoningLevel } };
}

/** IModelSelectionService.getView(input?)（聊天页模型选择器数据源）。 */
export function fixtureModelSelectionView({ revision = 1, selection = null } = {}) {
  const effectiveSelection = resolveFixtureEffectiveSelection(selection);
  return {
    revision,
    providers: FIXTURE_PROVIDER_CATALOG.map(provider => ({
      providerId: provider.providerId,
      providerName: provider.providerName,
      config: providerConfigOf(provider),
      models: provider.models.map(model => ({ modelId: model.modelId, config: modelConfig(model) })),
    })),
    effectiveSelection,
    preferredSelection: DEFAULT_MODEL_SELECTION,
    ...(selection ? { selection } : {}),
  };
}

/** IProviderSettingsService.getView()/refresh()。 */
export function fixtureProviderSettingsView({ revision = 1 } = {}) {
  return {
    revision,
    providerTemplates: [],
    providerOrder: FIXTURE_PROVIDER_CATALOG.map(provider => provider.providerId),
    providers: FIXTURE_PROVIDER_CATALOG.map(provider => ({
      providerId: provider.providerId,
      providerName: provider.providerName,
      enabled: true,
      executable: true,
      effectiveConfig: providerConfigOf(provider),
      issues: [],
      models: provider.models.map(model => ({
        kind: 'candidate', modelId: model.modelId, builtin: false,
        effectiveBuiltinConfig: {}, effectiveConfig: modelConfig(model),
        enabled: true, executable: true, selectable: true, issues: [],
      })),
    })),
  };
}
