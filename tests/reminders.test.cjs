const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(`${__dirname}/../TodoReminderWidget.qml`, 'utf8');
const functions = [...source.matchAll(/^    function \w+\([^\n]*\) \{[\s\S]*?^    \}/gm)]
    .map(match => match[0]).join('\n');
const loadHandler = source.match(/^        onLoaded: \{([\s\S]*?)^        \}/m)[1];

function setup(now = '2026-12-03T09:00:00') {
    const clock = { now: new Date(now).getTime() };
    const notifications = [];
    let saved;
    const context = vm.createContext({
        Date: class extends Date {
            constructor(...args) { super(...(args.length ? args : [clock.now])); }
            static now() { return clock.now; }
        },
        todos: [],
        notificationsEnabled: true,
        todoFile: { setText: text => { saved = text; } },
        notifyProcessComponent: {
            createObject: (_, options) => {
                notifications.push(options);
                return options;
            },
        },
        text: () => saved,
    });
    vm.runInContext(`var root = this; ${functions}; var currentDate = dateKey();`, context);
    return {
        context, clock, notifications,
        reload: () => vm.runInContext(loadHandler, context),
        saved: () => JSON.parse(saved),
    };
}

function addDue(context, repeat = false) {
    context.addTask('测试待办', context.dateKey(), '09:00', repeat);
    context.checkNotifications();
    return context.todos.at(-1);
}

for (const minutes of [10, 30, 60]) {
    test(`${minutes}-minute snooze starts at click time and can be repeated`, () => {
        const { context, clock, notifications, saved } = setup();
        const task = addDue(context);
        assert.equal(notifications.length, 1);
        assert.equal(notifications[0].running, true);
        assert.ok(notifications[0].command.includes(`${minutes}=延迟${minutes === 60 ? '1小时' : `${minutes}分钟`}`));
        clock.now += 125000;
        context.snoozeTask(task.id, task.notifiedKey, minutes);
        const due = clock.now + minutes * 60000;
        assert.equal(saved().todos[0].snoozedUntil, due);
        assert.equal(context.todos[0].time, '09:00');
        clock.now = due - 1;
        context.checkNotifications();
        assert.equal(notifications.length, 1);
        clock.now = due;
        context.checkNotifications();
        context.checkNotifications();
        assert.equal(notifications.length, 2);
        assert.equal(saved().todos[0].snoozedUntil, 0);
        context.snoozeTask(task.id, notifications[1].reminderKey, minutes);
        clock.now += minutes * 60000;
        context.checkNotifications();
        assert.equal(notifications.length, 3);
    });
}

test('simultaneous notifications keep independent snooze times', () => {
    const { context, clock, notifications } = setup();
    const first = addDue(context);
    const second = addDue(context);
    assert.equal(notifications.length, 2);
    assert.notEqual(notifications[0], notifications[1]);
    context.snoozeTask(first.id, first.notifiedKey, 10);
    context.snoozeTask(second.id, second.notifiedKey, 30);
    clock.now += 10 * 60000;
    context.checkNotifications();
    assert.equal(notifications.length, 3);
    assert.equal(notifications[2].taskId, first.id);
    clock.now += 20 * 60000;
    context.checkNotifications();
    assert.equal(notifications.length, 4);
    assert.equal(notifications[3].taskId, second.id);
});

for (const repeat of [false, true]) {
    test(`snooze survives midnight and reload (repeat=${repeat})`, () => {
        const { context, clock, notifications, reload } = setup('2026-12-03T23:55:00');
        context.addTask('跨天待办', context.dateKey(), '23:55', repeat);
        context.checkNotifications();
        const task = context.todos[0];
        context.snoozeTask(task.id, task.notifiedKey, 10);
        clock.now += 10 * 60000;
        context.todos = [];
        reload();
        context.checkNotifications();
        context.checkNotifications();
        assert.equal(notifications.length, 2);
        assert.equal(context.todos[0].time, '23:55');
        assert.equal(context.todos[0].repeat, repeat);
        if (repeat) {
            clock.now = new Date('2026-12-04T23:55:00').getTime();
            context.checkNotifications();
            assert.equal(notifications.length, 3);
        }
    });
}

for (const change of ['complete', 'edit', 'clear', 'delete']) {
    test(`${change} cancels snooze and ignores the previous notification action`, () => {
        const { context, clock, notifications } = setup();
        const task = addDue(context);
        context.snoozeTask(task.id, task.notifiedKey, 10);
        if (change === 'complete') context.toggleTask(task.id);
        if (change === 'edit') context.updateTaskTime(task.id, '15:00');
        if (change === 'clear') context.updateTaskTime(task.id, '');
        if (change === 'delete') context.removeTask(task.id);
        context.snoozeTask(task.id, task.notifiedKey, 30);
        clock.now += 30 * 60000;
        context.checkNotifications();
        assert.equal(notifications.length, 1);
        assert.ok(context.todos.length === 0 || context.todos[0].snoozedUntil === 0);
    });
}

test('disabled notifications defer a snooze until notifications are enabled', () => {
    const { context, clock, notifications } = setup();
    const task = addDue(context);
    context.snoozeTask(task.id, task.notifiedKey, 10);
    context.notificationsEnabled = false;
    clock.now += 60 * 60000;
    context.checkNotifications();
    assert.equal(notifications.length, 1);
    context.notificationsEnabled = true;
    context.checkNotifications();
    context.checkNotifications();
    assert.equal(notifications.length, 2);
});

test('ordinary reminders still skip tasks missed by more than 30 minutes', () => {
    const { context, notifications } = setup('2026-12-03T09:31:00');
    addDue(context);
    context.checkNotifications();
    assert.equal(notifications.length, 0);
    assert.equal(context.todos[0].notifiedKey, '2026-12-03 09:00');
});

test('dismissal and invalid actions do not schedule a snooze', () => {
    const { context, saved } = setup();
    const task = addDue(context);
    for (const action of ['', 'default', '15', 'NaN'])
        context.snoozeTask(task.id, task.notifiedKey, Number(action));
    assert.equal(saved().todos[0].snoozedUntil, 0);
});

test('existing saved tasks without snooze data still load', () => {
    const { context, reload } = setup();
    addDue(context);
    delete context.todos[0].snoozedUntil;
    context.saveTodos();
    reload();
    assert.equal(context.todos[0].snoozedUntil, 0);
});
