// Emit only fixed progress phrases. Never pass a conversation title, OCR
// text, raw device logs or message contents to the voice provider.
export function wechatReadStage(logs: readonly string[]): string | undefined {
  for (let i = logs.length - 1; i >= 0; --i) {
    const line = logs[i];
    if (line === '正在本机核对微信完整群名') return '正在本机核对微信群名，尚未确认群聊。';
    if (line === '微信群名已核实，正在确认最新消息') return '已核实群名，正在确认最新消息。';
    const match = /^微信群名已核实，本机已核对 (\d{1,2})\/(\d{1,2}) 条消息$/.exec(line);
    if (match) return '已核实群名，正在本机核对消息，已核对 ' + match[1] + '/' + match[2] + ' 条。';
  }
}
