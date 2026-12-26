import type { StatData } from '@/variable_def';
import { uuidv4 } from '@util/common';
import YAML from 'yaml';

/** 与酒馆助手的变量宏一致，递归排除 $ 字段。只处理 stat_data，保留只读的 _ 字段。 */
export function visibleRepairData(data: StatData): StatData {
    return JSON.parse(
        JSON.stringify(data, (key, value) => (key.startsWith('$') ? undefined : value))
    );
}

const snapshot_block =
    /<status_current_variables\s*>((?:(?!<status_current_variables\s*>)[\s\S])*?)<\/status_current_variables\s*>/gi;
const snapshot_macro =
    /\{\{(?:format_message_variable(?:_quoted)?|get_message_variable)::stat_data\}\}/i;
const protected_input =
    /(<user_focus>[\s\S]*?<\/user_focus>|<incremental_repair_context>[\s\S]*?<\/incremental_repair_context>)/gi;

function isPlaceholder(body: string) {
    const value = body.trim();
    return (
        !value ||
        value === 'null' ||
        value === 'undefined' ||
        value.replace(snapshot_macro, '') === ''
    );
}

/** 按消息和文本片段分别匹配，不跨条目拼接标签，也不把校正方向和变化摘要当成快照。 */
function mapText(messages: SillyTavern.SendingMessage[], transform: (text: string) => string) {
    const convert = (text: string) =>
        text
            .split(protected_input)
            .map((part, i) => (i % 2 ? part : transform(part)))
            .join('');
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        if (typeof message.content === 'string') {
            const next = convert(message.content);
            if (next === message.content) continue;
            if (!next.trim() && message.role === 'system') messages.splice(i--, 1);
            else message.content = next;
        } else if (Array.isArray(message.content)) {
            for (const part of message.content) {
                if (part.type !== 'text') continue;
                const next = convert(part.text);
                if (next !== part.text) part.text = next;
            }
        }
    }
}

// 酒馆助手会按宏所在的列缩进 YAML 的后续行。先核对长度，避免长行产生过大的临时字符串。
function containsRendered(text: string, rendered: string) {
    if (text.includes(rendered)) return true;
    const lines = rendered.split('\n');
    if (lines.length < 2) return false;
    const start = text.indexOf(lines[0] + '\n');
    if (start < 0) return false;
    const indent = start - text.lastIndexOf('\n', start) - 1;
    return (
        indent > 0 &&
        rendered.length + indent * (lines.length - 1) <= text.length &&
        text.includes(lines.join('\n' + ' '.repeat(indent)))
    );
}

/** 宏展开后，仅合并和当前可见快照完全相同的重复标签。保留作者自定义的变量列表。 */
function supplySnapshot(messages: SillyTavern.SendingMessage[], marker: string, data: StatData) {
    const json = JSON.stringify(data);
    const formats = [
        json,
        JSON.stringify(data, null, 2),
        YAML.stringify(data, { blockQuote: 'literal' }).trimEnd(),
        YAML.stringify(data, {
            blockQuote: 'literal',
            defaultKeyType: 'PLAIN',
            defaultStringType: 'QUOTE_DOUBLE',
        }).trimEnd(),
    ];
    let present = false;
    let seen_current = false;
    let has_placeholder = false;
    mapText(messages, text => {
        const result = text.replace(snapshot_block, (block, content: string) => {
            if (isPlaceholder(content)) {
                has_placeholder = true;
                return block;
            }
            const body = content.trim().replaceAll('\r\n', '\n');
            if (snapshot_macro.test(body)) return block;
            present = true;
            if (!formats.includes(body)) return block;
            if (seen_current) return '';
            seen_current = true;
            return block;
        });
        if (!present && result) {
            const normalized = result.replaceAll('\r\n', '\n');
            present = formats.some(format => containsRendered(normalized, format));
        }
        return result;
    });
    const fallback = '<status_current_variables>\n' + json + '\n</status_current_variables>';
    // 旧版未展开的 quoted 宏、关闭宏或只有空标签时，优先原位补全。
    if (has_placeholder || !present) {
        mapText(messages, text => {
            const result = text.replace(snapshot_block, (block, content: string) => {
                if (!isPlaceholder(content)) return block;
                if (present) return '';
                present = true;
                return fallback;
            });
            if (present || !snapshot_macro.test(result)) return result;
            present = true;
            return result.replace(snapshot_macro, () => json);
        });
    }
    mapText(messages, text =>
        text.replaceAll(marker, () => {
            if (present) return '';
            present = true;
            return fallback + '\n';
        })
    );
}

/** 两版助手均在请求发出前派发此事件。先于 Pi 注册，确保捕获的是补齐后的消息。 */
export function registerRepairSnapshot(delivery: RolePrompt, data: StatData) {
    const marker = '__MVU_REPAIR_' + uuidv4() + '__';
    delivery.content = marker + delivery.content;
    const event = tavern_events.CHAT_COMPLETION_SETTINGS_READY;
    const listener = ({ messages }: { messages: SillyTavern.SendingMessage[] }) => {
        if (
            !Array.isArray(messages) ||
            !messages.some(({ content }) =>
                typeof content === 'string'
                    ? content.includes(marker)
                    : Array.isArray(content) &&
                      content.some(part => part.type === 'text' && part.text.includes(marker))
            )
        )
            return;
        supplySnapshot(messages, marker, data);
    };
    // 早期助手没有返回 stop，4.9.1 和 4.13.2 又包装了监听器。各版都支持按原函数移除。
    eventMakeLast(event, listener);
    return () => eventRemoveListener(event, listener);
}
