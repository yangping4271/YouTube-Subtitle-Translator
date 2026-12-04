function formatPopupError(error) {
    const raw = (error?.message || String(error || '操作失败，请重试')).trim();
    const status = raw.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
    const hints = {
        401: 'API 鉴权失败，请检查 API Key。',
        402: 'API 余额不足，请充值或切换服务商。',
        403: 'API 拒绝访问，请检查账号和模型权限。',
        404: 'API 地址或模型不存在，请检查配置。',
        429: 'API 请求受限，请检查额度或稍后重试。',
    };
    if (hints[status]) return `${hints[status]}（HTTP ${status}）`;
    if (status && Number(status) >= 500) return `API 服务暂时不可用，请稍后重试。（HTTP ${status}）`;

    const jsonStart = raw.indexOf('{');
    if (jsonStart !== -1) {
        try {
            const body = JSON.parse(raw.slice(jsonStart));
            const message = body.error?.message || body.message;
            if (typeof message === 'string') return raw.slice(0, jsonStart) + message;
        } catch {}
    }
    return raw;
}

class Toast {
    static show(message, type, duration) {
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.textContent = message;
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('visible'));
        setTimeout(() => {
            toast.classList.remove('visible');
            setTimeout(() => toast.remove(), 300);
        }, duration);
    }

    static success(message, duration = 2000) {
        this.show(message, 'success', duration);
    }

    static error(message, duration = 3000) {
        this.show(formatPopupError(message), 'error', duration);
    }

}

const { getDefaultEnglishSettings, getDefaultChineseSettings } =
    window.SubtitleConfig;

class PopupController {
    constructor() {
        this.currentLanguage = 'english';
        this.apiConfig = window.SubtitleConfig.normalizeApiConfig(
            window.SubtitleConfig.DEFAULT_API_CONFIG
        );
        this.newApiProviderDraft = null;
        this.pendingDeleteProviderId = null;
        this.pendingDeleteTimer = null;
        this.permissionCheckSeq = 0;
        this.isTranslating = false;
        this.currentAutoSkipReason = null;
        this.hasActiveVideo = false;
        this.translationPreferences = this.normalizeTranslationPreferences(
            window.SubtitleConfig?.DEFAULT_TRANSLATION_PREFERENCES
        );
        this.englishSettings = getDefaultEnglishSettings();
        this.chineseSettings = getDefaultChineseSettings();
        this.themeMode = 'system';
        this.themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        this.handleSystemThemeChange = () => {
            if (this.themeMode === 'system') {
                this.applyTheme();
            }
        };

        if (typeof this.themeMediaQuery.addEventListener === 'function') {
            this.themeMediaQuery.addEventListener('change', this.handleSystemThemeChange);
        } else if (typeof this.themeMediaQuery.addListener === 'function') {
            this.themeMediaQuery.addListener(this.handleSystemThemeChange);
        }

        this.applyTheme();

        this.init();
    }

    // 辅助方法：健壮地设置下拉框选中项，确保UI显示同步
    setSelectValue(selectEl, value) {
        if (!selectEl) return;
        const options = Array.from(selectEl.options || []);
        let index = options.findIndex(opt => opt.value === value);
        if (index >= 0) {
            selectEl.selectedIndex = index;
            options.forEach((opt, i) => opt.selected = i === index);
        }
    }

    createDefaultApiProvider(overrides = {}) {
        return {
            id: overrides.id || `provider-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: overrides.name ?? '',
            providerType: overrides.providerType,
            openaiBaseUrl: overrides.openaiBaseUrl ?? '',
            openaiApiKey: overrides.openaiApiKey ?? '',
            llmModel: overrides.llmModel ?? '',
            threadNum: overrides.threadNum ??
                window.SubtitleConfig.DEFAULT_API_CONFIG.threadNum,
            disableThinking: true
        };
    }

    getActiveApiProvider() {
        this.apiConfig = window.SubtitleConfig.normalizeApiConfig(this.apiConfig);
        return this.apiConfig.providers.find(provider => provider.id === this.apiConfig.activeProviderId)
            || null;
    }

    getEditingApiProvider() {
        return this.newApiProviderDraft || this.getActiveApiProvider();
    }

    isDefaultApiProvider(providerOrId) {
        const providerId = typeof providerOrId === 'string'
            ? providerOrId
            : providerOrId?.id;
        return window.SubtitleConfig.isDefaultApiProviderId(providerId || '');
    }

    getApiBaseUrlInputValue(provider) {
        const baseUrl = provider?.openaiBaseUrl || '';
        if (this.isDefaultApiProvider(provider) && provider.providerType === 'openai') {
            return baseUrl.replace(/\/v1\/?$/i, '');
        }
        return baseUrl;
    }

    getModelConcurrencyLimit(model) {
        return window.SubtitleConfig.getModelConcurrencyLimit(model);
    }

    normalizeThreadNum(value, model) {
        const max = this.getModelConcurrencyLimit(model);
        return window.SubtitleConfig.normalizeConcurrency(value, max);
    }

    updateConcurrencyInputLimit(model) {
        const threadNum = document.getElementById('threadNum');
        if (!threadNum) return;

        const max = this.getModelConcurrencyLimit(model);
        const normalized = this.normalizeThreadNum(threadNum.value, model);
        if (max === undefined) {
            threadNum.removeAttribute('max');
        } else {
            threadNum.max = String(max);
        }
        threadNum.value = String(normalized);
    }

    syncActiveProviderFields() {
        const provider = this.getActiveApiProvider();
        if (!provider) {
            this.apiConfig.openaiBaseUrl = '';
            this.apiConfig.openaiApiKey = '';
            this.apiConfig.llmModel = '';
            return;
        }
        this.apiConfig.openaiBaseUrl = provider.openaiBaseUrl;
        this.apiConfig.openaiApiKey = provider.openaiApiKey;
        this.apiConfig.llmModel = provider.llmModel;
        this.apiConfig.threadNum = provider.threadNum ||
            window.SubtitleConfig.DEFAULT_API_CONFIG.threadNum;
        this.apiConfig.disableThinking = true;
    }

    deriveProviderDisplayName(provider) {
        const trimmedName = typeof provider?.name === 'string' ? provider.name.trim() : '';
        if (trimmedName) return trimmedName;
        const baseUrl = typeof provider?.openaiBaseUrl === 'string'
            ? provider.openaiBaseUrl.trim()
            : '';
        if (baseUrl) {
            try {
                const parsed = new URL(baseUrl);
                if (parsed.hostname) return parsed.hostname;
            } catch {}
        }
        return 'OpenAI 兼容';
    }

    collectActiveProviderFromUI() {
        const provider = this.getEditingApiProvider();
        const providerName = document.getElementById('apiProviderName');
        const apiBaseUrl = document.getElementById('apiBaseUrl');
        const apiKey = document.getElementById('apiKey');
        const llmModel = document.getElementById('llmModel');
        const targetLanguage = document.getElementById('targetLanguage');
        const threadNum = document.getElementById('threadNum');

        if (!provider) return null;
        if (apiKey) provider.openaiApiKey = apiKey.value.trim();
        if (llmModel) provider.llmModel = llmModel.value.trim();
        if (!this.isDefaultApiProvider(provider)) {
            if (providerName) provider.name = providerName.value.trim();
            if (apiBaseUrl) provider.openaiBaseUrl = apiBaseUrl.value.trim();
        }
        if (targetLanguage) this.apiConfig.targetLanguage = targetLanguage.value;
        if (threadNum) {
            provider.threadNum = this.normalizeThreadNum(threadNum.value, provider.llmModel);
            threadNum.value = String(provider.threadNum);
        }
        if (!this.newApiProviderDraft) {
            this.syncActiveProviderFields();
        }
        return provider;
    }

    resetDeleteConfirmation() {
        if (this.pendingDeleteTimer) {
            clearTimeout(this.pendingDeleteTimer);
            this.pendingDeleteTimer = null;
        }
        this.pendingDeleteProviderId = null;
        const deleteProviderBtn = document.getElementById('deleteProviderBtn');
        if (deleteProviderBtn) {
            deleteProviderBtn.textContent = '删除';
            deleteProviderBtn.classList.remove('confirming');
        }
    }

    getModelPlaceholder(provider) {
        if (!provider) return '输入模型名称';
        const hints = {
            openai: '例如：gpt-4.1-mini',
            openrouter: '例如：openai/gpt-4.1-mini',
            deepseek: '例如：deepseek-chat',
        };
        return hints[provider.id] || '输入服务端支持的模型 ID';
    }

    refreshApiPermissionNotice(provider) {
        const noticeEl = document.getElementById('apiPermissionNotice');
        const seq = (this.permissionCheckSeq = (this.permissionCheckSeq || 0) + 1);
        if (!noticeEl) return;

        noticeEl.style.display = 'none';
        if (
            !provider
            || this.isDefaultApiProvider(provider)
            || this.newApiProviderDraft
            || !provider.openaiBaseUrl
            || !chrome.permissions
            || typeof chrome.permissions.contains !== 'function'
        ) {
            return;
        }

        let originPattern;
        try {
            originPattern = window.SubtitleConfig.getApiHostPermissionPattern(provider.openaiBaseUrl);
        } catch {
            return;
        }

        chrome.permissions.contains({ origins: [originPattern] }, (granted) => {
            if (seq !== this.permissionCheckSeq || chrome.runtime?.lastError) return;
            noticeEl.style.display = granted ? 'none' : '';
        });
    }

    updateApiTabViewState(provider) {
        const isDefaultProvider = this.isDefaultApiProvider(provider);
        const mode = !provider ? 'none' : isDefaultProvider ? 'builtin' : 'custom';

        const apiTab = document.getElementById('apiTab');
        if (apiTab) apiTab.dataset.mode = mode;

        const providerHint = document.getElementById('apiProviderHint');
        if (providerHint) {
            if (mode === 'builtin') {
                providerHint.textContent = `官方端点 ${this.getApiBaseUrlInputValue(provider)}（内置权限，免授权）`;
                providerHint.style.display = '';
            } else if (mode === 'custom') {
                providerHint.textContent = 'OpenAI 兼容协议（支持第三方中转、自建网关及本地服务）';
                providerHint.style.display = '';
            } else {
                providerHint.textContent = '';
                providerHint.style.display = 'none';
            }
        }

        const apiKeyBadge = document.getElementById('apiKeyBadge');
        if (apiKeyBadge) {
            if (mode === 'builtin') {
                apiKeyBadge.textContent = '官方必需';
                apiKeyBadge.className = 'setting-badge required';
            } else if (mode === 'custom') {
                apiKeyBadge.textContent = '免鉴权可留空';
                apiKeyBadge.className = 'setting-badge';
            } else {
                apiKeyBadge.textContent = '';
                apiKeyBadge.className = 'setting-badge';
            }
        }

        const apiKey = document.getElementById('apiKey');
        if (apiKey) {
            apiKey.placeholder = mode === 'custom'
                ? '选填，本地或免鉴权服务可留空'
                : '请输入 API Key';
        }

        const apiProviderName = document.getElementById('apiProviderName');
        if (apiProviderName) apiProviderName.disabled = mode !== 'custom';

        const apiBaseUrl = document.getElementById('apiBaseUrl');
        if (apiBaseUrl) {
            apiBaseUrl.disabled = mode !== 'custom';
            apiBaseUrl.required = mode === 'custom';
        }

        const llmModel = document.getElementById('llmModel');
        if (llmModel) {
            llmModel.disabled = mode === 'none';
            llmModel.required = mode !== 'none';
            llmModel.placeholder = this.getModelPlaceholder(provider);
        }

        const isDraft = Boolean(this.newApiProviderDraft);
        const addProviderBtn = document.getElementById('addProviderBtn');
        if (addProviderBtn) addProviderBtn.style.display = isDraft ? 'none' : '';

        const cancelDraftBtn = document.getElementById('cancelDraftBtn');
        if (cancelDraftBtn) cancelDraftBtn.style.display = isDraft ? '' : 'none';

        const deleteProviderBtn = document.getElementById('deleteProviderBtn');
        if (deleteProviderBtn) {
            const canDelete = mode === 'custom' && !isDraft;
            deleteProviderBtn.style.display = canDelete ? '' : 'none';
            deleteProviderBtn.disabled = !canDelete;
        }
        this.resetDeleteConfirmation();
        this.refreshApiPermissionNotice(provider);
    }

    escapeHtml(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    async init() {
        await this.loadThemePreference();

        this.setupTabs();
        this.bindEvents();

        // 先确保默认设置写入 storage，再加载当前状态
        try {
            await this.ensureDefaultSettings();
        } catch {}

        await this.loadCurrentState();

        // 初始化API设置
        await this.loadApiConfig();
        await this.loadTranslationPreferences();
        this.renderTimelineSegments();
        this.initApiSettingsUI();
        if (this.hasApiPermissionDraft) {
            this.switchTab('api');
            this.showApiStatus('success', '已恢复上次填写的信息，请点击保存');
        }

        await this.getCurrentVideoInfo();
        this.checkTranslationProgress();
        this.startProgressListener();
        await this.updateTranslateButton();
    }

    getEffectiveTheme() {
        if (this.themeMode === 'light' || this.themeMode === 'dark') {
            return this.themeMode;
        }

        return this.themeMediaQuery.matches ? 'dark' : 'light';
    }

    applyTheme() {
        const root = document.documentElement;
        const effectiveTheme = this.getEffectiveTheme();
        root.dataset.themeMode = this.themeMode;
        root.dataset.themeEffective = effectiveTheme;
    }

    async loadThemePreference() {
        try {
            const result = await chrome.storage.local.get(['popupThemeMode']);
            const storedTheme = result.popupThemeMode;

            if (storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'system') {
                this.themeMode = storedTheme;
            } else {
                this.themeMode = 'system';
            }
        } catch {
            this.themeMode = 'system';
        }

        this.applyTheme();

        const themeMode = document.getElementById('themeMode');
        if (themeMode) {
            this.setSelectValue(themeMode, this.themeMode);
        }
    }

    async updateThemeMode(mode) {
        this.themeMode = mode;
        this.applyTheme();

        try {
            await chrome.storage.local.set({ popupThemeMode: mode });
        } catch {
            Toast.error('主题设置保存失败');
        }
    }

    async ensureDefaultSettings() {
        try {
            const result = await chrome.storage.local.get(['englishSettings', 'chineseSettings']);
            const updates = [
                ['english', this.englishSettings, result.englishSettings],
                ['chinese', this.chineseSettings, result.chineseSettings]
            ].filter(([, , stored]) => !stored || Object.keys(stored).length === 0);
            await Promise.all(updates.map(([language, data]) =>
                chrome.runtime.sendMessage({
                    action: 'updateSettings',
                    settings: { language, data }
                })
            ));
        } catch {}
    }

    // ========================================
    // 标签页管理
    // ========================================
    setupTabs() {
        const tabButtons = document.querySelectorAll('.tab-button');

        tabButtons.forEach(button => {
            button.addEventListener('click', (e) => {
                const tabId = e.currentTarget.dataset.tab;
                this.switchTab(tabId);
            });
        });
    }

    switchTab(tabId) {
        // 更新按钮状态
        document.querySelectorAll('.tab-button').forEach(btn => {
            btn.classList.remove('active');
        });
        const activeBtn = document.querySelector(`[data-tab="${tabId}"]`);
        if (activeBtn) activeBtn.classList.add('active');

        // 更新内容显示
        document.querySelectorAll('.tab-content').forEach(content => {
            content.classList.remove('active');
        });

        const targetContent = document.getElementById(`${tabId}Tab`);
        if (targetContent) {
            targetContent.classList.add('active');
        }
    }

    // ========================================
    // 事件绑定
    // ========================================
    bindEvents() {
        // 字幕主开关
        const subtitleToggle = document.getElementById('subtitleToggle');
        if (subtitleToggle) {
            subtitleToggle.addEventListener('change', (e) => {
                this.toggleSubtitle(e.target.checked);
            });
        }

        // 设置控件事件
        this.bindSettingsEvents();

        // 翻译按钮和API设置事件
        this.bindTranslateEvents();
        this.bindApiSettingsEvents();
    }

    bindSettingsEvents() {
        // 语言切换按钮
        const englishTab = document.getElementById('englishTab');
        const chineseTab = document.getElementById('chineseTab');

        if (englishTab && chineseTab) {
            englishTab.addEventListener('click', () => this.switchLanguage('english'));
            chineseTab.addEventListener('click', () => this.switchLanguage('chinese'));
        }

        const themeMode = document.getElementById('themeMode');
        if (themeMode) {
            this.setSelectValue(themeMode, this.themeMode);
            themeMode.addEventListener('change', (e) => {
                this.updateThemeMode(e.target.value);
            });
        }

        // 设置控件
        this.bindSettingControls();

        // 重置按钮
        const resetBtn = document.getElementById('resetSettings');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => this.resetToDefault());
        }
    }

    bindSettingControls() {
        // 字体大小
        const fontSize = document.getElementById('fontSize');
        const fontSizeValue = document.getElementById('fontSizeValue');
        if (fontSize && fontSizeValue) {
            fontSize.addEventListener('input', (e) => {
                const value = parseInt(e.target.value);
                fontSizeValue.textContent = value + 'px';
                this.updateCurrentLanguageSetting('fontSize', value);
            });
        }

        // 字体颜色
        const fontColorPreset = document.getElementById('fontColorPreset');
        const fontColor = document.getElementById('fontColor');
        const colorPreview = document.getElementById('colorPreview');

        if (fontColorPreset) {
            fontColorPreset.addEventListener('change', (e) => {
                const value = e.target.value;
                if (value === 'custom') {
                    fontColor.style.display = 'block';
                    fontColor.click();
                } else {
                    fontColor.style.display = 'none';
                    this.updateCurrentLanguageSetting('fontColor', value);
                    if (colorPreview) {
                        colorPreview.style.backgroundColor = value;
                    }
                }
            });
        }

        if (fontColor) {
            fontColor.addEventListener('change', (e) => {
                const value = e.target.value;
                this.updateCurrentLanguageSetting('fontColor', value);
                if (colorPreview) {
                    colorPreview.style.backgroundColor = value;
                }
            });
        }

        // 高级设置控件
        this.bindAdvancedControls();
    }

    bindAdvancedControls() {
        // 字体类型
        const fontFamily = document.getElementById('fontFamily');
        if (fontFamily) {
            // 去掉"系统默认"，优先提供 Noto Serif
            const fontOptions = [
                { value: '"Noto Serif", Georgia, serif', text: 'Noto Serif' },
                { value: 'Arial, sans-serif', text: 'Arial' },
                { value: 'Georgia, serif', text: 'Georgia' },
                { value: '"Times New Roman", serif', text: 'Times New Roman' },
                { value: '"Courier New", monospace', text: 'Courier New' },
                { value: '"Helvetica Neue", sans-serif', text: 'Helvetica Neue' },
                { value: '"Songti SC", serif', text: '宋体' },
                { value: '"Microsoft YaHei", sans-serif', text: '微软雅黑' },
                { value: '"PingFang SC", sans-serif', text: '苹方' }
            ];

            fontFamily.innerHTML = fontOptions.map(option =>
                `<option value='${option.value}'>${option.text}</option>`
            ).join('');

            // 初始化时使用当前设置的字体值
            const currentSettings = this.currentLanguage === 'english' ? this.englishSettings : this.chineseSettings;
            const currentFontFamily = currentSettings.fontFamily || (this.currentLanguage === 'english'
                ? '"Noto Serif", Georgia, serif'
                : '"Songti SC", serif');

            this.setSelectValue(fontFamily, currentFontFamily);

            fontFamily.addEventListener('change', (e) => {
                this.updateCurrentLanguageSetting('fontFamily', e.target.value);
            });
        }

        // 字体粗细
        const fontWeight = document.getElementById('fontWeight');
        if (fontWeight) {
            fontWeight.addEventListener('change', (e) => {
                this.updateCurrentLanguageSetting('fontWeight', e.target.value);
            });
        }
    }

    // ========================================
    // 语言切换
    // ========================================
    switchLanguage(language) {
        this.currentLanguage = language;

        // 更新按钮状态
        document.querySelectorAll('.lang-btn').forEach(btn => {
            btn.classList.remove('active');
        });
        const langTab = document.getElementById(language + 'Tab');
        if (langTab) langTab.classList.add('active');

        // 切换预设显示
        const englishPresets = document.getElementById('englishPresets');
        const chinesePresets = document.getElementById('chinesePresets');

        if (englishPresets && chinesePresets) {
            if (language === 'english') {
                englishPresets.style.display = 'grid';
                chinesePresets.style.display = 'none';
            } else {
                englishPresets.style.display = 'none';
                chinesePresets.style.display = 'grid';
            }
        }

        // 加载当前语言设置到UI
        this.loadLanguageSettingsToUI(language);
    }

    // ========================================
    // 设置管理
    // ========================================
    updateCurrentLanguageSetting(key, value) {
        const settings = this.currentLanguage === 'english' ? this.englishSettings : this.chineseSettings;
        settings[key] = value;

        // 保存设置
        this.updateSettings({
            language: this.currentLanguage,
            data: { [key]: value }
        });

        // 显示保存状态
        // Toast.success('设置已保存'); // 已保存反馈改为静默，UI变化已足够反馈
    }

    loadLanguageSettingsToUI(language) {
        const settings = language === 'english' ? this.englishSettings : this.chineseSettings;

        // 字体大小
        if (settings.fontSize !== undefined) {
            const fontSize = document.getElementById('fontSize');
            const fontSizeValue = document.getElementById('fontSizeValue');
            if (fontSize) fontSize.value = settings.fontSize;
            if (fontSizeValue) fontSizeValue.textContent = settings.fontSize + 'px';
        }

        // 字体颜色
        if (settings.fontColor) {
            const fontColorPreset = document.getElementById('fontColorPreset');
            const fontColor = document.getElementById('fontColor');
            const colorPreview = document.getElementById('colorPreview');

            // 检查是否为预设颜色
            const isPresetColor = Array.from(fontColorPreset?.options || []).some(option => option.value === settings.fontColor);

            if (fontColorPreset) {
                if (isPresetColor) {
                    fontColorPreset.value = settings.fontColor;
                    if (fontColor) fontColor.style.display = 'none';
                } else {
                    fontColorPreset.value = 'custom';
                    if (fontColor) {
                        fontColor.style.display = 'block';
                        fontColor.value = settings.fontColor;
                    }
                }
            }

            if (colorPreview) {
                colorPreview.style.backgroundColor = settings.fontColor;
            }
        }

        // 高级设置 - 字体类型
        const fontFamily = document.getElementById('fontFamily');
        if (fontFamily) {
            // 如果存储的 fontFamily 为空，使用默认值
            const fontFamilyValue = settings.fontFamily || (language === 'english'
                ? '"Noto Serif", Georgia, serif'
                : '"Songti SC", serif');

            this.setSelectValue(fontFamily, fontFamilyValue);
        }

        if (settings.fontWeight) {
            const fontWeight = document.getElementById('fontWeight');
            if (fontWeight) fontWeight.value = settings.fontWeight;
        }
    }

    // ========================================
    // 获取当前视频ID的辅助方法
    // ========================================
    async getCurrentVideoId() {
        try {
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            const currentTab = tabs[0];
            if (!currentTab) return null;

            return await new Promise((resolve) => {
                chrome.tabs.sendMessage(currentTab.id, { action: 'getVideoInfo' }, (response) => {
                    if (chrome.runtime.lastError || !response || !response.videoId) {
                        resolve(null);
                    } else {
                        resolve(response.videoId);
                    }
                });
            });
        } catch {
            return null;
        }
    }

    async getTranslationStatus(videoId) {
        const currentVideoId = videoId === undefined
            ? await this.getCurrentVideoId()
            : videoId;
        const response = await chrome.runtime.sendMessage({
            action: 'getTranslationStatus',
            videoId: currentVideoId
        });
        if (!response?.success) {
            throw new Error(response?.error || '读取翻译状态失败');
        }
        return response.status || {
            isTranslating: false,
            progress: null,
            cachedResult: null
        };
    }

    // ========================================
    // 文件处理
    // ========================================
    async loadCurrentState() {
        try {
            const response = await chrome.runtime.sendMessage({ action: 'getSubtitleSettings' });
            if (response.success) {
                const {
                    subtitleEnabled,
                    englishSettings,
                    chineseSettings
                } = response.data;

                const subtitleToggle = document.getElementById('subtitleToggle');
                if (subtitleToggle) subtitleToggle.checked = subtitleEnabled;

                const defaultEnglishSettings = getDefaultEnglishSettings();
                const defaultChineseSettings = getDefaultChineseSettings();
                const isEmpty = (obj) => !obj || window.SubtitleConfig.isEmptySettings(obj);
                this.englishSettings = isEmpty(englishSettings) ? defaultEnglishSettings : englishSettings;
                this.chineseSettings = isEmpty(chineseSettings) ? defaultChineseSettings : chineseSettings;

                let needPersistFix = false;
                if (!this.englishSettings.fontFamily || this.englishSettings.fontFamily === 'inherit') {
                    this.englishSettings.fontFamily = defaultEnglishSettings.fontFamily;
                    needPersistFix = true;
                }
                if (!this.chineseSettings.fontWeight) {
                    this.chineseSettings.fontWeight = defaultChineseSettings.fontWeight;
                    needPersistFix = true;
                }

                if (needPersistFix) {
                    try {
                        await this.updateSettings({ language: 'english', data: { fontFamily: this.englishSettings.fontFamily } });
                        await this.updateSettings({
                            language: 'chinese', data: {
                                fontWeight: this.chineseSettings.fontWeight,
                                fontFamily: this.chineseSettings.fontFamily
                            }
                        });
                    } catch {}
                }
                this.loadLanguageSettingsToUI(this.currentLanguage);
            }
        } catch {
            Toast.error('加载设置失败');
        }
    }

    async toggleSubtitle(enabled) {
        try {
            const response = await chrome.runtime.sendMessage({
                action: 'toggleSubtitle',
                enabled: enabled
            });

            if (response.success) {
                return;
            } else {
                throw new Error(response.error);
            }
        } catch (error) {
            Toast.error('操作失败: ' + error.message);

            // 恢复开关状态
            const subtitleToggle = document.getElementById('subtitleToggle');
            if (subtitleToggle) subtitleToggle.checked = !enabled;
        }
    }

    async updateSettings(settings) {
        try {
            await chrome.runtime.sendMessage({
                action: 'updateSettings',
                settings: settings
            });

            // 显示保存状态提示
            // Toast.success('设置已保存'); // 已保存反馈改为静默，UI变化已足够反馈
        } catch {}
    }

    resetToDefault() {
        // 获取默认设置（从统一配置中心）
        const defaultEnglishSettings = getDefaultEnglishSettings();
        const defaultChineseSettings = getDefaultChineseSettings();

        // 更新设置对象
        this.englishSettings = { ...defaultEnglishSettings };
        this.chineseSettings = { ...defaultChineseSettings };

        // 加载当前语言设置到UI
        this.loadLanguageSettingsToUI(this.currentLanguage);

        // 保存设置
        this.updateSettings({ language: 'english', data: defaultEnglishSettings });
        this.updateSettings({ language: 'chinese', data: defaultChineseSettings });

        // 显示状态
        // Toast.success('设置已保存'); // 已保存反馈改为静默，UI变化已足够反馈
        Toast.success('已恢复默认设置');
    }

    async getCurrentVideoInfo() {
        try {
            // 获取当前活动的YouTube标签页
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            if (tabs.length === 0) return;

            const currentTab = tabs[0];
            // 向content script发送消息获取视频信息（不依赖读取tab.url权限）
            chrome.tabs.sendMessage(currentTab.id, { action: 'getVideoInfo' }, (response) => {
                if (chrome.runtime.lastError || !response || !response.videoId) {
                    this.hasActiveVideo = false;
                    this.currentAutoSkipReason = null;
                    this.updateVideoDisplay(null, '未在YouTube页面');
                    this.syncAutoModeActionButtons();
                    return;
                }
                this.hasActiveVideo = true;
                this.currentAutoSkipReason = response.autoSkipReason || null;
                let statusText = response.subtitleLoaded ? '已加载字幕' : '等待开始';
                if (!response.subtitleLoaded) {
                    if (response.autoSkipReason === 'paused') {
                        statusText = '已暂停本视频';
                    } else if (response.autoSkipReason === 'non-english') {
                        statusText = '非英文已跳过';
                    } else if (response.autoSkipReason === 'no-english-track') {
                        statusText = '无英文字幕';
                    } else if (response.autoSkipReason === 'no-api') {
                        statusText = '需配置API';
                    } else if (response.autoSkipReason === 'no-permission') {
                        statusText = '需授权API';
                    } else if (response.autoSkipReason === 'fetch-failed') {
                        statusText = '自动获取失败';
                    } else if (this.translationPreferences?.triggerMode === 'auto') {
                        statusText = '自动监测中';
                    }
                }
                this.updateVideoDisplay(response.videoId, statusText, response.title);
                this.syncAutoModeActionButtons();
            });
        } catch {
            this.updateVideoDisplay(null, '获取失败');
        }
    }

    updateVideoDisplay(videoId, status, videoTitle = '') {
        const videoIdElement = document.getElementById('currentVideoId');
        const statusElement = document.getElementById('autoLoadStatus');

        if (videoIdElement) {
            const cleanTitle = typeof videoTitle === 'string' && videoTitle.trim() && videoTitle.trim() !== 'N/A'
                ? videoTitle.trim()
                : '';
            videoIdElement.textContent = videoId ? (cleanTitle || '当前视频') : '未检测到视频';
            videoIdElement.title = cleanTitle || videoId || '';
        }

        if (this.isTranslating) return;

        if (statusElement) {
            statusElement.textContent = status || '等待开始';

            // 更新状态样式
            statusElement.className = 'info-value load-status';
            if (status === '已加载字幕') {
                statusElement.classList.add('success');
            } else if (status && (status.includes('失败') || status.includes('错误') || status.includes('需配置') || status.includes('需授权'))) {
                statusElement.classList.add('error');
                statusElement.textContent = formatPopupError(status);
            } else if (status && (status.includes('加载中') || status.includes('检测中') || status.includes('监测中'))) {
                statusElement.classList.add('loading');
            }
        }
    }

    // ========================================
    // API配置管理（独立版本专用）
    // ========================================

    async loadApiConfig() {
        try {
            const result = await chrome.storage.local.get(['apiConfig', 'apiPermissionDraft']);
            const migration = window.SubtitleConfig.migrateApiConfig(result.apiConfig || {});
            this.apiConfig = migration.config;

            if (migration.changed) {
                await chrome.storage.local.set({ apiConfig: this.apiConfig });
            }
            if (result.apiPermissionDraft) {
                this.apiConfig = window.SubtitleConfig.normalizeApiConfig(result.apiPermissionDraft.apiConfig);
                this.newApiProviderDraft = result.apiPermissionDraft.newApiProviderDraft;
                this.hasApiPermissionDraft = true;
            }
        } catch {}
    }

    async persistApiConfig() {
        const migration = window.SubtitleConfig.migrateApiConfig(this.apiConfig);
        this.apiConfig = migration.config;
        await chrome.storage.local.set({ apiConfig: this.apiConfig });
    }

    async saveApiConfig() {
        try {
            this.syncActiveProviderFields();
            await this.persistApiConfig();
            await chrome.storage.local.remove('apiPermissionDraft');
            this.hasApiPermissionDraft = false;
            Toast.success('API配置已保存');
        } catch (error) {
            Toast.error('保存失败: ' + error.message);
        }
    }

    initApiSettingsUI() {
        // 填充目标语言下拉框
        const targetLangSelect = document.getElementById('targetLanguage');
        if (targetLangSelect && window.SubtitleConfig?.SUPPORTED_LANGUAGES) {
            targetLangSelect.innerHTML = window.SubtitleConfig.SUPPORTED_LANGUAGES.map(l =>
                `<option value="${l.value}">${l.text}</option>`
            ).join('');
        }

        // 加载保存的配置到UI
        this.loadApiConfigToUI();
    }

    loadApiConfigToUI() {
        this.apiConfig = window.SubtitleConfig.normalizeApiConfig(this.apiConfig);
        const activeProvider = this.getEditingApiProvider();
        const providerName = document.getElementById('apiProviderName');
        const apiBaseUrl = document.getElementById('apiBaseUrl');
        const apiKey = document.getElementById('apiKey');
        const llmModel = document.getElementById('llmModel');
        const targetLanguage = document.getElementById('targetLanguage');
        const threadNum = document.getElementById('threadNum');

        this.renderApiProviderOptions();
        if (providerName) providerName.value = activeProvider?.name || '';
        if (apiBaseUrl) apiBaseUrl.value = this.getApiBaseUrlInputValue(activeProvider);
        if (apiKey) apiKey.value = activeProvider?.openaiApiKey || '';
        if (llmModel) llmModel.value = activeProvider?.llmModel || '';
        if (targetLanguage) this.setSelectValue(targetLanguage, this.apiConfig.targetLanguage);
        if (threadNum) {
            threadNum.value = activeProvider?.threadNum ||
                window.SubtitleConfig.DEFAULT_API_CONFIG.threadNum;
        }
        this.updateConcurrencyInputLimit(activeProvider?.llmModel || '');
        this.updateApiTabViewState(activeProvider);

        // 检查API状态
        if (this.newApiProviderDraft) {
            const apiStatus = document.getElementById('apiStatus');
            if (apiStatus) apiStatus.style.display = 'none';
        }
    }

    bindApiSettingsEvents() {
        const providerSelect = document.getElementById('apiProviderSelect');
        if (providerSelect) {
            providerSelect.addEventListener('change', (e) => {
                if (this.newApiProviderDraft) {
                    if (e.target.value === this.newApiProviderDraft.id) return;
                    this.newApiProviderDraft = null;
                    this.hasApiPermissionDraft = false;
                    Promise.resolve(chrome.storage.local.remove('apiPermissionDraft')).catch(() => {});
                } else {
                    this.collectActiveProviderFromUI();
                }
                this.apiConfig.activeProviderId = e.target.value;
                this.apiConfig.requiresProviderSelection = !e.target.value;
                this.syncActiveProviderFields();
                const apiStatus = document.getElementById('apiStatus');
                if (apiStatus) apiStatus.style.display = 'none';
                this.loadApiConfigToUI();
            });
        }

        const addProviderBtn = document.getElementById('addProviderBtn');
        if (addProviderBtn) {
            addProviderBtn.addEventListener('click', () => this.addApiProvider());
        }

        const deleteProviderBtn = document.getElementById('deleteProviderBtn');
        if (deleteProviderBtn) {
            deleteProviderBtn.addEventListener('click', () => this.handleDeleteProviderClick());
        }

        const cancelDraftBtn = document.getElementById('cancelDraftBtn');
        if (cancelDraftBtn) {
            cancelDraftBtn.addEventListener('click', () => this.cancelApiProviderDraft());
        }

        const providerName = document.getElementById('apiProviderName');
        if (providerName) {
            providerName.addEventListener('input', (e) => {
                const provider = this.getEditingApiProvider();
                if (!provider || this.isDefaultApiProvider(provider)) return;
                provider.name = e.target.value.trim();
                this.renderApiProviderOptions();
            });
        }

        // API Base URL
        const apiBaseUrl = document.getElementById('apiBaseUrl');
        if (apiBaseUrl) {
            const updateBaseUrl = (e) => {
                const provider = this.getEditingApiProvider();
                if (!provider || this.isDefaultApiProvider(provider)) return;
                provider.openaiBaseUrl = e.target.value.trim();
                this.permissionCheckSeq = (this.permissionCheckSeq || 0) + 1;
                const noticeEl = document.getElementById('apiPermissionNotice');
                if (noticeEl) noticeEl.style.display = 'none';
                if (!this.newApiProviderDraft) this.syncActiveProviderFields();
            };
            apiBaseUrl.addEventListener('input', updateBaseUrl);
            apiBaseUrl.addEventListener('change', updateBaseUrl);
        }

        // API Key
        const apiKey = document.getElementById('apiKey');
        if (apiKey) {
            const updateApiKey = (e) => {
                const provider = this.getEditingApiProvider();
                if (!provider) return;
                provider.openaiApiKey = e.target.value.trim();
                if (!this.newApiProviderDraft) this.syncActiveProviderFields();
            };
            apiKey.addEventListener('input', updateApiKey);
            apiKey.addEventListener('change', updateApiKey);
        }

        // API Key 可见性切换
        const toggleVisibility = document.getElementById('toggleApiKeyVisibility');
        if (toggleVisibility && apiKey) {
            toggleVisibility.addEventListener('click', () => {
                apiKey.type = apiKey.type === 'password' ? 'text' : 'password';
            });
        }

        // LLM模型输入
        const llmModel = document.getElementById('llmModel');
        if (llmModel) {
            llmModel.addEventListener('input', (e) => {
                const provider = this.getEditingApiProvider();
                if (!provider) return;
                provider.llmModel = e.target.value.trim();
                this.updateConcurrencyInputLimit(provider.llmModel);
                provider.threadNum = this.normalizeThreadNum(
                    document.getElementById('threadNum')?.value,
                    provider.llmModel
                );
                if (!this.newApiProviderDraft) this.syncActiveProviderFields();
            });
        }

        // 主翻译区的目标语言（仅更新存储中的 targetLanguage，避免把 API 页未保存编辑一并落盘）
        const targetLanguage = document.getElementById('targetLanguage');
        if (targetLanguage) {
            targetLanguage.addEventListener('change', async (e) => {
                const nextLanguage = e.target.value;
                this.apiConfig.targetLanguage = nextLanguage;
                try {
                    const result = await chrome.storage.local.get(['apiConfig']);
                    const storedConfig = window.SubtitleConfig.normalizeApiConfig(
                        result?.apiConfig || this.apiConfig
                    );
                    storedConfig.targetLanguage = nextLanguage;
                    const migration = window.SubtitleConfig.migrateApiConfig(storedConfig);
                    await chrome.storage.local.set({ apiConfig: migration.config });
                } catch {}
            });
        }

        // 并发数
        const threadNum = document.getElementById('threadNum');
        if (threadNum) {
            threadNum.addEventListener('input', (e) => {
                const provider = this.getEditingApiProvider();
                if (!provider) return;
                const value = this.normalizeThreadNum(e.target.value, provider.llmModel);
                provider.threadNum = value;
                e.target.value = String(value);
                if (!this.newApiProviderDraft) this.syncActiveProviderFields();
            });
        }

        // 测试连接按钮
        const testApiBtn = document.getElementById('testApiBtn');
        if (testApiBtn) {
            testApiBtn.addEventListener('click', () => this.testApiConnection());
        }

        // 保存配置按钮
        const saveApiBtn = document.getElementById('saveApiBtn');
        if (saveApiBtn) {
            saveApiBtn.addEventListener('click', () => this.saveApiConfigFromUI());
        }

    }

    renderApiProviderOptions() {
        const providerSelect = document.getElementById('apiProviderSelect');
        if (!providerSelect) return;

        const builtinProviders = this.apiConfig.providers.filter(provider =>
            this.isDefaultApiProvider(provider)
        );
        const customProviders = this.apiConfig.providers.filter(provider =>
            !this.isDefaultApiProvider(provider)
        );

        const parts = [
            '<option value="" disabled hidden>请选择 API 供应商</option>',
        ];

        if (builtinProviders.length > 0) {
            parts.push(
                `<optgroup label="内置供应商">${builtinProviders.map(provider =>
                    `<option value="${this.escapeHtml(provider.id)}">${this.escapeHtml(provider.name)}</option>`
                ).join('')}</optgroup>`
            );
        }

        const customOptions = customProviders.map(provider =>
            `<option value="${this.escapeHtml(provider.id)}">${this.escapeHtml(this.deriveProviderDisplayName(provider))}</option>`
        );
        if (this.newApiProviderDraft) {
            const draftLabel = this.newApiProviderDraft.name?.trim() || 'OpenAI 兼容';
            customOptions.push(
                `<option value="${this.escapeHtml(this.newApiProviderDraft.id)}">✦ 新建：${this.escapeHtml(draftLabel)}</option>`
            );
        }
        if (customOptions.length > 0) {
            parts.push(
                `<optgroup label="OpenAI 兼容（第三方 / 本地）">${customOptions.join('')}</optgroup>`
            );
        }

        providerSelect.innerHTML = parts.join('');
        this.setSelectValue(
            providerSelect,
            this.newApiProviderDraft?.id || this.apiConfig.activeProviderId || ''
        );
    }

    addApiProvider() {
        this.resetDeleteConfirmation();
        this.newApiProviderDraft = this.createDefaultApiProvider();
        this.loadApiConfigToUI();
        document.getElementById('apiBaseUrl')?.focus?.();
    }

    async cancelApiProviderDraft() {
        if (!this.newApiProviderDraft) return;
        this.newApiProviderDraft = null;
        this.hasApiPermissionDraft = false;
        try {
            await chrome.storage.local.remove('apiPermissionDraft');
        } catch {}
        const apiStatus = document.getElementById('apiStatus');
        if (apiStatus) apiStatus.style.display = 'none';
        this.loadApiConfigToUI();
    }

    handleDeleteProviderClick() {
        const currentId = this.apiConfig.activeProviderId;
        if (!currentId || this.isDefaultApiProvider(currentId) || this.newApiProviderDraft) {
            return;
        }
        if (this.pendingDeleteProviderId === currentId) {
            this.resetDeleteConfirmation();
            void this.deleteActiveApiProvider();
            return;
        }
        this.resetDeleteConfirmation();
        this.pendingDeleteProviderId = currentId;
        const deleteProviderBtn = document.getElementById('deleteProviderBtn');
        if (deleteProviderBtn) {
            deleteProviderBtn.textContent = '确认删除';
            deleteProviderBtn.classList.add('confirming');
        }
        this.pendingDeleteTimer = setTimeout(() => {
            this.resetDeleteConfirmation();
        }, 3000);
    }

    async deleteActiveApiProvider() {
        const currentId = this.apiConfig.activeProviderId;
        if (!currentId || this.isDefaultApiProvider(currentId)) {
            return;
        }

        this.resetDeleteConfirmation();
        try {
            const result = await chrome.storage.local.get(['apiConfig']);
            const storedConfig = window.SubtitleConfig.normalizeApiConfig(
                result?.apiConfig || this.apiConfig
            );
            storedConfig.providers = storedConfig.providers.filter(
                provider => provider.id !== currentId
            );
            storedConfig.activeProviderId = '';
            storedConfig.requiresProviderSelection = true;

            const migration = window.SubtitleConfig.migrateApiConfig(storedConfig);
            this.apiConfig = migration.config;
            this.syncActiveProviderFields();

            await chrome.storage.local.set({ apiConfig: this.apiConfig });
            await chrome.storage.local.remove('apiPermissionDraft');
            this.hasApiPermissionDraft = false;
            Toast.success('供应商已删除');
        } catch (error) {
            Toast.error('删除失败: ' + error.message);
        }
        this.loadApiConfigToUI();
    }

    validateProviderForSubmit(provider, { requireBuiltinKey = false } = {}) {
        if (!provider) {
            return '请先选择 API 供应商';
        }
        const isDefault = this.isDefaultApiProvider(provider);
        if (!isDefault) {
            if (!provider.openaiBaseUrl) {
                return '自定义模型必须填写 API Base URL 和翻译模型';
            }
            if (typeof window.SubtitleConfig.getApiEndpointValidationError === 'function') {
                const urlError = window.SubtitleConfig.getApiEndpointValidationError(
                    provider.openaiBaseUrl
                );
                if (urlError) {
                    return urlError;
                }
            }
        }
        if (!provider.llmModel) {
            return '请填写翻译模型';
        }
        if (requireBuiltinKey && isDefault && !provider.openaiApiKey) {
            return '请填写 API Key';
        }
        return null;
    }

    async saveApiConfigFromUI() {
        const provider = this.collectActiveProviderFromUI();
        const validationError = this.validateProviderForSubmit(provider, {
            requireBuiltinKey: false,
        });
        if (validationError) {
            Toast.error(validationError);
            return;
        }

        try {
            await this.requestApiHostPermission(provider, true);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            Toast.error(`API 权限未授予: ${message}`);
            return;
        }

        const isDefault = this.isDefaultApiProvider(provider);
        if (!isDefault) {
            provider.name = this.deriveProviderDisplayName(provider);
        }
        if (this.newApiProviderDraft) {
            this.apiConfig.providers.push({ ...provider });
            this.apiConfig.activeProviderId = provider.id;
            this.newApiProviderDraft = null;
            this.syncActiveProviderFields();
        }
        this.apiConfig.requiresProviderSelection = false;
        await this.saveApiConfig();
        this.loadApiConfigToUI();

        if (isDefault && !provider.openaiApiKey) {
            this.showApiStatus('warning', '配置已保存；官方供应商调用前需填写 API Key');
        } else {
            const apiStatus = document.getElementById('apiStatus');
            if (apiStatus) apiStatus.style.display = 'none';
        }
    }

    async testApiConnection() {
        this.showApiStatus('loading', '正在验证模型调用...');
        const provider = this.collectActiveProviderFromUI();
        const validationError = this.validateProviderForSubmit(provider, {
            requireBuiltinKey: true,
        });
        if (validationError) {
            this.showApiStatus('error', validationError);
            return;
        }

        try {
            await this.requestApiHostPermission(provider, true);
            const noticeEl = document.getElementById('apiPermissionNotice');
            if (noticeEl) noticeEl.style.display = 'none';

            // 测试现有供应商时同步最新配置，并清理权限草稿避免下次误恢复
            if (!this.newApiProviderDraft) {
                await this.persistApiConfig();
                await chrome.storage.local.remove('apiPermissionDraft');
                this.hasApiPermissionDraft = false;
            }

            await window.SubtitleConfig.testApiProvider(provider);
            this.showApiStatus('success', '模型调用成功');
        } catch (error) {
            this.showApiStatus('error', `模型调用失败: ${error.message}`);
        }
    }

    showApiStatus(type, message) {
        const apiStatus = document.getElementById('apiStatus');
        const apiStatusText = document.getElementById('apiStatusText');

        if (apiStatus) {
            apiStatus.style.display = 'flex';
            apiStatus.className = `api-status ${type}`;
        }
        if (apiStatusText) {
            apiStatusText.textContent = type === 'error' ? formatPopupError(message) : message;
        }
    }

    async requestApiHostPermission(providerOrBaseUrl, preserveDraft = false) {
        if (
            typeof providerOrBaseUrl === 'object' &&
            this.isDefaultApiProvider(providerOrBaseUrl)
        ) {
            return Promise.resolve();
        }

        const baseUrl = typeof providerOrBaseUrl === 'string'
            ? providerOrBaseUrl
            : providerOrBaseUrl?.openaiBaseUrl;
        const originPattern = window.SubtitleConfig.getApiHostPermissionPattern(baseUrl);

        if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
            return Promise.reject(new Error('当前扩展不支持动态 API 权限，请重新加载扩展'));
        }

        // 授权窗口可能关闭 popup；先保存编辑快照，不能依赖授权回调继续保存。
        // 草稿与已生效配置分开，测试连接或拒绝授权都不会切换当前供应商。
        if (preserveDraft) {
            await chrome.storage.local.set({
                apiPermissionDraft: {
                    apiConfig: this.apiConfig,
                    newApiProviderDraft: this.newApiProviderDraft,
                }
            });
            this.hasApiPermissionDraft = true;
        }

        return new Promise((resolve, reject) => {
            chrome.permissions.request({ origins: [originPattern] }, (granted) => {
                const lastError = chrome.runtime.lastError;
                if (lastError) {
                    reject(new Error(lastError.message));
                    return;
                }

                if (!granted) {
                    reject(new Error(`用户拒绝访问 ${originPattern.replace(/\/\*$/, '')}`));
                    return;
                }

                resolve();
            });
        });
    }

    // ========================================
    // 翻译功能（独立版本专用）
    // ========================================

    /**
     * 检查是否有正在进行的翻译,如果有则恢复进度条显示
     */
    normalizeTranslationPreferences(preferences) {
        if (typeof window.SubtitleConfig?.normalizeTranslationPreferences === 'function') {
            return window.SubtitleConfig.normalizeTranslationPreferences(preferences);
        }
        return {
            triggerMode: preferences?.triggerMode === 'manual' ? 'manual' : 'auto',
        };
    }

    async loadTranslationPreferences() {
        try {
            const result = await chrome.storage.local.get(['translationPreferences']);
            this.translationPreferences = this.normalizeTranslationPreferences(
                result.translationPreferences
            );
        } catch {
            this.translationPreferences = this.normalizeTranslationPreferences();
        }
        this.renderTranslationPreferencesUI();
    }

    renderTimelineSegments(state = {}) {
        const container = document.getElementById('timelineSegments');
        const hintEl = document.getElementById('timelineHint');
        const progressText = document.getElementById('progressText');

        const totalBatches = Number.isFinite(state.totalBatches) && state.totalBatches > 0
            ? Math.floor(state.totalBatches)
            : 0;
        const completedSet = new Set(
            Array.isArray(state.completedBatchIndices)
                ? state.completedBatchIndices
                : []
        );
        const inFlightSet = new Set(
            Array.isArray(state.inFlightBatchIndices)
                ? state.inFlightBatchIndices
                : []
        );
        const completedCount = completedSet.size > 0
            ? completedSet.size
            : (Number.isFinite(state.completedCount) ? Math.max(0, Math.floor(state.completedCount)) : 0);

        if (container) {
            if (totalBatches === 0) {
                container.innerHTML = Array.from({ length: 16 }, () => '<span class="timeline-seg"></span>').join('');
            } else {
                const slotCount = Math.min(totalBatches, 24);
                const segmentsHtml = [];
                for (let slot = 0; slot < slotCount; slot++) {
                    const start = Math.floor((slot * totalBatches) / slotCount);
                    const end = Math.max(start + 1, Math.floor(((slot + 1) * totalBatches) / slotCount));
                    let hasActive = false;
                    let hasDone = false;
                    for (let idx = start; idx < end; idx++) {
                        if (inFlightSet.has(idx)) hasActive = true;
                        if (completedSet.has(idx)) hasDone = true;
                    }
                    const cls = hasActive
                        ? 'timeline-seg active'
                        : hasDone
                            ? 'timeline-seg done'
                            : 'timeline-seg';
                    segmentsHtml.push(`<span class="${cls}"></span>`);
                }
                container.innerHTML = segmentsHtml.join('');
            }
        }

        if (hintEl) {
            if (state.isComplete && totalBatches > 0) {
                hintEl.textContent = '全部片段已缓存';
            } else if (inFlightSet.size > 0) {
                hintEl.textContent = '正在翻译当前播放片段';
            } else if (completedCount > 0) {
                hintEl.textContent = '仅翻译观看位置附近';
            } else if (state.preparing) {
                hintEl.textContent = '正在获取字幕并定位当前进度';
            } else {
                hintEl.textContent = '未开始翻译';
            }
        }

        if (progressText) {
            progressText.textContent = totalBatches > 0
                ? `已译 ${completedCount} / ${totalBatches} 段`
                : `已译 ${completedCount} 段`;
        }
    }

    renderTranslationPreferencesUI() {
        const prefs = this.normalizeTranslationPreferences(this.translationPreferences);
        const isAuto = prefs.triggerMode === 'auto';

        const autoToggle = document.getElementById('autoTranslateToggle');
        if (autoToggle) {
            autoToggle.checked = isAuto;
        }
        const autoDesc = document.getElementById('autoTranslateDesc');
        if (autoDesc) {
            autoDesc.textContent = isAuto
                ? '打开新英文视频自动随看随翻'
                : '关闭后仅在手动点击时启动';
        }

        const autoActions = document.getElementById('autoModeActions');
        const manualActions = document.getElementById('manualModeActions');
        if (autoActions) autoActions.style.display = isAuto ? 'flex' : 'none';
        if (manualActions) manualActions.style.display = isAuto ? 'none' : 'flex';

        this.syncAutoModeActionButtons();
    }

    syncAutoModeActionButtons() {
        const pauseResumeBtn = document.getElementById('autoPauseResumeBtn');
        const retranslateBtn = document.getElementById('autoRetranslateBtn');
        if (pauseResumeBtn) {
            if (this.isTranslating) {
                pauseResumeBtn.textContent = '暂停本视频';
            } else if (this.currentAutoSkipReason === 'paused') {
                pauseResumeBtn.textContent = '恢复本视频';
            } else {
                pauseResumeBtn.textContent = '翻译本视频';
            }
            pauseResumeBtn.disabled = false;
        }
        if (retranslateBtn) {
            retranslateBtn.disabled = false;
        }
    }

    async updateTranslationPreference(key, value) {
        const previous = this.normalizeTranslationPreferences(this.translationPreferences);
        const next = this.normalizeTranslationPreferences({
            ...previous,
            [key]: value,
        });
        this.translationPreferences = next;
        this.renderTranslationPreferencesUI();

        try {
            const response = await chrome.runtime.sendMessage({
                action: 'updateTranslationPreferences',
                preferences: next,
            });
            if (response?.preferences) {
                this.translationPreferences = this.normalizeTranslationPreferences(
                    response.preferences
                );
                this.renderTranslationPreferencesUI();
            }
        } catch {
            try {
                await chrome.storage.local.set({ translationPreferences: next });
            } catch {
                Toast.error('偏好设置保存失败');
            }
        }

        if (key === 'triggerMode' && previous.triggerMode === 'auto' && next.triggerMode === 'manual') {
            if (this.isTranslating) {
                this.resetTranslationButton();
            }
            await this.getCurrentVideoInfo();
            await this.updateTranslateButton();
        } else if (key === 'triggerMode' && previous.triggerMode === 'manual' && next.triggerMode === 'auto') {
            this.currentAutoSkipReason = null;
            this.startProgressListener();
            this.syncAutoModeActionButtons();
        }
    }

    async retranslateCurrentVideo() {
        if (this.isTranslating) {
            await this.forceResetTranslation();
        }
        await this.startTranslation();
    }

    async checkTranslationProgress() {
        try {
            const status = await this.getTranslationStatus();
            const progress = status.progress;

            if (progress && (progress.isTranslating || progress.activeSession)) {
                this.isTranslating = true;
                this.showTranslationProgress(progress);
                this.startProgressListener();
            } else if (status.cachedResult) {
                const cached = status.cachedResult;
                this.renderTimelineSegments({
                    totalBatches: cached.totalBatches || 0,
                    completedBatchIndices: cached.completedBatchIndices || [],
                    completedCount: cached.completedBatchIndices?.length || 0,
                    isComplete: Boolean(cached.isComplete),
                });
            }
        } catch {}
    }

    setLoadStatus(text, variant = '', detail = '') {
        const statusElement = document.getElementById('autoLoadStatus');
        if (!statusElement) return;
        const className = variant ? `info-value load-status ${variant}` : 'info-value load-status';
        const title = detail || text;
        if (
            statusElement.textContent === text
            && statusElement.className === className
            && statusElement.title === title
        ) {
            return;
        }
        statusElement.textContent = text;
        statusElement.className = className;
        statusElement.title = title;
    }

    showTranslationProgress(progress) {
        this.isTranslating = true;
        const translateBtn = document.getElementById('translateBtn');

        if (translateBtn) {
            translateBtn.disabled = false; // 允许点击停止
            translateBtn.innerHTML = '<span class="btn-text">停止翻译</span>';
            translateBtn.classList.add('translating');
        }

        const current = Number.isFinite(progress.current) ? progress.current : 0;
        const total = Number.isFinite(progress.total) && progress.total > 0
            ? progress.total
            : 0;
        const completedBatchIndices = Array.isArray(progress.completedBatchIndices)
            ? progress.completedBatchIndices
            : Array.from({ length: current }, (_, i) => i);
        const inFlightBatchIndices = Array.isArray(progress.inFlightBatchIndices)
            ? progress.inFlightBatchIndices
            : [];

        this.renderTimelineSegments({
            totalBatches: total,
            completedBatchIndices,
            inFlightBatchIndices,
            completedCount: current,
            isComplete: Boolean(progress.completed),
        });

        if (!progress.isTranslating && progress.activeSession) {
            this.setLoadStatus('跟随播放中', 'success');
        } else {
            this.setLoadStatus('翻译中', 'translating');
        }
        this.syncAutoModeActionButtons();
    }

    showTranslationError(error, { notify = true } = {}) {
        const detail = formatPopupError(error);
        this.setLoadStatus('失败', 'error', detail);
        if (notify) Toast.error(error);
        this.resetTranslationButton();
        void this.updateTranslateButton();
    }

    async showTranslationCompleted(options = {}) {
        this.setLoadStatus('完成', 'success');
        if (options.progress) {
            const total = options.progress.total || 0;
            this.renderTimelineSegments({
                totalBatches: total,
                completedBatchIndices: options.progress.completedBatchIndices || Array.from({ length: total }, (_, i) => i),
                completedCount: total,
                isComplete: true,
            });
        }

        if (options.enableSubtitle) {
            await this.toggleSubtitle(true);
        }

        this.resetTranslationButton();
        await this.updateTranslateButton();
    }

    startProgressListener() {
        if (this._progressListener) return;

        const listener = async (changes, areaName) => {
            if (areaName !== 'local' || !changes.translationProgress) return;

            const newValue = (await this.getTranslationStatus()).progress;
            if (this._progressListener !== listener || this._isCancelling) return;

            if (newValue && (newValue.isTranslating || newValue.activeSession)) {
                this.showTranslationProgress(newValue);
            } else if (newValue && newValue.error) {
                if (!this._progressListener) return;
                chrome.storage.onChanged.removeListener(this._progressListener);
                this._progressListener = null;
                this.showTranslationError(newValue.error);
            } else if (newValue && newValue.completed) {
                if (!this._progressListener) return;
                chrome.storage.onChanged.removeListener(this._progressListener);
                this._progressListener = null;
                await this.showTranslationCompleted({ enableSubtitle: true, progress: newValue });
            } else if (!this.isTranslating) {
                await this.getCurrentVideoInfo();
            }
        };

        this._progressListener = listener;
        chrome.storage.onChanged.addListener(listener);
    }

    /**
     * 停止当前视频的按需翻译会话
     */
    async forceResetTranslation() {
        if (this._isCancelling) return;
        this._isCancelling = true;
        // 同步使所有尚在等待权限、字幕或后台响应的旧流程失效。
        const operation = this._translationOperation;
        this._translationOperation = null;
        const currentVideoId = operation?.videoId || await this.getCurrentVideoId();

        try {
            await chrome.runtime.sendMessage({
                action: 'cancelTranslation',
                videoId: currentVideoId
            });
        } catch {}

        // 停止监听
        if (this._progressListener) {
            chrome.storage.onChanged.removeListener(this._progressListener);
            this._progressListener = null;
        }

        const isAuto = this.translationPreferences?.triggerMode === 'auto';
        if (isAuto) {
            this.currentAutoSkipReason = 'paused';
            this.setLoadStatus('已暂停本视频');
        } else {
            this.setLoadStatus('已停止');
        }

        // 重置 UI
        this._isCancelling = false;
        this.resetTranslationButton();
        await this.updateTranslateButton();
    }

    /**
     * 重置翻译按钮状态
     */
    resetTranslationButton() {
        this.isTranslating = false;
        const translateBtn = document.getElementById('translateBtn');
        if (translateBtn) {
            translateBtn.disabled = false;
            translateBtn.innerHTML = '<span class="btn-text">开始翻译</span>';
            translateBtn.classList.remove('translating');
        }
        this.syncAutoModeActionButtons();
    }

    /**
     * 根据缓存状态更新翻译按钮文案
     */
    async updateTranslateButton() {
        const translateBtn = document.getElementById('translateBtn');
        if (!translateBtn || this.isTranslating) return;

        const operation = this._translationOperation;
        const currentVideoId = await this.getCurrentVideoId();
        if (this.isTranslating || this._translationOperation !== operation) return;
        if (!currentVideoId) {
            translateBtn.innerHTML = '<span class="btn-text">开始翻译</span>';
            return;
        }

        const cached = (await this.getTranslationStatus(currentVideoId)).cachedResult;
        if (this.isTranslating || this._translationOperation !== operation) return;

        if (cached && (cached.englishSubtitles?.length > 0 || cached.chineseSubtitles?.length > 0)) {
            translateBtn.innerHTML = '<span class="btn-text">重新翻译</span>';
            if (cached.totalBatches) {
                this.renderTimelineSegments({
                    totalBatches: cached.totalBatches,
                    completedBatchIndices: cached.completedBatchIndices || [],
                    completedCount: cached.completedBatchIndices?.length || 0,
                    isComplete: Boolean(cached.isComplete),
                });
            }
        } else {
            translateBtn.innerHTML = '<span class="btn-text">开始翻译</span>';
        }
    }

    bindTranslateEvents() {
        const translateBtn = document.getElementById('translateBtn');

        if (translateBtn) {
            translateBtn.addEventListener('click', () =>
                this.isTranslating ? this.forceResetTranslation() : this.startTranslation()
            );
        }

        const autoToggle = document.getElementById('autoTranslateToggle');
        if (autoToggle && autoToggle !== translateBtn) {
            autoToggle.addEventListener('change', (e) => {
                void this.updateTranslationPreference(
                    'triggerMode',
                    e.target.checked ? 'auto' : 'manual'
                );
            });
        }

        const autoPauseResumeBtn = document.getElementById('autoPauseResumeBtn');
        if (autoPauseResumeBtn && autoPauseResumeBtn !== translateBtn) {
            autoPauseResumeBtn.addEventListener('click', () =>
                this.isTranslating ? this.forceResetTranslation() : this.startTranslation()
            );
        }

        const autoRetranslateBtn = document.getElementById('autoRetranslateBtn');
        if (
            autoRetranslateBtn &&
            autoRetranslateBtn !== translateBtn &&
            autoRetranslateBtn !== autoPauseResumeBtn
        ) {
            autoRetranslateBtn.addEventListener('click', () =>
                void this.retranslateCurrentVideo()
            );
        }
    }

    async startTranslation() {
        if (this.isTranslating || this._isCancelling) {
            return;
        }

        // 检查API配置
        this.collectActiveProviderFromUI();
        if (!this.apiConfig.openaiBaseUrl) {
            this.setLoadStatus('需配置API', 'error');
            this.switchTab('api');
            return;
        }

        const operation = {};
        this._translationOperation = operation;
        const isCurrent = () => this._translationOperation === operation;
        const translateBtn = document.getElementById('translateBtn');

        try {
            this.isTranslating = true;
            this.currentAutoSkipReason = null;
            this.syncAutoModeActionButtons();

            if (translateBtn) {
                translateBtn.disabled = false;
                translateBtn.innerHTML = '<span class="btn-text">停止翻译</span>';
                translateBtn.classList.add('translating');
            }

            this.renderTimelineSegments({ preparing: true });
            this.setLoadStatus('翻译中', 'translating');

            await this.requestApiHostPermission(
                this.getActiveApiProvider() || this.apiConfig.openaiBaseUrl
            );
            if (!isCurrent()) return;
            const currentVideoId = await this.getCurrentVideoId();
            if (!isCurrent()) return;
            operation.videoId = currentVideoId;

            // 1. 从YouTube获取字幕
            const subtitles = await this.fetchYouTubeSubtitles();
            if (!isCurrent()) return;
            if (!subtitles || subtitles.length === 0) {
                throw new Error('无法获取YouTube字幕，请确保视频有字幕');
            }

            // 获取视频信息（标题、描述等）
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!isCurrent()) return;
            let videoInfo = {};
            let currentTime = 0;
            if (tabs.length > 0) {
                try {
                    const response = await new Promise((resolve, reject) => {
                        chrome.tabs.sendMessage(tabs[0].id, { action: 'getVideoInfo' }, (response) => {
                            if (chrome.runtime.lastError) {
                                resolve(null);
                            } else {
                                resolve(response);
                            }
                        });
                    });

                    if (response) {
                        videoInfo = {
                            ytTitle: response.title,
                            description: response.description,
                            aiSummary: response.aiSummary
                        };
                        if (typeof response.currentTime === 'number' && Number.isFinite(response.currentTime)) {
                            currentTime = response.currentTime;
                        }
                    }
                } catch {}
            }

            if (!isCurrent()) return;

            // 2. 发送消息到后台启动按需翻译（popup关闭后仍可继续）
            const response = await chrome.runtime.sendMessage({
                action: 'startTranslation',
                subtitles: subtitles,
                targetLanguage: this.apiConfig.targetLanguage,
                videoId: currentVideoId,
                apiConfig: this.apiConfig,
                videoInfo: videoInfo,
                currentTime: currentTime,
                forceRestart: true
            });

            if (!isCurrent()) return;
            if (!response || !response.success) {
                throw new Error(response?.error || '启动翻译失败');
            }

            this.startProgressListener();
            return;
        } catch (error) {
            if (!isCurrent()) return;
            this.showTranslationError(error);
        }
    }

    async fetchYouTubeSubtitles() {
        return new Promise((resolve, reject) => {
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (!tabs[0]) {
                    reject(new Error('无法获取当前标签页'));
                    return;
                }

                chrome.tabs.sendMessage(tabs[0].id, { action: 'getYouTubeSubtitles' }, (response) => {
                    if (chrome.runtime.lastError) {
                        const message = chrome.runtime.lastError.message || '';
                        if (
                            message.includes('Could not establish connection') ||
                            message.includes('Receiving end does not exist')
                        ) {
                            reject(new Error('扩展已更新，请刷新页面后重试'));
                        } else {
                            reject(new Error(message));
                        }
                        return;
                    }
                    if (response && response.success && response.subtitles) {
                        resolve(response.subtitles);
                    } else {
                        reject(new Error(response?.error || '获取字幕失败'));
                    }
                });
            });
        });
    }

}

// 初始化popup控制器
document.addEventListener('DOMContentLoaded', () => {
    // 启动控制器；计数更新由控制器内部统一管理
    new PopupController();
});
