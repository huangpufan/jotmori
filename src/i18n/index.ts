import { enUS } from './en-US';
import { zhCN } from './zh-CN';

export type ResolvedLocale = 'zh-CN' | 'en-US';
export type LocaleSetting = 'system' | ResolvedLocale;
export type MessageKey = keyof typeof zhCN;
type Params = Readonly<Record<string, string | number>>;
const messages = { 'zh-CN': zhCN, 'en-US': enUS };

export function translate(locale: ResolvedLocale, key: MessageKey, params?: Params): string {
  const template = messages[locale][key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (token, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : token);
}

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
    return translate(locale, key, params);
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

// History search and the version list receive the same host reason codes.
export function reasonLabel(t: I18n['t'], reason: string | null) {
  switch (reason) {
    case 'create': return t('reason.create');
    case 'idle': return t('reason.idle');
    case 'interval': return t('reason.interval');
    case 'switch': return t('reason.switch');
    case 'hide': return t('reason.hide');
    case 'quit': return t('reason.quit');
    case 'history': return t('reason.history');
    case 'before_restore': return t('reason.before_restore');
    case 'restore': return t('reason.restore');
    case 'delete': return t('reason.delete');
    case 'capture': return t('reason.capture');
    case 'import': return t('reason.import');
    case 'restore_as_new': return t('reason.restore_as_new');
    case 'current': return t('reason.current');
    default: return t('reason.unknown');
  }
}
