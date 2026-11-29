import { findUpdateMarkupBlocks } from '@/function/update/structured_update';
import { getLastValidVariable } from '@/util';
import { klona } from 'klona';

const active_retries = new WeakSet<SillyTavern.ChatMessage>();
const prompt_fields = ['stat_data', 'delta_data', 'display_data', 'schema'] as const;

/** 世界书和宏会读取当前楼层。重试期间提供上一楼变量，提交前或失败时还原。 */
export async function withRetryContext(
    message_id: number,
    run: (restore: () => void) => Promise<boolean | undefined>
) {
    const message = SillyTavern.chat[message_id];
    if (!message || active_retries.has(message)) return;
    const chat_id = SillyTavern.getCurrentChatId();
    active_retries.add(message);
    let restore: (() => void) | undefined;
    let applied: boolean | undefined;
    try {
        const rollback = prepareRetryContext(message_id, message);
        restore = rollback && _.once(rollback);
        applied = await run(restore ?? _.noop);
        return applied;
    } finally {
        active_retries.delete(message);
        restore?.();
        // 等待期间宿主可能已保存过聊天，回滚后也要保存并刷新原楼层。
        if (
            restore &&
            !applied &&
            SillyTavern.getCurrentChatId() === chat_id &&
            SillyTavern.chat[message_id] === message
        ) {
            await setChatMessages([{ message_id }], { refresh: 'affected' });
        }
    }
}

/** 临时去掉最后一个更新块。返回的回调只还原本次替换的内容。 */
function prepareRetryContext(message_id: number, message: SillyTavern.ChatMessage) {
    const original = message.mes;
    const block = findUpdateMarkupBlocks(original, 'update').at(-1);
    if (!block) return;

    const prefix = original.slice(0, block.start);
    const suffix = original.slice(block.end);
    const removed = original.slice(block.start, block.end);
    const filtered = prefix + suffix;
    const swipe = message.swipe_id ?? 0;
    const original_swipe = message.swipes?.[swipe];
    const original_variables = message.variables;
    const original_length = Array.isArray(original_variables) ? original_variables.length : 0;
    const data = original_variables?.[swipe];
    const previous = getLastValidVariable(message_id);
    const baseline = _.pick(previous, prompt_fields);

    // 若等待期间有其他扩展编辑正文，只补回此前取出的块。
    function restoreText(text: string) {
        if (text === filtered) return original;
        if (text.includes(original)) return text;
        if (filtered && text.includes(filtered)) return text.replace(filtered, () => original);
        if (text.includes(removed)) return text;
        if (text.startsWith(prefix)) return prefix + removed + text.slice(prefix.length);
        if (suffix && text.endsWith(suffix)) {
            const at = text.length - suffix.length;
            return text.slice(0, at) + removed + suffix;
        }
        return text + '\n\n' + removed;
    }

    const prompt_data = previous && { ..._.omit(data, prompt_fields), ...klona(baseline) };
    message.mes = filtered;
    if (message.swipes && original_swipe !== undefined) message.swipes[swipe] = filtered;
    if (prompt_data) (message.variables ??= [])[swipe] = prompt_data;

    return () => {
        // 始终还原原消息的原 swipe，即使界面已经切换到另一个目标。
        if ((message.swipe_id ?? 0) === swipe) message.mes = restoreText(message.mes);
        if (original_swipe !== undefined && message.swipes?.[swipe] !== undefined) {
            const text = message.swipes[swipe];
            message.swipes[swipe] = text === filtered ? original_swipe : restoreText(text);
        }
        const current = message.variables?.[swipe];
        if (previous && current) {
            for (const key of prompt_fields) {
                if (!_.isEqual(current[key], baseline[key])) continue;
                if (data && key in data) current[key] = data[key];
                else delete current[key];
            }
            if (!data && _.isEmpty(current)) {
                const slots = message.variables!;
                delete slots[swipe];
                // 临时扩容过的数组只截去尾部空位，保留并发添加的其他候选。
                if (Array.isArray(slots) && slots.length === swipe + 1) {
                    while (slots.length > original_length && !(slots.length - 1 in slots))
                        slots.pop();
                }
                if (!original_variables && !Object.keys(message.variables!).length) {
                    delete message.variables;
                }
            }
        }
    };
}
