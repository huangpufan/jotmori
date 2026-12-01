import type { MessageKey } from './index';
import { zhCN } from './zh-CN';
import { enUS } from './en-US';

export interface CommandText {
  zh: string;
  en: string;
  aliases: string;
  shortcut?: string;
}

function commandText(key: MessageKey, aliases: string, shortcut?: string): CommandText {
  return { zh: zhCN[key], en: enUS[key], aliases, shortcut };
}

// Search across both languages regardless of the displayed locale.
export const catalog = {
  'note.new': commandText('newNote', '创建 新笔记 create blank', 'Ctrl+N'),
  'note.insertDate': commandText('insertDate', 'today date 日期', 'Ctrl+Shift+D'),
  'note.duplicate': commandText('duplicateNote', 'clone copy 副本'),
  'note.copyPlainText': commandText('copyPlainText', 'clipboard 纯文本'),
  'note.search': commandText('searchNotes', '查找 全文 切换便签 find switch list', 'Ctrl+P'),
  'note.searchHistory': commandText('searchVersions', '找回删掉的句子 历史搜索 recover lost text history'),
  'note.outline': commandText('outline', '目录 跳转 headings jump contents', 'Ctrl+Shift+O'),
  'note.backlinks': commandText('backlinks', '引用 链入 incoming references'),
  'note.links': commandText('localLinks', '跳转 标签 wikilinks tags follow reference'),
  'note.toggleStar': commandText('toggleStar', '收藏 取消收藏 星标便签 favorite unstar'),
  'note.find': commandText('findCommand', '页内搜索 查找文字 search within', 'Ctrl+F'),
  'note.replace': commandText('replace', '查找替换 文字替换 substitute', 'Ctrl+H'),
  'note.toggleMode': commandText('toggleEditorMode', '源码 预览 Markdown source preview read write'),
  'note.history': commandText('historyCommand', '快照 历史版本 snapshots revisions'),
  'note.trash': commandText('openTrash', '已删除便签 废纸篓 deleted notes recycle bin'),
  'note.openScratchpad': commandText('openScratchpad', '速记 剪贴板 clipboard jump'),
  'note.exportMarkdown': commandText('exportMarkdown', '导出当前便签 保存文件 md save file'),
  'note.exportZip': commandText('exportZip', '导出全部便签 打包 export all compressed'),
  'note.backup': commandText('backup', '本地备份 数据库副本 backup copy database'),
  'note.import': commandText('importNotes', '载入文件 从文件导入 load file'),
  'app.settings': commandText('openSettings', '偏好 配置 preferences options'),
  'app.togglePin': commandText('togglePin', '固定窗口 取消置顶 pin unpin window'),
  'app.captureClipboard': commandText('captureClipboard', '剪切板 粘贴捕获 paste capture'),
  'app.zoomIn': commandText('increaseFont', '增大字号 enlarge increase size', 'Ctrl++'),
  'app.zoomOut': commandText('decreaseFont', '减小字号 reduce decrease size', 'Ctrl+-'),
  'app.zoomReset': commandText('resetZoom', '恢复默认字号 实际大小 actual size 100%', 'Ctrl+0'),
  'app.toggleLocale': commandText('switchLanguage', '中文 英文 语言设置 locale english chinese'),
  'app.hide': commandText('hideWindow', '收到托盘 隐藏便签 minimize tray'),
  'app.quit': commandText('quitCommand', '退出应用 关闭程序 exit close app'),
} satisfies Record<string, CommandText>;
