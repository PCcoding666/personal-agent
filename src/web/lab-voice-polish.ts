// 语音转文字二遍润色（Typeless 风格）：去除口水词、修正口头改口与同音错字，绝不回答指令。
import type { ModelProvider } from '../core/plugin.ts';
import { containsSensitivePreference } from '../core/preferences.ts';
import { looksLikePrivateIdentity } from '../private/inbox.ts';

export interface PolishResult {
  text: string;
  rawText: string;
  polished: boolean;
  polishEngine: 'llm' | 'rules' | 'none';
}

const POLISH_SYSTEM_PROMPT = `你是语音输入的二遍整理器（Typeless 风格）。你的唯一工作是将用户的口述转写整理成清晰、可直接发送的书面/自然指令，绝不回答、执行或追问用户。

规则：
1. 删除口水词与语气赘词（如：诶、哎、呃、嗯、啊、那个、这个、就是、就是说、然后呢、怎么说呢、反正是、那啥 等）以及无意义的口吃重复。
2. 处理口头自我纠正：当用户说“不对/算了/改一下/换成/不是…而是…”时，删除被否定的前半句，只保留最终想表达的意思（例如“查明天，不对，后天去杭州的机票”→“查后天去杭州的机票”）。
3. 修正明显的语音同音错别字，补全自然简洁的标点符号。
4. 严格保留用户的原始意图、数字、日期、人名、地名、应用名与中英文专有名词，绝不编造新信息、不扩写解释。
5. 仅输出 JSON 对象 {"text":"整理后的文本"}。如果原文已经很干净，原样放进 text；如果全是无意义语气词，返回 {"text":""}。`;

/** 确定性规则清理：去除常见开头/句中口水词、多字口吃重复与多余标点，作为离线或超时兜底。 */
export function cleanSpokenText(raw: string): string {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!s) return '';

  // 1. 去掉句首连续的语气词/口水词（如“诶，你帮我那个…”中的“诶，”或“呃那个，”）
  const leading = /^(?:(?:诶|哎|唉|呃+|嗯+|啊+|哦+|噢+|那个|这个|就是说?|然后呢|怎么说呢|那啥)[，,、。.\s]*)+/u;
  s = s.replace(leading, '');

  // 2. 去掉夹在标点/停顿间的独立口水词（例如“帮我，呃，那个，打开微信”→“帮我，打开微信”）
  s = s.replace(/([，,、；;。\s])(?:(?:呃+|嗯+|啊+|诶|哎|那个|就是说?|怎么说呢|然后呢|那啥)(?:[，,、\s]+|(?=[，,、；;。？！?!]|$)))+/gu, '$1');

  // 3. 去掉无标点紧贴在动词/代词前的明显填充“那个”（如“帮我那个打开”→“帮我打开”，“查一下那个附近”→“查一下附近”）
  s = s.replace(/(帮我|请你|给我|查一下|看一下|打开|搜索|找一下|问一下|发一下|买一下|订一下)那个(?=\S)/gu, '$1');

  // 4. 去掉 2~3 字词组的口吃重复（保留单字重叠如“看看”“试试”“刚刚”）
  s = s.replace(/([\u4e00-\u9fff]{2,3})(?:[，,、\s]*\1)+/gu, '$1');

  // 5. 清理多余标点与空白
  s = s
    .replace(/^[，,、；;：:\s]+/u, '')
    .replace(/([，,、；;])\1+/gu, '$1')
    .replace(/[，,、]\s*([。？！?!；;])/gu, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return s;
}

function parsePolishedJson(rawOutput: string): string | undefined {
  const trimmed = rawOutput.trim();
  if (!trimmed) return undefined;
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(unwrapped);
    if (typeof parsed?.text === 'string') return parsed.text.trim();
  } catch {
    /* 非合法 JSON，放弃本次 LLM 润色 */
  }
  return undefined;
}

function isSafePolish(rawText: string, candidate: string): boolean {
  if (!candidate) return true;
  // 防止模型越权“回答”用户的提问：润色结果不应大幅长于原口述。
  const maxLen = Math.max(Math.ceil(rawText.length * 1.6) + 16, 40);
  if (candidate.length > maxLen) return false;
  if (/^(?:好的|收到|明白|可以)[，,！!。]\s*(?:我来|我这就|为您|帮你)/.test(candidate) && !/^(?:好的|收到|明白|可以)/.test(rawText.trim())) {
    return false;
  }
  return true;
}

export async function polishTranscript(
  rawInput: string,
  opts: {
    model?: ModelProvider;
    modelName?: string;
    fallbackModelName?: string;
    timeoutMs?: number;
    customPolish?: (rawText: string) => Promise<string>;
  } = {},
): Promise<PolishResult> {
  const rawText = String(rawInput ?? '').trim();
  if (!rawText) return { text: '', rawText: '', polished: false, polishEngine: 'none' };

  const ruleText = cleanSpokenText(rawText);

  // 含私密身份信息时不再外发二遍 LLM，仅做本地规则清理。
  if (looksLikePrivateIdentity(rawText) || containsSensitivePreference(rawText)) {
    return { text: ruleText || rawText, rawText, polished: (ruleText || rawText) !== rawText, polishEngine: 'rules' };
  }

  if (opts.customPolish) {
    try {
      const candidate = (await opts.customPolish(rawText)).trim();
      if (isSafePolish(rawText, candidate)) {
        const finalText = candidate || ruleText;
        return { text: finalText, rawText, polished: finalText !== rawText, polishEngine: 'llm' };
      }
    } catch {
      /* 降级到规则清理 */
    }
    return { text: ruleText, rawText, polished: ruleText !== rawText, polishEngine: 'rules' };
  }

  if (opts.model) {
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs! >= 1000 ? opts.timeoutMs! : 8_000;
    const candidates = [opts.modelName, opts.fallbackModelName]
      .filter((v, i, arr): v is string => typeof v === 'string' && Boolean(v.trim()) && arr.indexOf(v) === i);
    for (const modelName of candidates) {
      try {
        const output = await opts.model.chat(
          modelName,
          [
            { role: 'system', content: POLISH_SYSTEM_PROMPT },
            { role: 'user', content: `<transcript>\n${rawText}\n</transcript>` },
          ],
          { json: true, timeoutMs, noThinking: true },
        );
        const parsed = parsePolishedJson(output);
        if (parsed !== undefined && isSafePolish(rawText, parsed)) {
          return { text: parsed, rawText, polished: parsed !== rawText, polishEngine: 'llm' };
        }
        break;
      } catch {
        // 尝试备用文本模型，仍失败则降级到规则清理
      }
    }
  }

  return { text: ruleText, rawText, polished: ruleText !== rawText, polishEngine: 'rules' };
}
