import { enUS } from './en-US';
import { zhCN } from './zh-CN';

export type ResolvedLocale = 'zh-CN' | 'en-US';
export type LocaleSetting = 'system' | ResolvedLocale;
export type MessageKey = keyof typeof zhCN;
type Params = Readonly<Record<string, string | number>>;
const messages = { 'zh-CN': zhCN, 'en-US': enUS };

export function resolveLocale(setting: LocaleSetting, navigatorLanguage?: string): ResolvedLocale {
  if (setting !== 'system') return setting;
  const language = navigatorLanguage ?? (typeof window !== 'undefined' ? window.navigator.language : '');
  return !language || language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
}

export function createI18n(initialSetting: LocaleSetting = 'system', navigatorLanguage?: string) {
  let setting = initialSetting;
  let locale = resolveLocale(setting, navigatorLanguage);
  const dateOptions = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;
  let dates = new Intl.DateTimeFormat(locale, dateOptions);
  let numbers = new Intl.NumberFormat(locale);

  function t(key: MessageKey, params?: Params): string {
    const template = messages[locale][key];
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (token, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : token);
  }

  return {
    getSetting: () => setting,
    getLocale: () => locale,
    setSetting(next: LocaleSetting) {
      setting = next;
      const resolved = resolveLocale(next, navigatorLanguage);
      if (resolved === locale) return;
      locale = resolved;
      dates = new Intl.DateTimeFormat(locale, dateOptions);
      numbers = new Intl.NumberFormat(locale);
    },
    t,
    formatDate: (ts: number) => dates.format(ts),
    formatNumber: (n: number) => numbers.format(n),
    formatCharCount(total: number, selected = 0) {
      const count = numbers.format(total);
      if (selected > 0) {
        return t(total === 1 ? 'selectionOneChar' : 'selectionCharsCount', {
          total: count, selected: numbers.format(selected),
        });
      }
      return t(total === 1 ? 'oneChar' : 'charsCount', { total: count });
    },
  };
}

export type I18n = ReturnType<typeof createI18n>;
