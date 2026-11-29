import { buttons } from '@/button';
import { invokeExtraModelWithStrategy } from '@/function/update/invoke_extra_model';
import { useDataStore } from '@/store';
import { variable_events } from '@/variable_def';
import { klona } from 'klona';

jest.mock('@/function/is_extra_model_supported', () => ({
    isExtraModelSupported: async () => true,
}));
jest.mock('@/function/update/invoke_extra_model', () => ({
    invokeExtraModelWithStrategy: jest.fn(),
}));

const retry = buttons.find(button => button.name === '重试额外模型解析')!.function;
const request = jest.mocked(invokeExtraModelWithStrategy);
const patch = (hp: number) =>
    `<UpdateVariable><JSONPatch>[{"op":"replace","path":"/hp","value":${hp}}]</JSONPatch></UpdateVariable>`;
const oldText = '战斗结束。\n' + patch(75) + '\n<StatusPlaceHolderImpl/>  ';
const floor = () => SillyTavern.chat[1];

describe('完整重试从上一楼重算，仅提交有效变更', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        request.mockReset();
        const store = useDataStore();
        store.settings.更新方式 = '额外模型解析';
        Object.assign(store.settings.额外模型解析配置, {
            启用自动请求: false,
            模型来源: '与插头相同',
            应答格式: '聊天消息',
        });
        store.settings.兼容性.更新到聊天变量 = true;
        const schema = { type: 'object', properties: {}, extensible: true };
        const saved = {
            stat_data: { hp: 75 },
            display_data: { hp: '80->75' },
            schema,
            initialized_lorebooks: { current: true },
            other: 42,
        };
        Object.assign(SillyTavern, {
            chat: [
                {
                    variables: [
                        {
                            stat_data: { hp: 80 },
                            schema,
                            initialized_lorebooks: {},
                            delta_data: {},
                        },
                    ],
                },
                {
                    swipe_id: 0,
                    mes: oldText,
                    swipes: [oldText, '另一条回复'],
                    variables: [saved, { other: true }],
                },
            ],
            name2: 'Assistant',
            getCurrentChatId: () => 'retry-chat',
            chatMetadata: { variables: klona(saved) },
        });
        Object.assign(globalThis, {
            toastr: { info: jest.fn(), error: jest.fn(), warning: jest.fn() },
            getLastMessageId: jest.fn(() => 1),
            getChatMessages: jest.fn(() => [
                { name: 'Assistant', role: 'assistant', message: floor().mes },
            ]),
            getVariables: jest.fn(() => klona(floor().variables![floor().swipe_id!])),
            updateVariablesWith: jest.fn((update, option) => {
                expect(option.type).toBe('chat');
                SillyTavern.chatMetadata.variables = update(SillyTavern.chatMetadata.variables);
            }),
        });
        jest.mocked(setChatMessages).mockImplementation(async messages => {
            for (const change of messages) {
                const target = SillyTavern.chat[change.message_id];
                if ('message' in change && change.message !== undefined) {
                    target.mes = target.swipes![target.swipe_id!] = change.message;
                }
                if ('data' in change && change.data)
                    target.variables![target.swipe_id!] = change.data;
            }
        });
    });

    test('首次请求成功后再次收到 HTTP 500，保留刚刚结算的状态', async () => {
        const config = useDataStore().settings.额外模型解析配置;
        config.请求次数 = 1;
        config.破限方案 = '使用当前预设';
        const generate = jest
            .fn()
            .mockResolvedValueOnce(patch(75))
            .mockRejectedValueOnce(new Error('HTTP 500'));
        Object.assign(globalThis, { generate });
        request.mockImplementation(
            jest.requireActual('@/function/update/invoke_extra_model').invokeExtraModelWithStrategy
        );
        floor().mes = floor().swipes![0] = '战斗结束。';
        floor().variables![0] = {};

        await retry();
        expect(floor().variables![0].stat_data.hp).toBe(75);
        expect(floor().mes).toContain(patch(75));
        const saved = klona(floor());
        const chat = klona(SillyTavern.chatMetadata.variables);

        await retry();
        expect(generate).toHaveBeenCalledTimes(2);
        expect(floor()).toStrictEqual(saved);
        expect(SillyTavern.chatMetadata.variables).toStrictEqual(chat);
    });

    test.each([
        ['模型请求失败', null],
        ['空补丁', '<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>'],
        ['写入上一楼原值', patch(80)],
        ['无效路径', patch(70).replace('/hp', '/missing')],
    ])('%s 时还原正文、候选回复和本楼变量', async (_label, response) => {
        const original = klona(floor());
        const chat = klona(SillyTavern.chatMetadata.variables);
        request.mockImplementationOnce(async () => {
            expect(floor().mes).toBe(oldText.replace(patch(75), ''));
            expect(floor().variables![0].stat_data.hp).toBe(80);
            return response;
        });
        await retry();
        expect(request).toHaveBeenCalledTimes(1);
        expect(floor()).toStrictEqual(original);
        expect(SillyTavern.chatMetadata.variables).toStrictEqual(chat);
        expect(toastr.info).not.toHaveBeenCalledWith('解析完成', expect.anything());
    });

    test('写回前监听撤销了补丁的变更，也保留原更新', async () => {
        const original = klona(floor());
        eventOn(variable_events.BEFORE_MESSAGE_UPDATE, context => {
            context.variables.stat_data.hp = 80;
        });
        request.mockResolvedValueOnce(patch(65));
        await retry();
        expect(floor()).toStrictEqual(original);
    });

    test('请求异常时保留等待期间追加的正文和其他扩展的变量', async () => {
        request.mockImplementationOnce(async () => {
            floor().mes += '\n旁注';
            floor().variables![0].other = 43;
            throw new Error('provider failure');
        });
        await expect(retry()).rejects.toThrow('provider failure');
        expect(floor().mes).toBe(oldText + '\n旁注');
        expect(floor().variables![0]).toMatchObject({ stat_data: { hp: 75 }, other: 43 });
    });

    test('变量更新监听抛错也还原，之后可再次重试', async () => {
        const original = klona(floor());
        const listener = jest.fn(() => {
            throw new Error('listener failed');
        });
        eventOn(variable_events.VARIABLE_UPDATE_ENDED, listener);
        request.mockResolvedValue(patch(65));
        await expect(retry()).rejects.toThrow('listener failed');
        expect(floor()).toStrictEqual(original);
        eventRemoveListener(variable_events.VARIABLE_UPDATE_ENDED, listener);
        await retry();
        expect(floor().variables![0].stat_data.hp).toBe(65);
        expect(SillyTavern.chatMetadata.variables.stat_data.hp).toBe(65);
        expect(floor().mes).toBe(oldText.replace(patch(75), '').trimEnd() + '\n\n' + patch(65));
        expect(floor().swipes![0]).toBe(floor().mes);
        expect(floor().variables![0].other).toBe(42);
    });

    test('重复点击不会覆盖进行中重试的备份', async () => {
        const original = klona(floor());
        const started = Promise.withResolvers<void>();
        const pending = Promise.withResolvers<string | null>();
        request.mockImplementationOnce(() => {
            started.resolve();
            return pending.promise;
        });
        const first = retry();
        await started.promise;
        await retry();
        expect(request).toHaveBeenCalledTimes(1);
        pending.resolve(null);
        await first;
        expect(floor()).toStrictEqual(original);
    });

    test('无原始楼层变量时移除临时变量', async () => {
        delete floor().variables;
        const original = klona(floor());
        request.mockResolvedValueOnce(null);
        await retry();
        expect(floor()).toStrictEqual(original);
    });

    test('等待期间切换 swipe，原候选还原且新候选保留', async () => {
        const original = klona(floor());
        request.mockImplementationOnce(async () => {
            floor().swipe_id = 1;
            floor().mes = floor().swipes![1];
            return patch(65);
        });
        await retry();
        expect(floor()).toStrictEqual({ ...original, swipe_id: 1, mes: '另一条回复' });
    });
});
