import { capturePrompt } from '@/function/update/pi/prompt_capture';
import { registerRepairSnapshot, visibleRepairData } from '@/function/update/repair_snapshot';
import YAML from 'yaml';

const data = { hp: 70, 药袋: { 止血散: 3 }, 地点: '林间' };
const json = JSON.stringify(data);
const tag = (text: string) =>
    '<status_current_variables>\n' + text + '\n</status_current_variables>';
const end = '<mvu_delivery>提交校正结果</mvu_delivery>';
const system = (content: string): RolePrompt => ({ role: 'system', content });
const emit = (messages: SillyTavern.SendingMessage[], model = '') =>
    (globalThis as any).eventEmit(tavern_events.CHAT_COMPLETION_SETTINGS_READY, {
        model,
        messages,
    });

async function assemble(...messages: SillyTavern.SendingMessage[]) {
    const delivery = system(end);
    const release = registerRepairSnapshot(delivery, data);
    try {
        messages.push({ ...delivery });
        await emit(messages);
        await emit(messages);
        expect(JSON.stringify(messages)).not.toContain('__MVU_REPAIR_');
        return messages;
    } finally {
        release();
    }
}

describe('incremental repair snapshot delivery', () => {
    test('mirrors variable macro visibility, including nested array entries', () => {
        const original = { $meta: { extensible: true }, _只读: 2, list: [{ id: 1, $hidden: 2 }] };
        expect(visibleRepairData(original)).toEqual({ _只读: 2, list: [{ id: 1 }] });
        expect(original.list[0].$hidden).toBe(2);
    });

    test('includes unchanged values when only the change summary and user focus are present', async () => {
        const direction = { role: 'user' as const, content: '<user_focus>核对止血散</user_focus>' };
        const summary = system(
            '<incremental_repair_context>/hp: 100 -> 70</incremental_repair_context>'
        );
        const messages = await assemble(direction, summary);
        expect(messages).toEqual([direction, summary, system(tag(json) + '\n' + end)]);
    });

    test.each([
        tag(json),
        tag('药袋: 3'),
        json,
        JSON.stringify(data, null, 2),
        '状态：' + YAML.stringify(data).trimEnd().replaceAll('\n', '\n   '),
        YAML.stringify(data, {
            defaultKeyType: 'PLAIN',
            defaultStringType: 'QUOTE_DOUBLE',
        }).trimEnd(),
    ])('keeps an existing list unchanged, case %#', async content => {
        expect(await assemble(system(content))).toEqual([system(content), system(end)]);
    });

    test.each([
        '',
        'null',
        '{{format_message_variable::stat_data}}',
        '{{get_message_variable::stat_data}}',
        '{{format_message_variable_quoted::stat_data}}',
    ])('fills a missing or unexpanded list in place, case %#', async value => {
        const result = await assemble(system(tag(value)));
        expect(result).toEqual([system(tag(json)), system(end)]);
    });

    test('keeps a single list when older helpers repeat an unresolved quoted macro', async () => {
        const template = tag('{{format_message_variable_quoted::stat_data}}');
        expect(await assemble(system(template), system(template))).toEqual([
            system(tag(json)),
            system(end),
        ]);
        expect(await assemble(system(template), system(tag(json)))).toEqual([
            system(tag(json)),
            system(end),
        ]);
    });

    test('ignores unpaired references, examples in user focus and values in the change summary', async () => {
        const focus = '<user_focus>检查 ' + tag('上次值') + '</user_focus>';
        const summary = '<incremental_repair_context>' + json + '</incremental_repair_context>';
        const result = await assemble(
            system('查看 <status_current_variables>'),
            { role: 'user', content: focus },
            system(summary),
            system(tag(''))
        );
        expect(result[1].content).toBe(focus);
        expect(result[2].content).toBe(summary);
        expect(result[3].content).toBe(tag(json));
    });

    test('removes only exact duplicates of the current snapshot in old depth injections', async () => {
        const current = tag(YAML.stringify(data).trimEnd());
        const other = tag('hp: 99');
        const result = await assemble(
            system(current),
            system(current),
            system('规则\n' + current + other)
        );
        expect(result).toEqual([system(current), system('规则\n' + other), system(end)]);
    });

    test('separates concurrent requests and preserves multimodal content', async () => {
        const one = system(end);
        const two = system(end);
        const releaseOne = registerRepairSnapshot(one, data);
        const releaseTwo = registerRepairSnapshot(two, { hp: 40 });
        const photo = {
            type: 'image_url' as const,
            image_url: { url: 'data:image/png;base64,aaa', detail: 'auto' as const },
        };
        const part = { type: 'text' as const, text: one.content };
        const unrelated = Object.freeze(system('另一条请求'));
        try {
            await emit([unrelated]);
            await emit([{ role: 'user', content: [photo, part] }]);
            expect(part.text).toBe(tag(json) + '\n' + end);
            const copy = { ...two };
            await emit([copy]);
            expect(copy.content).toBe(tag('{"hp":40}') + '\n' + end);
            expect(photo.image_url.url).toContain('aaa');
        } finally {
            releaseOne();
            releaseTwo();
        }
        const replay = { ...one };
        await emit([replay]);
        expect(replay).toEqual(one);
    });

    test('fills missing data before Pi captures and stops the placeholder request', async () => {
        const delivery = system(end);
        const release = registerRepairSnapshot(delivery, data);
        (stopGenerationById as jest.Mock).mockReturnValue(true);
        try {
            const result = await capturePrompt(
                async (config: GenerateRawConfig) => {
                    await emit([{ ...delivery }], config.custom_api?.model);
                    return '';
                },
                { generation_id: 'repair-snapshot', ordered_prompts: [delivery] }
            );
            expect(result.messages).toEqual([system(tag(json) + '\n' + end)]);
            expect(result.stopSucceeded).toBe(true);
        } finally {
            release();
        }
    });
});
