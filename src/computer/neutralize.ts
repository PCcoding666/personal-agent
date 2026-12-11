/** 网页可控文本边界转义：防止伪造 </page> 闭合资料区后注入指令。 */
export function neutralize(text: string): string {
  return text.replace(/<(\/?)page>/gi, '＜$1page＞');
}

export const BLOCKED_NAVIGATION_PREFIX = '禁止访问非公网地址：';
