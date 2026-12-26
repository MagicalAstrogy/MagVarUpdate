import {
    buildIncrementalRepairTask,
    runIncrementalExtraModelRepair,
} from '@/function/update/incremental_repair';
import { invokeExtraModelWithStrategy } from '@/function/update/invoke_extra_model';
import { useDataStore } from '@/store';
import { variable_events } from '@/variable_def';

jest.mock('@/function/is_extra_model_supported', () => ({
    isExtraModelSupported: async () => true,
}));
jest.mock('@/function/update/invoke_extra_model', () => ({
    invokeExtraModelWithStrategy: jest.fn(),
}));

describe('incremental repair input cancellation', () => {
    beforeEach(() => {
        delete globalThis.__MVU_PI_MULTIPROVIDER_ENABLED__;
        const data = { stat_data: { hp: 72 }, schema: {} };
        const g = globalThis as any;
        g.toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn() };
        useDataStore().settings.更新方式 = '额外模型解析';
        useDataStore().settings.额外模型解析配置.应答格式 = '聊天消息';
        g.getLastMessageId = jest.fn(() => 1);
        g.getChatMessages = jest.fn(() => [{ role: 'assistant', message: 'story' }]);
        g.getVariables = jest.fn(() => data);
        g.SillyTavern.chat = [{ variables: [data] }, { swipe_id: 0 }];
        g.SillyTavern.getCurrentChatId = jest.fn(() => 'test');
        g.SillyTavern.POPUP_TYPE = { INPUT: 3 };
        g.SillyTavern.callGenericPopup = jest.fn();
        jest.mocked(invokeExtraModelWithStrategy).mockReset().mockResolvedValue(null);
    });

    afterEach(() => {
        delete globalThis.__MVU_PI_MULTIPROVIDER_ENABLED__;
    });

    test('allows Pi tool calling without host tool calling support', async () => {
        const store = useDataStore();
        store.settings.额外模型解析配置.模型来源 = '更多';
        store.settings.额外模型解析配置.应答格式 = '工具调用';
        store.versions.tavernhelper = '4.8.3';
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue('');
        await runIncrementalExtraModelRepair();
        expect(invokeExtraModelWithStrategy).toHaveBeenCalledTimes(1);
    });

    test('rejects Pi requests when the feature switch is off', async () => {
        globalThis.__MVU_PI_MULTIPROVIDER_ENABLED__ = false;
        useDataStore().settings.额外模型解析配置.模型来源 = '更多';
        await runIncrementalExtraModelRepair();
        expect(SillyTavern.callGenericPopup).not.toHaveBeenCalled();
        expect(invokeExtraModelWithStrategy).not.toHaveBeenCalled();
        expect(toastr.info).toHaveBeenCalled();
    });

    test.each(['与插头相同', '自定义'] as const)(
        'still requires host tool calling support for %s',
        source => {
            const store = useDataStore();
            store.settings.额外模型解析配置.模型来源 = source;
            store.settings.额外模型解析配置.应答格式 = '工具调用';
            store.versions.tavernhelper = '4.8.3';
            return runIncrementalExtraModelRepair().then(() => {
                expect(SillyTavern.callGenericPopup).not.toHaveBeenCalled();
                expect(invokeExtraModelWithStrategy).not.toHaveBeenCalled();
                expect(toastr.info).toHaveBeenCalled();
            });
        }
    );

    test.each([false, null, undefined, 0])(
        'does not request a model after cancellation %p',
        async result => {
            (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue(result);
            await runIncrementalExtraModelRepair();
            expect(SillyTavern.callGenericPopup).toHaveBeenCalledTimes(1);
            expect(invokeExtraModelWithStrategy).not.toHaveBeenCalled();
        }
    );

    test('passes the requested focus from the repair popup to the model once', async () => {
        useDataStore().settings.额外模型解析配置.破限方案 = '内置破限【新】';
        const previous = {
            stat_data: { hp: 100, 药袋: { 止血散: 3 }, $备注: '旧记录' },
            schema: {},
        };
        const current = { stat_data: { hp: 70, 药袋: { 止血散: 3 }, $备注: '新记录' }, schema: {} };
        (SillyTavern.chat[0] as any).variables = [previous];
        (getVariables as jest.Mock).mockReturnValue(current);
        const focus = '核对药袋里的止血散数量，看看捡到的两份有没有记上';
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue(focus);
        await runIncrementalExtraModelRepair();
        const [options] = jest.mocked(invokeExtraModelWithStrategy).mock.calls[0];
        expect(options?.user_input).toContain(`<user_focus>${focus}</user_focus>`);
        expect(options?.user_input).not.toContain('用户未补充方向');
        expect(JSON.stringify(options).split(focus)).toHaveLength(2);
        expect(options?.task).toBe(`<must>
<incremental_repair_directive>
本轮变量更新已经执行完毕，现在请根据 user_focus 中提出的方向进行增量校正。

<past_observe> 中包含本轮剧情正文及原有的变量更新操作，变量快照记录了更新执行后的当前状态。
</incremental_repair_directive>
<incremental_repair_context>
本轮变量变化（更新前 → 更新后）：
/hp: 100 -> 70

以上为本轮变化摘要，其余变量的当前值请查阅变量快照。
</incremental_repair_context>
</must>`);
        expect(options?.task).not.toContain('止血散');
        expect(options?.incremental_repair_snapshot).toEqual({ hp: 70, 药袋: { 止血散: 3 } });
        expect(JSON.stringify(options)).not.toContain('备注');
        expect(current.stat_data.$备注).toBe('新记录');
    });

    test.each([
        ['使用内置破限', '聊天消息'],
        ['使用当前预设', '聊天消息'],
        ['使用其他预设', '聊天消息'],
        ['内置破限【新】', '工具调用'],
        ['内置破限【新】', '格式化输出'],
        ['内置破限【新】', '格式化输出(v4兼容)'],
    ] as const)('keeps the existing payload for %s and %s', async (preset, format) => {
        const settings = useDataStore().settings.额外模型解析配置;
        settings.模型来源 = '更多';
        settings.破限方案 = preset;
        settings.应答格式 = format;
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue('核对药袋');
        await runIncrementalExtraModelRepair();
        const [options] = jest.mocked(invokeExtraModelWithStrategy).mock.calls[0];
        expect(options?.incremental_repair_snapshot).toBeUndefined();
        expect(options?.task).toBe(buildIncrementalRepairTask([]));
        expect(options?.user_input).toContain('<user_focus>核对药袋</user_focus>');
    });

    test('empty confirmed input still requests automatic audit', async () => {
        useDataStore().settings.额外模型解析配置.破限方案 = '内置破限【新】';
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue('');
        await runIncrementalExtraModelRepair();
        expect(invokeExtraModelWithStrategy).toHaveBeenCalledTimes(1);
        expect(invokeExtraModelWithStrategy).toHaveBeenCalledWith(
            expect.objectContaining({
                incremental_repair_snapshot: { hp: 72 },
                user_input: expect.stringContaining('用户未补充方向'),
                task: expect.stringContaining(
                    '本轮变量变化（更新前 → 更新后）：\n（本轮暂无变量变化）'
                ),
                validate_result: expect.any(Function),
            })
        );
        expect(jest.mocked(invokeExtraModelWithStrategy).mock.calls[0][0]).not.toHaveProperty(
            'task_suffix'
        );
    });

    test.each(['schema', 'display_data', 'delta_data', 'initialized_lorebooks'])(
        'allows derived %s refreshes while the input popup is open',
        async key => {
            (SillyTavern.callGenericPopup as jest.Mock).mockImplementation(async () => {
                const data = getVariables({ type: 'message', message_id: 1 });
                data[key] = { changed: true };
                return '';
            });
            await runIncrementalExtraModelRepair();
            expect(invokeExtraModelWithStrategy).toHaveBeenCalledTimes(1);
            expect(toastr.warning).not.toHaveBeenCalled();
        }
    );

    test('rejects an actual stat_data change while the input popup is open', async () => {
        (SillyTavern.callGenericPopup as jest.Mock).mockImplementation(async () => {
            const data = getVariables({ type: 'message', message_id: 1 });
            data.stat_data.hp = 71;
            return '';
        });
        await runIncrementalExtraModelRepair();
        expect(invokeExtraModelWithStrategy).not.toHaveBeenCalled();
        expect(toastr.warning).toHaveBeenCalled();
    });

    test('rejects a new latest floor while the input popup is open', async () => {
        (SillyTavern.callGenericPopup as jest.Mock).mockImplementation(async () => {
            (getLastMessageId as jest.Mock).mockReturnValue(2);
            return '';
        });
        await runIncrementalExtraModelRepair();
        expect(invokeExtraModelWithStrategy).not.toHaveBeenCalled();
    });

    test('validates each model attempt against the latest complete variable context', async () => {
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue('');
        const patch = '<JSONPatch>[{"op":"replace","path":"/hp","value":80}]</JSONPatch>';
        const trialSchemas: unknown[] = [];
        eventOn(variable_events.VARIABLE_UPDATE_STARTED, variables => {
            trialSchemas.push(variables.schema.strictSet);
        });
        jest.mocked(invokeExtraModelWithStrategy).mockImplementation(async options => {
            const latest = {
                ...getVariables({ type: 'message', message_id: 1 }),
                schema: { strictSet: true },
            };
            (getVariables as jest.Mock).mockReturnValue(latest);
            await expect(options!.validate_result!(patch)).resolves.toContain('<JSONPatch>');
            expect(latest).toEqual({ stat_data: { hp: 72 }, schema: { strictSet: true } });
            return null;
        });

        await runIncrementalExtraModelRepair();

        expect(trialSchemas).toEqual([true]);
    });

    test('does not preview a result if live state changes while trial callbacks are awaited', async () => {
        (SillyTavern.callGenericPopup as jest.Mock).mockResolvedValue('');
        jest.mocked(invokeExtraModelWithStrategy).mockResolvedValue(
            '<JSONPatch>[{"op":"replace","path":"/hp","value":80}]</JSONPatch>'
        );
        let signalStarted!: () => void;
        let finishTrial!: () => void;
        const started = new Promise<void>(resolve => {
            signalStarted = resolve;
        });
        const waiting = new Promise<void>(resolve => {
            finishTrial = resolve;
        });
        eventOn(variable_events.VARIABLE_UPDATE_STARTED, async () => {
            signalStarted();
            await waiting;
        });

        const run = runIncrementalExtraModelRepair();
        await started;
        getVariables({ type: 'message', message_id: 1 }).stat_data.hp = 71;
        finishTrial();
        await run;

        expect(SillyTavern.callGenericPopup).toHaveBeenCalledTimes(1);
        expect(toastr.warning).toHaveBeenCalledWith(
            expect.stringContaining('等待期间'),
            expect.any(String)
        );
        expect(getVariables({ type: 'message', message_id: 1 }).stat_data.hp).toBe(71);
    });
});
