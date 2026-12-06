import type { MessageKey } from './index';
import { zhCN } from './zh-CN';
import { enUS } from './en-US';

export interface CommandText {
  zh: string;
  en: string;
  aliases: string;
  shortcut?: string;
}

const specs = [
  ['note.new', 'newNote', '创建 新笔记 create blank', 'Ctrl+N'],
  ['note.insertDate', 'insertDate', 'iso', 'Ctrl+Shift+D'],
  ['note.duplicate', 'duplicateNote', 'clone copy 副本'],
  ['note.copyPlainText', 'copyPlainText', 'clipboard'],
  ['note.copyMarkdown', 'copyMarkdown', 'raw md'],
  ['note.alignTable', 'alignTable', 'format'],
  ['note.evalMath', 'evalMath', 'calc arithmetic 等于'],
  ['note.previous', 'previousNote', '上一条 最近', 'Ctrl+Tab'],
  ['note.search', 'searchNotes', '查找 全文 切换便签 find switch list', 'Ctrl+P'],
  ['note.searchHistory', 'searchVersions', '找回删掉的句子 历史搜索 recover lost text'],
  ['note.outline', 'outline', '目录 跳转 headings jump contents', 'Ctrl+Shift+O'],
  ['note.backlinks', 'backlinks', '引用 链入 incoming references'],
  ['note.links', 'localLinks', '跳转 wikilinks follow reference'],
  ['note.toggleStar', 'toggleStar', '收藏 favorite'],
  ['note.find', 'findCommand', '页内搜索 查找文字 search within', 'Ctrl+F'],
  ['note.replace', 'replace', '查找替换 文字替换 substitute', 'Ctrl+H'],
  ['note.toggleMode', 'toggleEditorMode', '源码 预览 Markdown source preview read write'],
  ['note.history', 'historyCommand', '快照 snapshots revisions'],
  ['note.trash', 'openTrash', '已删除便签 废纸篓 deleted notes recycle bin'],
  ['note.openScratchpad', 'openScratchpad', '剪贴板 clipboard jump'],
  ['note.exportMarkdown', 'exportMarkdown', '保存文件 md save file'],
  ['note.exportZip', 'exportZip', '打包 compressed'],
  ['note.backup', 'backup', '本地备份 数据库副本 copy'],
  ['note.import', 'importNotes', '载入文件 从文件导入 load file'],
  ['app.shortcuts', 'shortcuts', 'help 按键 帮助', 'F1'],
  ['app.settings', 'openSettings', '偏好 配置 preferences options'],
  ['app.togglePin', 'togglePin', '固定窗口'],
  ['app.captureClipboard', 'captureClipboard', '剪切板 粘贴捕获 paste'],
  ['app.zoomIn', 'increaseFont', '增大字号 enlarge increase size', 'Ctrl++'],
  ['app.zoomOut', 'decreaseFont', '减小字号 reduce decrease size', 'Ctrl+-'],
  ['app.zoomReset', 'resetZoom', '恢复默认字号 实际大小 actual size 100%', 'Ctrl+0'],
  ['app.toggleLocale', 'switchLanguage', '中文 英文 语言设置 english chinese'],
  ['app.hide', 'hideWindow', '收到托盘 隐藏便签 minimize tray'],
  ['app.quit', 'quitCommand', '退出应用 关闭程序 exit close'],
] as const satisfies readonly (readonly [string, MessageKey, string] | readonly [string, MessageKey, string, string])[];

type CatalogId = (typeof specs)[number][0];

// Search across both languages regardless of the displayed locale.
export const catalog = Object.fromEntries(
  specs.map(([id, key, aliases, shortcut]) => [id, { zh: zhCN[key], en: enUS[key], aliases, shortcut }]),
) as Record<CatalogId, CommandText>;
