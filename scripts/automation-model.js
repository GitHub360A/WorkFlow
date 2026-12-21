'use strict';

// 免费模型请求哨兵：由渲染器在模型菜单里按 credits 倍率挑第一个免费模型。
// 判定口径与客户端 isFreeModelSession 一致——倍率缺失或 <= 0 视为免费，
// 倍率 > 0 表示会消耗积分。
// 注意：selectAutomationModel 是通过 toString() 注入渲染器执行的，函数体必须
// 自包含，因此下面的解析逻辑在函数内有一份内联实现；这里的导出只供协议校验
// 与单元测试使用，两者判定口径必须保持一致。
const FREE_MODEL_REQUEST = 'auto:free';
const FREE_MODEL_PATTERN = /^auto[:-]free$/i;

function isFreeModelRequest(value) {
  return typeof value === 'string' && FREE_MODEL_PATTERN.test(value.trim());
}

function normalizeAutomationModelId(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('model 必须是 1–120 字符的模型 ID');
  }
  return value.trim();
}

// Runs in WorkBuddy's renderer through CDP. The option's own onSelect is the
// complete WorkBuddy path; its DOM onClick wrapper and sessionStore setter are not.
async function selectAutomationModel({ model, conversationId, accountUid }) {
  const freeRequest = /^auto[:-]free$/i.test(String(model || '').trim());
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => { const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; });
  if (!trigger) throw new Error('当前输入框没有模型选择器');

  let controller = null;
  let storageKey = null;
  let previousRaw = null;
  if (conversationId) {
    const documentRoot = document.querySelector('.cr-document[data-root-id]');
    if (!documentRoot || documentRoot.getAttribute('data-root-id') !== conversationId) throw new Error('目标会话已变化');
    controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    if (!controller || controller.sessionStore.getState().isBusy) throw new Error('目标会话未挂载或正在运行');
  } else {
    const tab = document.querySelector('button.conversation-list-tab-button.active');
    if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) {
      throw new Error('新建任务页面已变化');
    }
    storageKey = 'cb-newtask:model:' + accountUid;
    previousRaw = window.localStorage.getItem(storageKey);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 下面这段解析逻辑内联在函数体内：本函数会被 toString() 注入渲染器执行，
  // 引用模块作用域的辅助函数会直接 ReferenceError。
  const creditsOf = (value) => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const match = String(value).match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
  };
  const optionCredit = (option, element) => {
    const direct = creditsOf(option && (option.credits ?? option.credit ?? option.price));
    if (direct !== null) return direct;
    let text = '';
    try {
      const badge = element && typeof element.querySelector === 'function'
        ? element.querySelector('.cr-model-selector__item-credits') : null;
      text = badge ? String(badge.textContent || '') : '';
    } catch (_) { text = ''; }
    // 菜单项没有积分徽标时按客户端口径视为不额外计费。
    if (!text.trim()) return 0;
    const parsed = creditsOf(text);
    return parsed === null ? 0 : parsed;
  };
  const optionUsable = (option, element) => {
    if (!option || typeof option.id !== 'string' || !option.id.trim()) return false;
    if (option.disabled === true) return false;
    try {
      const classes = element && element.classList;
      if (classes && typeof classes.contains === 'function' &&
        (classes.contains('cr-model-selector__item--disabled') || classes.contains('cr-model-selector__item--busy-unavailable'))) return false;
    } catch (_) {}
    return true;
  };
  // 「第一个免费模型」= 菜单顺序里第一个可用且倍率不大于 0 的模型。
  const pickFree = (available) => {
    for (const item of (Array.isArray(available) ? available : [])) {
      if (!item || !optionUsable(item.option, item.el)) continue;
      const credits = optionCredit(item.option, item.el);
      if (credits <= 0) return Object.assign({}, item, { credits });
    }
    return null;
  };
  const openMenu = async () => {
    if (!document.querySelector('.cr-model-selector__popover')) trigger.click();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (document.querySelectorAll('.cr-model-selector__item').length) return;
      await sleep(50);
    }
    throw new Error('模型菜单未能打开');
  };
  const options = () => Array.from(document.querySelectorAll('.cr-model-selector__item')).map((element) => {
    const fiberKey = Object.keys(element).find((key) => key.startsWith('__reactFiber$'));
    let fiber = fiberKey && element[fiberKey];
    for (let depth = 0; fiber && depth < 10; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      if (props?.option?.id && typeof props.onSelect === 'function') return { option: props.option, props, el: element };
    }
    return null;
  }).filter(Boolean);
  const selectedModel = () => {
    if (controller) {
      return controller.sessionStore.getState().model === model &&
        controller.config?.getConversation?.()?.configManager?.model === model;
    }
    try { return JSON.parse(window.localStorage.getItem(storageKey) || '{}').id === model; }
    catch (_) { return false; }
  };
  let previousModel = null;
  let changed = false;
  let freePick = null;
  try {
    await openMenu();
    const available = options();
    // 哨兵只解析菜单里真实存在的选项，避免把 "auto:free" 当成模型 ID 发出去。
    if (freeRequest) {
      const picked = pickFree(available);
      if (!picked) throw new Error('模型列表中没有可用的免费模型');
      model = picked.option.id;
      freePick = { requested: 'auto:free', credits: picked.credits, id: model, name: picked.option.name || '' };
    }
    previousModel = available.find((item) => item.props.isSelected)?.option.id || null;
    // Prefer the exact ID: official and custom models may share a name. Older
    // callers may omit the custom-local prefix; resolve that only as a fallback.
    const target = available.find((item) => item.option.id === model) ||
      (!model.startsWith('custom-local:') && available.find((item) => item.option.id === 'custom-local:' + model));
    if (!target) throw new Error('未知模型 ID；请从 WorkBuddy 模型列表选择有效 ID');
    if (target.option.disabled) throw new Error('指定模型当前不可用');
    if (!previousModel) throw new Error('无法确认当前模型');
    model = target.option.id;
    changed = previousModel !== model;
    if (changed) target.props.onSelect();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (selectedModel() && (!target.option.name || (trigger.innerText || trigger.textContent || '').includes(target.option.name))) {
        return { model, displayName: target.option.name || '', previousModel, changed, storageKey, previousRaw,
          selectedRaw: storageKey ? window.localStorage.getItem(storageKey) : null,
          ...(freePick ? { freeModel: freePick } : {}) };
      }
      await sleep(80);
    }
    throw new Error('模型切换未确认');
  } catch (error) {
    if (changed && previousModel) {
      try {
        await openMenu();
        const original = options().find((item) => item.option.id === previousModel);
        if (!original) throw new Error('原模型选项已消失');
        original.props.onSelect();
        if (storageKey) {
          if (previousRaw === null) window.localStorage.removeItem(storageKey);
          else window.localStorage.setItem(storageKey, previousRaw);
        }
      } catch (restoreError) {
        throw new Error(error.message + '；恢复原模型失败：' + restoreError.message);
      }
    }
    throw error;
  } finally {
    if (document.querySelector('.cr-model-selector__popover')) trigger.click();
  }
}

function verifyAutomationModel({ model, conversationId, accountUid, displayName }) {
  const trigger = Array.from(document.querySelectorAll('button.cr-model-selector__trigger'))
    .find((element) => element.getBoundingClientRect().width > 0);
  if (!trigger || displayName && !(trigger.innerText || trigger.textContent || '').includes(displayName)) return false;
  if (conversationId) {
    const root = document.querySelector('.cr-document[data-root-id]');
    if (!root || root.getAttribute('data-root-id') !== conversationId) return false;
    const controller = (window.__wbsWorkBuddyCompat?.findConversationControllers?.(document) || [])
      .find((item) => String(item.conversationId) === conversationId);
    return !!controller && controller.sessionStore.getState().model === model &&
      controller.config?.getConversation?.()?.configManager?.model === model;
  }
  const tab = document.querySelector('button.conversation-list-tab-button.active');
  if (!tab || !/^(新建任务|New Task)$/i.test((tab.getAttribute('aria-label') || tab.textContent || '').trim())) return false;
  try { return JSON.parse(window.localStorage.getItem('cb-newtask:model:' + accountUid) || '{}').id === model; }
  catch (_) { return false; }
}

function restoreNewTaskModelPreference(selection) {
  try {
    const current = window.localStorage.getItem(selection.storageKey);
    let currentId = '';
    try { currentId = JSON.parse(current || '{}').id || ''; } catch (_) {}
    if (currentId !== selection.model && currentId !== selection.previousModel) return { restored: false, changed: true };
    if (selection.previousRaw === null) window.localStorage.removeItem(selection.storageKey);
    else window.localStorage.setItem(selection.storageKey, selection.previousRaw);
    return { restored: window.localStorage.getItem(selection.storageKey) === selection.previousRaw };
  } catch (_) { return { restored: false }; }
}

module.exports = { normalizeAutomationModelId, selectAutomationModel, verifyAutomationModel, restoreNewTaskModelPreference,
  FREE_MODEL_REQUEST, isFreeModelRequest };
