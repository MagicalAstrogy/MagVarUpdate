/**
 * 测试场景：验证“重试额外模型解析”按钮按来源检查功能开关和工具能力，Pi 可独立于旧工具管理器工作。
 */
import { buttons } from '@/button';
import { isExtraModelSupported } from '@/function/is_extra_model_supported';
import { onMessageReceived } from '@/function/update/on_message_received';
import { useDataStore } from '@/store';

jest.mock('@/function/is_extra_model_supported', () => ({
    isExtraModelSupported: jest.fn(),
}));
jest.mock('@/function/update/on_message_received', () => ({
    onMessageReceived: jest.fn(),
}));

const mockIsExtraModelSupported = jest.mocked(isExtraModelSupported);
const mockOnMessageReceived = jest.mocked(onMessageReceived);
const retryExtraModel = buttons.find(button => button.name === '重试额外模型解析')!.function;

// 入口分流：Pi 正常重试、发布开关关闭，以及旧来源的工具能力提示。
describe('retry extra model button Pi source gate', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete globalThis.__MVU_PI_MULTIPROVIDER_ENABLED__;

        const store = useDataStore();
        store.settings.更新方式 = '额外模型解析';
        store.settings.额外模型解析配置.应答格式 = '工具调用';
        store.versions.tavernhelper = '4.8.3';

        (globalThis as any).SillyTavern.ToolManager.isToolCallingSupported.mockReturnValue(false);
        Object.assign(SillyTavern, {
            chat: [{}, { mes: 'A sufficiently long reply' }],
            getCurrentChatId: () => 'retry',
        });
        (globalThis as any).getLastMessageId.mockReturnValue(1);
        (globalThis as any).getChatMessages = jest
            .fn()
            .mockReturnValue([{ message: 'A sufficiently long reply', name: 'Assistant' }]);
        (globalThis as any).toastr = { info: jest.fn() };

        mockIsExtraModelSupported.mockResolvedValue(true);
        mockOnMessageReceived.mockResolvedValue(undefined);
    });

    test('retries through Pi without Tavern Helper or ToolManager tool calling support', async () => {
        useDataStore().settings.额外模型解析配置.模型来源 = '更多';

        await retryExtraModel();

        expect(mockIsExtraModelSupported).toHaveBeenCalledTimes(1);
        expect(mockOnMessageReceived).toHaveBeenCalledWith(
            1,
            expect.objectContaining({ force: true })
        );
    });

    test.each([null, 80, 65])('重试返回 %p 时按实际变更决定是否替换原更新块', async value => {
        const original = '战斗结束。\n<UpdateVariable>_.set("hp", 75);</UpdateVariable>\n尾注';
        const data = (hp: number) => ({
            stat_data: { hp },
            schema: { type: 'object', properties: {} },
        });
        const floor = {
            name: 'Assistant',
            mes: original,
            swipe_id: 0,
            swipes: [original],
            variables: [data(75)],
        };
        Object.assign(SillyTavern, {
            chat: [{ variables: [data(80)] }, floor],
            name2: 'Assistant',
            chatMetadata: { variables: data(75) },
        });
        const store = useDataStore();
        store.settings.兼容性.更新到聊天变量 = true;
        Object.assign(store.settings.额外模型解析配置, {
            模型来源: '与插头相同',
            应答格式: '聊天消息',
            破限方案: '使用当前预设',
            请求次数: 1,
        });
        const generate = jest.fn(async () => {
            expect(floor.mes).not.toContain('<UpdateVariable>');
            expect(floor.variables[0].stat_data.hp).toBe(80);
            if (value === null) throw new Error('HTTP 500');
            return `<UpdateVariable>_.set("hp", ${value});</UpdateVariable>`;
        });
        Object.assign(globalThis, {
            generate,
            toastr: { info: jest.fn(), error: jest.fn() },
            getChatMessages: () => [{ name: floor.name, role: 'assistant', message: floor.mes }],
            getVariables: ({ type }: VariableOption) =>
                _.cloneDeep(
                    type === 'chat' ? SillyTavern.chatMetadata.variables : floor.variables[0]
                ),
            updateVariablesWith: (update: (data: any) => any, { type }: VariableOption) => {
                if (type === 'chat')
                    SillyTavern.chatMetadata.variables = update(SillyTavern.chatMetadata.variables);
                else floor.variables[0] = update(floor.variables[0]);
            },
        });
        jest.mocked(setChatMessages).mockImplementation(async ([change]) => {
            if ('message' in change && change.message !== undefined)
                floor.swipes[0] = floor.mes = change.message;
            if ('data' in change && change.data)
                floor.variables[0] = change.data as ReturnType<typeof data>;
        });
        mockOnMessageReceived.mockImplementation(
            jest.requireActual('@/function/update/on_message_received').onMessageReceived
        );
        await retryExtraModel();
        expect(generate).toHaveBeenCalledTimes(1);
        expect(floor.variables[0].stat_data.hp).toBe(value === 65 ? 65 : 75);
        expect(SillyTavern.chatMetadata.variables.stat_data.hp).toBe(
            floor.variables[0].stat_data.hp
        );
        if (value === 65) expect(floor.mes).toContain('_.set("hp", 65);');
        else expect(floor.mes).toBe(original);
        expect(floor.swipes[0]).toBe(floor.mes);
    });

    test('does not enter Pi when the release kill switch is off', async () => {
        globalThis.__MVU_PI_MULTIPROVIDER_ENABLED__ = false;
        useDataStore().settings.额外模型解析配置.模型来源 = '更多';

        await retryExtraModel();

        expect(mockIsExtraModelSupported).not.toHaveBeenCalled();
        expect(mockOnMessageReceived).not.toHaveBeenCalled();
        expect((globalThis as any).toastr.info).toHaveBeenCalled();
    });

    test.each(['与插头相同', '自定义'] as const)(
        'keeps the existing unsupported message for %s',
        async model_source => {
            useDataStore().settings.额外模型解析配置.模型来源 = model_source;

            await retryExtraModel();

            expect(mockIsExtraModelSupported).not.toHaveBeenCalled();
            expect(mockOnMessageReceived).not.toHaveBeenCalled();
            expect((globalThis as any).toastr.info).toHaveBeenCalled();
        }
    );
});
